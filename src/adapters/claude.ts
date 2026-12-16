import fs from 'node:fs'
import path from 'node:path'
import type { AgentSource, SessionMetrics } from '../protocol.ts'
import {
  DirectoryDiscoveryCache,
  IncrementalJsonlCache,
  InternalFileIdIndex,
  buildSessionMetrics,
  cloneSessionMetrics,
  defaultHomeDir,
  extractCleanTitleFromParts,
  normalizeModelName,
  parseAdapterPriorityQuery,
  parseIsoMs,
  resolveEffectiveUpdatedAt,
  resolveSessionTitle,
  rootsCacheKey,
  selectPriorityFiles,
  type AdapterPriorityInput,
  type RawStep
} from './common.ts'

function extractUserText(content: unknown): string | null {
  if (typeof content === 'string') {
    const s = content.trim()
    return s && !s.startsWith('<local-command') && !s.startsWith('<command-name') ? s : null
  }
  if (!Array.isArray(content)) return null
  const nonTool = content.filter(
    (p) => p && typeof p === 'object' && (p as Record<string, unknown>).type !== 'tool_result'
  )
  if (!nonTool.length) return null
  for (const part of nonTool) {
    const rec = part as Record<string, unknown>
    if (typeof rec.text === 'string' && rec.text.trim()) return rec.text.trim()
  }
  return '用户消息'
}

type GroupAcc = {
  turnIndex: number
  firstTs: number
  lastTs: number
  startTs?: number
  model?: string
  input: number
  cached: number
  cacheWrite: number
  output: number
  reasoning: number
}

interface ClaudeParseState {
  sessionId: string
  cwd?: string
  branch?: string
  title: string
  turnCount: number
  lastEventTs: number
  lastReqTs: number
  lastReqId: string
  lastReqModel?: string
  reqById: Map<string, { ts: number; model?: string }>
  groups: Map<string, GroupAcc>
}

function createClaudeState(filePath: string): ClaudeParseState {
  return {
    sessionId: path.basename(filePath, '.jsonl'),
    title: '',
    turnCount: 0,
    lastEventTs: 0,
    lastReqTs: 0,
    lastReqId: '',
    reqById: new Map(),
    groups: new Map()
  }
}

function cloneClaudeState(state: ClaudeParseState): ClaudeParseState {
  return {
    ...state,
    reqById: new Map(state.reqById),
    groups: new Map([...state.groups.entries()].map(([k, v]) => [k, { ...v }]))
  }
}

