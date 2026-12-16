import { isPathInside, normFsPath } from './adapters/common.ts'
import { normalizeNativeIdVariants, workspaceLookupKeys } from './orca-domain.ts'
import { computePricingCoverage, estimateCostUsd, hasPublicModelRate, lookupModelPrice } from './pricing.ts'
import {
  calcCachePct,
  normalizeModelName,
  toLocalDateKey,
  type AgentSource,
  type AgentUsageSummary,
  type DailyHeatmapCell,
  type DailyModelBreakdown,
  type HistoryRange,
  type ModelUsageSummary,
  type ProjectUsageSummary,
  type SessionMetrics,
  type UsageBucket,
  type UsageHistoryPayload
} from './protocol.ts'

export interface KnownProjectInfo {
  id: string
  name: string
  path?: string
}

export interface KnownWorkspaceInfo {
  id: string
  name?: string
  path?: string
  projectId?: string | null
  projectName?: string | null
}

export interface ProjectCatalog {
  projects?: KnownProjectInfo[]
  workspaces?: KnownWorkspaceInfo[]
  workspaceIdByNativeId?: Map<string, string>
}

export interface ResolvedProject {
  projectKey: string
  projectName: string
  projectPath?: string
}

const ORCA_WORKTREE_PATH_RE = /^(.*?)[/\\]orca[/\\]workspaces[/\\]([^/\\]+)(?:[/\\].*)?$/i

function pathBasename(rawPath: string): string {
  const cleaned = rawPath.replace(/[/\\]+$/, '')
  if (!cleaned) return rawPath
  const parts = cleaned.split(/[/\\]/).filter(Boolean)
  return parts[parts.length - 1] || cleaned
}

