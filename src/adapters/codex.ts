import path from 'node:path'
import type { SessionMetrics } from '../protocol.ts'
import {
  DirectoryDiscoveryCache,
  IncrementalJsonlCache,
  InternalFileIdIndex,
  buildSessionMetrics,
  cloneSessionMetrics,
  defaultHomeDir,
  extractCleanSessionTitle,
  extractCleanTitleFromParts,
  normFsPath,
  normalizeModelName,
  orcaAppDataRoots,
  parseAdapterPriorityQuery,
  parseIsoMs,
  parsePositiveContextWindow,
  resolveEffectiveUpdatedAt,
  resolveSessionTitle,
  rootsCacheKey,
  selectPriorityFiles,
  statSafe,
  type AdapterPriorityInput,
  type RawStep
} from './common.ts'

const UUID_RE = /([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/i

function codexSessionRoots(homeDir: string): string[] {
  const roots = [path.join(homeDir, '.codex', 'sessions')]
  for (const appRoot of orcaAppDataRoots(homeDir)) {
    roots.push(path.join(appRoot, 'codex-runtime-home', 'home', 'sessions'))
    roots.push(path.join(appRoot, 'codex-runtime-home', 'sessions'))
  }
  return [...new Set(roots)]
}

function dedupeCodexFiles(files: string[]): string[] {
  const bestBySession = new Map<string, { file: string; size: number; mtimeMs: number }>()
  const plain: string[] = []
  for (const f of files) {
    const st = statSafe(f)
    if (!st) continue
    const m = path.basename(f).match(UUID_RE)
    if (!m) {
      plain.push(f)
      continue
    }
    const key = m[1].toLowerCase()
    const prev = bestBySession.get(key)
    if (!prev || st.size > prev.size || (st.size === prev.size && st.mtimeMs > prev.mtimeMs)) {
      bestBySession.set(key, { file: f, size: st.size, mtimeMs: st.mtimeMs })
    }
  }
  return [...plain, ...[...bestBySession.values()].map((x) => x.file)]
}

function extractCodexText(content: unknown): string {
  if (typeof content === 'string') return content.trim()
  if (!Array.isArray(content)) return ''
  for (const p of content) {
    if (p && typeof p === 'object' && typeof (p as Record<string, unknown>).text === 'string') {
      const t = String((p as Record<string, unknown>).text).trim()
      if (t && !t.startsWith('<environment_context>') && !t.startsWith('# AGENTS.md')) return t
    }
  }
  return ''
}

function isVisibleAssistantPayload(payload: Record<string, unknown>): boolean {
  if (String(payload.role || '') !== 'assistant') return false
  const content = payload.content
  if (typeof content === 'string') return content.trim().length > 0
  if (!Array.isArray(content) || content.length === 0) return false
  for (const part of content) {
    if (typeof part === 'string' && part.trim().length > 0) return true
    if (part && typeof part === 'object') {
      const rec = part as Record<string, unknown>
      const pType = String(rec.type || '')
      if (pType === 'output_text' || pType === 'text' || pType === '') {
        if (typeof rec.text === 'string' && rec.text.trim().length > 0) return true
      }
    }
  }
  return false
}

interface CodexParseState {
  sessionId: string
  cwd?: string
  branch?: string
  model?: string
  contextWindowTokens?: number
  contextWindowModel?: string
  title: string
  turnCount: number
  sawTaskStarted: boolean
  lastEventTs: number
  lastCallStartTs: number
  firstActivityTs: number
  firstVisibleTextTs: number
  lastTotalTokens: number
  seenTotals: Set<number>
  steps: RawStep[]
}

function createCodexState(filePath: string): CodexParseState {
  const fnMatch = path.basename(filePath).match(UUID_RE)
  return {
    sessionId: fnMatch ? fnMatch[1].toLowerCase() : path.basename(filePath, '.jsonl'),
    title: '',
    turnCount: 0,
    sawTaskStarted: false,
    lastEventTs: 0,
    lastCallStartTs: 0,
    firstActivityTs: 0,
    firstVisibleTextTs: 0,
    lastTotalTokens: 0,
    seenTotals: new Set<number>(),
    steps: []
  }
}

function cloneCodexState(state: CodexParseState): CodexParseState {
  return {
    ...state,
    seenTotals: new Set(state.seenTotals),
    steps: [...state.steps]
  }
}

function feedCodexLine(state: CodexParseState, line: string): void {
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
  const payload = (row.payload || {}) as Record<string, unknown>

  if (row.type === 'session_meta') {
    const sid = String(payload.session_id || payload.id || '')
    if (sid) state.sessionId = sid
    if (typeof payload.cwd === 'string' && payload.cwd) state.cwd = payload.cwd
    const git = payload.git as Record<string, unknown> | undefined
    if (typeof git?.branch === 'string' && git.branch) state.branch = git.branch
    return
  }

  if (row.type === 'event_msg' && payload.type === 'task_started') {
    markEventTs()
    state.sawTaskStarted = true
    state.turnCount++
    if (ts) state.lastCallStartTs = ts
    state.firstActivityTs = 0
    state.firstVisibleTextTs = 0
    return
  }

  if (row.type === 'event_msg' && payload.type === 'user_message') {
    markEventTs()
    if (!state.sawTaskStarted) state.turnCount++
    if (!state.title && typeof payload.message === 'string' && payload.message.trim()) {
      const cleaned = extractCleanSessionTitle(payload.message)
      if (cleaned) state.title = cleaned
    }
    if (ts) state.lastCallStartTs = ts
    state.firstActivityTs = 0
    state.firstVisibleTextTs = 0
    return
  }

  if (row.type === 'event_msg' && payload.type === 'agent_reasoning') {
    markEventTs()
    if (ts && !state.firstActivityTs) state.firstActivityTs = ts
    return
  }

  if (row.type === 'event_msg' && payload.type === 'agent_message') {
    const visibleMsg =
      typeof payload.message === 'string'
        ? payload.message.trim()
        : typeof payload.text === 'string'
          ? payload.text.trim()
          : ''
    if (visibleMsg.length > 0) {
      markEventTs()
      if (ts) {
        if (!state.firstActivityTs) state.firstActivityTs = ts
        if (!state.firstVisibleTextTs) state.firstVisibleTextTs = ts
      }
    }
    return
  }

  if (row.type === 'turn_context') {
    markEventTs()
    if (typeof payload.cwd === 'string' && payload.cwd) state.cwd = payload.cwd
    if (typeof payload.model === 'string' && payload.model) {
      const nextModel = normalizeModelName(payload.model)
      if (nextModel) {
        if (state.model && state.model.toLowerCase() !== nextModel.toLowerCase()) {
          // Clear previous model's logged window limit on model switch until the new model logs its own.
          state.contextWindowTokens = undefined
          state.contextWindowModel = undefined
        }
        state.model = nextModel
      }
    }
    if (ts) state.lastCallStartTs = ts
    state.firstActivityTs = 0
    state.firstVisibleTextTs = 0
    return
  }

  if (row.type === 'response_item') {
    const pt = String(payload.type || '')
    const role = String(payload.role || '')
    if (role === 'user') {
      markEventTs()
      const txt = extractCodexText(payload.content)
      if (!state.title) {
        const cleaned = extractCleanTitleFromParts(
          payload.content,
          (t) => t.startsWith('<environment_context>') || t.startsWith('# AGENTS.md')
        )
        if (cleaned) state.title = cleaned
      }
      if (!state.sawTaskStarted && txt) state.turnCount++
      if (ts) state.lastCallStartTs = ts
      state.firstActivityTs = 0
      state.firstVisibleTextTs = 0
    } else if (pt.endsWith('_output')) {
      markEventTs()
      if (ts) state.lastCallStartTs = ts
      state.firstActivityTs = 0
      state.firstVisibleTextTs = 0
    } else if (isVisibleAssistantPayload(payload)) {
      markEventTs()
      if (ts) {
        if (!state.firstActivityTs) state.firstActivityTs = ts
        if (!state.firstVisibleTextTs) state.firstVisibleTextTs = ts
      }
    } else if (role === 'assistant' || pt === 'reasoning' || pt.endsWith('_call')) {
      markEventTs()
      if (ts && !state.firstActivityTs) state.firstActivityTs = ts
    }
    return
  }

  let usage: Record<string, unknown> | undefined
  let cumTotal = 0
  let loggedCtxWindow: number | undefined
  if (row.type === 'token_usage_record') {
    usage = payload.usage as Record<string, unknown> | undefined
    const threadUsage = payload.thread_token_usage as Record<string, unknown> | undefined
    cumTotal = Number(threadUsage?.total_tokens || 0)
    loggedCtxWindow =
      parsePositiveContextWindow(payload.model_context_window) ??
      parsePositiveContextWindow(payload.context_window)
  } else if (row.type === 'event_msg' && payload.type === 'token_count') {
    const info = payload.info as Record<string, unknown> | undefined
    usage = info?.last_token_usage as Record<string, unknown> | undefined
    const totUsage = info?.total_token_usage as Record<string, unknown> | undefined
    cumTotal = Number(totUsage?.total_tokens || 0)
    loggedCtxWindow = parsePositiveContextWindow(info?.model_context_window)
  }
  if (loggedCtxWindow !== undefined) {
    state.contextWindowTokens = loggedCtxWindow
    state.contextWindowModel = state.model
  }
  if (!usage) return
  if (cumTotal > 0 && (state.seenTotals.has(cumTotal) || state.lastTotalTokens === cumTotal)) return
  markEventTs()
  if (cumTotal > 0) {
    state.seenTotals.add(cumTotal)
    state.lastTotalTokens = cumTotal
  }

  const rawIn = Math.max(0, Number(usage.input_tokens || 0))
  const cached = Math.max(0, Number(usage.cached_input_tokens || 0))
  const reasoning = Math.max(0, Number(usage.reasoning_output_tokens || 0))
  // OpenAI / Codex output_tokens already includes reasoning_output_tokens (subset-style)
  const output = Math.max(Math.max(0, Number(usage.output_tokens || 0)), reasoning)

  const startTs = state.lastCallStartTs
  const durMs = startTs && ts >= startTs && ts - startTs < 1_800_000 ? ts - startTs : null
  const ttftMs =
    startTs &&
    state.firstVisibleTextTs &&
    state.firstVisibleTextTs >= startTs &&
    state.firstVisibleTextTs <= ts
      ? state.firstVisibleTextTs - startTs
      : null
  const activityLatencyMs =
    startTs &&
    state.firstActivityTs &&
    state.firstActivityTs >= startTs &&
    state.firstActivityTs <= ts
      ? state.firstActivityTs - startTs
      : null
  const genMs =
    durMs != null
      ? activityLatencyMs != null && activityLatencyMs < durMs
        ? durMs - activityLatencyMs
        : durMs
      : null

  if (ts) state.lastCallStartTs = ts
  state.firstActivityTs = 0
  state.firstVisibleTextTs = 0

  state.steps.push({
    turnIndex: Math.max(1, state.turnCount),
    startedAt: startTs || ts,
    endedAt: ts,
    model: state.model,
    input: Math.max(0, rawIn - cached),
    cached,
    cacheWrite: Math.max(0, Number(usage.cache_write_input_tokens || 0)),
    output,
    reasoning,
    ttftMs,
    durMs,
    genMs
  })
}

const codexCache = new IncrementalJsonlCache<CodexParseState, SessionMetrics | null>({
  maxEntries: 150,
  createState: createCodexState,
  cloneState: cloneCodexState,
  feedLine: feedCodexLine,
  buildResult: (state, _filePath, mtimeMs) => {
    const updatedAt = resolveEffectiveUpdatedAt(state.steps, mtimeMs, state.lastEventTs)
    const boundContextWindow =
      state.contextWindowTokens !== undefined &&
      (!state.contextWindowModel ||
        !state.model ||
        state.contextWindowModel.toLowerCase() === state.model.toLowerCase())
        ? state.contextWindowTokens
        : undefined
    return buildSessionMetrics({
      source: 'codex',
      sessionId: state.sessionId,
      title: resolveSessionTitle(state.title, state.cwd, `Codex ${state.sessionId.slice(0, 8)}`),
      cwd: state.cwd,
      branch: state.branch,
      model: state.model,
      contextWindowTokens: boundContextWindow,
      updatedAt,
      running: Date.now() - updatedAt < 8000,
      turnCount: state.turnCount,
      steps: state.steps
    })
  },
  refreshHit: (session) =>
    cloneSessionMetrics(session, session ? Date.now() - session.updatedAt < 8000 : undefined)
})

const codexDiscovery = new DirectoryDiscoveryCache(16, 10_000)
const codexInternalIdIndex = new InternalFileIdIndex(2048)

export function parseCodexFile(filePath: string, mtimeMs: number): SessionMetrics | null {
  const session = codexCache.parse(filePath, mtimeMs)
  if (session?.sessionId) {
    codexInternalIdIndex.set(session.sessionId.toLowerCase(), filePath)
  }
  return session
}

export function getCodexCacheStats(filePath: string) {
  return codexCache.getEntryStats(filePath)
}

export function clearCodexCache(): void {
  codexCache.clear()
  codexDiscovery.clear()
  codexInternalIdIndex.clear()
}

export function scanCodexSessions(
  homeDir = defaultHomeDir(),
  limit = 8,
  maxAgeMs = 30 * 86_400_000,
  priorityIds: AdapterPriorityInput = []
): SessionMetrics[] {
  const roots = codexSessionRoots(homeDir)
  const cacheKey = rootsCacheKey('codex', roots)
  const { allFiles, recent, dirSig } = codexDiscovery.scan(
    cacheKey,
    roots,
    (p) => p.endsWith('.jsonl'),
    limit,
    maxAgeMs,
    dedupeCodexFiles
  )
  const seenFiles = new Set(recent.map((r) => r.file))
  const query = parseAdapterPriorityQuery(priorityIds)
  if (query.allLower.length) {
    const extra = selectPriorityFiles({
      allFiles,
      seenFiles,
      query,
      discoveryCache: codexDiscovery,
      missScope: cacheKey,
      dirSig,
      internalIdIndex: codexInternalIdIndex
    })
    recent.push(...extra)
  }
  const out: SessionMetrics[] = []
  for (const item of recent) {
    const s = parseCodexFile(item.file, item.mtimeMs)
    if (s) out.push(s)
  }
  return out
}
