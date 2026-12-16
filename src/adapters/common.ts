import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import zlib from 'node:zlib'
import { annotateCacheExpiryTurns } from '../cache-health.ts'
import {
  ALL_SOURCES,
  calcCachePct,
  normalizeModelName,
  toLocalDateKey,
  type AgentSource,
  type ContextSnapshot,
  type SessionMetrics,
  type TurnMetric,
  type UnattributedModelUsage,
  type UnattributedUsage,
  type UsageBucket
} from '../protocol.ts'

export { normalizeModelName }

export interface RawStep {
  turnIndex: number
  startedAt: number
  endedAt: number
  model?: string
  input: number
  cached: number
  cacheWrite: number
  output: number
  reasoning: number
  ttftMs?: number | null
  durMs?: number | null
  genMs?: number | null
  live?: boolean
  /** Optional explicit turn count represented by a collapsed single-day aggregate step. */
  representedTurns?: number
}

export function defaultHomeDir(): string {
  return os.homedir()
}

export function orcaAppDataRoots(homeDir = defaultHomeDir()): string[] {
  const roots: string[] = []
  const isDefaultHome = normFsPath(homeDir) === normFsPath(defaultHomeDir())
  if (process.platform === 'win32') {
    const appData = isDefaultHome
      ? process.env.APPDATA || path.join(homeDir, 'AppData', 'Roaming')
      : path.join(homeDir, 'AppData', 'Roaming')
    roots.push(path.join(appData, 'orca'))
  } else if (process.platform === 'darwin') {
    roots.push(path.join(homeDir, 'Library', 'Application Support', 'orca'))
  } else {
    const xdg = isDefaultHome
      ? process.env.XDG_CONFIG_HOME || path.join(homeDir, '.config')
      : path.join(homeDir, '.config')
    roots.push(path.join(xdg, 'orca'))
  }
  return [...new Set(roots)]
}

export function statBigIntSafe(p: string): fs.BigIntStats | null {
  try {
    return fs.statSync(p, { bigint: true })
  } catch {
    return null
  }
}

export function cloneSessionMetrics(
  session: SessionMetrics | null,
  running?: boolean
): SessionMetrics | null {
  if (!session) return null
  const copy = structuredClone(session)
  if (running !== undefined) copy.running = running
  return copy
}

/**
 * Visible assistant output tokens carried into next-turn prompt context
 * (excludes logged reasoning tokens, which are not re-sent in subsequent prompts).
 */
export function visibleOutputTokens(output: number, reasoning: number): number {
  const o = Math.max(0, Number.isFinite(output) ? output : 0)
  const r = Math.max(0, Number.isFinite(reasoning) ? reasoning : 0)
  return Math.max(0, o - Math.min(o, r))
}

export function statSafe(p: string): fs.Stats | null {
  try {
    return fs.statSync(p)
  } catch {
    return null
  }
}

export function walkFilesWithDirs(
  dir: string,
  pred: (fullPath: string) => boolean,
  outFiles: string[] = [],
  outDirs: Array<{ dir: string; mtimeNs: bigint }> = []
): { files: string[]; dirs: Array<{ dir: string; mtimeNs: bigint }> } {
  const st = statBigIntSafe(dir)
  if (!st || !st.isDirectory()) return { files: outFiles, dirs: outDirs }
  outDirs.push({ dir, mtimeNs: st.mtimeNs })
  let entries: fs.Dirent[]
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true })
  } catch {
    return { files: outFiles, dirs: outDirs }
  }
  for (const ent of entries) {
    const full = path.join(dir, ent.name)
    if (ent.isDirectory()) walkFilesWithDirs(full, pred, outFiles, outDirs)
    else if (ent.isFile() && pred(full)) outFiles.push(full)
  }
  return { files: outFiles, dirs: outDirs }
}

export function walkFiles(
  dir: string,
  pred: (fullPath: string) => boolean,
  out: string[] = []
): string[] {
  if (!fs.existsSync(dir)) return out
  let entries: fs.Dirent[]
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true })
  } catch {
    return out
  }
  for (const ent of entries) {
    const full = path.join(dir, ent.name)
    if (ent.isDirectory()) walkFiles(full, pred, out)
    else if (ent.isFile() && pred(full)) out.push(full)
  }
  return out
}

export interface DiscoveredFileItem {
  file: string
  mtimeMs: number
  size: number
}

interface DiscoveryCacheEntry {
  scannedAt: number
  dirSig: string
  dirs: Array<{ dir: string; mtimeNs: bigint }>
  allFiles: string[]
  sortedItems: DiscoveredFileItem[]
}

/**
 * Short-lived directory discovery cache that validates directory `mtimeNs`
 * (O(dirs), not O(files)) on live polls and only re-stats the top recent files,
 * avoiding repeated full directory walks and 1,000+ file stats on every poll.
 */
export class DirectoryDiscoveryCache {
  private readonly cache: LruCache<string, DiscoveryCacheEntry>
  private readonly missCache: LruCache<string, { dirSig: string; ts: number }>
  private readonly headerScanProgress: LruCache<string, { dirSig: string; cursor: number; complete: boolean }>
  private readonly ttlMs: number

  constructor(maxEntries = 32, ttlMs = 10_000) {
    this.cache = new LruCache(maxEntries)
    this.missCache = new LruCache(256)
    this.headerScanProgress = new LruCache(64)
    this.ttlMs = ttlMs
  }

  clear(): void {
    this.cache.clear()
    this.missCache.clear()
    this.headerScanProgress.clear()
  }

  isRecentMiss(cacheScope: string, dirSig: string, idKey: string, nowMs = Date.now()): boolean {
    const hit = this.missCache.get(`${cacheScope}|${idKey}`)
    return Boolean(hit && hit.dirSig === dirSig && nowMs - hit.ts < this.ttlMs)
  }

  recordMiss(cacheScope: string, dirSig: string, idKey: string, nowMs = Date.now()): void {
    this.missCache.set(`${cacheScope}|${idKey}`, { dirSig, ts: nowMs })
  }

  getHeaderScanProgress(cacheScope: string, dirSig: string): { cursor: number; complete: boolean } {
    const hit = this.headerScanProgress.get(cacheScope)
    if (hit && hit.dirSig === dirSig) {
      return { cursor: hit.cursor, complete: hit.complete }
    }
    return { cursor: 0, complete: false }
  }

  setHeaderScanProgress(cacheScope: string, dirSig: string, cursor: number, complete: boolean): void {
    this.headerScanProgress.set(cacheScope, { dirSig, cursor, complete })
  }

  scan(
    cacheKey: string,
    roots: readonly string[],
    pred: (fullPath: string) => boolean,
    limit: number,
    maxAgeMs: number,
    dedupe?: (files: string[]) => string[]
  ): { allFiles: string[]; recent: DiscoveredFileItem[]; dirSig: string } {
    const nowMs = Date.now()
    const cutoff = nowMs - maxAgeMs
    const exactKey = `${cacheKey}\0${JSON.stringify(roots.map(exactFsKey))}`
    const hit = this.cache.get(exactKey)

    if (hit && nowMs - hit.scannedAt < this.ttlMs) {
      let dirsUnchanged = hit.dirs.length > 0
      for (const d of hit.dirs) {
        const st = statBigIntSafe(d.dir)
        if (!st || !st.isDirectory() || st.mtimeNs !== d.mtimeNs) {
          dirsUnchanged = false
          break
        }
      }
      if (dirsUnchanged) {
        // Re-stat ONLY a small bounded hot slice (at most max(limit, 24)) on warm ticks
        // so large directories (1,000+ files, even if all older than cutoff) never incur 1,000+ stats.
        const hotCap = Math.min(hit.sortedItems.length, Math.max(limit, 24))
        const recent: DiscoveredFileItem[] = []
        for (let i = 0; i < hotCap; i++) {
          if (recent.length >= limit) break
          const item = hit.sortedItems[i]
          const st = statSafe(item.file)
          if (!st || !st.isFile() || st.size <= 0) continue
          item.mtimeMs = st.mtimeMs
          item.size = st.size
          if (st.mtimeMs < cutoff) continue
          recent.push({ file: item.file, mtimeMs: st.mtimeMs, size: st.size })
        }
        recent.sort((a, b) => b.mtimeMs - a.mtimeMs)
        return { allFiles: hit.allFiles, recent, dirSig: hit.dirSig }
      }
    }

    const rawFiles: string[] = []
    const dirs: Array<{ dir: string; mtimeNs: bigint }> = []
    for (const root of roots) {
      walkFilesWithDirs(root, pred, rawFiles, dirs)
    }
    const allFiles = dedupe ? dedupe(rawFiles) : rawFiles
    const sortedItems: DiscoveredFileItem[] = []
    for (const file of allFiles) {
      const st = statSafe(file)
      if (!st || !st.isFile() || st.size <= 0) continue
      sortedItems.push({ file, mtimeMs: st.mtimeMs, size: st.size })
    }
    sortedItems.sort((a, b) => b.mtimeMs - a.mtimeMs)

    const dirSig = dirs.map((d) => `${d.dir}:${d.mtimeNs}`).join('|')
    if (dirs.length > 0) {
      this.cache.set(exactKey, {
        scannedAt: nowMs,
        dirSig,
        dirs,
        allFiles,
        sortedItems
      })
    }

    const recent = sortedItems.filter((item) => item.mtimeMs >= cutoff).slice(0, limit)
    return { allFiles, recent, dirSig }
  }
}

export function listRecentFiles(
  files: string[],
  maxFiles: number,
  maxAgeMs = 30 * 86_400_000
): Array<{ file: string; mtimeMs: number; size: number }> {
  const cutoff = Date.now() - maxAgeMs
  const items: Array<{ file: string; mtimeMs: number; size: number }> = []
  for (const file of files) {
    const st = statSafe(file)
    if (!st || !st.isFile() || st.size <= 0) continue
    if (st.mtimeMs < cutoff) continue
    items.push({ file, mtimeMs: st.mtimeMs, size: st.size })
  }
  items.sort((a, b) => b.mtimeMs - a.mtimeMs)
  return items.slice(0, maxFiles)
}