function createProjectResolver(catalog?: ProjectCatalog): (session: SessionMetrics) => ResolvedProject {
  const projectById = new Map<string, ResolvedProject>()
  const projectByLowerName = new Map<string, ResolvedProject>()
  const projectNameCounts = new Map<string, number>()
  const projectsByPath: Array<{ normPath: string; resolved: ResolvedProject }> = []

  for (const p of catalog?.projects || []) {
    if (!p?.id || !p?.name) continue
    const resolved: ResolvedProject = {
      projectKey: `orca-project:${p.id.toLowerCase()}`,
      projectName: p.name.trim(),
      projectPath: p.path || undefined
    }
    projectById.set(p.id.toLowerCase(), resolved)
    const lowName = resolved.projectName.toLowerCase()
    projectNameCounts.set(lowName, (projectNameCounts.get(lowName) || 0) + 1)
    projectByLowerName.set(lowName, resolved)
    if (p.path) {
      const norm = normFsPath(p.path)
      if (norm) projectsByPath.push({ normPath: norm, resolved })
    }
  }
  projectsByPath.sort((a, b) => b.normPath.length - a.normPath.length)

  const workspaceByKey = new Map<string, KnownWorkspaceInfo>()
  const workspacesByPath: Array<{ normPath: string; ws: KnownWorkspaceInfo }> = []
  for (const ws of catalog?.workspaces || []) {
    if (!ws?.id) continue
    for (const k of workspaceLookupKeys(ws.id)) {
      workspaceByKey.set(k, ws)
    }
    if (ws.path) {
      const norm = normFsPath(ws.path)
      if (norm) workspacesByPath.push({ normPath: norm, ws })
    }
  }
  workspacesByPath.sort((a, b) => b.normPath.length - a.normPath.length)

  const resolveWorkspace = (ws: KnownWorkspaceInfo): ResolvedProject => {
    if (ws.projectId) {
      const known = projectById.get(ws.projectId.toLowerCase())
      if (known) return known
    }
    if (ws.projectName && ws.projectName.trim()) {
      const trimmed = ws.projectName.trim()
      const byName =
        projectNameCounts.get(trimmed.toLowerCase()) === 1
          ? projectByLowerName.get(trimmed.toLowerCase())
          : undefined
      if (byName) return byName
      return {
        projectKey: `project-name:${trimmed.toLowerCase()}`,
        projectName: trimmed,
        projectPath: ws.path || undefined
      }
    }
    if (ws.path) {
      const wtMatch = ws.path.match(ORCA_WORKTREE_PATH_RE)
      if (wtMatch?.[2]) {
        const name = wtMatch[2].trim()
        const byName =
          projectNameCounts.get(name.toLowerCase()) === 1
            ? projectByLowerName.get(name.toLowerCase())
            : undefined
        if (byName) return byName
        const root = `${wtMatch[1]}/orca/workspaces/${name}`.replace(/\\/g, '/')
        return {
          projectKey: `project-name:${name.toLowerCase()}`,
          projectName: name,
          projectPath: root
        }
      }
      const norm = normFsPath(ws.path)
      return {
        projectKey: `path:${norm}`,
        projectName: ws.name?.trim() || pathBasename(ws.path),
        projectPath: ws.path
      }
    }
    return {
      projectKey: `ws:${ws.id.toLowerCase()}`,
      projectName: ws.name?.trim() || ws.id
    }
  }

  return (session: SessionMetrics): ResolvedProject => {
    // 1. Exact Orca domain session -> workspace -> project mapping
    if (catalog?.workspaceIdByNativeId && catalog.workspaceIdByNativeId.size > 0) {
      for (const variant of normalizeNativeIdVariants(session.sessionId)) {
        const wsId = catalog.workspaceIdByNativeId.get(variant)
        if (!wsId) continue
        for (const k of workspaceLookupKeys(wsId)) {
          const ws = workspaceByKey.get(k)
          if (ws) return resolveWorkspace(ws)
        }
      }
    }

    // 2. CWD inside a known Orca workspace (most specific path first)
    if (session.cwd) {
      for (const entry of workspacesByPath) {
        if (isPathInside(session.cwd, entry.normPath)) {
          return resolveWorkspace(entry.ws)
        }
      }

      // 3. CWD inside a known Orca project (most specific path first)
      for (const entry of projectsByPath) {
        if (isPathInside(session.cwd, entry.normPath)) {
          return entry.resolved
        }
      }

      // 4. Orca worktree path convention (.../orca/workspaces/<project>/<worktree>)
      const wtMatch = session.cwd.match(ORCA_WORKTREE_PATH_RE)
      if (wtMatch?.[2]) {
        const name = wtMatch[2].trim()
        const byName =
          projectNameCounts.get(name.toLowerCase()) === 1
            ? projectByLowerName.get(name.toLowerCase())
            : undefined
        if (byName) return byName
        const root = `${wtMatch[1]}/orca/workspaces/${name}`.replace(/\\/g, '/')
        return {
          projectKey: `project-name:${name.toLowerCase()}`,
          projectName: name,
          projectPath: root
        }
      }

      // 5. Generic CWD fallback
      const norm = normFsPath(session.cwd)
      if (norm && norm !== '/' && !/^[a-z]:$/.test(norm)) {
        const base = pathBasename(session.cwd)
        return {
          projectKey: `path:${norm}`,
          projectName: base,
          projectPath: session.cwd
        }
      }
    }

    return {
      projectKey: '__unassigned__',
      projectName: '未归属项目'
    }
  }
}

export function resolveSessionProject(
  session: SessionMetrics,
  catalog?: ProjectCatalog
): ResolvedProject {
  return createProjectResolver(catalog)(session)
}

const DAY_MS = 86_400_000
export const HISTORY_SCAN_WINDOW_DAYS = 365
export const HISTORY_PER_SOURCE_SESSION_CAP = 400
const HEATMAP_DAYS = HISTORY_SCAN_WINDOW_DAYS
const UNKNOWN_MODEL_KEY = '未知模型'

export { estimateCostUsd } from './pricing.ts'
export { toLocalDateKey } from './protocol.ts'

export function normalizeHistoryRange(v: unknown): HistoryRange {
  if (v === '7d' || v === '30d' || v === '90d' || v === '365d') return v
  if (v === 'all') return '365d'
  return '365d'
}

export function rangeDaysCount(range: HistoryRange): number {
  if (range === '7d') return 7
  if (range === '30d') return 30
  if (range === '90d') return 90
  return HISTORY_SCAN_WINDOW_DAYS
}

export function startOfLocalDayMs(ts: number): number {
  const d = new Date(ts)
  return new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime()
}

