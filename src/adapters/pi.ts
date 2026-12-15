import path from 'node:path'
import type { SessionMetrics } from '../protocol.ts'
import {
  DirectoryDiscoveryCache,
  FILE_UUID_RE,
  IncrementalJsonlCache,
  InternalFileIdIndex,
  buildSessionMetrics,
  cloneSessionMetrics,
  defaultHomeDir,
  extractCleanTitleFromParts,
  normFsPath,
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

export function defaultPiSessionsRoot(homeDir = defaultHomeDir(), override?: string): string {
  if (override && override.trim()) return override.trim()
  return path.join(homeDir, '.pi', 'agent', 'sessions')
}

function firstText(content: unknown): string {
  if (typeof content === 'string') return content.trim()
  if (!Array.isArray(content)) return ''
  for (const part of content) {
    if (part && typeof part === 'object' && typeof (part as Record<string, unknown>).text === 'string') {
      const t = String((part as Record<string, unknown>).text).trim()
      if (t) return t
    }
  }
  return ''
}

interface PiParseState {
  sessionId: string
  aliases: string[]
  cwd?: string
  title: string
  turnCount: number
  model?: string
  lastEventTs: number
  prevUserTs: number
  steps: RawStep[]
}

function createPiState(filePath: string): PiParseState {
  const stem = path.basename(filePath, '.jsonl')
  const aliases: string[] = []
  const uuidMatch = stem.match(FILE_UUID_RE)
  if (uuidMatch?.[1] && uuidMatch[1].toLowerCase() !== stem.toLowerCase()) {
    aliases.push(uuidMatch[1])
  }
  return {
    sessionId: stem,
    aliases,
    title: '',
    turnCount: 0,
    lastEventTs: 0,
    prevUserTs: 0,
    steps: []
  }
}

function clonePiState(state: PiParseState): PiParseState {
  return {
    ...state,
    aliases: [...state.aliases],
    steps: [...state.steps]
  }
}

function feedPiLine(state: PiParseState, line: string): void {
  const trimmed = line.trim()
  if (!trimmed) return
  let entry: Record<string, unknown>
  try {
    const parsed: unknown = JSON.parse(trimmed)
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return
    entry = parsed as Record<string, unknown>
  } catch {
    return
  }

  if (entry.type === 'session') {
    if (typeof entry.cwd === 'string' && entry.cwd) {
      state.cwd = entry.cwd
    }
    const headerId =
      typeof entry.id === 'string' && entry.id.trim()
        ? entry.id.trim()
        : typeof entry.sessionId === 'string' && entry.sessionId.trim()
          ? entry.sessionId.trim()
          : ''
    if (
      headerId &&
      headerId.toLowerCase() !== state.sessionId.toLowerCase() &&
      !state.aliases.some((a) => a.toLowerCase() === headerId.toLowerCase())
    ) {
      state.aliases.push(headerId)
    }
    return
  }
  if (entry.type !== 'message') return
  const msg = entry.message as Record<string, unknown> | undefined
  if (!msg) return
  const role = String(msg.role || '')
  const at = parseIsoMs(msg.timestamp) || parseIsoMs(entry.timestamp)
  if (at > state.lastEventTs) state.lastEventTs = at

  if (role === 'user' || role === 'synthetic') {
    state.turnCount++
    if (!state.title && role === 'user') {
      const cleaned = extractCleanTitleFromParts(msg.content)
      if (cleaned) state.title = cleaned
    }
    if (at) state.prevUserTs = at
    return
  }
  if (role !== 'assistant') return

  const usage = (msg.usage || {}) as Record<string, unknown>
  const rawModel = String(msg.model || '').trim()
  const rawProvider = String(msg.provider || '').trim()
  const mModel = normalizeModelName(
    rawModel && rawProvider && !rawModel.includes('/') ? `${rawProvider}/${rawModel}` : rawModel
  )
  if (mModel) state.model = mModel
  // pi reports usage.output and usage.reasoning separately (additive-style)
  const reasoning = Math.max(0, Number(usage.reasoning || 0))
  const output = Math.max(0, Number(usage.output || 0)) + reasoning
  const input = Math.max(0, Number(usage.input || 0))
  const cached = Math.max(0, Number(usage.cacheRead || usage.cache_read || 0))
  const cacheWrite = Math.max(0, Number(usage.cacheWrite || usage.cache_write || 0))
  const durMs = typeof msg.durationMs === 'number' && msg.durationMs > 0 ? msg.durationMs : null

  if (input + cached + output > 0) {
    state.steps.push({
      turnIndex: Math.max(1, state.turnCount),
      startedAt: state.prevUserTs || at,
      endedAt: at,
      model: mModel,
      input,
      cached,
      cacheWrite,
      output,
      reasoning,
      ttftMs: null,
      durMs
    })
  }
}

const piCache = new IncrementalJsonlCache<PiParseState, SessionMetrics | null>({
  maxEntries: 150,
  createState: createPiState,
  cloneState: clonePiState,
  feedLine: feedPiLine,
  buildResult: (state, _filePath, mtimeMs) => {
    const updatedAt = resolveEffectiveUpdatedAt(state.steps, mtimeMs, state.lastEventTs)
    return buildSessionMetrics({
      source: 'pi',
      sessionId: state.sessionId,
      sessionIdAliases: state.aliases,
      title: resolveSessionTitle(state.title, state.cwd, `pi ${state.sessionId.slice(0, 8)}`),
      cwd: state.cwd,
      model: state.model,
      updatedAt,
      running: Date.now() - updatedAt < 8000,
      turnCount: state.turnCount,
      steps: state.steps
    })
  },
  refreshHit: (session) =>
    cloneSessionMetrics(session, session ? Date.now() - session.updatedAt < 8000 : undefined)
})

const piDiscovery = new DirectoryDiscoveryCache(16, 10_000)
const piInternalIdIndex = new InternalFileIdIndex(2048)

export function parsePiFile(filePath: string, mtimeMs: number): SessionMetrics | null {
  const session = piCache.parse(filePath, mtimeMs)
  if (session) {
    piInternalIdIndex.set(session.sessionId.toLowerCase(), filePath)
    for (const alias of session.sessionIdAliases || []) {
      piInternalIdIndex.set(alias.toLowerCase(), filePath)
    }
  }
  return session
}

export function getPiCacheStats(filePath: string) {
  return piCache.getEntryStats(filePath)
}

export function clearPiCache(): void {
  piCache.clear()
  piDiscovery.clear()
  piInternalIdIndex.clear()
}

export function scanPiSessions(
  homeDir = defaultHomeDir(),
  rootOverride?: string,
  limit = 8,
  maxAgeMs = 30 * 86_400_000,
  priorityIds: AdapterPriorityInput = []
): SessionMetrics[] {
  const root = defaultPiSessionsRoot(homeDir, rootOverride)
  const cacheKey = rootsCacheKey('pi', [root])
  const { allFiles, recent, dirSig } = piDiscovery.scan(
    cacheKey,
    [root],
    (p) => p.endsWith('.jsonl'),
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
      discoveryCache: piDiscovery,
      missScope: cacheKey,
      dirSig,
      internalIdIndex: piInternalIdIndex,
      peekHeaderIds: true
    })
    recent.push(...extra)
  }
  const out: SessionMetrics[] = []
  for (const item of recent) {
    const s = parsePiFile(item.file, item.mtimeMs)
    if (s) out.push(s)
  }
  return out
}