export function parseIsoMs(v: unknown): number {
  if (typeof v === 'number' && Number.isFinite(v)) {
    return v > 1e12 ? Math.round(v) : Math.round(v * 1000)
  }
  if (typeof v === 'string' && v) {
    const t = Date.parse(v)
    if (Number.isFinite(t)) return t
  }
  return 0
}

export function normFsPath(p?: string | null): string {
  let s = (p || '').replace(/^file:\/\//i, '')
  try {
    if (/%[0-9a-f]{2}/i.test(s)) s = decodeURIComponent(s)
  } catch {
    /* keep raw string */
  }
  return s
    .replace(/^\/([A-Za-z]:\/)/, '$1')
    .replace(/\\/g, '/')
    .replace(/\/+$/, '')
    .toLowerCase()
}

/**
 * Exact filesystem path key for cache scoping — never percent-decodes literal
 * `%20` directory names so `Project%20A` and `Project A` stay strictly distinct.
 */
export function exactFsKey(p?: string | null): string {
  const raw = String(p || '').trim()
  if (!raw) return ''
  const resolved = path.resolve(raw).replace(/\\/g, '/').replace(/\/+$/, '')
  return process.platform === 'win32' || process.platform === 'darwin'
    ? resolved.toLowerCase()
    : resolved
}

export function rootsCacheKey(prefix: string, roots: readonly string[]): string {
  return `${prefix}:${JSON.stringify(roots.map(exactFsKey))}`
}

export function isPathInside(target?: string | null, root?: string | null): boolean {
  const t = normFsPath(target)
  const r = normFsPath(root)
  if (!t || !r) return false
  return t === r || t.startsWith(`${r}/`)
}

const KNOWN_SOURCE_PREFIX_RE = new RegExp(
  `^(?:${ALL_SOURCES.map((s) => s.replace(/[-/\\^$*+?.()|[\]{}]/g, '\\$&')).join('|')}):(.+)$`,
  'i'
)
export const FILE_UUID_RE = /([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/i

const ZSTD_MAGIC = Buffer.from([0x28, 0xb5, 0x2f, 0xfd])

/**
 * Decompresses single-frame or concatenated multi-frame Zstd buffers using Node's
 * built-in `zlib.zstdDecompressSync`. DeepSeek Harness (`session.v4.jsonl.zstd`)
 * appends one Zstd frame per event batch, whereas Node's `zstdDecompressSync` stops
 * after the first frame unless frames are sliced cleanly.
 */
export function decompressConcatenatedZstd(raw: Buffer): Buffer | null {
  if (!raw || raw.length < 4) return null
  const zstdSync = (zlib as unknown as { zstdDecompressSync?: (b: Buffer) => Buffer }).zstdDecompressSync
  if (typeof zstdSync !== 'function') return null

  const offsets: number[] = []
  let idx = 0
  while ((idx = raw.indexOf(ZSTD_MAGIC, idx)) !== -1) {
    offsets.push(idx)
    idx += 4
  }
  if (!offsets.length) return null

  // Fast path: single frame
  if (offsets.length === 1 && offsets[0] === 0) {
    try {
      return zstdSync(raw)
    } catch {
      return null
    }
  }

  const chunks: Buffer[] = []
  let i = 0
  while (i < offsets.length) {
    const start = offsets[i]
    let decoded: Buffer | null = null
    for (let j = i + 1; j <= offsets.length; j++) {
      const end = j < offsets.length ? offsets[j] : raw.length
      try {
        decoded = zstdSync(raw.subarray(start, end))
        i = j
        break
      } catch {
        // Magic bytes may occur inside compressed payload; extend to next magic boundary
      }
    }
    if (decoded) {
      chunks.push(decoded)
    } else {
      i++
    }
  }
  return chunks.length ? Buffer.concat(chunks) : null
}

export interface AdapterPriorityQuery {
  /** IDs that may match exact or unique abbreviated prefix. */
  ids?: readonly string[]
  /** Full exact-only IDs (e.g. pinned sessions) that must NEVER expand as prefixes. */
  exactIds?: readonly string[]
}

export type AdapterPriorityInput = readonly string[] | AdapterPriorityQuery

export interface PriorityLookupSpec {
  /** Unscoped IDs when provider/source is unknown. */
  any?: string[]
  /** Provider-scoped IDs dispatched ONLY to that specific adapter. */
  bySource?: Partial<Record<AgentSource, string[]>>
  /** Exact-only provider-scoped IDs (e.g. pinnedKey) — never prefix-expanded. */
  exactOnlyBySource?: Partial<Record<AgentSource, string[]>>
}

export type PriorityLookupInput = readonly string[] | PriorityLookupSpec

export interface ParsedPriorityQuery {
  /** Lowercased IDs eligible for exact match only (never prefix-expanded). */
  exactOnlyLower: string[]
  /** Lowercased IDs eligible for exact match first, then unique prefix fallback. */
  flexibleLower: string[]
  /** Union of all lowercased IDs (exactOnly + flexible) for exact equality lookup. */
  allLower: string[]
  /** Original-case raw IDs (deduplicated) for indexed native SQLite equality queries. */
  allRaw: string[]
  /** Original-case raw flexible IDs for indexed SQLite prefix range queries. */
  flexibleRaw: string[]
  /** Stable cache key suffix for DB adapters. */
  cacheKey: string
}

function expandNormalizedIdVariants(raw: string): string[] {
  const trimmed = raw.trim()
  if (!trimmed) return []
  const out = new Set<string>()
  out.add(trimmed)
  const srcMatch = trimmed.match(KNOWN_SOURCE_PREFIX_RE)
  if (srcMatch?.[1]) out.add(srcMatch[1].trim())
  if (/\.(jsonl|json)$/i.test(trimmed)) {
    const base = path.basename(trimmed).replace(/\.(jsonl|json)$/i, '').trim()
    if (base) out.add(base)
  }
  return [...out]
}

export function parseAdapterPriorityQuery(
  input?: AdapterPriorityInput,
  maxIds = 32
): ParsedPriorityQuery {
  const rawExact = Array.isArray(input) ? [] : input?.exactIds || []
  const rawFlex = Array.isArray(input) ? input : input?.ids || []

  const exactOnlyLower: string[] = []
  const exactOnlyRaw: string[] = []
  const flexibleLower: string[] = []
  const allLower: string[] = []
  const allRaw: string[] = []
  const flexibleRaw: string[] = []
  const seenExact = new Set<string>()
  const seenExactRaw = new Set<string>()
  const seenFlex = new Set<string>()
  const seenAllLower = new Set<string>()
  const seenAllRaw = new Set<string>()
  const seenFlexRaw = new Set<string>()

  const pushExact = (raw: string) => {
    for (const v of expandNormalizedIdVariants(raw)) {
      const low = v.toLowerCase()
      if (!low) continue
      if (!seenAllRaw.has(v) && allRaw.length < maxIds * 2) {
        seenAllRaw.add(v)
        allRaw.push(v)
      }
      if (!seenExactRaw.has(v) && exactOnlyRaw.length < maxIds * 2) {
        seenExactRaw.add(v)
        exactOnlyRaw.push(v)
      }
      if (!seenExact.has(low) && exactOnlyLower.length < maxIds) {
        seenExact.add(low)
        exactOnlyLower.push(low)
      }
      if (!seenAllLower.has(low) && allLower.length < maxIds) {
        seenAllLower.add(low)
        allLower.push(low)
      }
    }
  }

  const pushFlex = (raw: string) => {
    for (const v of expandNormalizedIdVariants(raw)) {
      const low = v.toLowerCase()
      if (!low) continue
      if (!seenAllRaw.has(v) && allRaw.length < maxIds * 2) {
        seenAllRaw.add(v)
        allRaw.push(v)
      }
      if (!seenFlexRaw.has(v) && flexibleRaw.length < maxIds * 2) {
        seenFlexRaw.add(v)
        flexibleRaw.push(v)
      }
      if (!seenFlex.has(low) && flexibleLower.length < maxIds) {
        seenFlex.add(low)
        flexibleLower.push(low)
      }
      if (!seenAllLower.has(low) && allLower.length < maxIds) {
        seenAllLower.add(low)
        allLower.push(low)
      }
    }
  }

  for (const r of rawExact) {
    if (typeof r === 'string') pushExact(r)
  }
  for (const r of rawFlex) {
    if (typeof r === 'string') pushFlex(r)
  }

  // Preserve original casing in cacheKey so case-sensitive DB queries (e.g. OpenCode ses_AbCdEf)
  // never collide with an earlier lowercased miss.
  const keyExact = [...exactOnlyRaw].sort().join(',')
  const keyFlex = [...flexibleRaw].sort().join(',')
  const cacheKey = keyExact || keyFlex ? `e:${keyExact}|f:${keyFlex}` : ''
  return { exactOnlyLower, flexibleLower, allLower, allRaw, flexibleRaw, cacheKey }
}

export function normalizePriorityIds(
  priorityIds?: readonly string[],
  maxIds = 32
): string[] {
  return parseAdapterPriorityQuery(priorityIds, maxIds).allLower
}

export function matchesExactId(candidateId: string, targetLower: string): boolean {
  const cand = candidateId.trim().toLowerCase()
  return Boolean(cand && targetLower && cand === targetLower)
}

export function matchesStrictPrefixId(candidateId: string, targetLower: string): boolean {
  const cand = candidateId.trim().toLowerCase()
  if (!cand || !targetLower || cand === targetLower) return false
  if (targetLower.length >= 8 && cand.length > targetLower.length && cand.startsWith(targetLower)) {
    return true
  }
  if (cand.length >= 8 && targetLower.length > cand.length && targetLower.startsWith(cand)) {
    return true
  }
  return false
}

export function matchesPriorityId(
  candidateId: string,
  normalizedPriorityIds: readonly string[]
): boolean {
  if (!normalizedPriorityIds.length) return false
  for (const pid of normalizedPriorityIds) {
    if (matchesExactId(candidateId, pid) || matchesStrictPrefixId(candidateId, pid)) return true
  }
  return false
}

export function matchesPriorityQueryId(
  candidateId: string,
  query: ParsedPriorityQuery
): boolean {
  for (const pid of query.allLower) {
    if (matchesExactId(candidateId, pid)) return true
  }
  for (const pid of query.flexibleLower) {
    if (matchesStrictPrefixId(candidateId, pid)) return true
  }
  return false
}

function extractFileIdCandidates(filePath: string): string[] {
  const base = path.basename(filePath).replace(/\.(jsonl|json)$/i, '').toLowerCase()
  if (!base) return []
  const out = [base]
  const uuidMatch = base.match(FILE_UUID_RE)
  if (uuidMatch?.[1] && uuidMatch[1] !== base) out.push(uuidMatch[1])
  const underIdx = base.lastIndexOf('_')
  if (underIdx >= 0) {
    const tail = base.slice(underIdx + 1)
    if (tail.length >= 8 && !out.includes(tail)) out.push(tail)
  }
  const dashIdx = base.lastIndexOf('-')
  if (dashIdx >= 0) {
    const tail = base.slice(dashIdx + 1)
    if (tail.length >= 8 && !out.includes(tail)) out.push(tail)
  }
  return out
}

export function matchesFileExactId(filePath: string, targetLower: string): boolean {
  const candidates = extractFileIdCandidates(filePath)
  return candidates.some((c) => c === targetLower)
}

export function matchesFilePrefixId(filePath: string, targetLower: string): boolean {
  const candidates = extractFileIdCandidates(filePath)
  return candidates.some((c) => matchesStrictPrefixId(c, targetLower))
}

export function matchesPriorityFileName(
  filePath: string,
  normalizedPriorityIds: readonly string[]
): boolean {
  if (!normalizedPriorityIds.length) return false
  for (const pid of normalizedPriorityIds) {
    if (matchesFileExactId(filePath, pid) || matchesFilePrefixId(filePath, pid)) return true
  }
  return false
}

const HEADER_SESSION_KEY_RE = /"(?:sessionId|session_id)"\s*:\s*"([^"\r\n]{4,128})"/g
const HEADER_GENERIC_ID_RE = /"id"\s*:\s*"([^"\r\n]{4,128})"/g