function shiftLocalDayMs(ts: number, deltaDays: number): number {
  const d = new Date(ts)
  return new Date(d.getFullYear(), d.getMonth(), d.getDate() + deltaDays).getTime()
}

export function rangeCutoffMs(range: HistoryRange | 'all', nowMs = Date.now()): number {
  const norm = normalizeHistoryRange(range)
  return shiftLocalDayMs(nowMs, -(rangeDaysCount(norm) - 1))
}

function computeStreaks(
  activeDateKeys: Set<string>,
  nowMs: number
): { currentStreakDays: number; longestStreakDays: number } {
  if (!activeDateKeys.size) return { currentStreakDays: 0, longestStreakDays: 0 }

  const todayKey = toLocalDateKey(nowMs)
  const yesterdayKey = toLocalDateKey(shiftLocalDayMs(nowMs, -1))

  let currentStreakDays = 0
  let offset = activeDateKeys.has(todayKey) ? 0 : activeDateKeys.has(yesterdayKey) ? -1 : null

  while (offset !== null && activeDateKeys.has(toLocalDateKey(shiftLocalDayMs(nowMs, offset)))) {
    currentStreakDays += 1
    offset -= 1
  }

  const sortedDates = [...activeDateKeys].sort()
  let longestStreakDays = 0
  let run = 0
  let prevDayNum = -1

  for (const key of sortedDates) {
    const [y, m, d] = key.split('-').map(Number)
    const dayNum = Math.round(Date.UTC(y, m - 1, d) / DAY_MS)
    if (prevDayNum !== -1 && dayNum === prevDayNum + 1) {
      run += 1
    } else {
      run = 1
    }
    if (run > longestStreakDays) longestStreakDays = run
    prevDayNum = dayNum
  }

  return { currentStreakDays, longestStreakDays }
}

function computeHeatmapLevel(tokens: number, maxTokens: number, p25: number, p50: number, p75: number): 0 | 1 | 2 | 3 | 4 {
  if (tokens <= 0 || maxTokens <= 0) return 0
  if (tokens >= p75 && p75 > 0) return 4
  if (tokens >= p50 && p50 > 0) return 3
  if (tokens >= p25 && p25 > 0) return 2
  return 1
}

