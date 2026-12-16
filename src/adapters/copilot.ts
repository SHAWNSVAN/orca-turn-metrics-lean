import fs from 'node:fs'
import path from 'node:path'
import { toLocalDateKey, type SessionMetrics } from '../protocol.ts'
import {
  DirectoryDiscoveryCache,
  FILE_UUID_RE,
  InternalFileIdIndex,
  LruCache,
  buildSessionMetrics,
  cloneSessionMetrics,
  defaultHomeDir,
  extractCleanSessionTitle,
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

export function defaultCopilotSessionsRoot(homeDir = defaultHomeDir()): string {
  const envHome = (process.env.COPILOT_HOME ?? '').trim()
  const base = envHome || path.join(homeDir, '.copilot')
  return path.join(base, 'session-state')
}

function extractCopilotFileIds(filePath: string): string[] {
  const out: string[] = []
  const base = path.basename(filePath, '.jsonl').toLowerCase()
  const parent = path.basename(path.dirname(filePath)).toLowerCase()
  for (const cand of [parent, base]) {
    if (!cand || cand === 'events' || cand === 'session-state') continue
    if (!out.includes(cand)) out.push(cand)
    const uuid = cand.match(FILE_UUID_RE)
    if (uuid?.[1] && !out.includes(uuid[1])) out.push(uuid[1])
  }
  return out
}

const copilotCache = new LruCache<string, { sig: string; session: SessionMetrics | null }>(150)
const copilotDiscovery = new DirectoryDiscoveryCache(16, 10_000)
const copilotInternalIdIndex = new InternalFileIdIndex(2048)

export function clearCopilotCache(): void {
  copilotCache.clear()
  copilotDiscovery.clear()
  copilotInternalIdIndex.clear()
}

interface CopilotModelUsage {
  input: number
  cached: number
  cacheWrite: number
  output: number
  reasoning: number
}

function sumModelMetrics(rawMetrics: Record<string, unknown>): Map<string, CopilotModelUsage> {
  const out = new Map<string, CopilotModelUsage>()
  for (const [rawModel, entry] of Object.entries(rawMetrics)) {
    if (!entry || typeof entry !== 'object') continue
    const rec = entry as Record<string, unknown>
    const usage = (rec.usage && typeof rec.usage === 'object' ? rec.usage : rec) as Record<
      string,
      unknown
    >
    const rawIn = Math.max(0, Number(usage.inputTokens ?? usage.input_tokens ?? 0))
    const cached = Math.max(0, Number(usage.cacheReadTokens ?? usage.cache_read_input_tokens ?? 0))
    const cacheWrite = Math.max(
      0,
      Number(usage.cacheWriteTokens ?? usage.cache_creation_input_tokens ?? 0)
    )
    const rawOut = Math.max(0, Number(usage.outputTokens ?? usage.output_tokens ?? 0))
    const reasoning = Math.max(0, Number(usage.reasoningTokens ?? usage.reasoning_output_tokens ?? 0))
    const output = Math.max(rawOut, reasoning)
    const input = rawIn >= cached + cacheWrite ? Math.max(0, rawIn - cached - cacheWrite) : rawIn
    if (input + cached + cacheWrite + output <= 0) continue
    const model = normalizeModelName(rawModel) || rawModel
    const prev = out.get(model)
    if (prev) {
      prev.input += input
      prev.cached += cached
      prev.cacheWrite += cacheWrite
      prev.output += output
      prev.reasoning += reasoning
    } else {
      out.set(model, { input, cached, cacheWrite, output, reasoning })
    }
  }
  return out
}

export function parseCopilotFile(filePath: string, mtimeMs: number): SessionMetrics | null {
  const st = statSafe(filePath)
  if (!st || !st.isFile() || st.size <= 0) return null
  const sig = `${st.size}:${Math.round(st.mtimeMs)}`
  const hit = copilotCache.get(filePath)
  if (hit && hit.sig === sig) {
    return cloneSessionMetrics(
      hit.session,
      hit.session ? Date.now() - hit.session.updatedAt < 8000 : undefined
    )
  }

  let raw = ''
  try {
    raw = fs.readFileSync(filePath, 'utf8')
  } catch {
    return cloneSessionMetrics(hit?.session ?? null)
  }

  const parentDir = path.basename(path.dirname(filePath))
  let sessionId =
    parentDir && parentDir !== 'session-state'
      ? parentDir
      : path.basename(filePath, '.jsonl')
  const aliases: string[] = []
  let cwd: string | undefined
  let branch: string | undefined
  let title = ''
  let model: string | undefined
  let turnCount = 0
  let firstEventTs = 0
  let lastEventTs = 0
  let lastTurnStartTs = 0
  const perCallSteps: RawStep[] = []

  // Track shutdown summaries (deduplicating cumulative snapshots when accountingSnapshot is present)
  let shutdownByModel = new Map<string, CopilotModelUsage>()
  let cumulativeSnapshotActive = false
  let shutdownTotalDurMs = 0
  let shutdownTs = 0

  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim()
    if (!trimmed) continue
    let row: Record<string, unknown>
    try {
      const parsed: unknown = JSON.parse(trimmed)
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) continue
      row = parsed as Record<string, unknown>
    } catch {
      continue
    }

    const evType = String(row.type || '')
    const ts = parseIsoMs(row.timestamp)
    if (ts > 0) {
      if (!firstEventTs || ts < firstEventTs) firstEventTs = ts
      if (ts > lastEventTs) lastEventTs = ts
    }
    const data =
      row.data && typeof row.data === 'object' && !Array.isArray(row.data)
        ? (row.data as Record<string, unknown>)
        : {}

    if (evType === 'session.start') {
      if (typeof data.sessionId === 'string' && data.sessionId.trim()) {
        if (data.sessionId.trim().toLowerCase() !== sessionId.toLowerCase()) {
          aliases.push(sessionId)
        }
        sessionId = data.sessionId.trim()
      }
      const stMs = parseIsoMs(data.startTime)
      if (stMs > 0) {
        if (!firstEventTs || stMs < firstEventTs) firstEventTs = stMs
        if (stMs > lastEventTs) lastEventTs = stMs
      }
      const sm = normalizeModelName(typeof data.selectedModel === 'string' ? data.selectedModel : '')
      if (sm) model = sm
      const ctx = data.context as Record<string, unknown> | undefined
      if (ctx) {
        if (typeof ctx.cwd === 'string' && ctx.cwd.trim()) cwd = ctx.cwd.trim()
        else if (typeof ctx.gitRoot === 'string' && ctx.gitRoot.trim()) cwd = ctx.gitRoot.trim()
        if (typeof ctx.branch === 'string' && ctx.branch.trim()) branch = ctx.branch.trim()
      }
      continue
    }

    if (evType === 'session.model_change') {
      const nm = normalizeModelName(typeof data.newModel === 'string' ? data.newModel : '')
      if (nm) model = nm
      continue
    }

    if (evType === 'session.info' && !cwd && typeof data.message === 'string') {
      const m = data.message.match(/^Folder (.+) has been added to trusted folders\.$/)
      if (m?.[1]) cwd = m[1].trim()
      continue
    }

    if (evType === 'user.message') {
      turnCount++
      if (!title) {
        const content =
          typeof data.content === 'string'
            ? data.content
            : typeof data.transformedContent === 'string'
              ? data.transformedContent
              : ''
        const cleaned = extractCleanSessionTitle(content)
        if (cleaned) title = cleaned
      }
      if (ts > 0) lastTurnStartTs = ts
      continue
    }

    if (evType === 'assistant.turn_start') {
      if (ts > 0) lastTurnStartTs = ts
      continue
    }

    if (evType === 'assistant.usage') {
      const uModel = normalizeModelName(typeof data.model === 'string' ? data.model : '') || model
      if (uModel) model = uModel
      const rawIn = Math.max(0, Number(data.inputTokens ?? data.input_tokens ?? 0))
      const cached = Math.max(0, Number(data.cacheReadTokens ?? data.cache_read_input_tokens ?? 0))
      const cacheWrite = Math.max(
        0,
        Number(data.cacheWriteTokens ?? data.cache_creation_input_tokens ?? 0)
      )
      const rawOut = Math.max(0, Number(data.outputTokens ?? data.output_tokens ?? 0))
      const reasoning = Math.max(
        0,
        Number(data.reasoningTokens ?? data.reasoning_output_tokens ?? 0)
      )
      const output = Math.max(rawOut, reasoning)
      const input = rawIn >= cached + cacheWrite ? Math.max(0, rawIn - cached - cacheWrite) : rawIn
      if (input + cached + cacheWrite + output > 0) {
        const durMs =
          typeof data.duration === 'number' && data.duration > 0
            ? data.duration
            : lastTurnStartTs > 0 && ts > lastTurnStartTs && ts - lastTurnStartTs < 600_000
              ? ts - lastTurnStartTs
              : null
        perCallSteps.push({
          turnIndex: Math.max(1, turnCount),
          startedAt: lastTurnStartTs || ts,
          endedAt: ts,
          model: uModel,
          input,
          cached,
          cacheWrite,
          output,
          reasoning,
          ttftMs: null,
          durMs
        })
      }
      continue
    }

    if (evType === 'session.shutdown') {
      const cm = normalizeModelName(typeof data.currentModel === 'string' ? data.currentModel : '')
      if (cm) model = cm
      const dur = Number(data.totalApiDurationMs || 0)
      if (Number.isFinite(dur) && dur > 0) shutdownTotalDurMs = dur
      if (ts > 0) shutdownTs = ts

      const isCumulative = data.accountingSnapshot !== null && typeof data.accountingSnapshot === 'object'
      if (data.modelMetrics && typeof data.modelMetrics === 'object') {
        const parsedMap = sumModelMetrics(data.modelMetrics as Record<string, unknown>)
        if (isCumulative) {
          shutdownByModel = parsedMap
          cumulativeSnapshotActive = true
        } else if (cumulativeSnapshotActive) {
          shutdownByModel = parsedMap
          cumulativeSnapshotActive = false
        } else {
          for (const [mk, mv] of parsedMap.entries()) {
            const prev = shutdownByModel.get(mk)
            if (prev) {
              prev.input += mv.input
              prev.cached += mv.cached
              prev.cacheWrite += mv.cacheWrite
              prev.output += mv.output
              prev.reasoning += mv.reasoning
            } else {
              shutdownByModel.set(mk, { ...mv })
            }
          }
        }
      }
    }
  }

  let steps: RawStep[] = perCallSteps
  let hasMeasuredContext: boolean | undefined
  let extraSessionTotals:
    | {
        input: number
        cached: number
        cacheWrite: number
        output: number
        reasoning: number
        turns?: number
        byModel?: Array<{
          model: string
          input: number
          cached: number
          cacheWrite: number
          output: number
          reasoning: number
        }>
      }
    | undefined

  if (steps.length === 0 && shutdownByModel.size > 0) {
    // Session only logged aggregate shutdown modelMetrics (no per-call assistant.usage).
    hasMeasuredContext = false
    const startDate = firstEventTs > 0 ? toLocalDateKey(firstEventTs) : ''
    const endTs = shutdownTs || lastEventTs || mtimeMs
    const endDate = endTs > 0 ? toLocalDateKey(endTs) : ''
    const isSingleDay = Boolean(endDate && (!startDate || startDate === endDate))

    if (isSingleDay) {
      let idx = 0
      const effectiveTurns = Math.max(1, turnCount)
      const modelCount = shutdownByModel.size
      for (const [mKey, u] of shutdownByModel.entries()) {
        idx++
        steps.push({
          turnIndex: 1,
          startedAt: firstEventTs || endTs,
          endedAt: endTs,
          model: mKey,
          input: u.input,
          cached: u.cached,
          cacheWrite: u.cacheWrite,
          output: u.output,
          reasoning: u.reasoning,
          ttftMs: null,
          durMs: modelCount === 1 && shutdownTotalDurMs > 0 ? shutdownTotalDurMs : null,
          representedTurns: idx === 1 ? effectiveTurns : 0
        })
      }
    } else {
      let input = 0
      let cached = 0
      let cacheWrite = 0
      let output = 0
      let reasoning = 0
      const byModel: Array<{
        model: string
        input: number
        cached: number
        cacheWrite: number
        output: number
        reasoning: number
      }> = []
      for (const [mKey, u] of shutdownByModel.entries()) {
        input += u.input
        cached += u.cached
        cacheWrite += u.cacheWrite
        output += u.output
        reasoning += u.reasoning
        byModel.push({
          model: mKey,
          input: u.input,
          cached: u.cached,
          cacheWrite: u.cacheWrite,
          output: u.output,
          reasoning: u.reasoning
        })
      }
      extraSessionTotals = {
        input,
        cached,
        cacheWrite,
        output,
        reasoning,
        turns: Math.max(1, turnCount),
        byModel
      }
    }
  }

  const updatedAt = resolveEffectiveUpdatedAt(steps, Math.max(mtimeMs, st.mtimeMs), lastEventTs)
  const session = buildSessionMetrics({
    source: 'copilot',
    sessionId,
    sessionIdAliases: aliases,
    title: resolveSessionTitle(title, cwd, `GitHub Copilot ${sessionId.slice(0, 8)}`),
    cwd,
    branch,
    model,
    updatedAt,
    running: Date.now() - updatedAt < 8000,
    turnCount,
    steps,
    hasMeasuredContext,
    extraSessionTotals
  })

  copilotCache.set(filePath, { sig, session })
  if (session) {
    copilotInternalIdIndex.set(session.sessionId.toLowerCase(), filePath)
    for (const a of session.sessionIdAliases || []) {
      copilotInternalIdIndex.set(a.toLowerCase(), filePath)
    }
  }
  return cloneSessionMetrics(session)
}

export function scanCopilotSessions(
  homeDir = defaultHomeDir(),
  limit = 16,
  maxAgeMs = 30 * 86_400_000,
  priorityIds: AdapterPriorityInput = []
): SessionMetrics[] {
  const root = defaultCopilotSessionsRoot(homeDir)
  if (!fs.existsSync(root)) return []
  const cacheKey = rootsCacheKey('copilot', [root])
  const { allFiles, recent, dirSig } = copilotDiscovery.scan(
    cacheKey,
    [root],
    (p) => p.endsWith('.jsonl'),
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
      discoveryCache: copilotDiscovery,
      missScope: cacheKey,
      dirSig,
      internalIdIndex: copilotInternalIdIndex,
      fileIdExtractor: extractCopilotFileIds
    })
    recent.push(...extra)
  }
  const out: SessionMetrics[] = []
  for (const item of recent) {
    const s = parseCopilotFile(item.file, item.mtimeMs)
    if (s) out.push(s)
  }
  return out
}
