import fs from 'node:fs'
import path from 'node:path'
import type { AgentSource, SessionMetrics } from '../protocol.ts'
import {
  DirectoryDiscoveryCache,
  FILE_UUID_RE,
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
  if (entry.type === 'model_change') {
    const rawM = String(entry.modelId || entry.model || '').trim()
    const rawP = String(entry.provider || '').trim()
    const normM = normalizeModelName(rawM, rawP)
    if (normM) state.model = normM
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
  const mModel = normalizeModelName(rawModel, rawProvider)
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

function createPiFamilyCache(source: AgentSource, fallbackLabel: string) {
  return new IncrementalJsonlCache<PiParseState, SessionMetrics | null>({
    maxEntries: 150,
    createState: createPiState,
    cloneState: clonePiState,
    feedLine: feedPiLine,
    buildResult: (state, _filePath, mtimeMs) => {
      const updatedAt = resolveEffectiveUpdatedAt(state.steps, mtimeMs, state.lastEventTs)
      return buildSessionMetrics({
        source,
        sessionId: state.sessionId,
        sessionIdAliases: state.aliases,
        title: resolveSessionTitle(state.title, state.cwd, `${fallbackLabel} ${state.sessionId.slice(0, 8)}`),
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
}

const piCache = createPiFamilyCache('pi', 'pi')

const piDiscovery = new DirectoryDiscoveryCache(16, 10_000)

const piInternalIdIndex = new InternalFileIdIndex(2048)

function parsePiFamilyFile(
  cache: IncrementalJsonlCache<PiParseState, SessionMetrics | null>,
  idIndex: InternalFileIdIndex,
  filePath: string,
  mtimeMs: number
): SessionMetrics | null {
  const session = cache.parse(filePath, mtimeMs)
  if (session) {
    idIndex.set(session.sessionId.toLowerCase(), filePath)
    for (const alias of session.sessionIdAliases || []) {
      idIndex.set(alias.toLowerCase(), filePath)
    }
  }
  return session
}

export function parsePiFile(filePath: string, mtimeMs: number): SessionMetrics | null {
  return parsePiFamilyFile(piCache, piInternalIdIndex, filePath, mtimeMs)
}




export function getPiCacheStats(filePath: string) {
  return piCache.getEntryStats(filePath)
}

export function clearPiCache(): void {
  piCache.clear()
  piDiscovery.clear()
  piInternalIdIndex.clear()
}

function scanPiFamilyRoots(params: {
  prefix: string
  roots: string[]
  pred: (p: string) => boolean
  limit: number
  maxAgeMs: number
  priorityIds: AdapterPriorityInput
  discovery: DirectoryDiscoveryCache
  idIndex: InternalFileIdIndex
  parseFile: (f: string, mtimeMs: number) => SessionMetrics | null
}): SessionMetrics[] {
  const existing = params.roots.filter((r) => fs.existsSync(r))
  if (!existing.length) return []
  const cacheKey = rootsCacheKey(params.prefix, existing)
  const { allFiles, recent, dirSig } = params.discovery.scan(
    cacheKey,
    existing,
    params.pred,
    params.limit,
    params.maxAgeMs
  )
  const seenFiles = new Set(recent.map((r) => r.file))
  const query = parseAdapterPriorityQuery(params.priorityIds)
  if (query.allLower.length) {
    const extra = selectPriorityFiles({
      allFiles,
      seenFiles,
      query,
      discoveryCache: params.discovery,
      missScope: cacheKey,
      dirSig,
      internalIdIndex: params.idIndex,
      peekHeaderIds: true
    })
    recent.push(...extra)
  }
  const out: SessionMetrics[] = []
  for (const item of recent) {
    const s = params.parseFile(item.file, item.mtimeMs)
    if (s) out.push(s)
  }
  return out
}

export function scanPiSessions(
  homeDir = defaultHomeDir(),
  rootOverride?: string,
  limit = 8,
  maxAgeMs = 30 * 86_400_000,
  priorityIds: AdapterPriorityInput = []
): SessionMetrics[] {
  const root = defaultPiSessionsRoot(homeDir, rootOverride)
  return scanPiFamilyRoots({
    prefix: 'pi',
    roots: [root],
    pred: (p) => p.endsWith('.jsonl'),
    limit,
    maxAgeMs,
    priorityIds,
    discovery: piDiscovery,
    idIndex: piInternalIdIndex,
    parseFile: parsePiFile
  })
}