function extractSessionBucketsAndResidual(session: SessionMetrics): {
  buckets: UsageBucket[]
  unattributedTokens: number
} {
  // Authoritative path: pre-truncation per-date/per-model buckets built by buildSessionMetrics.
  if (Array.isArray(session.usageBuckets)) {
    const unattributedTokens = Math.max(0, Number(session.unattributedUsage?.totalTokens || 0))
    return { buckets: session.usageBuckets, unattributedTokens }
  }

  // Fallback for manually-constructed/legacy SessionMetrics without usageBuckets:
  // attribute dated turns to their own date & model; never dump dateless turns or residuals onto updatedAt.
  if (Array.isArray(session.turns) && session.turns.length > 0) {
    const map = new Map<string, UsageBucket>()
    let sumTurnTokens = 0
    let unattributedTokens = Math.max(0, Number(session.unattributedUsage?.totalTokens || 0))

    for (const t of session.turns) {
      const tIn = Math.max(0, t.input || 0)
      const tCached = Math.max(0, t.cached || 0)
      const tWrite = Math.max(0, t.cacheWrite || 0)
      const tOut = Math.max(0, t.output || 0)
      const tReas = Math.max(0, t.reasoning || 0)
      const tTok = tIn + tCached + tWrite + tOut
      sumTurnTokens += tTok

      const ts = t.endedAt > 0 ? t.endedAt : t.startedAt > 0 ? t.startedAt : 0
      if (ts <= 0) {
        unattributedTokens += tTok
        continue
      }

      const date = toLocalDateKey(ts)
      const model = normalizeModelName(t.model || session.model)
      const key = `${date}\0${model || ''}`
      let b = map.get(key)
      if (!b) {
        b = {
          date,
          ...(model ? { model } : {}),
          input: 0,
          cached: 0,
          cacheWrite: 0,
          output: 0,
          reasoning: 0,
          totalTokens: 0,
          turns: 0,
          calls: 0
        }
        map.set(key, b)
      }
      b.input += tIn
      b.cached += tCached
      b.cacheWrite += tWrite
      b.output += tOut
      b.reasoning += tReas
      b.totalTokens += tTok
      b.turns += 1
      b.calls += 1
      if (t.ttftMs != null && Number.isFinite(t.ttftMs) && t.ttftMs >= 0) {
        b.ttftSumMs = (b.ttftSumMs || 0) + t.ttftMs
        b.ttftCount = (b.ttftCount || 0) + 1
      }
      if (t.tps != null && Number.isFinite(t.tps) && t.tps > 0 && t.genMs != null && t.genMs > 0) {
        b.timedOut = (b.timedOut || 0) + t.tps * (t.genMs / 1000)
        b.timedGenMs = (b.timedGenMs || 0) + t.genMs
      }
    }

    const residual = Math.max(0, (session.totals?.totalTokens || 0) - sumTurnTokens)
    unattributedTokens += residual
    return { buckets: [...map.values()], unattributedTokens }
  }

  // Legacy fixture with turns: [] and no usageBuckets
  const tot = session.totals
  const totalTok = Math.max(0, tot?.totalTokens || 0)
  if (session.hasMeasuredContext === false || !(session.updatedAt > 0)) {
    return {
      buckets: [],
      unattributedTokens: Math.max(totalTok, Number(session.unattributedUsage?.totalTokens || 0))
    }
  }
  if (totalTok <= 0 && (session.turnCount || 0) <= 0) {
    return { buckets: [], unattributedTokens: 0 }
  }
  const model = normalizeModelName(session.model || session.latestTurn?.model)
  return {
    buckets: [
      {
        date: toLocalDateKey(session.updatedAt),
        ...(model ? { model } : {}),
        input: Math.max(0, tot.input || 0),
        cached: Math.max(0, tot.cached || 0),
        cacheWrite: Math.max(0, tot.cacheWrite || 0),
        output: Math.max(0, tot.output || 0),
        reasoning: Math.max(0, tot.reasoning || 0),
        totalTokens: totalTok,
        turns: Math.max(0, session.turnCount || 0),
        calls: Math.max(1, session.turnCount || 1)
      }
    ],
    unattributedTokens: Math.max(0, Number(session.unattributedUsage?.totalTokens || 0))
  }
}