function feedClaudeLine(state: ClaudeParseState, line: string): void {
  const trimmed = line.trim()
  if (!trimmed) return
  let row: Record<string, unknown>
  try {
    const parsed: unknown = JSON.parse(trimmed)
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return
    row = parsed as Record<string, unknown>
  } catch {
    return
  }

  const ts = parseIsoMs(row.timestamp)
  const markEventTs = () => {
    if (ts > state.lastEventTs) state.lastEventTs = ts
  }
  if (typeof row.cwd === 'string' && row.cwd) state.cwd = row.cwd
  if (typeof row.gitBranch === 'string' && row.gitBranch) state.branch = row.gitBranch
  if (typeof row.sessionId === 'string' && row.sessionId) state.sessionId = row.sessionId
  else if (typeof row.session_id === 'string' && row.session_id) state.sessionId = row.session_id

  if (row.type === 'workspace-directories' && !state.cwd && Array.isArray(row.directories)) {
    const first = row.directories.find((d) => typeof d === 'string' && d.trim()) as string | undefined
    if (first) state.cwd = first.trim()
    return
  }

  if (row.type === 'runtime-config') {
    markEventTs()
    if (typeof row.model === 'string' && row.model.trim()) {
      state.lastReqModel = row.model.trim()
    }
    return
  }

  if (row.type === 'api-request') {
    markEventTs()
    const rid = typeof row.id === 'string' ? row.id : ''
    const params = row.params as Record<string, unknown> | undefined
    const rm = typeof params?.model === 'string' ? params.model : undefined
    if (rid && ts) state.reqById.set(rid, { ts, model: rm })
    if (ts) {
      state.lastReqId = rid
      state.lastReqTs = ts
      state.lastReqModel = rm
    }
    return
  }

  if (row.type === 'user') {
    if (!row.isMeta) {
      markEventTs()
      const msg = row.message as Record<string, unknown> | undefined
      const userText = extractUserText(msg?.content)
      if (userText) {
        state.turnCount++
        if (!state.title && userText !== '用户消息') {
          const cleaned = extractCleanTitleFromParts(
            msg?.content,
            (s) => s.startsWith('<local-command') || s.startsWith('<command-name')
          )
          if (cleaned) state.title = cleaned
        }
      }
      if (ts) state.lastReqTs = ts
    }
    return
  }

  if (row.type !== 'assistant') return
  const msg = (row.message || {}) as Record<string, unknown>
  const usage = msg.usage as Record<string, unknown> | undefined
  if (!usage) {
    const content = msg.content
    const hasContent =
      (typeof content === 'string' && content.trim().length > 0) ||
      (Array.isArray(content) && content.length > 0)
    if (hasContent) markEventTs()
    return
  }
  markEventTs()

  const msgId = String(msg.id || row.uuid || ts)
  const reqRef = String(row.requestRef || row.requestId || state.lastReqId || '')
  const dedupId = `${msgId}:${row.requestId ? String(row.requestId) : ''}`
  const reqInfo =
    (reqRef ? state.reqById.get(reqRef) : undefined) ||
    (state.lastReqTs && ts >= state.lastReqTs && ts - state.lastReqTs < 600_000
      ? { ts: state.lastReqTs, model: state.lastReqModel }
      : undefined)

  const rawModel =
    typeof msg.model === 'string' && msg.model && msg.model !== '<synthetic>'
      ? msg.model
      : reqInfo?.model
  const model = normalizeModelName(rawModel)
  const outDetails = usage.output_tokens_details as Record<string, unknown> | undefined

  const input = Math.max(0, Number(usage.input_tokens || 0))
  const cached = Math.max(0, Number(usage.cache_read_input_tokens || 0))
  const cacheWrite = Math.max(0, Number(usage.cache_creation_input_tokens || 0))
  const reasoning = Math.max(0, Number(outDetails?.thinking_tokens || 0))
  // Anthropic output_tokens already includes thinking_tokens (subset-style)
  const output = Math.max(Math.max(0, Number(usage.output_tokens || 0)), reasoning)

  const prev = state.groups.get(dedupId)
  if (!prev) {
    state.groups.set(dedupId, {
      turnIndex: Math.max(1, state.turnCount),
      firstTs: ts,
      lastTs: ts,
      startTs: reqInfo?.ts,
      model,
      input,
      cached,
      cacheWrite,
      output,
      reasoning
    })
  } else {
    prev.lastTs = Math.max(prev.lastTs, ts)
    prev.input = Math.max(prev.input, input)
    prev.cached = Math.max(prev.cached, cached)
    prev.cacheWrite = Math.max(prev.cacheWrite, cacheWrite)
    prev.output = Math.max(prev.output, output)
    prev.reasoning = Math.max(prev.reasoning, reasoning)
    if (model) prev.model = model
  }
  if (ts) state.lastReqTs = ts
}

function createClaudeFamilyCache(source: AgentSource, fallbackLabel: string) {
  return new IncrementalJsonlCache<ClaudeParseState, SessionMetrics | null>({
    maxEntries: 150,
    createState: createClaudeState,
    cloneState: cloneClaudeState,
    feedLine: feedClaudeLine,
    buildResult: (state, _filePath, mtimeMs) => {
      const steps: RawStep[] = [...state.groups.values()].map((g) => {
        const chunkSpan = g.lastTs > g.firstTs ? g.lastTs - g.firstTs : 0
        const durMs = g.startTs
          ? Math.max(g.firstTs, g.lastTs) - g.startTs
          : chunkSpan > 0
            ? chunkSpan
            : null
        const hasStreamSpan = chunkSpan >= 500
        const ttftMs =
          hasStreamSpan && g.startTs && g.firstTs >= g.startTs ? g.firstTs - g.startTs : null
        const genMs = hasStreamSpan ? chunkSpan : durMs
        return {
          turnIndex: g.turnIndex,
          startedAt: g.startTs || g.firstTs,
          endedAt: Math.max(g.firstTs, g.lastTs),
          model: g.model,
          input: g.input,
          cached: g.cached,
          cacheWrite: g.cacheWrite,
          output: g.output,
          reasoning: g.reasoning,
          ttftMs,
          durMs,
          genMs
        }
      })
      const updatedAt = resolveEffectiveUpdatedAt(steps, mtimeMs, state.lastEventTs)
      return buildSessionMetrics({
        source,
        sessionId: state.sessionId,
        title: resolveSessionTitle(
          state.title,
          state.cwd,
          `${fallbackLabel} ${state.sessionId.slice(0, 8)}`
        ),
        cwd: state.cwd,
        branch: state.branch,
        updatedAt,
        running: Date.now() - updatedAt < 8000,
        turnCount: state.turnCount,
        steps
      })
    },
    refreshHit: (session) =>
      cloneSessionMetrics(session, session ? Date.now() - session.updatedAt < 8000 : undefined)
  })
}

