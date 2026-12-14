import fs from 'node:fs'
import path from 'node:path'
import type { SessionMetrics } from '../protocol.ts'
import {
  DirectoryDiscoveryCache,
  InternalFileIdIndex,
  LruCache,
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
  statSafe,
  type AdapterPriorityInput,
  type RawStep
} from './common.ts'

const geminiCache = new LruCache<string, { sig: string; session: SessionMetrics | null }>(150)
const geminiDiscovery = new DirectoryDiscoveryCache(16, 10_000)
const geminiInternalIdIndex = new InternalFileIdIndex(2048)

export function clearGeminiCache(): void {
  geminiCache.clear()
  geminiDiscovery.clear()
  geminiInternalIdIndex.clear()
}

export function parseGeminiFile(filePath: string, mtimeMs: number): SessionMetrics | null {
  const st = statSafe(filePath)
  if (!st) return null
  const sig = `${st.size}:${Math.round(st.mtimeMs)}`
  const hit = geminiCache.get(filePath)
  if (hit && hit.sig === sig) {
    return cloneSessionMetrics(
      hit.session,
      hit.session ? Date.now() - hit.session.updatedAt < 8000 : undefined
    )
  }

  let doc: Record<string, unknown>
  try {
    const parsed: unknown = JSON.parse(fs.readFileSync(filePath, 'utf8'))
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null
    doc = parsed as Record<string, unknown>
  } catch {
    return cloneSessionMetrics(hit?.session ?? null)
  }
  const messages = Array.isArray(doc.messages) ? (doc.messages as Record<string, unknown>[]) : []
  if (!messages.length) return null

  const chatsDir = path.dirname(filePath)
  const projDir = path.dirname(chatsDir)
  const rootFile = path.join(projDir, '.project_root')
  let cwd: string | undefined
  if (fs.existsSync(rootFile)) {
    try {
      cwd = fs.readFileSync(rootFile, 'utf8').trim() || undefined
    } catch {
      cwd = undefined
    }
  }

  const sessionId = String(doc.sessionId || path.basename(filePath, '.json'))
  let turnCount = 0
  let title = ''
  let model: string | undefined
  let prevTs = parseIsoMs(doc.startTime)
  const steps: RawStep[] = []

  for (const m of messages) {
    const ts = parseIsoMs(m.timestamp) || prevTs
    const mType = String(m.type || m.role || '')
    if (mType === 'user') {
      turnCount++
      if (!title) {
        const cleaned = extractCleanTitleFromParts(m.content)
        if (cleaned) title = cleaned
      }
      if (ts) prevTs = ts
      continue
    }

    const tokens = m.tokens as Record<string, unknown> | undefined
    if (!tokens) {
      if (ts) prevTs = ts
      continue
    }

    const mModel = normalizeModelName(String(m.model || ''))
    if (mModel) model = mModel
    const rawInput = Math.max(0, Number(tokens.input || 0))
    const cached = Math.max(0, Number(tokens.cached || 0))
    const input = Math.max(0, rawInput - cached)
    const reasoning = Math.max(0, Number(tokens.thoughts || 0))
    const output = Math.max(0, Number(tokens.output || 0)) + reasoning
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
    source: 'gemini',
    sessionId,
    title: resolveSessionTitle(title, cwd, `Gemini ${sessionId.slice(0, 8)}`),
    cwd,
    model,
    updatedAt,
    running: Date.now() - updatedAt < 8000,
    turnCount,
    steps
  })

  geminiCache.set(filePath, { sig, session })
  if (session?.sessionId) {
    geminiInternalIdIndex.set(session.sessionId.toLowerCase(), filePath)
  }
  return cloneSessionMetrics(session)
}

export function scanGeminiSessions(
  homeDir = defaultHomeDir(),
  limit = 8,
  maxAgeMs = 30 * 86_400_000,
  priorityIds: AdapterPriorityInput = []
): SessionMetrics[] {
  const root = path.join(homeDir, '.gemini', 'tmp')
  const cacheKey = rootsCacheKey('gemini', [root])
  const { allFiles, recent, dirSig } = geminiDiscovery.scan(
    cacheKey,
    [root],
    (p) => p.replace(/\\/g, '/').includes('/chats/') && p.endsWith('.json'),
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
