import { createRequire } from 'node:module'
import path from 'node:path'
import type { SessionMetrics } from '../protocol.ts'
import {
  LruCache,
  buildSessionMetrics,
  cloneSessionMetrics,
  defaultHomeDir,
  exactFsKey,
  extractCleanSessionTitle,
  normalizeModelName,
  parseAdapterPriorityQuery,
  resolveSessionTitle,
  sqlPrefixUpperBound,
  statSafe,
  type AdapterPriorityInput,
  type RawStep
} from './common.ts'

const req = createRequire(import.meta.url)

function dbSig(dbPath: string): string {
  const mainSt = statSafe(dbPath)
  if (!mainSt) return ''
  const walSt = statSafe(`${dbPath}-wal`)
  return `${mainSt.size}:${Math.round(mainSt.mtimeMs)}:${walSt?.size || 0}:${Math.round(walSt?.mtimeMs || 0)}`
}

const zcodeDbCache = new LruCache<
  string,
  { sig: string; cachedAt: number; hasRunning: boolean; sessions: SessionMetrics[] }
>(32)

export function defaultZcodeDbPath(homeDir = defaultHomeDir(), override?: string): string {
  if (override && override.trim()) return override.trim()
  const envDb = (process.env.ZCODE_DB_PATH ?? '').trim()
  if (envDb) return envDb
  return path.join(homeDir, '.zcode', 'cli', 'db', 'db.sqlite')
}

export function clearZcodeCache(): void {
  zcodeDbCache.clear()
}

interface ZcodeSessionRow {
  id: string
  directory?: string | null
  title?: string | null
  time_created?: number | null
  time_updated?: number | null
  parent_id?: string | null
}

interface ZcodeModelUsageRow {
  turn_id?: string | null
  provider_id?: string | null
  model_id?: string | null
  status?: string | null
  started_at?: number | null
  first_token_at?: number | null
  completed_at?: number | null
  duration_ms?: number | null
  time_to_first_token_ms?: number | null
  input_tokens?: number | null
  output_tokens?: number | null
  reasoning_tokens?: number | null
  cache_creation_input_tokens?: number | null
  cache_read_input_tokens?: number | null
  computed_total_tokens?: number | null
}