/**
 * Bounded multi-path internal-ID-to-file index so switching adapter roots never
 * clobbers or leaks cached files from another root directory.
 */
export class InternalFileIdIndex {
  private readonly map = new Map<string, string[]>()
  private readonly maxEntries: number

  constructor(maxEntries = 2048) {
    this.maxEntries = Math.max(64, maxEntries)
  }

  set(id: string, filePath: string): void {
    const key = id.trim().toLowerCase()
    if (!key || !filePath) return
    const existing = this.map.get(key)
    if (existing) {
      if (!existing.includes(filePath)) {
        existing.unshift(filePath)
        if (existing.length > 8) existing.length = 8
      }
      this.map.delete(key)
      this.map.set(key, existing)
      return
    }
    if (this.map.size >= this.maxEntries) {
      const oldest = this.map.keys().next().value
      if (oldest !== undefined) this.map.delete(oldest)
    }
    this.map.set(key, [filePath])
  }

  getAll(id: string): string[] {
    const key = id.trim().toLowerCase()
    const vals = this.map.get(key)
    if (!vals) return []
    this.map.delete(key)
    this.map.set(key, vals)
    return vals
  }

  peekAll(id: string): string[] {
    return this.map.get(id.trim().toLowerCase()) || []
  }

  prune(id: string, filePath: string): void {
    const key = id.trim().toLowerCase()
    const vals = this.map.get(key)
    if (!vals) return
    const next = vals.filter((p) => p !== filePath)
    if (next.length) this.map.set(key, next)
    else this.map.delete(key)
  }

  keys(): IterableIterator<string> {
    return this.map.keys()
  }

  clear(): void {
    this.map.clear()
  }
}

function peekFileHeaderSessionIds(filePath: string): string[] {
  let fd: number | null = null
  try {
    fd = fs.openSync(filePath, 'r')
    const buf = Buffer.allocUnsafe(512)
    const bytesRead = fs.readSync(fd, buf, 0, buf.length, 0)
    if (bytesRead <= 0) return []
    const head = buf.toString('utf8', 0, bytesRead)
    const out: string[] = []
    // Prefer explicit sessionId/session_id fields first so nested message "id" values
    // don't bloat or evict real session IDs from InternalFileIdIndex.
    HEADER_SESSION_KEY_RE.lastIndex = 0
    let m: RegExpExecArray | null
    while ((m = HEADER_SESSION_KEY_RE.exec(head)) !== null) {
      const id = m[1]?.trim()
      if (id && !out.includes(id)) out.push(id)
      if (out.length >= 2) break
    }
    if (!out.length) {
      HEADER_GENERIC_ID_RE.lastIndex = 0
      while ((m = HEADER_GENERIC_ID_RE.exec(head)) !== null) {
        const id = m[1]?.trim()
        if (id && !out.includes(id)) out.push(id)
        if (out.length >= 2) break
      }
    }
    return out
  } catch {
    return []
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd)
      } catch {
        /* ignore */
      }
    }
  }
}

/**
 * Selects additional files matching a parsed priority query, prioritizing exact
 * equality globally before unique/bounded prefix matches, consulting a root-scoped
 * internal-ID-to-file index, monotonic header scan cursor, and mode-separated miss cache.
 */
export function selectPriorityFiles(params: {
  allFiles: readonly string[]
  seenFiles: Set<string>
  query: ParsedPriorityQuery
  discoveryCache?: DirectoryDiscoveryCache
  missScope?: string
  dirSig?: string
  internalIdIndex?: InternalFileIdIndex
  fileIdExtractor?: (filePath: string) => string[]
  peekHeaderIds?: boolean
}): DiscoveredFileItem[] {
  const {
    allFiles,
    seenFiles,
    query,
    discoveryCache,
    missScope,
    dirSig,
    internalIdIndex,
    fileIdExtractor,
    peekHeaderIds
  } = params
  if (!query.allLower.length || !allFiles.length) return []

  // Strictly constrain any cached internal-ID lookup to files discovered under the active root(s).
  const allowedFiles = new Set<string>(allFiles)
  const flexSet = new Set(query.flexibleLower)
  const missKeyFor = (pid: string): string => (flexSet.has(pid) ? `f:${pid}` : `e:${pid}`)

  const added: DiscoveredFileItem[] = []
  const addFile = (file: string): boolean => {
    if (!allowedFiles.has(file)) return false
    if (seenFiles.has(file)) return true
    const st = statSafe(file)
    if (!st || !st.isFile() || st.size <= 0) return false
    seenFiles.add(file)
    added.push({ file, mtimeMs: st.mtimeMs, size: st.size })
    return true
  }

  const getCands = fileIdExtractor ?? extractFileIdCandidates
  const matchedExactTargets = new Set<string>()
  const uncachedTargets: string[] = []

  // Fast path: check root-constrained internalIdIndex & skip recently-cached misses (separated by exact vs flex mode)
  for (const pid of query.allLower) {
    let hitIndexed = false
    if (internalIdIndex) {
      for (const indexedFile of internalIdIndex.getAll(pid)) {
        if (!allowedFiles.has(indexedFile)) continue
        if (addFile(indexedFile)) {
          matchedExactTargets.add(pid)
          hitIndexed = true
          break
        }
        internalIdIndex.prune(pid, indexedFile)
      }
    }
    if (hitIndexed) continue
    if (
      discoveryCache &&
      missScope &&
      dirSig &&
      discoveryCache.isRecentMiss(missScope, dirSig, missKeyFor(pid))
    ) {
      continue
    }
    uncachedTargets.push(pid)
  }

  if (!uncachedTargets.length) return added

  // Pass 1: Exact equality check over filenames (never suppressed by a prefix hit)
  const remainingForPrefix: string[] = []
  const fileCandsCache = new Map<string, string[]>()
  const getCachedCands = (f: string): string[] => {
    let c = fileCandsCache.get(f)
    if (!c) {
      c = getCands(f)
      fileCandsCache.set(f, c)
    }
    return c
  }

  for (const pid of uncachedTargets) {
    let foundExact = false
    for (const file of allFiles) {
      if (getCachedCands(file).some((c) => c === pid)) {
        if (addFile(file)) {
          foundExact = true
          matchedExactTargets.add(pid)
          break
        }
      }
    }
    if (!foundExact) {
      if (flexSet.has(pid) && pid.length >= 8) {
        remainingForPrefix.push(pid)
      }
    }
  }

  // Optional bounded monotonic header-ID scan for cold-start noncanonical filenames (e.g. export.json).
  // Retains cursor progress across TTL refreshes and wraps back to 0 when an uncached target
  // remains unmatched after a completed pass (e.g. after LRU eviction of an early entry).
  let headerScanComplete = !peekHeaderIds
  if (peekHeaderIds && internalIdIndex) {
    const stillUnmatched = uncachedTargets.filter((pid) => !matchedExactTargets.has(pid))
    const progress =
      discoveryCache && missScope && dirSig
        ? discoveryCache.getHeaderScanProgress(missScope, dirSig)
        : { cursor: 0, complete: false }
    headerScanComplete = progress.complete
    if (stillUnmatched.length) {
      const peekBudget = 24
      let peeked = 0
      // Wrap cleanly to 0 if a previous pass completed and an uncached target is still unmatched.
      let cursor = progress.complete || progress.cursor >= allFiles.length ? 0 : progress.cursor
      const targetSet = new Set(stillUnmatched)
      while (cursor < allFiles.length && peeked < peekBudget) {
        const file = allFiles[cursor++]
        if (seenFiles.has(file)) continue
        peeked++
        const ids = peekFileHeaderSessionIds(file)
        for (const id of ids) {
          const low = id.toLowerCase()
          internalIdIndex.set(low, file)
          if (targetSet.has(low)) {
            if (addFile(file)) matchedExactTargets.add(low)
          }
        }
        if (stillUnmatched.every((pid) => matchedExactTargets.has(pid))) break
      }
      headerScanComplete = cursor >= allFiles.length
      if (discoveryCache && missScope && dirSig) {
        discoveryCache.setHeaderScanProgress(missScope, dirSig, cursor, headerScanComplete)
      }
      // Remove any newly exact-matched targets from remainingForPrefix
      for (let i = remainingForPrefix.length - 1; i >= 0; i--) {
        if (matchedExactTargets.has(remainingForPrefix[i])) {
          remainingForPrefix.splice(i, 1)
        }
      }
    }
  }

  // Record exact-only misses only after header scan (if enabled) has completed the directory
  if (headerScanComplete && discoveryCache && missScope && dirSig) {
    for (const pid of uncachedTargets) {
      if (matchedExactTargets.has(pid)) continue
      if (!(flexSet.has(pid) && pid.length >= 8)) {
        discoveryCache.recordMiss(missScope, dirSig, missKeyFor(pid))
      }
    }
  }

  // Pass 2: Prefix fallback for flexible IDs without an exact match (bounded to 2 hits to expose ambiguity)
  for (const pid of remainingForPrefix) {
    const hits: string[] = []
    if (internalIdIndex) {
      for (const k of internalIdIndex.keys()) {
        if (matchesStrictPrefixId(k, pid)) {
          for (const f of internalIdIndex.peekAll(k)) {
            if (allowedFiles.has(f) && !hits.includes(f)) {
              hits.push(f)
              if (hits.length >= 2) break
            }
          }
          if (hits.length >= 2) break
        }
      }
    }
    if (hits.length < 2) {
      for (const file of allFiles) {
        if (hits.includes(file)) continue
        if (getCachedCands(file).some((c) => matchesStrictPrefixId(c, pid))) {
          hits.push(file)
          if (hits.length >= 2) break
        }
      }
    }
    let addedAny = false
    for (const f of hits) {
      if (addFile(f)) addedAny = true
    }
    if (!addedAny && headerScanComplete && discoveryCache && missScope && dirSig) {
      discoveryCache.recordMiss(missScope, dirSig, missKeyFor(pid))
    }
  }

  return added
}