export function buildUsageHistory(
  sessions: SessionMetrics[],
  rangeInput: HistoryRange | 'all' = '365d',
  nowMs = Date.now(),
  projectCatalog?: ProjectCatalog,
  options?: { scanWindowDays?: number; perSourceSessionCap?: number }
): UsageHistoryPayload {
  const range = normalizeHistoryRange(rangeInput)
  const cutoffDateKey = toLocalDateKey(rangeCutoffMs(range, nowMs))
  const heatmapCutoffMs = rangeCutoffMs('365d', nowMs)
  const todayDateKey = toLocalDateKey(nowMs)
  const resolveProject = createProjectResolver(projectCatalog)

  // Deduplicate sessions by key, keeping the freshest copy
  const uniqueMap = new Map<string, SessionMetrics>()
  for (const s of sessions) {
    const prev = uniqueMap.get(s.key)
    if (!prev || s.updatedAt >= prev.updatedAt) {
      uniqueMap.set(s.key, s)
    }
  }
  const uniqueSessions = [...uniqueMap.values()]

  interface DayAcc {
    input: number
    cached: number
    cacheWrite: number
    output: number
    reasoning: number
    totalTokens: number
    sessionKeys: Set<string>
    turns: number
    modelTokens: Map<string, number>
    modelBreakdown: Map<string, { tokens: number; costUsd: number; hasOfficialRate: boolean }>
    costUsd: number
    pricedTokens: number
    unpricedTokens: number
    unpricedModels: Set<string>
  }
  const dayMap = new Map<string, DayAcc>()

  interface ModelAcc {
    model: string
    sources: Set<AgentSource>
    sessionKeys: Set<string>
    turnCount: number
    input: number
    cached: number
    cacheWrite: number
    output: number
    reasoning: number
    ttftSum: number
    ttftCount: number
    timedOut: number
    timedGenMs: number
  }
  const modelAccMap = new Map<string, ModelAcc>()

  interface AgentAcc {
    source: AgentSource
    sessionKeys: Set<string>
    turnCount: number
    input: number
    cached: number
    cacheWrite: number
    output: number
  }
  const agentAccMap = new Map<AgentSource, AgentAcc>()

  interface ProjectAcc {
    projectKey: string
    projectName: string
    projectPath?: string
    sources: Set<AgentSource>
    modelTokens: Map<string, number>
    sessionKeys: Set<string>
    turnCount: number
    input: number
    cached: number
    cacheWrite: number
    output: number
    reasoning: number
    ttftSum: number
    ttftCount: number
    timedOut: number
    timedGenMs: number
    costUsd: number
    pricedTokens: number
    unpricedTokens: number
    unpricedModels: Set<string>
  }
  const projectAccMap = new Map<string, ProjectAcc>()

  const activeSessionKeys = new Set<string>()
  let turnCount = 0
  let inputTokens = 0
  let cachedTokens = 0
  let cacheWriteTokens = 0
  let outputTokens = 0
  let reasoningTokens = 0
  let unattributedTokens = 0
  let unattributedSessions = 0

  for (const s of uniqueSessions) {
    const { buckets, unattributedTokens: sessUnattr } = extractSessionBucketsAndResidual(s)

    // Track unattributable residuals explicitly when the session belongs to the scanned horizon,
    // without ever dumping them onto a day, model, or narrow range window.
    if (sessUnattr > 0 && (!(s.updatedAt > 0) || s.updatedAt >= heatmapCutoffMs)) {
      unattributedTokens += sessUnattr
      unattributedSessions += 1
    }

    let proj: ResolvedProject | null = null

    for (const b of buckets) {
      if (!b.date || b.date < cutoffDateKey || b.date > todayDateKey) continue
      const bIn = Math.max(0, b.input || 0)
      const bCached = Math.max(0, b.cached || 0)
      const bWrite = Math.max(0, b.cacheWrite || 0)
      const bOut = Math.max(0, b.output || 0)
      const bReas = Math.max(0, b.reasoning || 0)
      const bTok = bIn + bCached + bWrite + bOut
      const bTurns = Math.max(0, b.turns || 0)
      if (bTok <= 0 && bTurns <= 0) continue

      const modelName = normalizeModelName(b.model) || UNKNOWN_MODEL_KEY
      const hasRate = hasPublicModelRate(modelName === UNKNOWN_MODEL_KEY ? undefined : modelName)
      const bucketCost = hasRate ? estimateCostUsd(modelName, bIn, bCached, bWrite, bOut) : null

      activeSessionKeys.add(s.key)
      turnCount += bTurns
      inputTokens += bIn
      cachedTokens += bCached
      cacheWriteTokens += bWrite
      outputTokens += bOut
      reasoningTokens += bReas

      // 1. Daily bucket (drives Heatmap AND CSV Export)
      let dAcc = dayMap.get(b.date)
      if (!dAcc) {
        dAcc = {
          input: 0,
          cached: 0,
          cacheWrite: 0,
          output: 0,
          reasoning: 0,
          totalTokens: 0,
          sessionKeys: new Set(),
          turns: 0,
          modelTokens: new Map(),
          modelBreakdown: new Map(),
          costUsd: 0,
          pricedTokens: 0,
          unpricedTokens: 0,
          unpricedModels: new Set()
        }
        dayMap.set(b.date, dAcc)
      }
      dAcc.input += bIn
      dAcc.cached += bCached
      dAcc.cacheWrite += bWrite
      dAcc.output += bOut
      dAcc.reasoning += bReas
      dAcc.totalTokens += bTok
      dAcc.sessionKeys.add(s.key)
      dAcc.turns += bTurns
      if (bTok > 0) {
        dAcc.modelTokens.set(modelName, (dAcc.modelTokens.get(modelName) || 0) + bTok)
        let dModel = dAcc.modelBreakdown.get(modelName)
        if (!dModel) {
          dModel = { tokens: 0, costUsd: 0, hasOfficialRate: false }
          dAcc.modelBreakdown.set(modelName, dModel)
        }
        dModel.tokens += bTok
        if (bucketCost != null) {
          dModel.costUsd += bucketCost
          dModel.hasOfficialRate = true
          dAcc.costUsd += bucketCost
          dAcc.pricedTokens += bTok
        } else {
          dAcc.unpricedTokens += bTok
          dAcc.unpricedModels.add(modelName)
        }
      }

      // 2. Model bucket (attributed to bucket's real model)
      let mAcc = modelAccMap.get(modelName)
      if (!mAcc) {
        mAcc = {
          model: modelName,
          sources: new Set(),
          sessionKeys: new Set(),
          turnCount: 0,
          input: 0,
          cached: 0,
          cacheWrite: 0,
          output: 0,
          reasoning: 0,
          ttftSum: 0,
          ttftCount: 0,
          timedOut: 0,
          timedGenMs: 0
        }
        modelAccMap.set(modelName, mAcc)
      }
      mAcc.sources.add(s.source)
      mAcc.sessionKeys.add(s.key)
      mAcc.turnCount += bTurns
      mAcc.input += bIn
      mAcc.cached += bCached
      mAcc.cacheWrite += bWrite
      mAcc.output += bOut
      mAcc.reasoning += bReas
      if (b.ttftSumMs && b.ttftCount) {
        mAcc.ttftSum += b.ttftSumMs
        mAcc.ttftCount += b.ttftCount
      }
      if (b.timedOut && b.timedGenMs) {
        mAcc.timedOut += b.timedOut
        mAcc.timedGenMs += b.timedGenMs
      }

      // 3. Agent bucket
      let aAcc = agentAccMap.get(s.source)
      if (!aAcc) {
        aAcc = {
          source: s.source,
          sessionKeys: new Set(),
          turnCount: 0,
          input: 0,
          cached: 0,
          cacheWrite: 0,
          output: 0
        }
        agentAccMap.set(s.source, aAcc)
      }
      aAcc.sessionKeys.add(s.key)
      aAcc.turnCount += bTurns
      aAcc.input += bIn
      aAcc.cached += bCached
      aAcc.cacheWrite += bWrite
      aAcc.output += bOut

      // 4. Project bucket
      if (!proj) proj = resolveProject(s)
      let pAcc = projectAccMap.get(proj.projectKey)
      if (!pAcc) {
        pAcc = {
          projectKey: proj.projectKey,
          projectName: proj.projectName,
          projectPath: proj.projectPath,
          sources: new Set(),
          modelTokens: new Map(),
          sessionKeys: new Set(),
          turnCount: 0,
          input: 0,
          cached: 0,
          cacheWrite: 0,
          output: 0,
          reasoning: 0,
          ttftSum: 0,
          ttftCount: 0,
          timedOut: 0,
          timedGenMs: 0,
          costUsd: 0,
          pricedTokens: 0,
          unpricedTokens: 0,
          unpricedModels: new Set()
        }
        projectAccMap.set(proj.projectKey, pAcc)
      }
      if (!pAcc.projectPath && proj.projectPath) pAcc.projectPath = proj.projectPath
      pAcc.sources.add(s.source)
      pAcc.sessionKeys.add(s.key)
      pAcc.turnCount += bTurns
      pAcc.input += bIn
      pAcc.cached += bCached
      pAcc.cacheWrite += bWrite
      pAcc.output += bOut
      pAcc.reasoning += bReas
      if (bTok > 0) {
        pAcc.modelTokens.set(modelName, (pAcc.modelTokens.get(modelName) || 0) + bTok)
        if (bucketCost != null) {
          pAcc.costUsd += bucketCost
          pAcc.pricedTokens += bTok
        } else {
          pAcc.unpricedTokens += bTok
          pAcc.unpricedModels.add(modelName)
        }
      }
      if (b.ttftSumMs && b.ttftCount) {
        pAcc.ttftSum += b.ttftSumMs
        pAcc.ttftCount += b.ttftCount
      }
      if (b.timedOut && b.timedGenMs) {
        pAcc.timedOut += b.timedOut
        pAcc.timedGenMs += b.timedGenMs
      }
    }
  }

  const sessionCount = activeSessionKeys.size
  const totalTokens = inputTokens + cachedTokens + cacheWriteTokens + outputTokens
  const cachePct = calcCachePct(inputTokens, cachedTokens, cacheWriteTokens)

  // Active days & streaks in the selected range
  const activeRangeDates = new Set<string>()
  for (const [dateKey, b] of dayMap.entries()) {
    if (b.totalTokens > 0 || b.turns > 0) activeRangeDates.add(dateKey)
  }
  const { currentStreakDays, longestStreakDays } = computeStreaks(activeRangeDates, nowMs)

  // Build 365-day heatmap from the exact same range-filtered dayMap
  const nonZeroValues = [...dayMap.values()]
    .map((b) => b.totalTokens)
    .filter((v) => v > 0)
    .sort((a, b) => a - b)

  const maxTokens = nonZeroValues.length ? nonZeroValues[nonZeroValues.length - 1] : 0
  const quantile = (q: number) =>
    nonZeroValues.length ? nonZeroValues[Math.min(nonZeroValues.length - 1, Math.floor(nonZeroValues.length * q))] : 0
  const p25 = quantile(0.25)
  const p50 = quantile(0.5)
  const p75 = quantile(0.75)

  const heatmapDays: DailyHeatmapCell[] = []
  for (let i = HEATMAP_DAYS - 1; i >= 0; i--) {
    const ts = shiftLocalDayMs(nowMs, -i)
    const dateKey = toLocalDateKey(ts)
    const b = dayMap.get(dateKey)
    const tok = b?.totalTokens || 0
    const dIn = b?.input || 0
    const dCached = b?.cached || 0
    const dWrite = b?.cacheWrite || 0
    const dOut = b?.output || 0
    const dReas = b?.reasoning || 0
    const dCov = computePricingCoverage(
      b?.pricedTokens || 0,
      b?.unpricedTokens || 0,
      b?.unpricedModels.size || 0
    )
    const dayModels = b
      ? [...b.modelTokens.entries()].sort((a, c) => c[1] - a[1]).map(([name]) => name)
      : []
    const dayModelBreakdown: DailyModelBreakdown[] | undefined =
      tok > 0 && b && b.modelBreakdown.size > 0
        ? [...b.modelBreakdown.entries()]
            .filter(([, entry]) => entry.tokens > 0)
            .sort((a, c) => (c[1].tokens !== a[1].tokens ? c[1].tokens - a[1].tokens : a[0].localeCompare(c[0])))
            .map(([name, entry]) => ({
              model: name,
              totalTokens: entry.tokens,
              sharePct: Math.round((entry.tokens / tok) * 1000) / 10,
              estimatedCostUsd: entry.hasOfficialRate ? entry.costUsd : null,
              hasOfficialRate: entry.hasOfficialRate
            }))
        : undefined
    heatmapDays.push({
      date: dateKey,
      inputTokens: dIn,
      cachedTokens: dCached,
      cacheWriteTokens: dWrite,
      outputTokens: dOut,
      reasoningTokens: dReas,
      totalTokens: tok,
      cachePct: calcCachePct(dIn, dCached, dWrite),
      sessions: b?.sessionKeys.size || 0,
      turns: b?.turns || 0,
      models: dayModels,
      ...(dayModelBreakdown ? { modelBreakdown: dayModelBreakdown } : {}),
      estimatedCostUsd: dCov.pricedTokens > 0 ? b!.costUsd : null,
      pricingCoverage: dCov,
      level: computeHeatmapLevel(tok, maxTokens, p25, p50, p75)
    })
  }

  let totalCostUsd = 0
  let totalPricedTokens = 0
  let totalUnpricedTokens = 0
  let totalUnpricedModelCount = 0

  const models: ModelUsageSummary[] = [...modelAccMap.values()]
    .map((m) => {
      const mTotal = m.input + m.cached + m.cacheWrite + m.output
      const officialRate = lookupModelPrice(m.model === UNKNOWN_MODEL_KEY ? undefined : m.model)
      const hasRate = officialRate !== null
      const cost = hasRate ? estimateCostUsd(m.model, m.input, m.cached, m.cacheWrite, m.output) : null
      if (cost != null && mTotal > 0) {
        totalCostUsd += cost
        totalPricedTokens += mTotal
      } else if (mTotal > 0) {
        totalUnpricedTokens += mTotal
        totalUnpricedModelCount += 1
      }
      const mCov = computePricingCoverage(
        cost != null ? mTotal : 0,
        cost != null ? 0 : mTotal,
        cost != null || mTotal <= 0 ? 0 : 1
      )
      return {
        model: m.model,
        sources: [...m.sources],
        sessionCount: m.sessionKeys.size,
        turnCount: m.turnCount,
        input: m.input,
        cached: m.cached,
        cacheWrite: m.cacheWrite,
        output: m.output,
        reasoning: m.reasoning,
        totalTokens: mTotal,
        cachePct: calcCachePct(m.input, m.cached, m.cacheWrite),
        avgTtftMs: m.ttftCount > 0 ? m.ttftSum / m.ttftCount : null,
        avgTps: m.timedOut > 0 && m.timedGenMs > 0 ? m.timedOut / (m.timedGenMs / 1000) : null,
        estimatedCostUsd: cost != null && mTotal > 0 ? cost : null,
        hasPublicRate: hasRate,
        officialRate,
        pricingCoverage: mCov,
        sharePct: totalTokens > 0 ? Math.round((mTotal / totalTokens) * 1000) / 10 : 0
      }
    })
    .sort((a, b) => b.totalTokens - a.totalTokens)

  const pricingCoverage = computePricingCoverage(
    totalPricedTokens,
    totalUnpricedTokens,
    totalUnpricedModelCount
  )

  const agents: AgentUsageSummary[] = [...agentAccMap.values()]
    .map((a) => {
      const aTotal = a.input + a.cached + a.cacheWrite + a.output
      return {
        source: a.source,
        sessionCount: a.sessionKeys.size,
        turnCount: a.turnCount,
        totalTokens: aTotal,
        cachedTokens: a.cached,
        cachePct: calcCachePct(a.input, a.cached, a.cacheWrite),
        sharePct: totalTokens > 0 ? Math.round((aTotal / totalTokens) * 1000) / 10 : 0
      }
    })
    .sort((a, b) => b.totalTokens - a.totalTokens)

  const projects: ProjectUsageSummary[] = [...projectAccMap.values()]
    .map((p) => {
      const pTotal = p.input + p.cached + p.cacheWrite + p.output
      const topModels = [...p.modelTokens.entries()]
        .sort((a, b) => b[1] - a[1])
        .map(([name]) => name)
      const pCov = computePricingCoverage(p.pricedTokens, p.unpricedTokens, p.unpricedModels.size)
      return {
        projectKey: p.projectKey,
        projectName: p.projectName,
        projectPath: p.projectPath,
        sources: [...p.sources],
        models: topModels,
        sessionCount: p.sessionKeys.size,
        turnCount: p.turnCount,
        input: p.input,
        cached: p.cached,
        cacheWrite: p.cacheWrite,
        output: p.output,
        reasoning: p.reasoning,
        totalTokens: pTotal,
        cachePct: calcCachePct(p.input, p.cached, p.cacheWrite),
        avgTtftMs: p.ttftCount > 0 ? p.ttftSum / p.ttftCount : null,
        avgTps: p.timedOut > 0 && p.timedGenMs > 0 ? p.timedOut / (p.timedGenMs / 1000) : null,
        estimatedCostUsd: pCov.pricedTokens > 0 ? p.costUsd : null,
        pricingCoverage: pCov,
        sharePct: totalTokens > 0 ? Math.round((pTotal / totalTokens) * 1000) / 10 : 0
      }
    })
    .sort((a, b) => b.totalTokens - a.totalTokens)

  return {
    generatedAt: nowMs,
    range,
    scanWindowDays: options?.scanWindowDays ?? HISTORY_SCAN_WINDOW_DAYS,
    perSourceSessionCap: options?.perSourceSessionCap ?? HISTORY_PER_SOURCE_SESSION_CAP,
    sessionCount,
    turnCount,
    totalTokens,
    inputTokens,
    cachedTokens,
    cacheWriteTokens,
    outputTokens,
    reasoningTokens,
    cachePct,
    cacheSavedTokens: cachedTokens,
    activeDays: activeRangeDates.size,
    currentStreakDays,
    longestStreakDays,
    estimatedCostUsd: pricingCoverage.pricedTokens > 0 ? totalCostUsd : null,
    pricingCoverage,
    unattributedTokens,
    unattributedSessions,
    heatmapDays,
    models,
    agents,
    projects
  }
}
