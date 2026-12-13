import { isPathInside, normFsPath } from './adapters/common.ts'
import { normalizeNativeIdVariants, workspaceLookupKeys } from './orca-domain.ts'
import { estimateCostUsd } from './pricing.ts'
import {
  calcCachePct,
  type AgentSource,
  type AgentUsageSummary,
  type DailyHeatmapCell,
  type HistoryRange,
  type ModelUsageSummary,
  type ProjectUsageSummary,
  type SessionMetrics,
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
const HEATMAP_DAYS = 365

export { estimateCostUsd } from './pricing.ts'

export function normalizeHistoryRange(v: unknown): HistoryRange {
  if (v === '7d' || v === '30d' || v === '90d' || v === 'all') return v
  return 'all'
}

export function rangeCutoffMs(range: HistoryRange, nowMs = Date.now()): number {
  const startOfToday = startOfLocalDayMs(nowMs)
  if (range === '7d') return startOfToday - 6 * DAY_MS
  if (range === '30d') return startOfToday - 29 * DAY_MS
  if (range === '90d') return startOfToday - 89 * DAY_MS
  return startOfToday - (HEATMAP_DAYS - 1) * DAY_MS
}

export function startOfLocalDayMs(ts: number): number {
  const d = new Date(ts)
  return new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime()
}

export function toLocalDateKey(ts: number): string {
  const d = new Date(ts)
  const y = d.getFullYear()
  const m = String(d.getMonth() + 1).padStart(2, '0')
  const day = String(d.getDate()).padStart(2, '0')
  return `${y}-${m}-${day}`
}

function computeStreaks(
  activeDateKeys: Set<string>,
  nowMs: number
): { currentStreakDays: number; longestStreakDays: number } {
  if (!activeDateKeys.size) return { currentStreakDays: 0, longestStreakDays: 0 }

  const todayStart = startOfLocalDayMs(nowMs)
  const todayKey = toLocalDateKey(todayStart)
  const yesterdayKey = toLocalDateKey(todayStart - DAY_MS)

  let currentStreakDays = 0
  let cursor = activeDateKeys.has(todayKey)
    ? todayStart
    : activeDateKeys.has(yesterdayKey)
      ? todayStart - DAY_MS
      : 0

  while (cursor > 0 && activeDateKeys.has(toLocalDateKey(cursor))) {
    currentStreakDays += 1
    cursor -= DAY_MS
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

export function buildUsageHistory(
  sessions: SessionMetrics[],
  range: HistoryRange = 'all',
  nowMs = Date.now(),
  projectCatalog?: ProjectCatalog
): UsageHistoryPayload {
  const cutoff = rangeCutoffMs(range, nowMs)
  const heatmapCutoff = rangeCutoffMs('all', nowMs)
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

  const dayMap = new Map<
    string,
    { totalTokens: number; cachedTokens: number; sessionKeys: Set<string>; turns: number }
  >()
  const heatmapDayMap = new Map<
    string,
    { totalTokens: number; cachedTokens: number; sessionKeys: Set<string>; turns: number }
  >()

  const addDayBucket = (
    target: Map<string, { totalTokens: number; cachedTokens: number; sessionKeys: Set<string>; turns: number }>,
    ts: number,
    sessionKey: string,
    tokens: number,
    cached: number,
    turns: number
  ) => {
    if (!ts || ts <= 0) return
    const key = toLocalDateKey(ts)
    let bucket = target.get(key)
    if (!bucket) {
      bucket = { totalTokens: 0, cachedTokens: 0, sessionKeys: new Set(), turns: 0 }
      target.set(key, bucket)
    }
    bucket.totalTokens += Math.max(0, tokens)
    bucket.cachedTokens += Math.max(0, cached)
    bucket.sessionKeys.add(sessionKey)
    bucket.turns += Math.max(0, turns)
  }

  let sessionCount = 0
  let turnCount = 0
  let inputTokens = 0
  let cachedTokens = 0
  let cacheWriteTokens = 0
  let outputTokens = 0
  let reasoningTokens = 0
  let totalCostUsd = 0
  let hasAnyPricedCost = false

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
    sessionCount: number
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
    hasCost: boolean
  }
  const projectAccMap = new Map<string, ProjectAcc>()

  for (const s of uniqueSessions) {
    const sessTs = s.updatedAt || 0
    if (sessTs < heatmapCutoff) continue

    // Attribute per-turn tokens to exact turn dates when available, and any remainder to session.updatedAt
    let sumTurnTokens = 0
    let sumTurnCached = 0
    let sumTurnCount = 0
    for (const t of s.turns) {
      const ts = t.endedAt || t.startedAt || sessTs
      const tTok = Math.max(0, t.input) + Math.max(0, t.cached) + Math.max(0, t.cacheWrite) + Math.max(0, t.output)
      sumTurnTokens += tTok
      sumTurnCached += Math.max(0, t.cached)
      sumTurnCount += 1
      if (ts >= heatmapCutoff) {
        addDayBucket(heatmapDayMap, ts, s.key, tTok, t.cached, 1)
      }
      if (ts >= cutoff) {
        addDayBucket(dayMap, ts, s.key, tTok, t.cached, 1)
      }
    }

    const remTokens = Math.max(0, s.totals.totalTokens - sumTurnTokens)
    const remCached = Math.max(0, s.totals.cached - sumTurnCached)
    const remTurns = Math.max(0, s.turnCount - sumTurnCount)
    if (remTokens > 0 || remTurns > 0 || s.turns.length === 0) {
      if (sessTs >= heatmapCutoff) {
        addDayBucket(heatmapDayMap, sessTs, s.key, remTokens || (s.turns.length === 0 ? s.totals.totalTokens : 0), remCached, remTurns || (s.turns.length === 0 ? s.turnCount : 0))
      }
      if (sessTs >= cutoff) {
        addDayBucket(dayMap, sessTs, s.key, remTokens || (s.turns.length === 0 ? s.totals.totalTokens : 0), remCached, remTurns || (s.turns.length === 0 ? s.turnCount : 0))
      }
    }

    if (sessTs < cutoff) continue

    sessionCount += 1
    turnCount += s.turnCount
    inputTokens += s.totals.input
    cachedTokens += s.totals.cached
    cacheWriteTokens += s.totals.cacheWrite
    outputTokens += s.totals.output
    reasoningTokens += s.totals.reasoning

    const modelName = s.model || s.latestTurn?.model || '未知模型'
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
    mAcc.turnCount += s.turnCount
    mAcc.input += s.totals.input
    mAcc.cached += s.totals.cached
    mAcc.cacheWrite += s.totals.cacheWrite
    mAcc.output += s.totals.output
    mAcc.reasoning += s.totals.reasoning

    for (const t of s.turns) {
      if (t.ttftMs != null && Number.isFinite(t.ttftMs) && t.ttftMs >= 0) {
        mAcc.ttftSum += t.ttftMs
        mAcc.ttftCount += 1
      }
      if (t.tps != null && Number.isFinite(t.tps) && t.tps > 0 && t.genMs != null && t.genMs > 0) {
        mAcc.timedOut += t.tps * (t.genMs / 1000)
        mAcc.timedGenMs += t.genMs
      }
    }

    let aAcc = agentAccMap.get(s.source)
    if (!aAcc) {
      aAcc = {
        source: s.source,
        sessionCount: 0,
        turnCount: 0,
        input: 0,
        cached: 0,
        cacheWrite: 0,
        output: 0
      }
      agentAccMap.set(s.source, aAcc)
    }
    aAcc.sessionCount += 1
    aAcc.turnCount += s.turnCount
    aAcc.input += s.totals.input
    aAcc.cached += s.totals.cached
    aAcc.cacheWrite += s.totals.cacheWrite
    aAcc.output += s.totals.output

    const proj = resolveProject(s)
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
        hasCost: false
      }
      projectAccMap.set(proj.projectKey, pAcc)
    }
    if (!pAcc.projectPath && proj.projectPath) pAcc.projectPath = proj.projectPath
    pAcc.sources.add(s.source)
    pAcc.sessionKeys.add(s.key)
    pAcc.turnCount += s.turnCount
    pAcc.input += s.totals.input
    pAcc.cached += s.totals.cached
    pAcc.cacheWrite += s.totals.cacheWrite
    pAcc.output += s.totals.output
    pAcc.reasoning += s.totals.reasoning
    pAcc.modelTokens.set(modelName, (pAcc.modelTokens.get(modelName) || 0) + s.totals.totalTokens)
    const sessCost = estimateCostUsd(
      modelName,
      s.totals.input,
      s.totals.cached,
      s.totals.cacheWrite,
      s.totals.output
    )
    if (sessCost != null) {
      pAcc.costUsd += sessCost
      pAcc.hasCost = true
    }
    for (const t of s.turns) {
      if (t.ttftMs != null && Number.isFinite(t.ttftMs) && t.ttftMs >= 0) {
        pAcc.ttftSum += t.ttftMs
        pAcc.ttftCount += 1
      }
      if (t.tps != null && Number.isFinite(t.tps) && t.tps > 0 && t.genMs != null && t.genMs > 0) {
        pAcc.timedOut += t.tps * (t.genMs / 1000)
        pAcc.timedGenMs += t.genMs
      }
    }
  }

  const totalTokens = inputTokens + cachedTokens + cacheWriteTokens + outputTokens
  const cachePct = calcCachePct(inputTokens, cachedTokens, cacheWriteTokens)

  // Active days & streaks in the selected range
  const activeRangeDates = new Set<string>()
  for (const [dateKey, b] of dayMap.entries()) {
    if (b.totalTokens > 0 || b.turns > 0) activeRangeDates.add(dateKey)
  }
  const { currentStreakDays, longestStreakDays } = computeStreaks(activeRangeDates, nowMs)

  // Build 365-day heatmap (for the selected range if <365d, highlight cells in range and dim outside; or use heatmapDayMap for 365d)
  const sourceHeatmap = range === 'all' ? heatmapDayMap : dayMap
  const nonZeroValues = [...sourceHeatmap.values()]
    .map((b) => b.totalTokens)
    .filter((v) => v > 0)
    .sort((a, b) => a - b)

  const maxTokens = nonZeroValues.length ? nonZeroValues[nonZeroValues.length - 1] : 0
  const quantile = (q: number) =>
    nonZeroValues.length ? nonZeroValues[Math.min(nonZeroValues.length - 1, Math.floor(nonZeroValues.length * q))] : 0
  const p25 = quantile(0.25)
  const p50 = quantile(0.5)
  const p75 = quantile(0.75)

  const todayStart = startOfLocalDayMs(nowMs)
  const heatmapDays: DailyHeatmapCell[] = []
  for (let i = HEATMAP_DAYS - 1; i >= 0; i--) {
    const ts = todayStart - i * DAY_MS
    const dateKey = toLocalDateKey(ts)
    const b = sourceHeatmap.get(dateKey)
    const tok = b?.totalTokens || 0
    heatmapDays.push({
      date: dateKey,
      totalTokens: tok,
      cachedTokens: b?.cachedTokens || 0,
      sessions: b?.sessionKeys.size || 0,
      turns: b?.turns || 0,
      level: computeHeatmapLevel(tok, maxTokens, p25, p50, p75)
    })
  }

  const models: ModelUsageSummary[] = [...modelAccMap.values()]
    .map((m) => {
      const mTotal = m.input + m.cached + m.cacheWrite + m.output
      const cost = estimateCostUsd(m.model, m.input, m.cached, m.cacheWrite, m.output)
      if (cost != null) {
        totalCostUsd += cost
        hasAnyPricedCost = true
      }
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
        estimatedCostUsd: cost,
        sharePct: totalTokens > 0 ? Math.round((mTotal / totalTokens) * 1000) / 10 : 0
      }
    })
    .sort((a, b) => b.totalTokens - a.totalTokens)

  const agents: AgentUsageSummary[] = [...agentAccMap.values()]
    .map((a) => {
      const aTotal = a.input + a.cached + a.cacheWrite + a.output
      return {
        source: a.source,
        sessionCount: a.sessionCount,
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
        estimatedCostUsd: p.hasCost ? p.costUsd : null,
        sharePct: totalTokens > 0 ? Math.round((pTotal / totalTokens) * 1000) / 10 : 0
      }
    })
    .sort((a, b) => b.totalTokens - a.totalTokens)

  return {
    generatedAt: nowMs,
    range,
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
    estimatedCostUsd: hasAnyPricedCost ? totalCostUsd : null,
    heatmapDays,
    models,
    agents,
    projects
  }
}
