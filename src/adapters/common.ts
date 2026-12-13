import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { annotateCacheExpiryTurns } from '../cache-health.ts'
import {
  calcCachePct,
  type AgentSource,
  type ContextSnapshot,
  type SessionMetrics,
  type TurnMetric
} from '../protocol.ts'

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

export function isPathInside(target?: string | null, root?: string | null): boolean {
  const t = normFsPath(target)
  const r = normFsPath(root)
  if (!t || !r) return false
  return t === r || t.startsWith(`${r}/`)
}

export function normalizeModelName(raw?: string | null): string | undefined {
  let m = String(raw || '').trim()
  if (!m || m === '<synthetic>' || m === 'unknown') return undefined
  m = m
    .replace(/\[\d+[km]\]$/i, '')
    .replace(/:(free|beta|latest)$/i, '')
    .replace(/@[a-z0-9-]+$/i, '')
  if (m.includes('/')) {
    const parts = m.split('/').filter(Boolean)
    m = parts[parts.length - 1] || m
  }
  m = m.replace(/-\d{4}-\d{2}-\d{2}$/, '').replace(/-20\d{6}$/, '')
  return m
}

export function cleanTitle(raw?: string | null, fallback = '未命名会话'): string {
  const s = String(raw || '')
    .replace(/\s+/g, ' ')
    .trim()
  if (!s) return fallback
  return s.length > 48 ? `${s.slice(0, 47)}…` : s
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
  title: string
  cwd?: string
  branch?: string
  model?: string
  updatedAt: number
  running?: boolean
  turnCount: number
  steps: RawStep[]
  skipCacheExpiryDetection?: boolean
  /** Session-level residual tokens reported without per-turn attribution (added only to totals, never fabricating steps or altering latestContext). */
  extraSessionTotals?: ExtraSessionTotals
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
    const endContextTokens = lastCall
      ? Math.max(0, lastCall.input) +
        Math.max(0, lastCall.cached) +
        Math.max(0, lastCall.cacheWrite) +
        visibleOutputTokens(lastCall.output, lastCall.reasoning)
      : 0

    const tps = computeReliableTps(timedOut, timedGenMs)
    if (tps != null) {
      sessionTimedOut += timedOut
      sessionTimedGenMs += timedGenMs
    }
    turns.push({
      turnIndex: tidx,
      startedAt,
      endedAt,
      model: tModel,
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
      endContextTokens
    })
  }

  if (!params.skipCacheExpiryDetection) {
    annotateCacheExpiryTurns(turns)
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
  const finalIn = totIn + Math.max(0, Number(extra?.input || 0))
  const finalCached = totCached + Math.max(0, Number(extra?.cached || 0))
  const finalWrite = totWrite + Math.max(0, Number(extra?.cacheWrite || 0))
  const finalOut = totOut + Math.max(0, Number(extra?.output || 0))
  const extraReas = Math.max(0, Number(extra?.reasoning || 0))
  const finalTotReas = extraReas > 0 ? Math.min(finalOut, totReas + extraReas) : totReas

  return {
    key: `${params.source}:${params.sessionId}`,
    source: params.source,
    sessionId: params.sessionId,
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
    turns: turnsNewestFirst
  }
}
