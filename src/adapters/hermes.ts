import fs from 'node:fs'
import { createRequire } from 'node:module'
import path from 'node:path'
import { toLocalDateKey, type SessionMetrics } from '../protocol.ts'
import {
  DirectoryDiscoveryCache,
  IncrementalJsonlCache,
  InternalFileIdIndex,
  LruCache,
  buildSessionMetrics,
  cloneSessionMetrics,
  defaultHomeDir,
  exactFsKey,
  extractCleanSessionTitle,
  extractCleanTitleFromParts,
  matchesPriorityQueryId,
  normFsPath,
  normalizeModelName,
  parseAdapterPriorityQuery,
  parseIsoMs,
  parsePositiveContextWindow,
  resolveEffectiveUpdatedAt,
  resolveSessionTitle,
  rootsCacheKey,
  selectPriorityFiles,
  sqlPrefixUpperBound,
  statSafe,
  walkFiles,
  type AdapterPriorityInput,
  type ExtraSessionTotals,
  type RawStep
} from './common.ts'

const req = createRequire(import.meta.url)

interface ExtractedUsage {
  input: number
  cached: number
  cacheWrite: number
  output: number
  reasoning: number
  hasBreakdown: boolean
}

function num(v: unknown): number {
  const n = Number(v)
  return Number.isFinite(n) && n > 0 ? n : 0
}

function parseJsonObj(v: unknown): Record<string, unknown> | null {
  if (!v) return null
  if (typeof v === 'object' && !Array.isArray(v)) return v as Record<string, unknown>
  if (typeof v === 'string') {
    const t = v.trim()
    if (!t || (!t.startsWith('{') && !t.startsWith('['))) return null
    try {
      const parsed = JSON.parse(t)
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>
      }
    } catch {
      return null
    }
  }
  return null
}

function firstText(content: unknown): string {
  if (typeof content === 'string') return content.trim()
  if (!Array.isArray(content)) return ''
  for (const part of content) {
    if (typeof part === 'string' && part.trim()) return part.trim()
    if (part && typeof part === 'object') {
      const rec = part as Record<string, unknown>
      if (typeof rec.text === 'string' && rec.text.trim()) return rec.text.trim()
    }
  }
  return ''
}

function extractUsageFields(raw: Record<string, unknown> | null | undefined): ExtractedUsage {
  if (!raw) {
    return { input: 0, cached: 0, cacheWrite: 0, output: 0, reasoning: 0, hasBreakdown: false }
  }

  const promptDetails = parseJsonObj(raw.prompt_tokens_details) || parseJsonObj(raw.input_tokens_details)
  const completionDetails =
    parseJsonObj(raw.completion_tokens_details) || parseJsonObj(raw.output_tokens_details)

  const cached =
    num(raw.cache_read_tokens) ||
    num(raw.cache_read_input_tokens) ||
    num(raw.cached_tokens) ||
    num(raw.cached_input_tokens) ||
    num(raw.cacheRead) ||
    num(promptDetails?.cached_tokens)

  const cacheWrite =
    num(raw.cache_write_tokens) ||
    num(raw.cache_creation_tokens) ||
    num(raw.cache_creation_input_tokens) ||
    num(raw.cacheWrite)

  const explicitInput = num(raw.input_tokens) || num(raw.input)
  const promptTotal = num(raw.prompt_tokens)

  let input = explicitInput
  if (input === 0 && promptTotal > 0) {
    // OpenAI-style prompt_tokens includes cached tokens
    input = Math.max(0, promptTotal - cached - cacheWrite)
  }

  const reasoning =
    num(raw.reasoning_tokens) ||
    num(raw.thinking_tokens) ||
    num(raw.reasoning) ||
    num(completionDetails?.reasoning_tokens)

  const rawOutput = num(raw.output_tokens) || num(raw.completion_tokens) || num(raw.output)
  // Hermes CanonicalUsage.output_tokens already includes reasoning_tokens when both are reported;
  // only fall back to reasoning if rawOutput is 0.
  const output = rawOutput > 0 ? Math.max(rawOutput, reasoning) : reasoning

  const hasBreakdown = input + cached + cacheWrite + output > 0
  return { input, cached, cacheWrite, output, reasoning, hasBreakdown }
}

function extractCwdFromObj(obj: Record<string, unknown> | null | undefined): string | undefined {
  if (!obj) return undefined
  for (const key of ['cwd', 'working_dir', 'workingDirectory', 'workspace_path', 'workspacePath', 'directory', 'project_dir']) {
    const v = obj[key]
    if (typeof v === 'string' && v.trim()) return v.trim()
  }
  return undefined
}

function extractBranchFromObj(obj: Record<string, unknown> | null | undefined): string | undefined {
  if (!obj) return undefined
  for (const key of ['branch', 'git_branch', 'gitBranch']) {
    const v = obj[key]
    if (typeof v === 'string' && v.trim()) return v.trim()
  }
  const git = parseJsonObj(obj.git)
  if (git && typeof git.branch === 'string' && git.branch.trim()) return git.branch.trim()
  return undefined
}

function extractContextWindowFromObj(obj: Record<string, unknown> | null | undefined): number | undefined {
  if (!obj) return undefined
  for (const key of ['model_context_window', 'context_window', 'context_length', 'max_context_tokens']) {
    const parsed = parsePositiveContextWindow(obj[key])
    if (parsed !== undefined) return parsed
  }
  return undefined
}

function dbSig(dbPath: string): string {
  const mainSt = statSafe(dbPath)
  if (!mainSt) return ''
  const walSt = statSafe(`${dbPath}-wal`)
  return `${mainSt.size}:${Math.round(mainSt.mtimeMs)}:${walSt?.size || 0}:${Math.round(walSt?.mtimeMs || 0)}`
}

function isHermesSessionFile(p: string): boolean {
  const base = path.basename(p).toLowerCase()
  if (base === '.sessions.json' || base === 'sessions.json' || base === 'config.json') return false
  return /\.(jsonl|json)$/i.test(p)
}

/**
 * Discovers Hermes DB files, session directories, and explicit single-file overrides
 * in O(roots + profiles) without walking/statting all 1,000+ session files on every poll.
 */