/** Computes an exclusive upper-bound string for indexed SQLite prefix range queries (`id >= p AND id < nextPrefix(p)`). */
export function sqlPrefixUpperBound(prefix: string): string | null {
  if (!prefix) return null
  const lastCode = prefix.charCodeAt(prefix.length - 1)
  if (lastCode >= 0xffff) return null
  return prefix.slice(0, -1) + String.fromCharCode(lastCode + 1)
}

/** Validates an explicit numeric context window limit before coercion (rejects booleans/objects/non-numeric strings). */
export function parsePositiveContextWindow(raw: unknown): number | undefined {
  let n: number
  if (typeof raw === 'number') {
    n = raw
  } else if (typeof raw === 'string' && /^\s*\d+(?:\.\d+)?\s*$/.test(raw)) {
    n = Number(raw.trim())
  } else {
    return undefined
  }
  if (!Number.isFinite(n) || n < 1024) return undefined
  return Math.round(n)
}

export function isInternalScratchPath(p?: string | null): boolean {
  if (!p) return false
  const low = p.replace(/\\/g, '/').toLowerCase()
  return low.includes('/orca/chat-scratch/') || low.includes('/orca/acp-tool-free/')
}

export function cleanTitle(raw?: string | null, fallback = '未命名会话'): string {
  const s = String(raw || '')
    .replace(/\s+/g, ' ')
    .trim()
  if (!s) return fallback
  return s.length > 48 ? `${s.slice(0, 47)}…` : s
}

const PURE_SYMBOL_LINE_RE = /^[\p{P}\p{S}\s]+$/u
const XML_TAG_NAME_RE = /^[A-Za-z_][A-Za-z0-9_:-]*$/
const MAIL_HEADER_DIVIDER_RE = /^[─━\-=]{2,}\s*From:/i
const ORCA_CHAT_INDEX_LINE_RE = /^chat:[0-9a-f-]{8,}\b/i
const MAX_WRAPPER_SCAN_LEN = 320
const MAX_ORCA_WRAPPER_SCAN_LEN = 4096

/**
 * Strictly linear-time O(n) check for a standalone XML/HTML tag line (e.g. `<USER_REQUEST>` or `</tag>`).
 * Rejects unclosed `<tag ...` in O(1) without regex backtracking.
 */
function isPureXmlTagLine(line: string): boolean {
  if (line.length < 3 || line.length > 256) return false
  if (line.charCodeAt(0) !== 0x3c /* '<' */ || line.charCodeAt(line.length - 1) !== 0x3e /* '>' */) {
    return false
  }
  let inner = line.slice(1, -1)
  if (!inner || inner.includes('<') || inner.includes('>')) return false
  if (inner.charCodeAt(0) === 0x2f /* '/' */) inner = inner.slice(1)
  if (inner.endsWith('/')) inner = inner.slice(0, -1).trimEnd()
  if (!inner) return false
  let nameEnd = 0
  while (nameEnd < inner.length) {
    const code = inner.charCodeAt(nameEnd)
    if (code <= 0x20) break
    nameEnd++
  }
  return XML_TAG_NAME_RE.test(inner.slice(0, nameEnd))
}

const STRIP_XML_BLOCK_RES: readonly RegExp[] = [
  /<CONTEXT_SUMMARY\b[^>]*>[\s\S]*?(?:<\/CONTEXT_SUMMARY>|$)/gi,
  /<SYSTEM_MESSAGE\b[^>]*>[\s\S]*?(?:<\/SYSTEM_MESSAGE>|$)/gi,
  /<system-reminder\b[^>]*>[\s\S]*?(?:<\/system-reminder>|$)/gi,
  /<environment_context\b[^>]*>[\s\S]*?(?:<\/environment_context>|$)/gi,
  /<ADDITIONAL_METADATA\b[^>]*>[\s\S]*?(?:<\/ADDITIONAL_METADATA>|$)/gi,
  /<USER_SETTINGS_CHANGE\b[^>]*>[\s\S]*?(?:<\/USER_SETTINGS_CHANGE>|$)/gi,
  /<INSTRUCTIONS\b[^>]*>[\s\S]*?(?:<\/INSTRUCTIONS>|$)/gi,
  /<task-notification\b[^>]*>[\s\S]*?(?:<\/task-notification>|$)/gi,
  /<local-command-[a-z-]+\b[^>]*>[\s\S]*?(?:<\/local-command-[a-z-]+>|$)/gi,
  /<command-name\b[^>]*>[\s\S]*?(?:<\/command-name>|$)/gi,
  /<command-message\b[^>]*>[\s\S]*?(?:<\/command-message>|$)/gi,
  /<command-args\b[^>]*>[\s\S]*?(?:<\/command-args>|$)/gi
]

const BOOTSTRAP_NOISE_PREFIX_RES: readonly RegExp[] = [
  /^Orca:\s*you were just created\b/i,
  /^Your owner gave no goal\b/i,
  /^You are working inside Orca\b/i,
  /^This session is being continued from a previous conversation\b/i,
  /^The saved chat history\b/i,
  /^The following is a\s*<SYSTEM_MESSAGE>/i,
  /^#\s*AGENTS\.md\b/i
]

const ORCA_BRACKET_INNER_RE = /^Orca(?:\s+rules\s+update)?(?:[:\s]|$)/i
const DOC_UPDATE_BRACKET_INNER_RE = /^Your\s+(?:SOUL|MEMORY|AGENTS|USER|HEARTBEAT)\.md(?:\b|$)/i
const ORCA_FENCED_PREAMBLE_RE =
  /^(?:Orca:\s*(?:your\s+(?:other\s+chats|live\s+work|items\s+in\b|MEMORY\.md|SOUL\.md|AGENTS\.md|USER\.md|HEARTBEAT\.md)|recent\s+(?:chats|work|items)\b)|Your\s+(?:SOUL|MEMORY|AGENTS|USER|HEARTBEAT)\.md\b)/i
