import fs from 'node:fs'
import { createRequire } from 'node:module'
import path from 'node:path'
import type { SessionMetrics } from '../protocol.ts'
import {
  DirectoryDiscoveryCache,
  LruCache,
  buildSessionMetrics,
  cloneSessionMetrics,
  defaultHomeDir,
  extractCleanSessionTitle,
  normFsPath,
  normalizeModelName,
  orcaAppDataRoots,
  parseAdapterPriorityQuery,
  parseIsoMs,
  resolveEffectiveUpdatedAt,
  resolveSessionTitle,
  rootsCacheKey,
  selectPriorityFiles,
  statBigIntSafe,
  statSafe,
  type AdapterPriorityInput,
  type RawStep
} from './common.ts'

export type StepTiming = { startMs?: number; firstMs?: number; endMs?: number; ttftMs?: number; genMs?: number; durMs?: number }
export type AgyDbInfo = { cwd?: string; timings: Map<number, StepTiming> }

function readVarint(buf: Uint8Array, pos: number): [number, number] {
  let res = 0n
  let shift = 0n
  while (pos < buf.length) {
    const b = buf[pos++]
    res |= BigInt(b & 0x7f) << shift
    if ((b & 0x80) === 0) return [Number(res), pos]
    shift += 7n
  }
  return [Number(res), pos]
}

function asTimestampMs(buf: Uint8Array): number | undefined {
  let pos = 0
  let sec = 0
  let nanos = 0
  while (pos < buf.length) {
    const [tag, p1] = readVarint(buf, pos)
    pos = p1
    const fn = tag >>> 3
    const wt = tag & 7
    if (wt === 0) {
      const [v, p2] = readVarint(buf, pos)
      pos = p2
      if (fn === 1) sec = v
      else if (fn === 2) nanos = v
    } else break
  }
  return sec > 1e9 && sec < 3e9 ? Math.round(sec * 1000 + nanos / 1e6) : undefined
}

function parseStepMetadata(buf: Uint8Array): StepTiming {
  let pos = 0
  const tsMap = new Map<number, number>()
  while (pos < buf.length) {
    const [tag, p1] = readVarint(buf, pos)
    pos = p1
    const fn = tag >>> 3
    const wt = tag & 7
    if (wt === 0) [, pos] = readVarint(buf, pos)
    else if (wt === 2) {
      const [len, p2] = readVarint(buf, pos)
      pos = p2
      const sub = buf.subarray(pos, pos + len)
      pos += len
      if (fn === 1 || fn === 6 || fn === 7 || fn === 8) {
        const ms = asTimestampMs(sub)
        if (ms) tsMap.set(fn, ms)
      }
    } else if (wt === 1) pos += 8
    else if (wt === 5) pos += 4
    else break
  }
  const startMs = tsMap.get(1)
  const firstMs = tsMap.get(6)
  const endMs = tsMap.get(7) || tsMap.get(8)
  const ttftMs = startMs && firstMs && firstMs >= startMs ? firstMs - startMs : undefined
  const durMs = startMs && endMs && endMs >= startMs ? endMs - startMs : undefined
  const genMs = firstMs && endMs && endMs > firstMs ? endMs - firstMs : undefined
  return { startMs, firstMs, endMs, ttftMs, genMs, durMs }
}

const dbMemo = new LruCache<string, { sig: string; info: AgyDbInfo }>(200)
const req = createRequire(import.meta.url)

function isOrcaScratchPath(p: string): boolean {
  const low = p.replace(/\\/g, '/').toLowerCase()
  return low.includes('/orca/chat-scratch/') || low.includes('/orca/acp-tool-free/')
}

