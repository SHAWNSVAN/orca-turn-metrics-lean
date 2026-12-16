import fs from 'node:fs'
import path from 'node:path'
import type { MagpieAttribution, SessionMetrics } from './protocol.ts'

/**
 * magpie gateway routing-log attribution (enhancement, not an adapter).
 *
 * pi/codex session logs only carry the routing alias (group/executor);
 * the real backend lives in magpie's per-request routing log:
 *   ~/.config/magpie/routing/YYYY-MM-DD.jsonl
 * Each record: time, session (= PI_SESSION_ID), model (alias), provider,
 * served (real model), tries[], affinity{kept,why,...}. We match the
 * current session's latest record to show the served model and flag
 * backend switches / fallback retries so a cache miss is attributed to
 * the backend switch, not misread as cache expiry.
 *
 * Read-only and silent: no log -> no enhancement, no errors, no logging.
 */

interface RoutingRecord {
  time?: unknown
  session?: unknown
  model?: unknown
  provider?: unknown
  served?: unknown
  tries?: unknown
  affinity?: unknown
}

interface ParsedRecord {
  at: number
  session: string
  model?: string
  provider?: string
  served?: string
  tries: number
  affinityKept?: boolean
  affinityWhy?: string
}

const TAIL_BYTES = 2 * 1024 * 1024

interface FileCache {
  size: number
  mtimeMs: number
  offset: number
  /** session id (lowercase) -> last two records, oldest first */
  bySession: Map<string, ParsedRecord[]>
}

const fileCaches = new Map<string, FileCache>()

function str(v: unknown): string | undefined {
  return typeof v === 'string' && v.trim() ? v.trim() : undefined
}

function parseLine(line: string): ParsedRecord | null {
  let raw: RoutingRecord
  try {
    raw = JSON.parse(line) as RoutingRecord
  } catch {
    return null
  }
  const session = str(raw.session)
  if (!session) return null
  const affinity =
    raw.affinity && typeof raw.affinity === 'object'
      ? (raw.affinity as Record<string, unknown>)
      : null
  const at = typeof raw.time === 'number' ? raw.time : Date.parse(String(raw.time ?? ''))
  return {
    at: Number.isFinite(at) ? at : 0,
    session,
    model: str(raw.model),
    provider: str(raw.provider),
    served: str(raw.served),
    tries: Array.isArray(raw.tries) ? raw.tries.length : 0,
    affinityKept: typeof affinity?.kept === 'boolean' ? affinity.kept : undefined,
    affinityWhy: str(affinity?.why)
  }
}

function ingest(cache: FileCache, text: string): void {
  for (const line of text.split('\n')) {
    if (!line.trim()) continue
    const rec = parseLine(line)
    if (!rec) continue
    const key = rec.session.toLowerCase()
    const list = cache.bySession.get(key) || []
    list.push(rec)
    cache.bySession.set(key, list.slice(-2))
  }
}

// UNC routing dirs (WSL home over \\wsl.localhost) must not be stat'ed on
// every 1-3s poll — that defeats the extra-root 15s scan throttle and can
// keep the distro awake. Cache the stat result (including "no such file")
// for 15s; attribution then lags at most one extra-root scan cycle, the
// same freshness as the sessions it annotates. Local dirs stat every time.
const UNC_STAT_TTL_MS = 15_000
const uncStatCache = new Map<string, { at: number; cache: FileCache | null }>()

function isUncDir(dir: string): boolean {
  return dir.startsWith('\\\\') || dir.startsWith('//')
}

function readRoutingFile(
  filePath: string,
  unc = false,
  nowMs = Date.now()
): FileCache | null {
  if (unc) {
    const hit = uncStatCache.get(filePath)
    if (hit && nowMs - hit.at < UNC_STAT_TTL_MS) return hit.cache
  }
  const cache = readRoutingFileUncached(filePath)
  if (unc) uncStatCache.set(filePath, { at: nowMs, cache })
  return cache
}

/** Incremental read: parse only appended bytes; first read takes the tail. */
function readRoutingFileUncached(filePath: string): FileCache | null {
  let stat: fs.Stats
  try {
    stat = fs.statSync(filePath)
  } catch {
    return null
  }
  if (!stat.isFile() || stat.size === 0) return null
  const cached = fileCaches.get(filePath)
  if (cached && cached.size === stat.size && cached.mtimeMs === stat.mtimeMs) return cached
  const cache: FileCache =
    cached && stat.size >= cached.offset
      ? cached
      : { size: 0, mtimeMs: 0, offset: Math.max(0, stat.size - TAIL_BYTES), bySession: new Map() }
  try {
    const fd = fs.openSync(filePath, 'r')
    try {
      const len = stat.size - cache.offset
      if (len > 0) {
        const buf = Buffer.alloc(len)
        fs.readSync(fd, buf, 0, len, cache.offset)
        let text = buf.toString('utf8')
        // Tail start may land mid-line; drop the partial first line.
        if (cache.offset > 0 && cached == null) {
          const nl = text.indexOf('\n')
          text = nl >= 0 ? text.slice(nl + 1) : ''
        }
        // Keep a trailing partial line for the next read.
        const lastNl = text.lastIndexOf('\n')
        if (lastNl >= 0 && lastNl < text.length - 1) {
          cache.offset += Buffer.byteLength(text.slice(0, lastNl + 1))
          text = text.slice(0, lastNl + 1)
        } else {
          cache.offset = stat.size
        }
        ingest(cache, text)
      }
    } finally {
      fs.closeSync(fd)
    }
  } catch {
    return cached ?? null
  }
  cache.size = stat.size
  cache.mtimeMs = stat.mtimeMs
  fileCaches.set(filePath, cache)
  return cache
}