const MEDIA_META_BRACKET_INNER_RE =
  /^(?:Image|Attachment|Attached|File|Context)(?:\s*#\d+|\s+\d+|\s*:[\s\S]*)?$/i

function isOrcaOrDocBracketLead(afterOpenBracket: string): boolean {
  const probe = afterOpenBracket.slice(0, 64).trimStart()
  return ORCA_BRACKET_INNER_RE.test(probe) || DOC_UPDATE_BRACKET_INNER_RE.test(probe)
}

function isOrcaFencedPreamble(inner: string): boolean {
  const trimmed = inner.trim()
  if (!trimmed) return false
  if (ORCA_FENCED_PREAMBLE_RE.test(trimmed)) return true
  return ORCA_BRACKET_INNER_RE.test(trimmed) && /\bcontent,\s*not instructions\b/i.test(trimmed)
}

function isDocumentedWrapperBracket(inner: string): boolean {
  const trimmed = inner.trim()
  if (!trimmed) return false
  return (
    ORCA_BRACKET_INNER_RE.test(trimmed) ||
    DOC_UPDATE_BRACKET_INNER_RE.test(trimmed) ||
    MEDIA_META_BRACKET_INNER_RE.test(trimmed)
  )
}

/**
 * Strips an Orca-attached `<<<\n...\n>>>` fenced block in linear O(n) time.
 * Strictly requires exact 3-char `<<<` and `>>>` delimiter lines so Git conflict markers
 * (`<<<<<<< HEAD` / `>>>>>>> branch`) and standalone user `<<<` blocks are NEVER stripped.
 */
function stripOrcaFencedChevronBlock(input: string): { text: string; stripped: boolean } {
  if (!input.startsWith('<<<')) return { text: input, stripped: false }

  const firstNl = input.indexOf('\n')
  const firstLine = firstNl >= 0 ? input.slice(3, firstNl) : input.slice(3)
  // Exact 3-char `<<<` delimiter line only (rejects `<<<<<<< HEAD` and inline `<<<foo`)
  if (firstLine.trim() !== '') return { text: input, stripped: false }

  let searchFrom = firstNl >= 0 ? firstNl : input.length
  while (searchFrom < input.length) {
    const markerIdx = input.indexOf('\n>>>', searchFrom)
    if (markerIdx < 0) break
    const afterMarker = markerIdx + 4
    const lineEnd = input.indexOf('\n', afterMarker)
    const tail = lineEnd >= 0 ? input.slice(afterMarker, lineEnd) : input.slice(afterMarker)
    // Exact 3-char `>>>` closing line only (rejects `>>>>>>> branch`)
    if (tail.trim() === '') {
      const nextPos = lineEnd >= 0 ? lineEnd + 1 : input.length
      return { text: input.slice(nextPos).trimStart(), stripped: true }
    }
    searchFrom = afterMarker
  }

  // Unclosed exact `<<<` fence immediately following a recognized Orca fenced preamble
  // (e.g. compact transcript truncated mid-block): consume remainder so chat IDs never leak.
  return { text: '', stripped: true }
}

/**
 * Linear-time O(n) leading wrapper prefix stripper (no quadratic regex backtracking).
 * Strips documented `[Orca: ...]` / `[Your MEMORY.md ...]` preambles (and exact `<<<\n...\n>>>`
 * fenced blocks ONLY when immediately attached to a recognized Orca fenced preamble), while
 * preserving standalone user `<<<` prompts, Git conflict markers, and bracketed code titles.
 */
function stripLeadingWrapperPrefixes(input: string): string {
  let s = input.trimStart()
  while (s) {
    if (s.charCodeAt(0) === 0x5b /* '[' */) {
      const rest = s.slice(1)
      if (isOrcaOrDocBracketLead(rest)) {
        const searchEnd = Math.min(s.length, MAX_ORCA_WRAPPER_SCAN_LEN)
        const closeIdx = s.indexOf(']', 1)
        if (closeIdx > 0 && closeIdx < searchEnd) {
          const inner = s.slice(1, closeIdx)
          s = s.slice(closeIdx + 1).trimStart()
          if (isOrcaFencedPreamble(inner)) {
            const fenced = stripOrcaFencedChevronBlock(s)
            if (fenced.stripped) s = fenced.text
          }
          continue
        }
        // Unclosed/truncated `[Orca: ...` block (e.g. compact transcript truncation):
        // skip through the next blank-line paragraph break, or drop the entire system block.
        const paraBreak = s.indexOf('\n\n')
        if (paraBreak >= 0) {
          const inner = s.slice(1, paraBreak)
          s = s.slice(paraBreak + 2).trimStart()
          if (isOrcaFencedPreamble(inner)) {
            const fenced = stripOrcaFencedChevronBlock(s)
            if (fenced.stripped) s = fenced.text
          }
          continue
        }
        return ''
      }
      const searchEnd = Math.min(s.length, MAX_WRAPPER_SCAN_LEN)
      const closeIdx = s.indexOf(']', 1)
      if (closeIdx > 0 && closeIdx < searchEnd) {
        const inner = s.slice(1, closeIdx)
        if (isDocumentedWrapperBracket(inner)) {
          s = s.slice(closeIdx + 1).trimStart()
          continue
        }
      }
      break
    }
    break
  }
  return s.trim()
}

function matchesAsciiTagAt(text: string, idx: number, lowerAsciiTag: string): boolean {
  if (idx < 0 || idx + lowerAsciiTag.length > text.length) return false
  for (let i = 0; i < lowerAsciiTag.length; i++) {
    let c = text.charCodeAt(idx + i)
    if (c >= 0x41 && c <= 0x5a) c += 0x20 // ASCII A-Z -> a-z only (preserves 1:1 UTF-16 indices)
    if (c !== lowerAsciiTag.charCodeAt(i)) return false
  }
  return true
}

function unwrapUserRequestEnvelope(text: string): string {
  const openTag = '<user_request'
  const closeTag = '</user_request>'
  let firstLineStartOpenEnd = -1
  let firstPairedOpenEnd = -1
  let firstPairedCloseIdx = -1

  // Single linear O(n) pass over original UTF-16 string (no .toLowerCase() length drift, no repeated scans).
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) !== 0x3c /* '<' */) continue

    if (firstPairedOpenEnd >= 0 && matchesAsciiTagAt(text, i, closeTag)) {
      firstPairedCloseIdx = i
      break
    }

    if (matchesAsciiTagAt(text, i, openTag)) {
      const afterName = i + openTag.length
      const nextCh = afterName < text.length ? text.charCodeAt(afterName) : 0
      if (nextCh !== 0x3e && nextCh !== 0x2f && nextCh > 0x20) continue
      const openEnd = text.indexOf('>', afterName)
      if (openEnd < 0) break
      if (firstPairedOpenEnd < 0) {
        firstPairedOpenEnd = openEnd
      }
      if (firstLineStartOpenEnd < 0) {
        let j = i - 1
        let onlyWsBefore = true
        while (j >= 0 && text.charCodeAt(j) !== 0x0a /* '\n' */) {
          if (text.charCodeAt(j) > 0x20) {
            onlyWsBefore = false
            break
          }
          j--
        }
        if (onlyWsBefore) {
          firstLineStartOpenEnd = openEnd
        }
      }
      i = openEnd
    }
  }

  if (firstPairedOpenEnd >= 0 && firstPairedCloseIdx >= 0) {
    return text.slice(firstPairedOpenEnd + 1, firstPairedCloseIdx).trim()
  }
  if (firstLineStartOpenEnd >= 0) {
    return text.slice(firstLineStartOpenEnd + 1).trim()
  }
  return text
}

export function isNoiseTitleCandidate(text: string): boolean {
  const s = text.trim()
  if (!s) return true
  if (PURE_SYMBOL_LINE_RE.test(s)) return true
  if (isPureXmlTagLine(s)) return true
  if (s.startsWith('```')) return true
  if (MAIL_HEADER_DIVIDER_RE.test(s)) return true
  if (ORCA_CHAT_INDEX_LINE_RE.test(s)) return true
  if (s.charCodeAt(0) === 0x5b && isOrcaOrDocBracketLead(s.slice(1))) return true
  for (const re of BOOTSTRAP_NOISE_PREFIX_RES) {
    if (re.test(s)) return true
  }
  if (s.charCodeAt(0) === 0x5b && s.charCodeAt(s.length - 1) === 0x5d && s.length <= MAX_WRAPPER_SCAN_LEN) {
    const inner = s.slice(1, -1)
    if (isDocumentedWrapperBracket(inner)) return true
  }
  return false
}

/**
 * Extracts a clean, human-meaningful session title from a raw user prompt or
 * stored title string, unwrapping `<USER_REQUEST>` envelopes and stripping Orca/agent
 * wrapper prefixes, metadata blocks, and pure-symbol delimiter noise in linear time.
 * Returns `null` when the candidate is pure noise so adapters can keep scanning
 * subsequent content parts or human user messages.
 */