function readAntigravityDb(transcriptPath: string, convId: string): AgyDbInfo {
  const timings = new Map<number, StepTiming>()
  const dbPath = path.resolve(path.dirname(transcriptPath), '../../../../conversations', `${convId}.db`)
  if (!fs.existsSync(dbPath)) return { timings }
  try {
    const dbStat = fs.statSync(dbPath)
    const walPath = `${dbPath}-wal`
    const walStat = statSafe(walPath)
    const sig = `${dbStat.size}:${Math.round(dbStat.mtimeMs)}:${walStat?.size || 0}:${Math.round(walStat?.mtimeMs || 0)}`
    const hit = dbMemo.get(dbPath)
    if (hit && hit.sig === sig) return hit.info

    const { DatabaseSync } = req('node:sqlite') as { DatabaseSync: new (p: string, o: object) => any }
    const db = new DatabaseSync(dbPath, { open: true, readOnly: true })
    let cwd: string | undefined
    try {
      const meta = db.prepare("SELECT data FROM trajectory_metadata_blob WHERE id='main'").get() as
        | { data?: Uint8Array }
        | undefined
      if (meta?.data) {
        const str = Buffer.from(meta.data).toString('utf8')
        const matches = [...str.matchAll(/file:\/\/(\/(?:[A-Za-z]:)?[^\x00-\x1f"<>|]+)/g)]
        let fallbackCwd: string | undefined
        for (const m of matches) {
          if (!m[1]) continue
          let decoded = m[1].replace(/^\/([A-Za-z]:)/, '$1').trim()
          // Trim trailing protobuf delimiters if two file:// URIs appeared back-to-back
          const colonFileIdx = decoded.indexOf(':Xfile://')
          if (colonFileIdx > 0) decoded = decoded.slice(0, colonFileIdx)
          try {
            if (/%[0-9a-f]{2}/i.test(decoded)) decoded = decodeURIComponent(decoded)
          } catch {
            /* ignore */
          }
          if (!decoded) continue
          if (!fallbackCwd) fallbackCwd = decoded
          if (!isOrcaScratchPath(decoded)) {
            cwd = decoded
            break
          }
        }
        if (!cwd && fallbackCwd) cwd = fallbackCwd
      }
      const rows = db.prepare('SELECT idx, metadata FROM steps').all() as {
        idx: number
        metadata?: Uint8Array
      }[]
      for (const r of rows) {
        if (r.metadata) timings.set(Number(r.idx), parseStepMetadata(r.metadata))
      }
    } finally {
      db.close()
    }
    const info: AgyDbInfo = { cwd, timings }
    dbMemo.set(dbPath, { sig, info })
    return info
  } catch {
    return { timings }
  }
}

function extractWorkspaceFromText(text: string): string | undefined {
  const mCmd = text.match(/Command Working Directory:\s*([^\r\n"<]+)/)
  if (mCmd?.[1]?.trim() && !isOrcaScratchPath(mCmd[1].trim())) return mCmd[1].trim()

  const wsBlock = text.match(/Active Workspaces:\s*\n((?:\s*-\s*[^\r\n"<]+\n?)+)/)
  if (wsBlock?.[1]) {
    const entries = wsBlock[1]
      .split('\n')
      .map((l) => l.replace(/^\s*-\s*/, '').trim())
      .filter(Boolean)
    const primary = entries.find((e) => !isOrcaScratchPath(e))
    if (primary) return primary
    if (entries[0]) return entries[0]
  }
  return mCmd?.[1]?.trim()
}

const INTERNAL_ORCA_HELPER_PROMPT_RES = [
  /^Generate a short git branch name that summarizes the coding task described below\.\r?\nOutput ONLY the branch name on a single line, nothing else\.(?:\r?\n|$)/i,
  /^Name this chat from the user's first request\.(?:\r?\n|$)/i,
  /^Clean up text someone dictated by voice\.(?:\r?\n|$)/i
]

function isInternalOrcaHelperPrompt(raw: string): boolean {
  const cleaned = raw.replace(/^\uFEFF/, '').trim()
  if (!cleaned) return false
  return INTERNAL_ORCA_HELPER_PROMPT_RES.some((re) => re.test(cleaned))
}

function extractRawUserRequestText(row: Record<string, unknown>, rawLine: string): string {
  for (const field of ['content', 'text', 'message', 'prompt', 'user_input']) {
    const val = row[field]
    if (typeof val === 'string' && val.trim()) {
      const m = val.match(/<USER_REQUEST\b[^>]*>\s*([\s\S]*?)(?:<\/USER_REQUEST>|$)/i)
      return (m?.[1] ?? val).trim()
    }
  }
  const unescaped = rawLine.replace(/\\r/g, '').replace(/\\n/g, '\n').replace(/\\"/g, '"')
  const m = unescaped.match(/<USER_REQUEST\b[^>]*>\s*([\s\S]*?)(?:<\/USER_REQUEST>|$)/i)
  return m?.[1]?.trim() || ''
}

function extractRequestTitle(row: Record<string, unknown>, rawLine: string): string | null {
  for (const field of ['content', 'text', 'message', 'prompt', 'user_input']) {
    const val = row[field]
    if (typeof val === 'string' && val.trim()) {
      const cleaned = extractCleanSessionTitle(val)
      if (cleaned) return cleaned
    }
  }
  const unescaped = rawLine.replace(/\\r/g, '').replace(/\\n/g, '\n').replace(/\\"/g, '"')
  const m = unescaped.match(/<USER_REQUEST\b[^>]*>\s*([\s\S]*?)(?:<\/USER_REQUEST>|$)/i)
  if (m?.[1]) {
    return extractCleanSessionTitle(m[1])
  }
  return null
}

function discoverBrainDirs(homeDir: string): string[] {
  const dirs: string[] = []
  const cliBrain = path.join(homeDir, '.gemini', 'antigravity-cli', 'brain')
  if (fs.existsSync(cliBrain)) dirs.push(cliBrain)

  for (const appRoot of orcaAppDataRoots(homeDir)) {
    const agySessions = path.join(appRoot, 'agy-sessions')
    if (!fs.existsSync(agySessions)) continue
    try {
      for (const ent of fs.readdirSync(agySessions, { withFileTypes: true })) {
        if (!ent.isDirectory()) continue
        const b = path.join(agySessions, ent.name, 'brain')
        if (fs.existsSync(b)) dirs.push(b)
      }
    } catch {
      /* ignore */
    }
  }
  return dirs
}

const sessionCache = new LruCache<
  string,
  { sig: string; liveStepStartMs: number; session: SessionMetrics | null }
>(150)
const agyDiscovery = new DirectoryDiscoveryCache(16, 10_000)

export function clearAntigravityCache(): void {
  sessionCache.clear()
  dbMemo.clear()
  agyDiscovery.clear()
}

function isAntigravitySessionRunning(
  updatedAt: number,
  liveStepStartMs: number,
  nowMs = Date.now()
): boolean {
  if (liveStepStartMs > 0 && nowMs - liveStepStartMs < 120_000) return true
  return updatedAt > 0 && nowMs - updatedAt < 8000
}

export function parseAntigravityFile(filePath: string, mtimeMs: number): SessionMetrics | null {
  const normPath = filePath.replace(/\\/g, '/')
  const convMatch = normPath.match(/\/brain\/([^/]+)\/\.system_generated\//)
  const convId = convMatch?.[1] || path.basename(path.dirname(filePath))
  const dbPath = path.resolve(path.dirname(filePath), '../../../../conversations', `${convId}.db`)
  const dbSt = statSafe(dbPath)
  const walSt = statSafe(`${dbPath}-wal`)
  const st = statSafe(filePath)
  if (!st) return null

  const sig = `${st.size}:${Math.round(st.mtimeMs)}:${dbSt?.size || 0}:${Math.round(dbSt?.mtimeMs || 0)}:${walSt?.size || 0}:${Math.round(walSt?.mtimeMs || 0)}`
  const cached = sessionCache.get(filePath)
  if (cached && cached.sig === sig) {
    return cloneSessionMetrics(
      cached.session,
      cached.session
        ? isAntigravitySessionRunning(cached.session.updatedAt, cached.liveStepStartMs)
        : undefined
    )
  }

  const dbInfo = readAntigravityDb(filePath, convId)
  let cwd = dbInfo.cwd
  let title = ''
  let firstRawUserRequest = ''
  let turnCount = 0
  let model: string | undefined
  let prevStepTs = 0
  let lastEventTs = 0
  const steps: RawStep[] = []

  let latestCompletedEndMs = 0
  let latestCompletedIdx = -1
  let liveStepStartMs = 0
  let liveStepIdx = -1
  for (const [idx, timing] of dbInfo.timings.entries()) {
    const dbTs = Math.max(timing.endMs || 0, timing.firstMs || 0, timing.startMs || 0)
    if (dbTs > lastEventTs) lastEventTs = dbTs
    if (timing.endMs) {
      if (timing.endMs > latestCompletedEndMs) latestCompletedEndMs = timing.endMs
      if (idx > latestCompletedIdx) latestCompletedIdx = idx
    }
    if (timing.startMs && !timing.endMs) {
      if (
        timing.startMs > liveStepStartMs ||
        (timing.startMs === liveStepStartMs && idx > liveStepIdx)
      ) {
        liveStepStartMs = timing.startMs
        liveStepIdx = idx
      }
    }
  }
  if (
    liveStepStartMs > 0 &&
    (latestCompletedEndMs >= liveStepStartMs || latestCompletedIdx > liveStepIdx)
  ) {
    liveStepStartMs = 0
  }

  let raw = ''
  try {
    raw = fs.readFileSync(filePath, 'utf8')
  } catch {
    return cloneSessionMetrics(cached?.session ?? null)
  }

  for (const line of raw.split('\n')) {
    const trimmed = line.trim()
    if (!trimmed) continue
    if (!cwd && trimmed.includes('Workspaces')) {
      const ws = extractWorkspaceFromText(trimmed.replace(/\\n/g, '\n'))
      if (ws) cwd = ws
    }
    let row: Record<string, unknown>
    try {
      const parsed: unknown = JSON.parse(trimmed)
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) continue
      row = parsed as Record<string, unknown>
    } catch {
      continue
    }

    const stepIdx = Number(row.step_index ?? -1)
    const createdMs = parseIsoMs(row.created_at)
    const dbt = stepIdx >= 0 ? dbInfo.timings.get(stepIdx) : undefined
    const rowEventTs = Math.max(dbt?.endMs || 0, dbt?.firstMs || 0, dbt?.startMs || 0, createdMs || 0)
    if (rowEventTs > lastEventTs) lastEventTs = rowEventTs
    const ts = dbt?.startMs || createdMs || prevStepTs

    if (row.type === 'USER_INPUT') {
      turnCount++
      if (!firstRawUserRequest) {
        firstRawUserRequest = extractRawUserRequestText(row, trimmed)
      }
      if (!title) {
        const t = extractRequestTitle(row, trimmed)
        if (t) title = t
      }
      if (ts) prevStepTs = ts
      continue
    }

    const hasUsage = Boolean(row.model && (row.input_tokens || row.output_tokens || row.cache_read_tokens))
    if (!hasUsage) {
      if (ts) prevStepTs = ts
      continue
    }

    const rowModel = normalizeModelName(String(row.model || ''))
    if (rowModel) model = rowModel
    const turnIdx = Math.max(1, turnCount)
    const hasExplicitStartWithoutEnd = Boolean(dbt?.startMs && !dbt?.endMs && !dbt?.durMs)
    const fallbackDur =
      !dbt?.durMs &&
      !hasExplicitStartWithoutEnd &&
      prevStepTs &&
      ts > prevStepTs &&
      ts - prevStepTs < 300_000
        ? ts - prevStepTs
        : undefined
    const durMs = dbt?.durMs ?? fallbackDur
    const stepStartTs = dbt?.startMs || (fallbackDur != null ? prevStepTs : ts)
    const endTs = dbt?.endMs || (dbt?.durMs && ts ? ts + dbt.durMs : ts)
    if (endTs > lastEventTs) lastEventTs = endTs
    if (liveStepStartMs > 0 && stepIdx > liveStepIdx && endTs > liveStepStartMs) {
      liveStepStartMs = 0
    }

    steps.push({
      turnIndex: turnIdx,
      startedAt: stepStartTs,
      endedAt: endTs,
      model: rowModel,
      input: Math.max(0, Number(row.input_tokens || 0)),
      cached: Math.max(0, Number(row.cache_read_tokens || 0)),
      cacheWrite: 0,
      output: Math.max(0, Number(row.output_tokens || 0)),
      reasoning: 0,
      ttftMs: dbt?.ttftMs ?? null,
      durMs: durMs ?? null,
      genMs: dbt?.genMs ?? null
    })
    if (endTs) prevStepTs = endTs
  }

  // Exclude Orca's single-turn internal background utility prompts (auto branch naming,
  // auto chat titling, voice cleanup) so they never pollute Live Session or Recent Sessions.
  if (turnCount <= 1 && firstRawUserRequest && isInternalOrcaHelperPrompt(firstRawUserRequest)) {
    sessionCache.set(filePath, { sig, liveStepStartMs: 0, session: null })
    return null
  }

  const transcriptMtimeMs = Math.max(mtimeMs, st.mtimeMs)
  const effectiveUpdatedAt = resolveEffectiveUpdatedAt(steps, transcriptMtimeMs, lastEventTs)
  const session = buildSessionMetrics({
    source: 'antigravity',
    sessionId: convId,
    title: resolveSessionTitle(title, cwd, `Antigravity ${convId.slice(0, 8)}`),
    cwd,
    model,
    updatedAt: effectiveUpdatedAt,
    running: isAntigravitySessionRunning(effectiveUpdatedAt, liveStepStartMs),
    turnCount,
    steps
  })

  sessionCache.set(filePath, { sig, liveStepStartMs, session })
  return cloneSessionMetrics(session)
}

function extractAgyConvId(filePath: string): string[] {
  const normFile = filePath.replace(/\\/g, '/')
  const m = normFile.match(/\/brain\/([^/]+)\/\.system_generated\//i)
  const convId = (m?.[1] || path.basename(path.dirname(filePath))).toLowerCase()
  return convId ? [convId] : []
}

export function scanAntigravitySessions(
  homeDir = defaultHomeDir(),
  limit = 24,
  priorityIds: AdapterPriorityInput = [],
  maxAgeMs = 30 * 86_400_000
): SessionMetrics[] {
  const brainDirs = discoverBrainDirs(homeDir)
  if (!brainDirs.length) return []
  const cacheKey = rootsCacheKey('agy', brainDirs)
  const { allFiles, recent, dirSig } = agyDiscovery.scan(
    cacheKey,
    brainDirs,
    (p) => {
      const base = path.basename(p)
      return (
        (base === 'transcript_full.jsonl' || base === 'transcript.jsonl') &&
        p.replace(/\\/g, '/').includes('/.system_generated/logs/')
      )
    },
    limit,
    maxAgeMs,
    (files) => {
      // Prefer transcript_full.jsonl over transcript.jsonl within the same conversation dir
      const byConv = new Map<string, string>()
      for (const f of files) {
        const key = path.dirname(f).toLowerCase()
        const prev = byConv.get(key)
        if (!prev || (path.basename(f) === 'transcript_full.jsonl' && path.basename(prev) !== 'transcript_full.jsonl')) {
          byConv.set(key, f)
        }
      }
      return [...byConv.values()]
    }
  )

  const seenFiles = new Set(recent.map((r) => r.file))
  const query = parseAdapterPriorityQuery(priorityIds)
  if (query.allLower.length) {
    const extra = selectPriorityFiles({
      allFiles,
      seenFiles,
      query,
      discoveryCache: agyDiscovery,
      missScope: cacheKey,
      dirSig,
      fileIdExtractor: extractAgyConvId
    })
    recent.push(...extra)
  }
  const out: SessionMetrics[] = []
  for (const item of recent) {
    const s = parseAntigravityFile(item.file, item.mtimeMs)
    if (s) out.push(s)
  }
  return out
}
