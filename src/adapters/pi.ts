import path from 'node:path'
import type { SessionMetrics } from '../protocol.ts'
import {
  IncrementalJsonlCache,
  buildSessionMetrics,
  cloneSessionMetrics,
  defaultHomeDir,
  listRecentFiles,
  normalizeModelName,
  parseIsoMs,
  resolveEffectiveUpdatedAt,
  walkFiles,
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
  cwd?: string
  title: string
  turnCount: number
  model?: string
  lastEventTs: number
  prevUserTs: number
  steps: RawStep[]
}

function createPiState(filePath: string): PiParseState {
  return {
    sessionId: path.basename(filePath, '.jsonl'),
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

  if (entry.type === 'session' && typeof entry.cwd === 'string' && entry.cwd) {
    state.cwd = entry.cwd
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
    if (!state.title) {
      const txt = firstText(msg.content)
      if (txt) state.title = txt
    }
    if (at) state.prevUserTs = at
    return
  }
  if (role !== 'assistant') return

  const usage = (msg.usage || {}) as Record<string, unknown>
  const mModel = normalizeModelName(String(msg.model || ''))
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
      title: state.title || `pi ${state.sessionId.slice(0, 8)}`,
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

export function parsePiFile(filePath: string, mtimeMs: number): SessionMetrics | null {
  return piCache.parse(filePath, mtimeMs)
}

export function getPiCacheStats(filePath: string) {
  return piCache.getEntryStats(filePath)
}

export function clearPiCache(): void {
  piCache.clear()
}

export function scanPiSessions(
  homeDir = defaultHomeDir(),
  rootOverride?: string,
  limit = 8,
  maxAgeMs = 30 * 86_400_000
): SessionMetrics[] {
  const root = defaultPiSessionsRoot(homeDir, rootOverride)
  const files = walkFiles(root, (p) => p.endsWith('.jsonl'))
  const recent = listRecentFiles(files, limit, maxAgeMs)
  const out: SessionMetrics[] = []
  for (const item of recent) {
    const s = parsePiFile(item.file, item.mtimeMs)
    if (s) out.push(s)
  }
  return out
}