function discoverHermesSourceLayout(
  homeDir = defaultHomeDir(),
  override?: string
): { dbPaths: string[]; sessionDirs: string[]; singleSessionFiles: string[] } {
  const dbPaths: string[] = []
  const sessionDirs: string[] = []
  const singleSessionFiles: string[] = []
  const seenDb = new Set<string>()
  const seenDirs = new Set<string>()
  const seenSingle = new Set<string>()

  const addDb = (p: string) => {
    const norm = exactFsKey(p)
    if (!norm || seenDb.has(norm)) return
    const st = statSafe(p)
    if (st?.isFile() && st.size > 0) {
      seenDb.add(norm)
      dbPaths.push(p)
    }
  }

  const addSessionDir = (d: string) => {
    const norm = exactFsKey(d)
    if (!norm || seenDirs.has(norm)) return
    if (statSafe(d)?.isDirectory()) {
      seenDirs.add(norm)
      sessionDirs.push(d)
    }
  }

  const addSingleFile = (p: string) => {
    if (!isHermesSessionFile(p)) return
    const norm = exactFsKey(p)
    if (!norm || seenSingle.has(norm)) return
    const st = statSafe(p)
    if (st?.isFile() && st.size > 0) {
      seenSingle.add(norm)
      singleSessionFiles.push(p)
    }
  }

  const scanRoot = (rootDir: string) => {
    if (!statSafe(rootDir)?.isDirectory()) return
    addDb(path.join(rootDir, 'state.db'))
    addSessionDir(path.join(rootDir, 'sessions'))

    const profilesDir = path.join(rootDir, 'profiles')
    if (statSafe(profilesDir)?.isDirectory()) {
      let entries: fs.Dirent[] = []
      try {
        entries = fs.readdirSync(profilesDir, { withFileTypes: true })
      } catch {
        entries = []
      }
      for (const ent of entries) {
        if (!ent.isDirectory()) continue
        const pRoot = path.join(profilesDir, ent.name)
        addDb(path.join(pRoot, 'state.db'))
        addSessionDir(path.join(pRoot, 'sessions'))
      }
    }
  }

  if (override && override.trim()) {
    const target = override.trim()
    const st = statSafe(target)
    if (st?.isFile()) {
      if (/\.(db|sqlite|sqlite3)$/i.test(target)) addDb(target)
      else if (/\.(jsonl|json)$/i.test(target)) addSingleFile(target)
      else addDb(target)
    } else if (st?.isDirectory()) {
      scanRoot(target)
      // Treat the override directory itself as a flat sessions directory only when no standard layout exists.
      if (dbPaths.length === 0 && sessionDirs.length === 0) {
        addSessionDir(target)
      }
    }
    return { dbPaths, sessionDirs, singleSessionFiles }
  }

  const roots: string[] = []
  const isDefaultHome = normFsPath(homeDir) === normFsPath(defaultHomeDir())
  if (isDefaultHome) {
    const envHome = (process.env.HERMES_HOME ?? '').trim()
    if (envHome) roots.push(envHome)
  }
  roots.push(path.join(homeDir, '.hermes'))
  if (process.platform === 'win32') {
    const localApp = isDefaultHome
      ? process.env.LOCALAPPDATA || path.join(homeDir, 'AppData', 'Local')
      : path.join(homeDir, 'AppData', 'Local')
    roots.push(path.join(localApp, 'hermes'))
  }

  const seenRoots = new Set<string>()
  for (const r of roots) {
    const norm = exactFsKey(r)
    if (!norm || seenRoots.has(norm)) continue
    seenRoots.add(norm)
    scanRoot(r)
  }

  return { dbPaths, sessionDirs, singleSessionFiles }
}

export function discoverHermesSources(
  homeDir = defaultHomeDir(),
  override?: string
): { dbPaths: string[]; sessionFiles: string[] } {
  const { dbPaths, sessionDirs, singleSessionFiles } = discoverHermesSourceLayout(homeDir, override)
  const sessionFiles: string[] = [...singleSessionFiles]
  const seenFiles = new Set<string>(singleSessionFiles.map(normFsPath))
  for (const dir of sessionDirs) {
    for (const f of walkFiles(dir, isHermesSessionFile)) {
      const norm = normFsPath(f)
      if (!norm || seenFiles.has(norm)) continue
      const st = statSafe(f)
      if (st?.isFile() && st.size > 0) {
        seenFiles.add(norm)
        sessionFiles.push(f)
      }
    }
  }
  return { dbPaths, sessionFiles }
}

function distributeByWeights(total: number, weights: number[]): number[] {
  if (!weights.length || total <= 0) return weights.map(() => 0)
  const sumW = weights.reduce((a, b) => a + b, 0)
  if (sumW <= 0) {
    const out = weights.map(() => 0)
    out[out.length - 1] = total
    return out
  }
  const out: number[] = []
  let assigned = 0
  for (let i = 0; i < weights.length; i++) {
    if (i === weights.length - 1) {
      out.push(Math.max(0, total - assigned))
    } else {
      const share = Math.floor((total * weights[i]) / sumW)
      out.push(share)
      assigned += share
    }
  }
  return out
}

const hermesDbCache = new LruCache<
  string,
  { sig: string; cachedAt: number; hasRunning: boolean; sessions: SessionMetrics[] }
>(32)