export function scanZcodeSessions(
  homeDir = defaultHomeDir(),
  dbOverride?: string,
  limit = 16,
  maxAgeMs = 30 * 86_400_000,
  priorityIds: AdapterPriorityInput = []
): SessionMetrics[] {
  const dbPath = defaultZcodeDbPath(homeDir, dbOverride)
  const mainSt = statSafe(dbPath)
  if (!mainSt || !mainSt.isFile()) return []

  const query = parseAdapterPriorityQuery(priorityIds)
  const sig = dbSig(dbPath)
  const cacheKey = `${exactFsKey(dbPath)}|${limit}|${maxAgeMs}|${query.cacheKey}`
  const hit = zcodeDbCache.get(cacheKey)
  if (hit && hit.sig === sig && (!hit.hasRunning || Date.now() - hit.cachedAt < 5_000)) {
    const nowMs = Date.now()
    return hit.sessions.map((s) =>
      cloneSessionMetrics(s, s.running && nowMs - s.updatedAt < 120_000)!
    )
  }

  const cutoff = Date.now() - maxAgeMs
  let db: any
  try {
    const { DatabaseSync } = req('node:sqlite') as { DatabaseSync: new (p: string, o: object) => any }
    db = new DatabaseSync(dbPath, { readOnly: true, timeout: 1000 })
  } catch {
    return []
  }

  try {
    const tables = db
      .prepare("SELECT name FROM sqlite_master WHERE type='table'")
      .all() as Array<{ name: string }>
    const names = new Set(tables.map((t) => t.name))
    if (!names.has('session') || !names.has('model_usage')) return []

    const sessions = db
      .prepare(
        `SELECT id, directory, title, time_created, time_updated, parent_id
         FROM session
         WHERE time_updated >= ? AND time_deleted IS NULL AND parent_id IS NULL
         ORDER BY time_updated DESC
         LIMIT ?`
      )
      .all(cutoff, limit) as ZcodeSessionRow[]

    if (query.allLower.length) {
      const seenExactLower = new Set(sessions.map((s) => s.id.toLowerCase()))
      const missingExactRaw: string[] = []
      const seenRawArg = new Set<string>()
      for (const rawId of query.allRaw) {
        const low = rawId.toLowerCase()
        if (seenExactLower.has(low)) continue
        if (!seenRawArg.has(rawId)) {
          seenRawArg.add(rawId)
          missingExactRaw.push(rawId)
        }
        if (!seenRawArg.has(low)) {
          seenRawArg.add(low)
          missingExactRaw.push(low)
        }
      }
      if (missingExactRaw.length) {
        const placeholders = missingExactRaw.map(() => '?').join(', ')
        const exactRows = db
          .prepare(
            `SELECT id, directory, title, time_created, time_updated, parent_id
             FROM session
             WHERE id IN (${placeholders}) AND time_deleted IS NULL`
          )
          .all(...missingExactRaw) as ZcodeSessionRow[]
        for (const row of exactRows) {
          const low = row.id.toLowerCase()
          if (!seenExactLower.has(low)) {
            seenExactLower.add(low)
            sessions.push(row)
          }
        }
      }

      const missingFlexForPrefix = query.flexibleRaw.filter(
        (rawId) => rawId.length >= 8 && !seenExactLower.has(rawId.toLowerCase())
      )
      if (missingFlexForPrefix.length) {
        const rangeStmt = db.prepare(
          `SELECT id, directory, title, time_created, time_updated, parent_id
           FROM session
           WHERE id >= ? AND id < ? AND time_deleted IS NULL
           ORDER BY id ASC
           LIMIT 2`
        )
        const tried = new Set<string>()
        for (const rawId of missingFlexForPrefix.slice(0, 12)) {
          for (const prefix of new Set([rawId, rawId.toLowerCase()])) {
            if (tried.has(prefix)) continue
            tried.add(prefix)
            const upper = sqlPrefixUpperBound(prefix)
            if (!upper) continue
            const prefRows = rangeStmt.all(prefix, upper) as ZcodeSessionRow[]
            for (const row of prefRows) {
              const low = row.id.toLowerCase()
              if (!seenExactLower.has(low)) {
                seenExactLower.add(low)
                sessions.push(row)
              }
            }
          }
        }
      }
    }

    const usageStmt = db.prepare(
      `SELECT turn_id, provider_id, model_id, status, started_at, first_token_at,
              completed_at, duration_ms, time_to_first_token_ms,
              input_tokens, output_tokens, reasoning_tokens,
              cache_creation_input_tokens, cache_read_input_tokens, computed_total_tokens
       FROM model_usage
       WHERE session_id = ?
       ORDER BY started_at ASC, rowid ASC`
    )

    const nowMs = Date.now()
    const out: SessionMetrics[] = []
    for (const sess of sessions) {
      const rows = usageStmt.all(sess.id) as ZcodeModelUsageRow[]
      const turnMap = new Map<string, number>()
      let turnCounter = 0
      let model: string | undefined
      let latestUpdated = Number(sess.time_updated || 0)
      let hasRunningCall = false
      const steps: RawStep[] = []

      for (const r of rows) {
        const startedAt = Number(r.started_at || 0)
        const completedAt = Number(r.completed_at || 0)
        const firstTokAt = Number(r.first_token_at || 0)
        const rowEnd = completedAt || firstTokAt || startedAt
        if (rowEnd > latestUpdated) latestUpdated = rowEnd

        const isLive = r.status === 'running' && startedAt > 0 && nowMs - startedAt < 120_000
        if (isLive) hasRunningCall = true

        const stepModel = normalizeModelName(r.model_id, r.provider_id)
        if (stepModel) model = stepModel

        const rawIn = Math.max(0, Number(r.input_tokens || 0))
        const cached = Math.max(0, Number(r.cache_read_input_tokens || 0))
        const cacheWrite = Math.max(0, Number(r.cache_creation_input_tokens || 0))
        const rawOut = Math.max(0, Number(r.output_tokens || 0))
        const reasoning = Math.max(0, Number(r.reasoning_tokens || 0))
        const output = Math.max(rawOut, reasoning)
        const computedTotal = Math.max(0, Number(r.computed_total_tokens || 0))

        // In ZCode model_usage, input_tokens includes cache_read + cache_creation (computed_total = input + output).
        let input = rawIn
        if (
          cached + cacheWrite > 0 &&
          rawIn >= cached + cacheWrite &&
          (computedTotal <= 0 || Math.abs(computedTotal - (rawIn + output)) <= 2)
        ) {
          input = Math.max(0, rawIn - cached - cacheWrite)
        }

        if (input + cached + cacheWrite + output <= 0 && !isLive) continue

        let turnIndex: number
        const tid = typeof r.turn_id === 'string' && r.turn_id.trim() ? r.turn_id.trim() : ''
        if (tid) {
          const existing = turnMap.get(tid)
          if (existing !== undefined) {
            turnIndex = existing
          } else {
            turnCounter++
            turnMap.set(tid, turnCounter)
            turnIndex = turnCounter
          }
        } else {
          turnCounter++
          turnIndex = turnCounter
        }

        const ttftMs =
          typeof r.time_to_first_token_ms === 'number' &&
          Number.isFinite(r.time_to_first_token_ms) &&
          r.time_to_first_token_ms >= 0
            ? r.time_to_first_token_ms
            : firstTokAt > 0 && startedAt > 0 && firstTokAt >= startedAt
              ? firstTokAt - startedAt
              : null
        const durMs =
          typeof r.duration_ms === 'number' && Number.isFinite(r.duration_ms) && r.duration_ms > 0
            ? r.duration_ms
            : completedAt > 0 && startedAt > 0 && completedAt >= startedAt
              ? completedAt - startedAt
              : null
        const genMs =
          firstTokAt > 0 && completedAt > firstTokAt
            ? completedAt - firstTokAt
            : durMs != null && ttftMs != null && durMs > ttftMs
              ? durMs - ttftMs
              : durMs

        steps.push({
          turnIndex,
          startedAt,
          endedAt: rowEnd,
          model: stepModel || model,
          input,
          cached,
          cacheWrite,
          output,
          reasoning,
          ttftMs,
          durMs,
          genMs,
          live: isLive
        })
      }

      const built = buildSessionMetrics({
        source: 'zcode',
        sessionId: sess.id,
        title: resolveSessionTitle(
          extractCleanSessionTitle(sess.title),
          sess.directory || undefined,
          `ZCode ${sess.id.slice(0, 8)}`
        ),
        cwd: sess.directory || undefined,
        model,
        updatedAt: latestUpdated,
        running: hasRunningCall || (latestUpdated > 0 && nowMs - latestUpdated < 8000),
        turnCount: turnCounter,
        steps
      })
      if (built) out.push(built)
    }

    zcodeDbCache.set(cacheKey, {
      sig,
      cachedAt: Date.now(),
      hasRunning: out.some((s) => s.running),
      sessions: out
    })
    return out.map((s) => cloneSessionMetrics(s)!)
  } catch {
    return []
  } finally {
    try {
      db.close()
    } catch {
      /* ignore */
    }
  }
}