const claudeCache = createClaudeFamilyCache('claude', 'Claude')
const qoderCache = createClaudeFamilyCache('qoder', 'Qoder CLI')

const claudeDiscovery = new DirectoryDiscoveryCache(16, 10_000)
const claudeInternalIdIndex = new InternalFileIdIndex(2048)
const qoderDiscovery = new DirectoryDiscoveryCache(16, 10_000)
const qoderInternalIdIndex = new InternalFileIdIndex(2048)

export function parseClaudeFile(filePath: string, mtimeMs: number): SessionMetrics | null {
  const session = claudeCache.parse(filePath, mtimeMs)
  if (session?.sessionId) {
    claudeInternalIdIndex.set(session.sessionId.toLowerCase(), filePath)
  }
  return session
}

export function parseQoderFile(filePath: string, mtimeMs: number): SessionMetrics | null {
  const session = qoderCache.parse(filePath, mtimeMs)
  if (session?.sessionId) {
    qoderInternalIdIndex.set(session.sessionId.toLowerCase(), filePath)
  }
  return session
}

export function getClaudeCacheStats(filePath: string) {
  return claudeCache.getEntryStats(filePath)
}

export function clearClaudeCache(): void {
  claudeCache.clear()
  claudeDiscovery.clear()
  claudeInternalIdIndex.clear()
  qoderCache.clear()
  qoderDiscovery.clear()
  qoderInternalIdIndex.clear()
}

export function scanClaudeSessions(
  homeDir = defaultHomeDir(),
  limit = 8,
  maxAgeMs = 30 * 86_400_000,
  priorityIds: AdapterPriorityInput = []
): SessionMetrics[] {
  const roots = [path.join(homeDir, '.claude', 'projects')]
  const envDir = (process.env.CLAUDE_CONFIG_DIR ?? '').trim()
  if (envDir) roots.unshift(path.join(envDir, 'projects'))
  const existing = [...new Set(roots)].filter((r) => fs.existsSync(r))
  if (!existing.length) return []
  const cacheKey = rootsCacheKey('claude', existing)
  const { allFiles, recent, dirSig } = claudeDiscovery.scan(
    cacheKey,
    existing,
    (p) => p.endsWith('.jsonl') && !p.replace(/\\/g, '/').includes('/subagents/'),
    limit,
    maxAgeMs
  )
  const seenFiles = new Set(recent.map((r) => r.file))
  const query = parseAdapterPriorityQuery(priorityIds)
  if (query.allLower.length) {
    const extra = selectPriorityFiles({
      allFiles,
      seenFiles,
      query,
      discoveryCache: claudeDiscovery,
      missScope: cacheKey,
      dirSig,
      internalIdIndex: claudeInternalIdIndex
    })
    recent.push(...extra)
  }
  const out: SessionMetrics[] = []
  for (const item of recent) {
    const s = parseClaudeFile(item.file, item.mtimeMs)
    if (s) out.push(s)
  }
  return out
}

export function scanQoderSessions(
  homeDir = defaultHomeDir(),
  limit = 8,
  maxAgeMs = 30 * 86_400_000,
  priorityIds: AdapterPriorityInput = []
): SessionMetrics[] {
  const roots = [
    path.join(homeDir, '.qoder', 'projects'),
    path.join(homeDir, '.qoder-cn', 'projects')
  ].filter((r) => fs.existsSync(r))
  if (!roots.length) return []
  const cacheKey = rootsCacheKey('qoder', roots)
  const { allFiles, recent, dirSig } = qoderDiscovery.scan(
    cacheKey,
    roots,
    (p) => p.endsWith('.jsonl') && !p.replace(/\\/g, '/').includes('/subagents/'),
    limit,
    maxAgeMs
  )
  const seenFiles = new Set(recent.map((r) => r.file))
  const query = parseAdapterPriorityQuery(priorityIds)
  if (query.allLower.length) {
    const extra = selectPriorityFiles({
      allFiles,
      seenFiles,
      query,
      discoveryCache: qoderDiscovery,
      missScope: cacheKey,
      dirSig,
      internalIdIndex: qoderInternalIdIndex
    })
    recent.push(...extra)
  }
  const out: SessionMetrics[] = []
  for (const item of recent) {
    const s = parseQoderFile(item.file, item.mtimeMs)
    if (s) out.push(s)
  }
  return out
}
