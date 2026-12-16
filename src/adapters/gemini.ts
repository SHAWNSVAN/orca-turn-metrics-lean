import fs from 'node:fs'
import path from 'node:path'
import type { AgentSource, SessionMetrics } from '../protocol.ts'
import {
  DirectoryDiscoveryCache,
  InternalFileIdIndex,
  LruCache,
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
  statSafe,
  type AdapterPriorityInput,
  type RawStep
} from './common.ts'

const geminiCache = new LruCache<string, { sig: string; session: SessionMetrics | null }>(150)
const geminiDiscovery = new DirectoryDiscoveryCache(16, 10_000)
const geminiInternalIdIndex = new InternalFileIdIndex(2048)

const qwenCache = new LruCache<string, { sig: string; session: SessionMetrics | null }>(150)
const qwenDiscovery = new DirectoryDiscoveryCache(16, 10_000)
const qwenInternalIdIndex = new InternalFileIdIndex(2048)

export function clearGeminiCache(): void {
  geminiCache.clear()
  geminiDiscovery.clear()
  geminiInternalIdIndex.clear()
  qwenCache.clear()
  qwenDiscovery.clear()
  qwenInternalIdIndex.clear()
}

function parseGeminiFamilyFile(
  filePath: string,
  mtimeMs: number,
  source: AgentSource,
  fallbackLabel: string,
  cache: LruCache<string, { sig: string; session: SessionMetrics | null }>,
  idIndex: InternalFileIdIndex
): SessionMetrics | null {
  const st = statSafe(filePath)
  if (!st) return null
  const sig = `${st.size}:${Math.round(st.mtimeMs)}`
  const hit = cache.get(filePath)
  if (hit && hit.sig === sig) {
    return cloneSessionMetrics(
      hit.session,
      hit.session ? Date.now() - hit.session.updatedAt < 8000 : undefined
    )
  }

  let rawText = ''
  try {
    rawText = fs.readFileSync(filePath, 'utf8')
  } catch {
    return cloneSessionMetrics(hit?.session ?? null)
  }

  let messages: Record<string, unknown>[] = []
  let sessionId = path.basename(filePath).replace(/\.(jsonl|json)$/i, '')
  let cwd: string | undefined
  let startTime = 0

  if (filePath.endsWith('.jsonl')) {
    for (const line of rawText.split(/\r?\n/)) {
      const t = line.trim()
      if (!t) continue
      try {
        const parsed = JSON.parse(t)
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) continue
        const rec = parsed as Record<string, unknown>
        if (typeof rec.sessionId === 'string' && rec.sessionId.trim()) sessionId = rec.sessionId.trim()
        if (typeof rec.cwd === 'string' && rec.cwd.trim()) cwd = rec.cwd.trim()
        messages.push(rec)
      } catch {
        continue
      }
    }
  } else {
    let doc: Record<string, unknown>
    try {
      const parsed: unknown = JSON.parse(rawText)
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null
      doc = parsed as Record<string, unknown>
    } catch {
      return cloneSessionMetrics(hit?.session ?? null)
    }
    messages = Array.isArray(doc.messages) ? (doc.messages as Record<string, unknown>[]) : []
    if (typeof doc.sessionId === 'string' && doc.sessionId.trim()) sessionId = doc.sessionId.trim()
    if (typeof doc.cwd === 'string' && doc.cwd.trim()) cwd = doc.cwd.trim()
    startTime = parseIsoMs(doc.startTime)
  }

  if (!messages.length) return null

  if (!cwd) {
    const chatsDir = path.dirname(filePath)
    const projDir = path.dirname(chatsDir)
    const rootFile = path.join(projDir, '.project_root')
    if (fs.existsSync(rootFile)) {
      try {
        cwd = fs.readFileSync(rootFile, 'utf8').trim() || undefined
      } catch {
        cwd = undefined
      }
    }
  }

  let turnCount = 0
  let title = ''
  let model: string | undefined
  let prevTs = startTime
  const steps: RawStep[] = []

  for (const m of messages) {
    const ts = parseIsoMs(m.timestamp) || prevTs
    const mType = String(m.type || m.role || '')
    const msgInner = (m.message && typeof m.message === 'object' ? m.message : null) as Record<
      string,
      unknown
    > | null
    if (mType === 'user') {
      turnCount++
      if (!title) {
        const cleaned = extractCleanTitleFromParts(m.content ?? msgInner?.parts ?? msgInner?.content)
        if (cleaned) title = cleaned
      }
      if (ts) prevTs = ts
      continue
    }

    const tokens = (m.tokens ?? m.usageMetadata ?? msgInner?.usageMetadata) as
      | Record<string, unknown>
      | undefined
    if (!tokens || typeof tokens !== 'object') {
      if (ts) prevTs = ts
      continue
    }

    const mModel = normalizeModelName(String(m.model || msgInner?.model || ''))
    if (mModel) model = mModel
    const rawInput = Math.max(0, Number(tokens.input ?? tokens.promptTokenCount ?? 0))
    const cached = Math.max(0, Number(tokens.cached ?? tokens.cachedContentTokenCount ?? 0))
    const input = Math.max(0, rawInput - cached)
    const reasoning = Math.max(0, Number(tokens.thoughts ?? tokens.thoughtsTokenCount ?? 0))
    const output = Math.max(0, Number(tokens.output ?? tokens.candidatesTokenCount ?? 0)) + reasoning
    if (input + cached + output <= 0) {
      if (ts) prevTs = ts
      continue
    }
    const durMs = prevTs && ts > prevTs && ts - prevTs < 600_000 ? ts - prevTs : undefined

    steps.push({
      turnIndex: Math.max(1, turnCount),
      startedAt: prevTs || ts,
      endedAt: ts,
      model: mModel,
      input,
      cached,
      cacheWrite: 0,
      output,
      reasoning,
      ttftMs: null,
      durMs: durMs ?? null
    })
    if (ts) prevTs = ts
  }

  const updatedAt = resolveEffectiveUpdatedAt(steps, mtimeMs, prevTs)
  const session = buildSessionMetrics({
    source,
    sessionId,
    title: resolveSessionTitle(title, cwd, `${fallbackLabel} ${sessionId.slice(0, 8)}`),
    cwd,
    model,
    updatedAt,
    running: Date.now() - updatedAt < 8000,
    turnCount,
    steps
  })

  cache.set(filePath, { sig, session })
  if (session?.sessionId) {
    idIndex.set(session.sessionId.toLowerCase(), filePath)
  }
  return cloneSessionMetrics(session)
}