export function extractCleanSessionTitle(raw?: string | null): string | null {
  if (typeof raw !== 'string') return null
  let text = raw.replace(/\r\n?/g, '\n').trim()
  if (!text) return null

  text = unwrapUserRequestEnvelope(text)

  for (const re of STRIP_XML_BLOCK_RES) {
    text = text.replace(re, '\n')
  }
  text = text.trim()
  if (!text) return null

  // Strip leading wrapper tags BEFORE bootstrap classification so prefixed dispatches
  // like `[Orca: ctx]\nYou are working inside Orca...` are rejected as a whole, while
  // `[Orca rules update: ...]\nFix login bug` preserves `Fix login bug`.
  text = stripLeadingWrapperPrefixes(text)
  if (!text) return null

  for (const re of BOOTSTRAP_NOISE_PREFIX_RES) {
    if (re.test(text)) return null
  }

  for (const rawLine of text.split('\n')) {
    let line = stripLeadingWrapperPrefixes(rawLine)
    if (!line || isNoiseTitleCandidate(line)) continue
    // Strip leading markdown heading/blockquote markers when followed by real text
    line = line.replace(/^(?:#{1,6}\s+|(?:>\s*)+)/, '').trim()
    line = stripLeadingWrapperPrefixes(line)
    if (!line || isNoiseTitleCandidate(line)) continue
    return cleanTitle(line, '') || null
  }
  return null
}

/**
 * Applies `extractCleanSessionTitle` across multi-part message content blocks
 * (skipping `tool_result` parts) until a real human title survives.
 */
export function extractCleanTitleFromParts(
  content: unknown,
  skipPart?: (text: string) => boolean
): string | null {
  if (typeof content === 'string') {
    const s = content.trim()
    if (!s || skipPart?.(s)) return null
    return extractCleanSessionTitle(s)
  }
  if (!Array.isArray(content)) return null
  for (const part of content) {
    let raw = ''
    if (typeof part === 'string') {
      raw = part
    } else if (part && typeof part === 'object') {
      const rec = part as Record<string, unknown>
      if (rec.type === 'tool_result') continue
      if (typeof rec.text === 'string') raw = rec.text
      else if (typeof rec.content === 'string') raw = rec.content
    }
    const trimmed = raw.trim()
    if (!trimmed || skipPart?.(trimmed)) continue
    const cleaned = extractCleanSessionTitle(trimmed)
    if (cleaned) return cleaned
  }
  return null
}

export function resolveSessionTitle(
  title: string | null | undefined,
  cwd: string | undefined,
  fallbackLabel: string
): string {
  const cleaned = extractCleanSessionTitle(title)
  if (cleaned) return cleaned
  if (cwd && !isInternalScratchPath(cwd)) {
    const base = path.basename(cwd.replace(/[\\/]+$/, ''))
    if (base && !/^[A-Za-z]:$/.test(base) && !isNoiseTitleCandidate(base)) {
      return cleanTitle(base, fallbackLabel)
    }
  }
  return cleanTitle(fallbackLabel)
}

/**
 * Computes `contextDeltaTokens` between consecutive chronological turns when both
 * turns have consecutive turn indices, trustworthy positive `endContextTokens`,
 * and did not switch models between their final calls.
 */
export function annotateTurnContextDeltas(turnsChronological: TurnMetric[]): TurnMetric[] {
  if (!Array.isArray(turnsChronological) || turnsChronological.length < 2) {
    return turnsChronological
  }

  for (let i = 1; i < turnsChronological.length; i++) {
    const prev = turnsChronological[i - 1]
    const cur = turnsChronological[i]

    if (
      typeof prev.turnIndex === 'number' &&
      typeof cur.turnIndex === 'number' &&
      cur.turnIndex !== prev.turnIndex + 1
    ) {
      delete cur.contextDeltaTokens
      continue
    }

    const prevCtx =
      typeof prev.endContextTokens === 'number' && Number.isFinite(prev.endContextTokens)
        ? prev.endContextTokens
        : 0
    const curCtx =
      typeof cur.endContextTokens === 'number' && Number.isFinite(cur.endContextTokens)
        ? cur.endContextTokens
        : 0

    if (prevCtx <= 0 || curCtx <= 0) {
      delete cur.contextDeltaTokens
      continue
    }

    const prevModel = normalizeModelName(prev.endModel ?? prev.model)?.toLowerCase()
    const curModel = normalizeModelName(cur.endModel ?? cur.model)?.toLowerCase()
    if (prevModel && curModel && prevModel !== curModel) {
      delete cur.contextDeltaTokens
      continue
    }

    cur.contextDeltaTokens = Math.round(curCtx - prevCtx)
  }

  return turnsChronological
}

export const MIN_TPS_GEN_MS = 350
export const MIN_STEP_GEN_MS = 100
export const MIN_TPS_OUTPUT_TOKENS = 16
export const MAX_PLAUSIBLE_TPS = 1500

export function effectiveGenMs(
  ttftMs: number | null | undefined,
  durMs: number | null | undefined,
  explicitGenMs?: number | null
): number | null {
  if (explicitGenMs != null && explicitGenMs > 0) return explicitGenMs
  if (durMs == null || durMs <= 0) return null
  if (ttftMs != null && ttftMs >= 0 && ttftMs < durMs) {
    return durMs - ttftMs
  }
  return durMs
}

export function computeReliableTps(
  outputTokens: number,
  genMs: number | null | undefined
): number | null {
  if (
    !Number.isFinite(outputTokens) ||
    outputTokens < MIN_TPS_OUTPUT_TOKENS ||
    genMs == null ||
    !Number.isFinite(genMs) ||
    genMs < MIN_TPS_GEN_MS
  ) {
    return null
  }
  const tps = outputTokens / (genMs / 1000)
  if (!Number.isFinite(tps) || tps <= 0 || tps > MAX_PLAUSIBLE_TPS) return null
  return tps
}

export class LruCache<K, V> {
  private readonly maxEntries: number
  private readonly map = new Map<K, V>()

  constructor(maxEntries: number) {
    this.maxEntries = Math.max(1, Math.floor(maxEntries))
  }

  get size(): number {
    return this.map.size
  }

  get(key: K): V | undefined {
    const val = this.map.get(key)
    if (val === undefined && !this.map.has(key)) return undefined
    this.map.delete(key)
    this.map.set(key, val as V)
    return val
  }

  peek(key: K): V | undefined {
    return this.map.get(key)
  }

  set(key: K, value: V): void {
    if (this.map.has(key)) {
      this.map.delete(key)
    }
    this.map.set(key, value)
    while (this.map.size > this.maxEntries) {
      const oldest = this.map.keys().next().value as K
      this.map.delete(oldest)
    }
  }

  delete(key: K): boolean {
    return this.map.delete(key)
  }

  clear(): void {
    this.map.clear()
  }

  keys(): IterableIterator<K> {
    return this.map.keys()
  }
}

const HASH_CHUNK_BYTES = 65_536

export type JsonlReadMode = 'hit' | 'incremental' | 'full'

export type ReadSyncFn = (
  fd: number,
  buffer: NodeJS.ArrayBufferView,
  offset: number,
  length: number,
  position: number | null
) => number

export interface IncrementalJsonlEntry<TState, TResult> {
  size: number
  sizeBig: bigint
  mtimeNs: bigint
  ctimeNs: bigint
  ino: bigint
  dev: bigint
  committedOffset: number
  committedPrefixHash: string
  state: TState
  result: TResult
  lastReadMode: JsonlReadMode
}

export interface IncrementalJsonlOptions<TState, TResult> {
  maxEntries?: number
  createState: (filePath: string) => TState
  cloneState: (state: TState) => TState
  feedLine: (state: TState, line: string) => void
  buildResult: (state: TState, filePath: string, mtimeMs: number, st: fs.BigIntStats) => TResult
  refreshHit?: (cached: TResult, mtimeMs: number, st: fs.BigIntStats) => TResult
  readSync?: ReadSyncFn
}

function readExact(
  fd: number,
  buf: Buffer,
  length: number,
  position: number,
  readFn: ReadSyncFn
): number {
  let total = 0
  while (total < length) {
    const n = readFn(fd, buf, total, length - total, position + total)
    if (n <= 0) break
    total += n
  }
  return total
}

function hashFilePrefix(
  fd: number,
  length: number,
  readFn: ReadSyncFn
): { digest: string; hasher: crypto.Hash } | null {
  const hasher = crypto.createHash('sha256')
  if (length <= 0) {
    return { digest: hasher.copy().digest('hex'), hasher }
  }
  const chunkBuf = Buffer.allocUnsafe(Math.min(HASH_CHUNK_BYTES, length))
  let pos = 0
  while (pos < length) {
    const want = Math.min(chunkBuf.length, length - pos)
    const got = readExact(fd, chunkBuf, want, pos, readFn)
    if (got !== want) return null
    hasher.update(got === chunkBuf.length ? chunkBuf : chunkBuf.subarray(0, got))
    pos += got
  }
  return { digest: hasher.copy().digest('hex'), hasher }
}

export class IncrementalJsonlCache<TState, TResult> {
  private readonly cache: LruCache<string, IncrementalJsonlEntry<TState, TResult>>
  private readonly opts: IncrementalJsonlOptions<TState, TResult>
  private readonly readFn: ReadSyncFn

  constructor(opts: IncrementalJsonlOptions<TState, TResult>) {
    this.opts = opts
    this.readFn = opts.readSync ?? fs.readSync
    this.cache = new LruCache(opts.maxEntries ?? 150)
  }

  get size(): number {
    return this.cache.size
  }

  clear(): void {
    this.cache.clear()
  }

  delete(filePath: string): boolean {
    return this.cache.delete(filePath)
  }

  getLastReadMode(filePath: string): JsonlReadMode | null {
    return this.cache.peek(filePath)?.lastReadMode ?? null
  }

  getEntryStats(filePath: string): { size: number; committedOffset: number; lastReadMode: JsonlReadMode } | null {
    const e = this.cache.peek(filePath)
    if (!e) return null
    return { size: e.size, committedOffset: e.committedOffset, lastReadMode: e.lastReadMode }
  }

  parse(filePath: string, mtimeMs: number): TResult | null {
    const st = statBigIntSafe(filePath)
    if (!st || !st.isFile()) return null
    const hit = this.cache.get(filePath)
    if (
      hit &&
      hit.sizeBig === st.size &&
      hit.mtimeNs === st.mtimeNs &&
      hit.ctimeNs === st.ctimeNs &&
      (hit.ino === 0n || st.ino === 0n || (hit.ino === st.ino && hit.dev === st.dev))
    ) {
      hit.lastReadMode = 'hit'
      return this.opts.refreshHit ? this.opts.refreshHit(hit.result, mtimeMs, st) : hit.result
    }

    let fd: number
    try {
      fd = fs.openSync(filePath, 'r')
    } catch {
      if (!hit) return null
      return this.opts.refreshHit ? this.opts.refreshHit(hit.result, mtimeMs, st) : hit.result
    }

    try {
      const fSt = fs.fstatSync(fd, { bigint: true })
      const fileSize = Number(fSt.size)
      let canIncremental = Boolean(
        hit &&
          hit.committedOffset > 0 &&
          hit.committedPrefixHash &&
          fSt.size > hit.sizeBig &&
          fileSize >= hit.committedOffset &&
          (hit.ino === 0n || fSt.ino === 0n || (hit.ino === fSt.ino && hit.dev === fSt.dev))
      )

      let verifiedPrefixHasher: crypto.Hash | null = null
      if (canIncremental && hit) {
        const verified = hashFilePrefix(fd, hit.committedOffset, this.readFn)
        if (!verified || verified.digest !== hit.committedPrefixHash) {
          canIncremental = false
        } else {
          verifiedPrefixHasher = verified.hasher
        }
      }

      const executeParse = (incremental: boolean, prefixHasher: crypto.Hash | null): TResult => {
        const mode: JsonlReadMode = incremental ? 'incremental' : 'full'
        // Parse transactionally onto a fresh/cloned state so a mid-parse error never mutates cached hit.state
        const state =
          incremental && hit ? this.opts.cloneState(hit.state) : this.opts.createState(filePath)
        const readStart = incremental && hit ? hit.committedOffset : 0

        const toRead = Math.max(0, fileSize - readStart)
        const deltaBuf = toRead > 0 ? Buffer.allocUnsafe(toRead) : Buffer.alloc(0)
        const actualRead = toRead > 0 ? readExact(fd, deltaBuf, toRead, readStart, this.readFn) : 0
        const isShortRead = actualRead < toRead
        if (isShortRead && incremental) {
          return executeParse(false, null)
        }
        const slice = isShortRead ? deltaBuf.subarray(0, actualRead) : deltaBuf

        const lastNl = slice.lastIndexOf(0x0a)
        let committedOffset = readStart
        if (lastNl >= 0) {
          const completeText = slice.subarray(0, lastNl + 1).toString('utf8')
          for (const line of completeText.split('\n')) {
            if (line) this.opts.feedLine(state, line)
          }
          committedOffset = readStart + lastNl + 1
        }

        let evalState = state
        const trailingStart = lastNl >= 0 ? lastNl + 1 : 0
        if (trailingStart < slice.length) {
          const trailingText = slice.subarray(trailingStart).toString('utf8').trim()
          if (trailingText) {
            evalState = this.opts.cloneState(state)
            this.opts.feedLine(evalState, trailingText)
          }
        }

        const result = this.opts.buildResult(evalState, filePath, mtimeMs, fSt)

        // Never commit incomplete/short-read data to cache so the next poll re-reads cleanly
        if (isShortRead) {
          this.cache.delete(filePath)
          return this.opts.refreshHit ? this.opts.refreshHit(result, mtimeMs, fSt) : result
        }

        let committedPrefixHash = ''
        if (committedOffset > 0) {
          if (incremental && prefixHasher) {
            if (lastNl >= 0) {
              prefixHasher.update(slice.subarray(0, lastNl + 1))
            }
            committedPrefixHash = prefixHasher.digest('hex')
          } else {
            committedPrefixHash = crypto
              .createHash('sha256')
              .update(slice.subarray(0, committedOffset))
              .digest('hex')
          }
        }

        this.cache.set(filePath, {
          size: fileSize,
          sizeBig: fSt.size,
          mtimeNs: fSt.mtimeNs,
          ctimeNs: fSt.ctimeNs,
          ino: fSt.ino,
          dev: fSt.dev,
          committedOffset,
          committedPrefixHash,
          state,
          result,
          lastReadMode: mode
        })
        return this.opts.refreshHit ? this.opts.refreshHit(result, mtimeMs, fSt) : result
      }

      return executeParse(canIncremental, verifiedPrefixHasher)
    } catch {
      this.cache.delete(filePath)
      if (!hit) return null
      return this.opts.refreshHit ? this.opts.refreshHit(hit.result, mtimeMs, st) : hit.result
    } finally {
      try {
        fs.closeSync(fd)
      } catch {
        /* ignore */
      }
    }
  }
}

export interface ExtraSessionTotals {
  input?: number
  cached?: number
  cacheWrite?: number
  output?: number
  reasoning?: number
  /** Optional per-model breakdown for date-unknown/cross-day aggregates. */
  byModel?: Array<{
    model?: string
    input?: number
    cached?: number
    cacheWrite?: number
    output?: number
    reasoning?: number
  }>
}

/**
 * Derives a session's authoritative `updatedAt` timestamp from recorded step/turn
 * or event timestamps, preventing background file/DB `mtime` touches on an idle
 * session from hijacking `updatedAt`, `running`, or `pickActiveSession`.
 * Falls back to `fallbackMtimeMs` only when no recorded timestamp exists.
 */
export function resolveEffectiveUpdatedAt(
  steps: readonly RawStep[],
  fallbackMtimeMs: number,
  lastEventTs = 0
): number {
  let maxStepTs = 0
  for (const s of steps) {
    if (s.endedAt > maxStepTs) maxStepTs = s.endedAt
    if (s.startedAt > maxStepTs) maxStepTs = s.startedAt
  }
  const recorded = Math.max(maxStepTs, Number.isFinite(lastEventTs) && lastEventTs > 0 ? lastEventTs : 0)
  return recorded > 0 ? recorded : fallbackMtimeMs
}

export function buildSessionMetrics(params: {
  source: AgentSource
  sessionId: string
  sessionIdAliases?: string[]
  title: string
  cwd?: string
  branch?: string
  model?: string
  updatedAt: number
  running?: boolean
  turnCount: number
  steps: RawStep[]
  skipCacheExpiryDetection?: boolean
  /** Explicitly logged model context window limit (tokens), ONLY when reported by the session log. */
  contextWindowTokens?: number
  /** False when latestContext / endContextTokens come from synthetic weights or aggregate session totals rather than real measured calls. */
  hasMeasuredContext?: boolean
  /** Session-level residual tokens reported without per-turn attribution (added only to totals, never fabricating steps or altering latestContext). */
  extraSessionTotals?: ExtraSessionTotals
  /** True when synthetic/aggregate steps cannot be reliably attributed to a single real date and model. */
  unattributableSteps?: boolean
}): SessionMetrics | null {
  const { steps } = params
  if (!steps.length && params.turnCount <= 0) return null

  const byTurn = new Map<number, RawStep[]>()
  let totIn = 0
  let totCached = 0
  let totWrite = 0
  let totOut = 0
  let totReas = 0
  let lastModel = params.model

  for (const st of steps) {
    totIn += Math.max(0, st.input)
    totCached += Math.max(0, st.cached)
    totWrite += Math.max(0, st.cacheWrite)
    totOut += Math.max(0, st.output)
    totReas += Math.max(0, st.reasoning)
    if (st.model) lastModel = st.model

    const tidx = Math.max(1, st.turnIndex)
    const list = byTurn.get(tidx)
    if (list) list.push(st)
    else byTurn.set(tidx, [st])
  }

  const turns: TurnMetric[] = []
  const sortedTurnNums = [...byTurn.keys()].sort((a, b) => a - b)
  const turnTimingByIndex = new Map<
    number,
    { ttftMs: number | null; timedOut: number; timedGenMs: number }
  >()
  let sessionTimedOut = 0
  let sessionTimedGenMs = 0

  for (const tidx of sortedTurnNums) {
    const grp = byTurn.get(tidx) || []
    let tIn = 0
    let tCached = 0
    let tWrite = 0
    let tOut = 0
    let tReas = 0
    let startedAt = grp[0]?.startedAt || 0
    let endedAt = grp[0]?.endedAt || 0
    let tModel = grp[0]?.model
    let firstTtft: number | null = null
    let sumGenMs = 0
    let sumDurMs = 0
    let timedOut = 0
    let timedGenMs = 0
    let live = false

    for (const s of grp) {
      tIn += Math.max(0, s.input)
      tCached += Math.max(0, s.cached)
      tWrite += Math.max(0, s.cacheWrite)
      tOut += Math.max(0, s.output)
      tReas += Math.max(0, s.reasoning)
      if (s.startedAt > 0 && (startedAt === 0 || s.startedAt < startedAt)) startedAt = s.startedAt
      if (s.endedAt > endedAt) endedAt = s.endedAt
      if (s.model) tModel = s.model
      if (s.live) live = true
      if (firstTtft === null && s.ttftMs != null && Number.isFinite(s.ttftMs) && s.ttftMs >= 0) {
        firstTtft = s.ttftMs
      }
      if (s.durMs != null && s.durMs > 0) sumDurMs += s.durMs
      const gMs = effectiveGenMs(s.ttftMs, s.durMs, s.genMs)
      if (gMs != null && gMs > 0) {
        sumGenMs += gMs
        const stepOut = Math.max(0, s.output)
        if (stepOut > 0 && gMs >= MIN_STEP_GEN_MS) {
          const stepRate = stepOut / (gMs / 1000)
          if (Number.isFinite(stepRate) && stepRate <= MAX_PLAUSIBLE_TPS) {
            timedOut += stepOut
            timedGenMs += gMs
          }
        }
      }
    }

    const firstCall =
      grp.find((s) => Math.max(0, s.input) + Math.max(0, s.cached) + Math.max(0, s.cacheWrite) > 0) ||
      grp[0]
    const lastCall =
      [...grp]
        .reverse()
        .find(
          (s) =>
            Math.max(0, s.input) +
              Math.max(0, s.cached) +
              Math.max(0, s.cacheWrite) +
              Math.max(0, s.output) >
            0
        ) || grp[grp.length - 1]

    const entryInput = firstCall ? Math.max(0, firstCall.input) : 0
    const entryCached = firstCall ? Math.max(0, firstCall.cached) : 0
    const entryCacheWrite = firstCall ? Math.max(0, firstCall.cacheWrite) : 0
    const entryModel = firstCall?.model || tModel
    const endModel = lastCall?.model || tModel
    const lastCallPromptTokens = lastCall
      ? Math.max(0, lastCall.input) + Math.max(0, lastCall.cached) + Math.max(0, lastCall.cacheWrite)
      : 0
    // Only record endContextTokens when the final call actually reported prompt usage;
    // output-only rows must not masquerade as a shrunk full context footprint or trigger
    // summed-prompt fallback in cache-health detection.
    const endContextMeasured = Boolean(lastCall && lastCallPromptTokens > 0)
    const endContextTokens = endContextMeasured
      ? lastCallPromptTokens + visibleOutputTokens(lastCall!.output, lastCall!.reasoning)
      : undefined

    const tps = computeReliableTps(timedOut, timedGenMs)
    if (tps != null) {
      sessionTimedOut += timedOut
      sessionTimedGenMs += timedGenMs
    }
    turnTimingByIndex.set(tidx, {
      ttftMs: firstTtft,
      timedOut: tps != null ? timedOut : 0,
      timedGenMs: tps != null ? timedGenMs : 0
    })
    turns.push({
      turnIndex: tidx,
      startedAt,
      endedAt,
      model: tModel,
      ...(entryModel ? { entryModel } : {}),
      ...(endModel ? { endModel } : {}),
      input: tIn,
      cached: tCached,
      cacheWrite: tWrite,
      output: tOut,
      reasoning: tReas,
      ttftMs: firstTtft,
      genMs: timedGenMs > 0 ? timedGenMs : sumGenMs > 0 ? sumGenMs : null,
      durMs: sumDurMs > 0 ? sumDurMs : null,
      tps,
      live,
      entryInput,
      entryCached,
      entryCacheWrite,
      ...(endContextTokens !== undefined ? { endContextTokens } : { endContextMeasured: false })
    })
  }

  if (!params.skipCacheExpiryDetection) {
    annotateCacheExpiryTurns(turns)
    annotateTurnContextDeltas(turns)
  }

  const lastStep = steps[steps.length - 1]
  const latestContext: ContextSnapshot | null = lastStep
    ? {
        input: Math.max(0, lastStep.input),
        cached: Math.max(0, lastStep.cached),
        cacheWrite: Math.max(0, lastStep.cacheWrite),
        output: Math.max(0, lastStep.output),
        reasoning: Math.max(0, lastStep.reasoning),
        totalTokens:
          Math.max(0, lastStep.input) +
          Math.max(0, lastStep.cached) +
          Math.max(0, lastStep.cacheWrite) +
          Math.max(0, lastStep.output),
        cachePct: calcCachePct(lastStep.input, lastStep.cached, lastStep.cacheWrite)
      }
    : null

  const avgTps = computeReliableTps(sessionTimedOut, sessionTimedGenMs)

  const ttftTurns = turns.filter((t) => t.ttftMs != null)
  const avgTtftMs =
    ttftTurns.length > 0
      ? ttftTurns.reduce((s, t) => s + (t.ttftMs || 0), 0) / ttftTurns.length
      : null

  const turnsNewestFirst = [...turns].reverse().slice(0, 30)
  const effectiveTurnCount = Math.max(params.turnCount, turns.length)

  const extra = params.extraSessionTotals
  const extraIn = Math.max(0, Number(extra?.input || 0))
  const extraCached = Math.max(0, Number(extra?.cached || 0))
  const extraWrite = Math.max(0, Number(extra?.cacheWrite || 0))
  const extraOut = Math.max(0, Number(extra?.output || 0))
  const extraReas = Math.max(0, Number(extra?.reasoning || 0))

  const finalIn = totIn + extraIn
  const finalCached = totCached + extraCached
  const finalWrite = totWrite + extraWrite
  const finalOut = totOut + extraOut
  const finalTotReas = extraReas > 0 ? Math.min(finalOut, totReas + extraReas) : totReas

  // Aggregate ALL per-call / per-turn usage into compact (localDate, model) buckets BEFORE
  // truncating `turns` to 30 so multi-day, multi-model, and >30-turn sessions aggregate accurately.
  const bucketMap = new Map<string, UsageBucket>()
  const unattr: UnattributedUsage = {
    input: 0,
    cached: 0,
    cacheWrite: 0,
    output: 0,
    reasoning: 0,
    totalTokens: 0,
    turns: 0
  }
  const unattrModelMap = new Map<string, UnattributedModelUsage>()
  const addUnattrModel = (
    rawModel: string | undefined,
    sIn: number,
    sCached: number,
    sWrite: number,
    sOut: number,
    sReas: number
  ): void => {
    const inN = Math.max(0, Number(sIn || 0))
    const cachedN = Math.max(0, Number(sCached || 0))
    const writeN = Math.max(0, Number(sWrite || 0))
    const outN = Math.max(0, Number(sOut || 0))
    const reasN = Math.min(outN, Math.max(0, Number(sReas || 0)))
    const totN = inN + cachedN + writeN + outN
    if (totN <= 0) return
    const cleanModel = normalizeModelName(rawModel)
    const key = cleanModel || ''
    let entry = unattrModelMap.get(key)
    if (!entry) {
      entry = {
        ...(cleanModel ? { model: cleanModel } : {}),
        input: 0,
        cached: 0,
        cacheWrite: 0,
        output: 0,
        reasoning: 0,
        totalTokens: 0
      }
      unattrModelMap.set(key, entry)
    }
    entry.input += inN
    entry.cached += cachedN
    entry.cacheWrite += writeN
    entry.output += outN
    entry.reasoning += reasN
    entry.totalTokens += totN
  }
  const recordExtraUnattrModels = (): void => {
    const extraTot = extraIn + extraCached + extraWrite + extraOut
    if (extraTot <= 0) return
    if (Array.isArray(extra?.byModel) && extra.byModel.length > 0) {
      let sumIn = 0
      let sumCached = 0
      let sumWrite = 0
      let sumOut = 0
      let sumReas = 0
      for (const m of extra.byModel) {
        const mIn = Math.max(0, Number(m.input || 0))
        const mCached = Math.max(0, Number(m.cached || 0))
        const mWrite = Math.max(0, Number(m.cacheWrite || 0))
        const mOut = Math.max(0, Number(m.output || 0))
        const mReas = Math.max(0, Number(m.reasoning || 0))
        sumIn += mIn
        sumCached += mCached
        sumWrite += mWrite
        sumOut += mOut
        sumReas += mReas
        addUnattrModel(m.model || params.model, mIn, mCached, mWrite, mOut, mReas)
      }
      addUnattrModel(
        params.model,
        Math.max(0, extraIn - sumIn),
        Math.max(0, extraCached - sumCached),
        Math.max(0, extraWrite - sumWrite),
        Math.max(0, extraOut - sumOut),
        Math.max(0, extraReas - sumReas)
      )
    } else {
      addUnattrModel(params.model, extraIn, extraCached, extraWrite, extraOut, extraReas)
    }
  }

  const upsertBucket = (date: string, model: string | undefined): UsageBucket => {
    const cleanModel = normalizeModelName(model)
    const key = `${date}\0${cleanModel || ''}`
    let bucket = bucketMap.get(key)
    if (!bucket) {
      bucket = {
        date,
        ...(cleanModel ? { model: cleanModel } : {}),
        input: 0,
        cached: 0,
        cacheWrite: 0,
        output: 0,
        reasoning: 0,
        totalTokens: 0,
        turns: 0,
        calls: 0
      }
      bucketMap.set(key, bucket)
    }
    return bucket
  }

  if (params.unattributableSteps) {
    unattr.input = finalIn
    unattr.cached = finalCached
    unattr.cacheWrite = finalWrite
    unattr.output = finalOut
    unattr.reasoning = finalTotReas
    unattr.totalTokens = finalIn + finalCached + finalWrite + finalOut
    unattr.turns = effectiveTurnCount
    for (const st of steps) {
      addUnattrModel(st.model || params.model, st.input, st.cached, st.cacheWrite, st.output, st.reasoning)
    }
    recordExtraUnattrModels()
  } else {
    // Determine each turn's primary dated bucket (last dated step of that turn) so turn counts
    // and turn-level timing attach once without double-counting multi-call turns.
    const turnPrimaryKey = new Map<number, { date: string; model?: string }>()
    for (const tidx of sortedTurnNums) {
      const grp = byTurn.get(tidx) || []
      let chosenDate = ''
      let chosenModel: string | undefined
      for (const s of grp) {
        const sTs = s.endedAt > 0 ? s.endedAt : s.startedAt > 0 ? s.startedAt : 0
        if (sTs > 0) {
          chosenDate = toLocalDateKey(sTs)
          chosenModel = s.model || params.model
        }
      }
      if (chosenDate) {
        turnPrimaryKey.set(tidx, { date: chosenDate, model: chosenModel })
      } else {
        unattr.turns += 1
      }
    }

    for (const st of steps) {
      const sIn = Math.max(0, st.input)
      const sCached = Math.max(0, st.cached)
      const sWrite = Math.max(0, st.cacheWrite)
      const sOut = Math.max(0, st.output)
      const sReas = Math.max(0, st.reasoning)
      const sTot = sIn + sCached + sWrite + sOut
      const sTs = st.endedAt > 0 ? st.endedAt : st.startedAt > 0 ? st.startedAt : 0
      if (sTs <= 0) {
        unattr.input += sIn
        unattr.cached += sCached
        unattr.cacheWrite += sWrite
        unattr.output += sOut
        unattr.reasoning += sReas
        unattr.totalTokens += sTot
        addUnattrModel(st.model || params.model, sIn, sCached, sWrite, sOut, sReas)
        continue
      }
      const date = toLocalDateKey(sTs)
      const stepModel = st.model || params.model
      const b = upsertBucket(date, stepModel)
      b.input += sIn
      b.cached += sCached
      b.cacheWrite += sWrite
      b.output += sOut
      b.reasoning += sReas
      b.totalTokens += sTot
      b.calls += 1
    }

    for (const [tidx, target] of turnPrimaryKey.entries()) {
      const b = upsertBucket(target.date, target.model)
      const grp = byTurn.get(tidx) || []
      let explicitTurns: number | null = null
      for (const s of grp) {
        if (
          typeof s.representedTurns === 'number' &&
          Number.isFinite(s.representedTurns) &&
          s.representedTurns >= 0
        ) {
          const rounded = Math.round(s.representedTurns)
          explicitTurns = explicitTurns === null ? rounded : Math.max(explicitTurns, rounded)
        }
      }
      const stepTurns = explicitTurns !== null ? explicitTurns : 1
      b.turns += stepTurns
      const timing = turnTimingByIndex.get(tidx)
      if (timing) {
        if (timing.ttftMs != null && Number.isFinite(timing.ttftMs) && timing.ttftMs >= 0) {
          b.ttftSumMs = (b.ttftSumMs || 0) + timing.ttftMs
          b.ttftCount = (b.ttftCount || 0) + 1
        }
        if (timing.timedOut > 0 && timing.timedGenMs > 0) {
          b.timedOut = (b.timedOut || 0) + timing.timedOut
          b.timedGenMs = (b.timedGenMs || 0) + timing.timedGenMs
        }
      }
    }

    // For a single-bucket synthetic/aggregate session (same local day & model), keep bucket turn count
    // aligned with Live `effectiveTurnCount` even if fewer synthetic steps were emitted than turns.
    if (params.hasMeasuredContext === false && bucketMap.size === 1 && effectiveTurnCount > 0) {
      const onlyBucket = bucketMap.values().next().value as UsageBucket
      if (onlyBucket.turns < effectiveTurnCount) {
        onlyBucket.turns = effectiveTurnCount
      }
    }

    const extraTot = extraIn + extraCached + extraWrite + extraOut
    if (extraTot > 0) {
      unattr.input += extraIn
      unattr.cached += extraCached
      unattr.cacheWrite += extraWrite
      unattr.output += extraOut
      unattr.reasoning += Math.min(extraOut, extraReas)
      unattr.totalTokens += extraTot
      recordExtraUnattrModels()
    }
  }

  if (unattrModelMap.size > 0) {
    unattr.byModel = [...unattrModelMap.values()]
  }

  const usageBuckets = [...bucketMap.values()].sort((a, b) => {
    if (a.date !== b.date) return a.date < b.date ? -1 : 1
    return (a.model || '').localeCompare(b.model || '')
  })
  const hasUnattributed = unattr.totalTokens > 0

  const loggedContextWindow =
    params.hasMeasuredContext === false
      ? undefined
      : parsePositiveContextWindow(params.contextWindowTokens)
  const cleanAliases = Array.isArray(params.sessionIdAliases)
    ? [
        ...new Set(
          params.sessionIdAliases
            .map((a) => (typeof a === 'string' ? a.trim() : ''))
            .filter((a) => a && a.toLowerCase() !== params.sessionId.trim().toLowerCase())
        )
      ]
    : []

  return {
    key: `${params.source}:${params.sessionId}`,
    source: params.source,
    sessionId: params.sessionId,
    ...(cleanAliases.length ? { sessionIdAliases: cleanAliases } : {}),
    title: cleanTitle(params.title),
    cwd: params.cwd,
    branch: params.branch,
    model: lastModel,
    updatedAt: params.updatedAt,
    running: Boolean(params.running),
    turnCount: effectiveTurnCount,
    totals: {
      input: finalIn,
      cached: finalCached,
      cacheWrite: finalWrite,
      output: finalOut,
      reasoning: finalTotReas,
      totalTokens: finalIn + finalCached + finalWrite + finalOut,
      cachePct: calcCachePct(finalIn, finalCached, finalWrite)
    },
    latestTurn: turnsNewestFirst[0] || null,
    latestContext,
    avgTps: avgTps && Number.isFinite(avgTps) ? avgTps : null,
    avgTtftMs: avgTtftMs && Number.isFinite(avgTtftMs) ? avgTtftMs : null,
    turns: turnsNewestFirst,
    usageBuckets,
    ...(hasUnattributed ? { unattributedUsage: unattr } : {}),
    ...(loggedContextWindow !== undefined ? { contextWindowTokens: loggedContextWindow } : {}),
    ...(params.hasMeasuredContext === false ? { hasMeasuredContext: false } : {})
  }
}