export function scanHermesDb(
  dbPath: string,
  limit = 24,
  maxAgeMs = 30 * 86_400_000,
  priorityIds: AdapterPriorityInput = []
): SessionMetrics[] {
  const mainSt = statSafe(dbPath)
  if (!mainSt || !mainSt.isFile()) return []

  const query = parseAdapterPriorityQuery(priorityIds)
  const sig = dbSig(dbPath)
  const cacheKey = `${exactFsKey(dbPath)}|${limit}|${maxAgeMs}|${query.cacheKey}`
  const hit = hermesDbCache.get(cacheKey)
  if (hit && hit.sig === sig && (!hit.hasRunning || Date.now() - hit.cachedAt < 10_000)) {
    const nowMs = Date.now()
    return hit.sessions.map((s) =>
      cloneSessionMetrics(s, s.running && nowMs - s.updatedAt < 15_000)!
    )
  }

  const walSt = statSafe(`${dbPath}-wal`)
  const dbMtimeMs = Math.round(Math.max(mainSt.mtimeMs, walSt?.mtimeMs || 0))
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
    const tableNames = new Set(tables.map((t) => t.name))
    if (!tableNames.has('sessions')) return []

    const sessCols = new Set(
      (db.prepare('PRAGMA table_info(sessions)').all() as Array<{ name: string }>).map((c) => c.name)
    )
    const idCol = sessCols.has('id') ? 'id' : sessCols.has('session_id') ? 'session_id' : ''
    if (!idCol) return []

    const wantedSessCols = [
      idCol,
      'source',
      'title',
      'name',
      'model',
      'model_config',
      'model_context_window',
      'context_window',
      'context_length',
      'max_context_tokens',
      'metadata',
      'cwd',
      'working_dir',
      'workspace_path',
      'directory',
      'branch',
      'git_branch',
      'started_at',
      'ended_at',
      'last_activity_at',
      'updated_at',
      'message_count',
      'input_tokens',
      'output_tokens',
      'prompt_tokens',
      'completion_tokens',
      'cache_read_tokens',
      'cache_write_tokens',
      'cache_creation_tokens',
      'cached_tokens',
      'reasoning_tokens'
    ].filter((c, i, arr) => sessCols.has(c) && arr.indexOf(c) === i)

    const hasMessages = tableNames.has('messages')
    let msgStmt: any = null
    let msgTsCol = ''
    if (hasMessages) {
      const msgCols = new Set(
        (db.prepare('PRAGMA table_info(messages)').all() as Array<{ name: string }>).map((c) => c.name)
      )
      if (msgCols.has('session_id')) {
        msgTsCol = msgCols.has('timestamp') ? 'timestamp' : msgCols.has('created_at') ? 'created_at' : ''
        const wantedMsgSelect = [
          'id',
          'role',
          'content',
          'timestamp',
          'created_at',
          'model',
          'token_count',
          'input_tokens',
          'output_tokens',
          'prompt_tokens',
          'completion_tokens',
          'cache_read_tokens',
          'cache_write_tokens',
          'cache_creation_tokens',
          'cached_tokens',
          'reasoning_tokens',
          'ttft_ms',
          'first_token_ms',
          'duration_ms',
          'latency_ms',
          'usage',
          'metadata'
        ]
          .filter((c) => msgCols.has(c))
          .map((c) => (c === 'content' ? 'SUBSTR(content, 1, 600) AS content' : c))
        const msgOrder = msgCols.has('id')
          ? 'id ASC'
          : msgTsCol
            ? `${msgTsCol} ASC`
            : 'rowid ASC'
        msgStmt = db.prepare(
          `SELECT ${wantedMsgSelect.join(', ')} FROM messages WHERE session_id = ? ORDER BY ${msgOrder}`
        )
      }
    }

    const orderCandidates = ['last_activity_at', 'updated_at', 'ended_at', 'started_at']
      .filter((c) => sessCols.has(c))
      .map((c) => `s.${c}`)
    const maxMsgSubquery = msgTsCol
      ? `(SELECT MAX(m.${msgTsCol}) FROM messages m WHERE m.session_id = s.${idCol})`
      : ''
    const tsOrderParts = [
      ...(maxMsgSubquery ? [maxMsgSubquery] : []),
      ...orderCandidates
    ]
    const tsOrderExpr =
      tsOrderParts.length > 1
        ? `COALESCE(${tsOrderParts.join(', ')}) DESC`
        : tsOrderParts.length === 1
          ? `${tsOrderParts[0]} DESC`
          : 's.rowid DESC'
    const openFirstExpr = sessCols.has('ended_at') ? 'CASE WHEN s.ended_at IS NULL THEN 0 ELSE 1 END ASC, ' : ''

    const fetchLimit = Math.max(limit * 4, 200)
    const selectList = wantedSessCols.map((c) => `s.${c}`).join(', ')
    const sessionRows = db
      .prepare(`SELECT ${selectList} FROM sessions s ORDER BY ${openFirstExpr}${tsOrderExpr} LIMIT ?`)
      .all(fetchLimit) as Array<Record<string, unknown>>

    if (query.allLower.length) {
      const seenRowIds = new Set(sessionRows.map((r) => String(r[idCol] || '').trim().toLowerCase()))
      // Determine missing exact IDs strictly by equality (never suppressed by a longer prefix hit).
      const missingExactRaw: string[] = []
      const seenArg = new Set<string>()
      for (const rawId of query.allRaw) {
        const low = rawId.toLowerCase()
        if (seenRowIds.has(low)) continue
        if (!seenArg.has(rawId)) {
          seenArg.add(rawId)
          missingExactRaw.push(rawId)
        }
        if (!seenArg.has(low)) {
          seenArg.add(low)
          missingExactRaw.push(low)
        }
      }

      if (missingExactRaw.length) {
        // Indexed primary-key exact lookup (no lower(id) table scan)
        const placeholders = missingExactRaw.map(() => '?').join(', ')
        const exactRows = db
          .prepare(`SELECT ${selectList} FROM sessions s WHERE s.${idCol} IN (${placeholders})`)
          .all(...missingExactRaw) as Array<Record<string, unknown>>
        for (const r of exactRows) {
          const rid = String(r[idCol] || '').trim().toLowerCase()
          if (rid && !seenRowIds.has(rid)) {
            seenRowIds.add(rid)
            sessionRows.push(r)
          }
        }
      }

      // Indexed prefix range lookup ONLY for flexible IDs >= 8 chars with no exact match
      const missingFlexForPrefix = query.flexibleRaw.filter(
        (rawId) => rawId.length >= 8 && !seenRowIds.has(rawId.toLowerCase())
      )
      if (missingFlexForPrefix.length) {
        const rangeStmt = db.prepare(
          `SELECT ${selectList} FROM sessions s WHERE s.${idCol} >= ? AND s.${idCol} < ? ORDER BY s.${idCol} ASC LIMIT 2`
        )
        const triedRanges = new Set<string>()
        for (const rawId of missingFlexForPrefix.slice(0, 12)) {
          for (const candidatePrefix of new Set([rawId, rawId.toLowerCase()])) {
            if (triedRanges.has(candidatePrefix)) continue
            triedRanges.add(candidatePrefix)
            const upper = sqlPrefixUpperBound(candidatePrefix)
            if (!upper) continue
            const prefRows = rangeStmt.all(candidatePrefix, upper) as Array<Record<string, unknown>>
            for (const r of prefRows) {
              const rid = String(r[idCol] || '').trim().toLowerCase()
              if (rid && !seenRowIds.has(rid)) {
                seenRowIds.add(rid)
                sessionRows.push(r)
              }
            }
          }
        }
      }
    }

    const cutoff = Date.now() - maxAgeMs
    const out: SessionMetrics[] = []

    for (const row of sessionRows) {
      const sessionId = String(row[idCol] || '').trim()
      if (!sessionId) continue
      const isPrioritySession = query.allLower.length > 0 && matchesPriorityQueryId(sessionId, query)

      const startedAt = parseIsoMs(row.started_at)
      const endedAt = parseIsoMs(row.ended_at)
      const lastActivityAt = parseIsoMs(row.last_activity_at)
      const updatedAtRaw = parseIsoMs(row.updated_at)
      let latestUpdated = Math.max(lastActivityAt, updatedAtRaw, endedAt, startedAt)

      const modelCfg = parseJsonObj(row.model_config)
      const metaObj = parseJsonObj(row.metadata)
      let model =
        normalizeModelName(typeof row.model === 'string' ? row.model : undefined) ||
        normalizeModelName(typeof modelCfg?.model === 'string' ? modelCfg.model : undefined)
      const cwd =
        extractCwdFromObj(row) || extractCwdFromObj(metaObj) || extractCwdFromObj(modelCfg)
      const branch =
        extractBranchFromObj(row) || extractBranchFromObj(metaObj) || extractBranchFromObj(modelCfg)
      let contextWindowTokens =
        extractContextWindowFromObj(row) ||
        extractContextWindowFromObj(modelCfg) ||
        extractContextWindowFromObj(metaObj)
      let contextWindowModel = contextWindowTokens !== undefined ? model : undefined
      let title =
        extractCleanSessionTitle(typeof row.title === 'string' ? row.title : undefined) ||
        extractCleanSessionTitle(typeof row.name === 'string' ? row.name : undefined) ||
        ''

      const sessUsage = extractUsageFields(row)
      const msgRows = msgStmt ? (msgStmt.all(sessionId) as Array<Record<string, unknown>>) : []

      let turnCount = 0
      let prevTriggerTs = startedAt
      const recordedMsgDates = new Set<string>()
      const msgSteps: RawStep[] = []
      const fallbackTurns: Array<{
        turnIndex: number
        startedAt: number
        endedAt: number
        model?: string
        weight: number
        ttftMs: number | null
        durMs: number | null
      }> = []

      for (const m of msgRows) {
        const role = String(m.role || '').toLowerCase()
        const ts = parseIsoMs(m.timestamp) || parseIsoMs(m.created_at)
        if (ts > 0) recordedMsgDates.add(toLocalDateKey(ts))
        if (ts > latestUpdated) latestUpdated = ts

        if (role === 'user') {
          turnCount += 1
          if (!title) {
            const cleaned = extractCleanTitleFromParts(m.content)
            if (cleaned) title = cleaned
          }
          if (ts > 0) prevTriggerTs = ts
          continue
        }

        if (role === 'tool') {
          if (ts > 0) prevTriggerTs = ts
          continue
        }

        if (role !== 'assistant') continue

        const mMeta = parseJsonObj(m.metadata)
        const mUsageObj = parseJsonObj(m.usage) || parseJsonObj(mMeta?.usage)
        const uFromCols = extractUsageFields(m)
        const uFromJson = extractUsageFields(mUsageObj)
        const u = uFromJson.hasBreakdown ? uFromJson : uFromCols

        const mModel =
          normalizeModelName(typeof m.model === 'string' ? m.model : undefined) ||
          normalizeModelName(typeof mMeta?.model === 'string' ? mMeta.model : undefined)
        if (mModel) {
          if (model && model.toLowerCase() !== mModel.toLowerCase()) {
            contextWindowTokens = undefined
            contextWindowModel = undefined
          }
          model = mModel
        }
        const mWin = extractContextWindowFromObj(mMeta) || extractContextWindowFromObj(m)
        if (mWin !== undefined) {
          contextWindowTokens = mWin
          contextWindowModel = mModel || model
        }

        const rawTtft =
          num(m.ttft_ms) || num(m.first_token_ms) || num(mMeta?.ttft_ms) || num(mMeta?.ttftMs)
        const ttftMs = rawTtft > 0 ? rawTtft : null
        const explicitDur =
          num(m.duration_ms) || num(m.latency_ms) || num(mMeta?.duration_ms) || num(mMeta?.durationMs)
        const hopDur =
          ts > 0 && prevTriggerTs > 0 && ts > prevTriggerTs && ts - prevTriggerTs <= 300_000
            ? ts - prevTriggerTs
            : null
        const durMs = explicitDur > 0 ? explicitDur : hopDur

        const tIdx = Math.max(1, turnCount)
        if (u.hasBreakdown) {
          msgSteps.push({
            turnIndex: tIdx,
            startedAt: prevTriggerTs || ts || startedAt,
            endedAt: ts || prevTriggerTs || latestUpdated,
            model: mModel || model,
            input: u.input,
            cached: u.cached,
            cacheWrite: u.cacheWrite,
            output: u.output,
            reasoning: u.reasoning,
            ttftMs,
            durMs
          })
        } else {
          fallbackTurns.push({
            turnIndex: tIdx,
            startedAt: prevTriggerTs || ts || startedAt,
            endedAt: ts || prevTriggerTs || latestUpdated,
            model: mModel || model,
            weight: num(m.token_count) || 1,
            ttftMs,
            durMs
          })
        }

        if (ts > 0) prevTriggerTs = ts
      }

      const effectiveUpdatedAt = latestUpdated > 0 ? latestUpdated : dbMtimeMs
      if (!isPrioritySession && effectiveUpdatedAt > 0 && effectiveUpdatedAt < cutoff) continue

      const effectiveTurnCount =
        turnCount > 0 ? turnCount : Math.max(0, Math.ceil(num(row.message_count) / 2))

      const steps: RawStep[] = [...msgSteps]
      let usedSyntheticWeights = false
      let extraSessionTotals: ExtraSessionTotals | undefined
      if (steps.length > 0 && sessUsage.hasBreakdown) {
        // Reconcile unattributed session totals without fabricating synthetic steps
        // (preserves real per-turn reasoning attribution and real latestContext for cache health).
        const sumIn = steps.reduce((a, s) => a + s.input, 0)
        const sumCached = steps.reduce((a, s) => a + s.cached, 0)
        const sumWrite = steps.reduce((a, s) => a + s.cacheWrite, 0)
        const sumOut = steps.reduce((a, s) => a + s.output, 0)
        const sumReas = steps.reduce((a, s) => a + s.reasoning, 0)
        const remIn = Math.max(0, sessUsage.input - sumIn)
        const remCached = Math.max(0, sessUsage.cached - sumCached)
        const remWrite = Math.max(0, sessUsage.cacheWrite - sumWrite)
        const remOut = Math.max(0, sessUsage.output - sumOut)
        const remReas = Math.max(0, sessUsage.reasoning - sumReas)
        if (remIn + remCached + remWrite + remOut + remReas > 0) {
          extraSessionTotals = {
            input: remIn,
            cached: remCached,
            cacheWrite: remWrite,
            output: remOut,
            reasoning: remReas
          }
        }
      } else if (steps.length === 0 && sessUsage.hasBreakdown) {
        if (fallbackTurns.length > 0) {
          const weights = fallbackTurns.map((t) => t.weight)
          const hasExplicitWeights = fallbackTurns.some((t) => t.weight > 1)
          if (fallbackTurns.length === 1 || hasExplicitWeights) {
            usedSyntheticWeights = true
            const ins = distributeByWeights(sessUsage.input, weights)
            const cacheds = distributeByWeights(sessUsage.cached, weights)
            const writes = distributeByWeights(sessUsage.cacheWrite, weights)
            const outs = distributeByWeights(sessUsage.output, weights)
            const reas = distributeByWeights(sessUsage.reasoning, weights)
            for (let i = 0; i < fallbackTurns.length; i++) {
              const ft = fallbackTurns[i]
              steps.push({
                turnIndex: ft.turnIndex,
                startedAt: ft.startedAt,
                endedAt: ft.endedAt,
                model: ft.model || model,
                input: ins[i],
                cached: cacheds[i],
                cacheWrite: writes[i],
                output: outs[i],
                reasoning: reas[i],
                ttftMs: ft.ttftMs,
                durMs: ft.durMs,
                ...(fallbackTurns.length === 1 && effectiveTurnCount > 1
                  ? { representedTurns: effectiveTurnCount }
                  : {})
              })
            }
          } else {
            const lastFt = fallbackTurns[fallbackTurns.length - 1]
            const allBounded = fallbackTurns.every((ft) => ft.durMs != null && ft.durMs > 0 && ft.durMs <= 120_000)
            const totalDur = allBounded
              ? fallbackTurns.reduce((sum, ft) => sum + (ft.durMs || 0), 0)
              : null
            steps.push({
              turnIndex: Math.max(1, effectiveTurnCount),
              startedAt: fallbackTurns[0].startedAt || startedAt,
              endedAt: lastFt.endedAt || effectiveUpdatedAt,
              model: lastFt.model || model,
              input: sessUsage.input,
              cached: sessUsage.cached,
              cacheWrite: sessUsage.cacheWrite,
              output: sessUsage.output,
              reasoning: sessUsage.reasoning,
              ttftMs: lastFt.ttftMs,
              durMs: totalDur,
              representedTurns: Math.max(1, effectiveTurnCount)
            })
          }
        } else {
          steps.push({
            turnIndex: Math.max(1, effectiveTurnCount),
            startedAt: startedAt || effectiveUpdatedAt,
            endedAt: effectiveUpdatedAt || startedAt,
            model,
            input: sessUsage.input,
            cached: sessUsage.cached,
            cacheWrite: sessUsage.cacheWrite,
            output: sessUsage.output,
            reasoning: sessUsage.reasoning,
            ttftMs: null,
            durMs: null,
            representedTurns: Math.max(1, effectiveTurnCount)
          })
        }
      }

      const hasMeasuredContext = msgSteps.length > 0
      let unattributableSteps = false
      if (!hasMeasuredContext && steps.length > 0) {
        // Session-level aggregate without per-message token breakdown is only attributable to
        // a real day/model if every recorded timestamp falls on one local date and at most one model.
        const recordedDates = new Set<string>(recordedMsgDates)
        for (const tsVal of [startedAt, endedAt, lastActivityAt, updatedAtRaw]) {
          if (tsVal > 0) recordedDates.add(toLocalDateKey(tsVal))
        }
        const recordedModels = new Set<string>()
        if (model) recordedModels.add(model.toLowerCase())
        for (const ft of fallbackTurns) {
          if (ft.startedAt > 0) recordedDates.add(toLocalDateKey(ft.startedAt))
          if (ft.endedAt > 0) recordedDates.add(toLocalDateKey(ft.endedAt))
          if (ft.model) recordedModels.add(ft.model.toLowerCase())
        }
        if (recordedDates.size !== 1 || recordedModels.size > 1) {
          unattributableSteps = true
        }
      }
      const boundContextWindow =
        hasMeasuredContext &&
        contextWindowTokens !== undefined &&
        (!contextWindowModel || !model || contextWindowModel.toLowerCase() === model.toLowerCase())
          ? contextWindowTokens
          : undefined
      const running = !endedAt && latestUpdated > 0 && Date.now() - latestUpdated < 15_000
      const built = buildSessionMetrics({
        source: 'hermes',
        sessionId,
        title: resolveSessionTitle(title, cwd, `Hermes ${sessionId.slice(0, 8)}`),
        cwd,
        branch,
        model,
        contextWindowTokens: boundContextWindow,
        hasMeasuredContext,
        updatedAt: effectiveUpdatedAt,
        running,
        turnCount: effectiveTurnCount,
        steps,
        skipCacheExpiryDetection: usedSyntheticWeights || !hasMeasuredContext,
        extraSessionTotals,
        unattributableSteps
      })
      if (built) {
        out.push(built)
      }
    }

    out.sort((a, b) => {
      if (a.running !== b.running) return a.running ? -1 : 1
      return b.updatedAt - a.updatedAt
    })
    const sliced = out.slice(0, limit)
    if (query.allLower.length && out.length > limit) {
      for (let i = limit; i < out.length; i++) {
        if (matchesPriorityQueryId(out[i].sessionId, query)) {
          sliced.push(out[i])
        }
      }
    }

    hermesDbCache.set(cacheKey, {
      sig,
      cachedAt: Date.now(),
      hasRunning: sliced.some((s) => s.running),
      sessions: sliced
    })
    return sliced.map((s) => cloneSessionMetrics(s)!)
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

interface HermesFileState {
  sessionId: string
  title: string
  cwd?: string
  branch?: string
  model?: string
  contextWindowTokens?: number
  contextWindowModel?: string
  turnCount: number
  minMsgTs: number
  maxMsgTs: number
  prevTriggerTs: number
  seenDates: Set<string>
  seenModels: Set<string>
  steps: RawStep[]
}

function createHermesFileState(filePath: string): HermesFileState {
  return {
    sessionId: path.basename(filePath).replace(/\.(jsonl|json)$/i, ''),
    title: '',
    turnCount: 0,
    minMsgTs: 0,
    maxMsgTs: 0,
    prevTriggerTs: 0,
    seenDates: new Set<string>(),
    seenModels: new Set<string>(),
    steps: []
  }
}

function cloneHermesFileState(state: HermesFileState): HermesFileState {
  return {
    ...state,
    seenDates: new Set(state.seenDates),
    seenModels: new Set(state.seenModels),
    steps: [...state.steps]
  }
}

function applyHermesMessage(
  state: HermesFileState,
  msg: Record<string, unknown>,
  fallbackTs = 0
): void {
  const role = String(msg.role || msg.type || '').toLowerCase()
  const ts = parseIsoMs(msg.timestamp) || parseIsoMs(msg.created_at) || fallbackTs
  if (ts > 0) {
    if (state.minMsgTs === 0 || ts < state.minMsgTs) state.minMsgTs = ts
    if (ts > state.maxMsgTs) state.maxMsgTs = ts
    state.seenDates.add(toLocalDateKey(ts))
  }

  const msgCwd = extractCwdFromObj(msg)
  if (msgCwd && !state.cwd) state.cwd = msgCwd
  const msgBranch = extractBranchFromObj(msg)
  if (msgBranch && !state.branch) state.branch = msgBranch

  if (role === 'user') {
    state.turnCount += 1
    if (!state.title) {
      const cleaned = extractCleanTitleFromParts(msg.content)
      if (cleaned) state.title = cleaned
    }
    if (ts > 0) state.prevTriggerTs = ts
    return
  }
  if (role === 'tool') {
    if (ts > 0) state.prevTriggerTs = ts
    return
  }
  if (role !== 'assistant') return

  const mModel = normalizeModelName(typeof msg.model === 'string' ? msg.model : undefined)
  if (mModel) {
    state.seenModels.add(mModel.toLowerCase())
    if (state.model && state.model.toLowerCase() !== mModel.toLowerCase()) {
      state.contextWindowTokens = undefined
      state.contextWindowModel = undefined
    }
    state.model = mModel
  }
  const mWin = extractContextWindowFromObj(msg) || extractContextWindowFromObj(parseJsonObj(msg.metadata))
  if (mWin !== undefined) {
    state.contextWindowTokens = mWin
    state.contextWindowModel = mModel || state.model
  }

  const usageObj = parseJsonObj(msg.usage) || parseJsonObj(msg.token_usage) || msg
  const u = extractUsageFields(usageObj)
  const rawTtft = num(msg.ttft_ms) || num(msg.ttftMs) || num(msg.first_token_ms)
  const explicitDur = num(msg.duration_ms) || num(msg.durationMs) || num(msg.latency_ms)
  const hopDur =
    ts > 0 && state.prevTriggerTs > 0 && ts > state.prevTriggerTs && ts - state.prevTriggerTs <= 300_000
      ? ts - state.prevTriggerTs
      : null

  if (u.hasBreakdown) {
    state.steps.push({
      turnIndex: Math.max(1, state.turnCount),
      startedAt: state.prevTriggerTs || ts,
      endedAt: ts || state.prevTriggerTs,
      model: mModel || state.model,
      input: u.input,
      cached: u.cached,
      cacheWrite: u.cacheWrite,
      output: u.output,
      reasoning: u.reasoning,
      ttftMs: rawTtft > 0 ? rawTtft : null,
      durMs: explicitDur > 0 ? explicitDur : hopDur
    })
  }
  if (ts > 0) state.prevTriggerTs = ts
}

function feedHermesJsonlLine(state: HermesFileState, line: string): void {
  const trimmed = line.trim()
  if (!trimmed) return
  const entry = parseJsonObj(trimmed)
  if (!entry) return

  const entryType = String(entry.type || '').toLowerCase()
  if (entryType === 'session' || entryType === 'session_meta' || entryType === 'session_start') {
    if (typeof entry.session_id === 'string' && entry.session_id.trim()) state.sessionId = entry.session_id.trim()
    else if (typeof entry.id === 'string' && entry.id.trim()) state.sessionId = entry.id.trim()
    if (typeof entry.title === 'string' && entry.title.trim()) {
      const cleaned = extractCleanSessionTitle(entry.title)
      if (cleaned) state.title = cleaned
    }
    const c = extractCwdFromObj(entry)
    if (c) state.cwd = c
    const b = extractBranchFromObj(entry)
    if (b) state.branch = b
    const m = normalizeModelName(typeof entry.model === 'string' ? entry.model : undefined)
    if (m) state.model = m
    const cw = extractContextWindowFromObj(entry) || extractContextWindowFromObj(parseJsonObj(entry.model_config))
    if (cw !== undefined) {
      state.contextWindowTokens = cw
      state.contextWindowModel = m || state.model
    }
    const ts = parseIsoMs(entry.timestamp || entry.started_at)
    if (ts > 0) state.prevTriggerTs = ts
    return
  }

  const nested = parseJsonObj(entry.message)
  if (nested) {
    applyHermesMessage(state, nested, parseIsoMs(entry.timestamp))
  } else {
    applyHermesMessage(state, entry)
  }
}

const hermesJsonlCache = new IncrementalJsonlCache<HermesFileState, SessionMetrics | null>({
  maxEntries: 150,
  createState: createHermesFileState,
  cloneState: cloneHermesFileState,
  feedLine: feedHermesJsonlLine,
  buildResult: (state, _filePath, mtimeMs) => {
    const latestUpdated = resolveEffectiveUpdatedAt(state.steps, mtimeMs, state.maxMsgTs)
    const boundContextWindow =
      state.contextWindowTokens !== undefined &&
      (!state.contextWindowModel ||
        !state.model ||
        state.contextWindowModel.toLowerCase() === state.model.toLowerCase())
        ? state.contextWindowTokens
        : undefined
    return buildSessionMetrics({
      source: 'hermes',
      sessionId: state.sessionId,
      title: resolveSessionTitle(state.title, state.cwd, `Hermes ${state.sessionId.slice(0, 8)}`),
      cwd: state.cwd,
      branch: state.branch,
      model: state.model,
      contextWindowTokens: boundContextWindow,
      updatedAt: latestUpdated,
      running: Date.now() - latestUpdated < 10_000,
      turnCount: state.turnCount,
      steps: state.steps
    })
  },
  refreshHit: (session) =>
    cloneSessionMetrics(session, session ? Date.now() - session.updatedAt < 10_000 : undefined)
})

const hermesJsonCache = new LruCache<string, { sig: string; session: SessionMetrics | null }>(150)
const hermesDiscovery = new DirectoryDiscoveryCache(16, 10_000)
const hermesInternalIdIndex = new InternalFileIdIndex(2048)

export function getHermesJsonlCacheStats(filePath: string) {
  return hermesJsonlCache.getEntryStats(filePath)
}

export function clearHermesFileCaches(): void {
  hermesJsonlCache.clear()
  hermesJsonCache.clear()
  hermesDbCache.clear()
  hermesDiscovery.clear()
  hermesInternalIdIndex.clear()
}

export function parseHermesFile(filePath: string, mtimeMs: number): SessionMetrics | null {
  if (!filePath.toLowerCase().endsWith('.json')) {
    const parsed = hermesJsonlCache.parse(filePath, mtimeMs)
    if (parsed?.sessionId) hermesInternalIdIndex.set(parsed.sessionId.toLowerCase(), filePath)
    return parsed
  }

  const st = statSafe(filePath)
  if (!st) return null
  const sig = `${st.size}:${Math.round(st.mtimeMs)}`
  const hit = hermesJsonCache.get(filePath)
  if (hit && hit.sig === sig) {
    return cloneSessionMetrics(
      hit.session,
      hit.session ? Date.now() - hit.session.updatedAt < 10_000 : undefined
    )
  }

  let raw = ''
  try {
    raw = fs.readFileSync(filePath, 'utf8')
  } catch {
    return cloneSessionMetrics(hit?.session ?? null)
  }

  const doc = parseJsonObj(raw)
  if (!doc) return null

  const state = createHermesFileState(filePath)
  if (typeof doc.session_id === 'string' && doc.session_id.trim()) state.sessionId = doc.session_id.trim()
  else if (typeof doc.id === 'string' && doc.id.trim()) state.sessionId = doc.id.trim()
  if (typeof doc.title === 'string' && doc.title.trim()) {
    const cleaned = extractCleanSessionTitle(doc.title)
    if (cleaned) state.title = cleaned
  }
  state.cwd = extractCwdFromObj(doc)
  state.branch = extractBranchFromObj(doc)
  state.model = normalizeModelName(typeof doc.model === 'string' ? doc.model : undefined)
  if (state.model) state.seenModels.add(state.model.toLowerCase())
  state.contextWindowTokens =
    extractContextWindowFromObj(doc) || extractContextWindowFromObj(parseJsonObj(doc.model_config))
  state.contextWindowModel = state.contextWindowTokens !== undefined ? state.model : undefined
  const docStartedTs = parseIsoMs(doc.started_at || doc.created_at)
  state.prevTriggerTs = docStartedTs
  if (docStartedTs > 0) state.seenDates.add(toLocalDateKey(docStartedTs))

  const messages = Array.isArray(doc.messages) ? doc.messages : []
  for (const item of messages) {
    const m = parseJsonObj(item)
    if (m) applyHermesMessage(state, m)
  }

  const effectiveTurnCount =
    state.turnCount > 0 ? state.turnCount : Math.max(0, Math.ceil(num(doc.message_count) / 2))
  const hasMeasuredContext = state.steps.length > 0
  const latestUpdated = resolveEffectiveUpdatedAt(state.steps, mtimeMs, state.maxMsgTs)
  let unattributableSteps = false
  if (state.steps.length === 0) {
    const docUsage = extractUsageFields(parseJsonObj(doc.usage) || parseJsonObj(doc.token_usage) || doc)
    if (docUsage.hasBreakdown) {
      const docEndedTs = parseIsoMs(doc.ended_at || doc.updated_at)
      const recordedDates = new Set<string>(state.seenDates)
      for (const tsVal of [docStartedTs, state.minMsgTs, state.maxMsgTs, docEndedTs]) {
        if (tsVal > 0) recordedDates.add(toLocalDateKey(tsVal))
      }
      if (recordedDates.size !== 1 || state.seenModels.size > 1) {
        unattributableSteps = true
      }
      const stepStartTs = docStartedTs || state.minMsgTs || state.prevTriggerTs || docEndedTs || 0
      const stepEndTs = docEndedTs || state.maxMsgTs || state.prevTriggerTs || docStartedTs || 0
      state.steps.push({
        turnIndex: Math.max(1, effectiveTurnCount),
        startedAt: stepStartTs,
        endedAt: stepEndTs,
        model: state.model,
        input: docUsage.input,
        cached: docUsage.cached,
        cacheWrite: docUsage.cacheWrite,
        output: docUsage.output,
        reasoning: docUsage.reasoning,
        ttftMs: null,
        durMs: null,
        representedTurns: Math.max(1, effectiveTurnCount)
      })
    }
  }

  const boundContextWindow =
    hasMeasuredContext &&
    state.contextWindowTokens !== undefined &&
    (!state.contextWindowModel ||
      !state.model ||
      state.contextWindowModel.toLowerCase() === state.model.toLowerCase())
      ? state.contextWindowTokens
      : undefined
  const session = buildSessionMetrics({
    source: 'hermes',
    sessionId: state.sessionId,
    title: resolveSessionTitle(state.title, state.cwd, `Hermes ${state.sessionId.slice(0, 8)}`),
    cwd: state.cwd,
    branch: state.branch,
    model: state.model,
    contextWindowTokens: boundContextWindow,
    hasMeasuredContext,
    skipCacheExpiryDetection: !hasMeasuredContext,
    unattributableSteps,
    updatedAt: latestUpdated,
    running: Date.now() - latestUpdated < 10_000,
    turnCount: effectiveTurnCount,
    steps: state.steps
  })

  hermesJsonCache.set(filePath, { sig, session })
  if (session?.sessionId) {
    hermesInternalIdIndex.set(session.sessionId.toLowerCase(), filePath)
  }
  return cloneSessionMetrics(session)
}

export function scanHermesSessions(
  homeDir = defaultHomeDir(),
  pathOverride?: string,
  limit = 24,
  maxAgeMs = 30 * 86_400_000,
  priorityIds: AdapterPriorityInput = []
): SessionMetrics[] {
  const query = parseAdapterPriorityQuery(priorityIds)
  const { dbPaths, sessionDirs, singleSessionFiles } = discoverHermesSourceLayout(homeDir, pathOverride)
  const byId = new Map<string, { session: SessionMetrics; fromDb: boolean }>()

  const upsert = (s: SessionMetrics, fromDb: boolean) => {
    const prev = byId.get(s.sessionId)
    if (!prev) {
      byId.set(s.sessionId, { session: s, fromDb })
      return
    }
    if (prev.fromDb && !fromDb) {
      // Prefer richer state.db record over legacy JSONL unless JSONL clearly has more data or is significantly newer with >= data
      const jsonlStrictlyRicher =
        s.totals.totalTokens > prev.session.totals.totalTokens ||
        s.turnCount > prev.session.turnCount
      const jsonlSignificantlyNewer =
        s.updatedAt > prev.session.updatedAt + 60_000 &&
        s.totals.totalTokens >= prev.session.totals.totalTokens &&
        s.turnCount >= prev.session.turnCount
      if (jsonlStrictlyRicher || jsonlSignificantlyNewer) {
        byId.set(s.sessionId, { session: s, fromDb: false })
      }
      return
    }
    if (!prev.fromDb && fromDb) {
      const dbAtLeastAsRich =
        s.totals.totalTokens >= prev.session.totals.totalTokens &&
        s.turnCount >= prev.session.turnCount
      if (dbAtLeastAsRich || s.updatedAt >= prev.session.updatedAt) {
        byId.set(s.sessionId, { session: s, fromDb: true })
      }
      return
    }
    if (
      s.updatedAt > prev.session.updatedAt ||
      (s.updatedAt === prev.session.updatedAt && s.totals.totalTokens > prev.session.totals.totalTokens)
    ) {
      byId.set(s.sessionId, { session: s, fromDb })
    }
  }

  for (const dbPath of dbPaths) {
    for (const s of scanHermesDb(dbPath, limit, maxAgeMs, priorityIds)) {
      upsert(s, true)
    }
  }

  const cutoff = Date.now() - maxAgeMs

  // Single-file override: honor priority/pinned IDs even when older than maxAgeMs
  for (const file of singleSessionFiles) {
    const st = statSafe(file)
    if (!st || !st.isFile() || st.size <= 0) continue
    const withinAge = st.mtimeMs >= cutoff
    if (!withinAge && !query.allLower.length) continue
    const s = parseHermesFile(file, st.mtimeMs)
    if (!s) continue
    if (withinAge || matchesPriorityQueryId(s.sessionId, query)) {
      upsert(s, false)
    }
  }

  if (sessionDirs.length > 0) {
    const cacheKey = rootsCacheKey('hermes-files', [...sessionDirs].sort())
    const scanned = hermesDiscovery.scan(
      cacheKey,
      sessionDirs,
      isHermesSessionFile,
      limit,
      maxAgeMs
    )
    const seenFiles = new Set(scanned.recent.map((r) => r.file))
    if (query.allLower.length) {
      const extra = selectPriorityFiles({
        allFiles: scanned.allFiles,
        seenFiles,
        query,
        discoveryCache: hermesDiscovery,
        missScope: cacheKey,
        dirSig: scanned.dirSig,
        internalIdIndex: hermesInternalIdIndex,
        peekHeaderIds: true
      })
      scanned.recent.push(...extra)
    }
    for (const item of scanned.recent) {
      const s = parseHermesFile(item.file, item.mtimeMs)
      if (s) upsert(s, false)
    }
  }

  const out = [...byId.values()].map((e) => e.session)
  out.sort((a, b) => {
    if (a.running !== b.running) return a.running ? -1 : 1
    return b.updatedAt - a.updatedAt
  })
  const sliced = out.slice(0, limit)
  if (query.allLower.length && out.length > limit) {
    for (let i = limit; i < out.length; i++) {
      if (matchesPriorityQueryId(out[i].sessionId, query)) {
        sliced.push(out[i])
      }
    }
  }
  return sliced
}