export function parseGeminiFile(filePath: string, mtimeMs: number): SessionMetrics | null {
  return parseGeminiFamilyFile(filePath, mtimeMs, 'gemini', 'Gemini', geminiCache, geminiInternalIdIndex)
}

export function parseQwenCodeFile(filePath: string, mtimeMs: number): SessionMetrics | null {
  return parseGeminiFamilyFile(filePath, mtimeMs, 'qwen-code', 'Qwen Code', qwenCache, qwenInternalIdIndex)
}

export function scanGeminiSessions(
  homeDir = defaultHomeDir(),
  limit = 8,
  maxAgeMs = 30 * 86_400_000,
  priorityIds: AdapterPriorityInput = []
): SessionMetrics[] {
  const root = path.join(homeDir, '.gemini', 'tmp')
  if (!fs.existsSync(root)) return []
  const cacheKey = rootsCacheKey('gemini', [root])
  const { allFiles, recent, dirSig } = geminiDiscovery.scan(
    cacheKey,
    [root],
    (p) => p.replace(/\\/g, '/').includes('/chats/') && (p.endsWith('.json') || p.endsWith('.jsonl')),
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
      discoveryCache: geminiDiscovery,
      missScope: cacheKey,
      dirSig,
      internalIdIndex: geminiInternalIdIndex,
      peekHeaderIds: true
    })
    recent.push(...extra)
  }
  const out: SessionMetrics[] = []
  for (const item of recent) {
    const s = parseGeminiFile(item.file, item.mtimeMs)
    if (s) out.push(s)
  }
  return out
}

export function scanQwenCodeSessions(
  homeDir = defaultHomeDir(),
  limit = 8,
  maxAgeMs = 30 * 86_400_000,
  priorityIds: AdapterPriorityInput = []
): SessionMetrics[] {
  const roots = [
    path.join(homeDir, '.qwen', 'tmp'),
    path.join(homeDir, '.qwen', 'projects')
  ].filter((r) => fs.existsSync(r))
  if (!roots.length) return []
  const cacheKey = rootsCacheKey('qwen-code', roots)
  const { allFiles, recent, dirSig } = qwenDiscovery.scan(
    cacheKey,
    roots,
    (p) => p.replace(/\\/g, '/').includes('/chats/') && (p.endsWith('.json') || p.endsWith('.jsonl')),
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
      discoveryCache: qwenDiscovery,
      missScope: cacheKey,
      dirSig,
      internalIdIndex: qwenInternalIdIndex,
      peekHeaderIds: true
    })
    recent.push(...extra)
  }
  const out: SessionMetrics[] = []
  for (const item of recent) {
    const s = parseQwenCodeFile(item.file, item.mtimeMs)
    if (s) out.push(s)
  }
  return out
}