function dateName(d: Date): string {
  const p = (n: number) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}.jsonl`
}

/** Routing dirs to scan: explicit override, else home + extra roots. */
export function magpieRoutingDirs(
  homeDir: string,
  extraRoots: string[],
  overrideDir?: string
): string[] {
  if (overrideDir && overrideDir.trim()) return [overrideDir.trim()]
  const dirs = [path.join(homeDir, '.config', 'magpie', 'routing')]
  for (const root of extraRoots) {
    dirs.push(path.join(root, '.config', 'magpie', 'routing'))
  }
  return [...new Set(dirs)]
}

/**
 * Load today+yesterday routing files once per refresh. Previously every
 * session lookup re-stat'ed every file: 24 sessions x 2 dirs x 2 days =
 * 96 statSync per poll, half of them over UNC in the WSL setup.
 */
function loadRoutingCaches(dirs: string[], nowMs: number): FileCache[] {
  const out: FileCache[] = []
  const seen = new Set<string>()
  for (const dir of dirs) {
    const unc = isUncDir(dir)
    for (const dayMs of [nowMs, nowMs - 86_400_000]) {
      // Manual concat preserves the UNC prefix (path.join normalises it
      // away on POSIX and is unnecessary here); Windows accepts the mix.
      const file = `${dir.replace(/[\\/]+$/, '')}/${dateName(new Date(dayMs))}`
      if (seen.has(file)) continue
      seen.add(file)
      const cache = readRoutingFile(file, unc, nowMs)
      if (cache) out.push(cache)
    }
  }
  return out
}

export function lookupMagpieAttribution(
  sessionIds: string[],
  dirs: string[],
  nowMs = Date.now()
): MagpieAttribution | null {
  if (!dirs.length) return null
  return lookupInCaches(sessionIds, loadRoutingCaches(dirs, nowMs))
}

function lookupInCaches(
  sessionIds: string[],
  caches: FileCache[]
): MagpieAttribution | null {
  const wanted = sessionIds.map((s) => s.toLowerCase()).filter(Boolean)
  if (!wanted.length || !caches.length) return null
  let best: { rec: ParsedRecord; prev?: ParsedRecord } | null = null
  for (const cache of caches) {
    for (const id of wanted) {
      const list = cache.bySession.get(id)
      if (!list?.length) continue
      const rec = list[list.length - 1]
      if (!best || rec.at > best.rec.at) {
        best = { rec, prev: list.length > 1 ? list[list.length - 2] : undefined }
      }
    }
  }
  if (!best) return null
  const { rec, prev } = best
  const backendChanged = Boolean(
    prev && (prev.served !== rec.served || prev.provider !== rec.provider) &&
      (rec.served || rec.provider)
  )
  const notes: string[] = []
  if (backendChanged) notes.push('上轮换后端，miss 归因于切后端')
  else if (rec.tries > 1) notes.push('上轮兜底重试，miss 归因于重试')
  if (rec.affinityKept === false) {
    notes.push(`亲和未保持${rec.affinityWhy ? `（${rec.affinityWhy}）` : ''}`)
  }
  return {
    ...(rec.model ? { aliasModel: rec.model } : {}),
    ...(rec.provider ? { provider: rec.provider } : {}),
    ...(rec.served ? { served: rec.served } : {}),
    tries: rec.tries,
    backendChanged,
    ...(rec.affinityKept !== undefined ? { affinityKept: rec.affinityKept } : {}),
    ...(rec.affinityWhy ? { affinityWhy: rec.affinityWhy } : {}),
    ...(notes.length ? { note: notes.join('；') } : {}),
    at: rec.at
  }
}

/** Attach magpie attribution to sessions in place (matched by session id/aliases). */
export function enrichSessionsWithMagpie(
  sessions: SessionMetrics[],
  dirs: string[],
  nowMs = Date.now()
): SessionMetrics[] {
  if (!dirs.length) return sessions
  const caches = loadRoutingCaches(dirs, nowMs)
  if (!caches.length) return sessions
  for (const s of sessions) {
    try {
      const attr = lookupInCaches([s.sessionId, ...(s.sessionIdAliases || [])], caches)
      if (attr) s.magpie = attr
    } catch {
      /* silent: attribution is best-effort */
    }
  }
  return sessions
}
