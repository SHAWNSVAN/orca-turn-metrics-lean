import type {
  ContextSnapshot,
  RemoteCollectorDiagnostics,
  SessionMetrics,
  TurnMetric
} from './protocol.ts'

export interface RemoteCollector {
  key: string
  name: string
  baseUrl: string
  host: string
  endpoint: string
  token: string
  sessionPrefix: string
  originRoot: string
}

export interface ParseRemoteCollectorsResult {
  collectors: RemoteCollector[]
  diagnostics: RemoteCollectorDiagnostics[]
}

export interface FetchRemoteCollectorsOptions {
  timeoutMs?: number
  now?: () => number
  lastSuccessAt?: Record<string, number>
  fetchImpl?: typeof fetch
}

export interface FetchRemoteCollectorsResult {
  sessions: SessionMetrics[]
  diagnostics: RemoteCollectorDiagnostics[]
  lastSuccessAt: Record<string, number>
}

const DEFAULT_TIMEOUT_MS = 5000
const MAX_ERROR_CHARS = 160

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function normalizeCollectorUrl(rawUrl: string): { baseUrl: string; host: string; endpoint: string } | null {
  let parsed: URL
  try {
    parsed = new URL(rawUrl.trim())
  } catch {
    return null
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null
  if (!parsed.host) return null
  const path = parsed.pathname.replace(/\/+$/, '')
  const baseUrl = `${parsed.origin}${path}`
  return { baseUrl, host: parsed.host, endpoint: `${baseUrl}/v1/snapshot` }
}

export function parseRemoteCollectors(raw: unknown): ParseRemoteCollectorsResult {
  const empty: ParseRemoteCollectorsResult = { collectors: [], diagnostics: [] }
  if (raw === undefined || raw === null) return empty
  if (typeof raw !== 'string') {
    return {
      collectors: [],
      diagnostics: [{ name: 'remoteCollectors', error: 'remoteCollectors 必须是 JSON 数组字符串' }]
    }
  }
  if (raw.trim() === '') return empty

  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return {
      collectors: [],
      diagnostics: [{ name: 'remoteCollectors', error: 'remoteCollectors 不是合法 JSON' }]
    }
  }
  if (!Array.isArray(parsed)) {
    return {
      collectors: [],
      diagnostics: [{ name: 'remoteCollectors', error: 'remoteCollectors 必须是 JSON 数组' }]
    }
  }

  const collectors: RemoteCollector[] = []
  const seen = new Set<string>()
  const problems: string[] = []
  parsed.forEach((item, index) => {
    const label = `第 ${index + 1} 项`
    if (!isRecord(item)) {
      problems.push(`${label}不是对象`)
      return
    }
    const name = typeof item.name === 'string' ? item.name.trim() : ''
    const token = typeof item.token === 'string' ? item.token : ''
    const rawUrl = typeof item.url === 'string' ? item.url.trim() : ''
    if (!name) {
      problems.push(`${label}缺少 name`)
      return
    }
    if (!rawUrl) {
      problems.push(`${label}缺少 url`)
      return
    }
    if (!token.trim()) {
      problems.push(`${label}缺少 token`)
      return
    }
    const normalized = normalizeCollectorUrl(rawUrl)
    if (!normalized) {
      problems.push(`${label} url 无效`)
      return
    }
    const key = `${name}\u0000${normalized.baseUrl}`
    if (seen.has(key)) return
    seen.add(key)
    collectors.push({
      key,
      name,
      baseUrl: normalized.baseUrl,
      host: normalized.host,
      endpoint: normalized.endpoint,
      token,
      sessionPrefix: `remote:${encodeURIComponent(name)}:${encodeURIComponent(normalized.baseUrl)}:`,
      originRoot: `remote://${name}@${normalized.host}`
    })
  })

  const diagnostics: RemoteCollectorDiagnostics[] = problems.length
    ? [{ name: 'remoteCollectors', error: `忽略无效配置项：${problems.join('；')}` }]
    : []
  return { collectors, diagnostics }
}

function isValidSnapshotSession(value: unknown): value is SessionMetrics {
  if (!isRecord(value)) return false
  if (typeof value.key !== 'string' || !value.key) return false
  if (typeof value.source !== 'string' || !value.source) return false
  if (typeof value.sessionId !== 'string' || !value.sessionId) return false
  if (typeof value.updatedAt !== 'number' || !Number.isFinite(value.updatedAt)) return false
  if (!isRecord(value.totals)) return false
  if (!Array.isArray(value.turns)) return false
  return true
}

function validateSnapshotPayload(value: unknown): SessionMetrics[] | null {
  if (!isRecord(value)) return null
  if (value.version !== 1) return null
  if (!Array.isArray(value.sessions)) return null
  return value.sessions.filter(isValidSnapshotSession)
}

function tagRemoteSession(
  collector: RemoteCollector,
  session: SessionMetrics
): SessionMetrics {
  const tagged: SessionMetrics = {
    ...session,
    key: `${collector.sessionPrefix}${session.key}`,
    title: typeof session.title === 'string' ? session.title : session.sessionId,
    lastTurnAt:
      typeof session.lastTurnAt === 'number' && Number.isFinite(session.lastTurnAt)
        ? session.lastTurnAt
        : session.updatedAt,
    running: session.running === true,
    turnCount: typeof session.turnCount === 'number' ? session.turnCount : 0,
    totals: session.totals as ContextSnapshot,
    latestTurn: isRecord(session.latestTurn) ? (session.latestTurn as unknown as TurnMetric) : null,
    latestContext: isRecord(session.latestContext)
      ? (session.latestContext as unknown as ContextSnapshot)
      : null,
    avgTps: typeof session.avgTps === 'number' ? session.avgTps : null,
    avgTtftMs: typeof session.avgTtftMs === 'number' ? session.avgTtftMs : null,
    turns: Array.isArray(session.turns) ? session.turns : [],
    originRoot: collector.originRoot,
    remoteName: collector.name,
    remoteHost: collector.host
  }
  delete tagged.inFocusedWorkspace
  return tagged
}

function safeErrorMessage(error: unknown, timeoutMs: number): string {
  if (error && typeof error === 'object') {
    const name = (error as { name?: unknown }).name
    if (name === 'TimeoutError' || name === 'AbortError') return `请求超时（${timeoutMs}ms）`
    const message = (error as { message?: unknown }).message
    if (typeof message === 'string' && message.trim()) {
      return `请求失败：${message.trim()}`.slice(0, MAX_ERROR_CHARS)
    }
  }
  return '请求失败'
}

async function fetchCollectorSessions(
  collector: RemoteCollector,
  options: { timeoutMs: number; fetchImpl: typeof fetch }
): Promise<SessionMetrics[]> {
  let response: Response
  try {
    response = await options.fetchImpl(collector.endpoint, {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${collector.token}`,
        Accept: 'application/json'
      },
      signal: AbortSignal.timeout(options.timeoutMs)
    })
  } catch (error) {
    throw new Error(safeErrorMessage(error, options.timeoutMs))
  }
  if (response.status !== 200) {
    await response.arrayBuffer().catch(() => undefined)
    throw new Error(`HTTP ${response.status}`)
  }
  let text: string
  try {
    text = await response.text()
  } catch (error) {
    throw new Error(safeErrorMessage(error, options.timeoutMs))
  }
  let body: unknown
  try {
    body = JSON.parse(text)
  } catch {
    throw new Error('响应不是合法 JSON')
  }
  const sessions = validateSnapshotPayload(body)
  if (!sessions) throw new Error('快照响应格式无效（需要 version=1 与 sessions 数组）')
  return sessions.map((session) => tagRemoteSession(collector, session))
}

export async function collectRemoteSessions(
  rawConfig: unknown,
  options: FetchRemoteCollectorsOptions = {}
): Promise<FetchRemoteCollectorsResult> {
  const parsedConfig = parseRemoteCollectors(rawConfig)
  if (parsedConfig.collectors.length === 0) {
    return {
      sessions: [],
      diagnostics: parsedConfig.diagnostics,
      lastSuccessAt: {}
    }
  }

  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS
  const now = options.now ?? Date.now
  const fetchImpl = options.fetchImpl ?? fetch
  const previousSuccess = options.lastSuccessAt ?? {}
  const nextSuccess: Record<string, number> = {}
  const diagnostics: RemoteCollectorDiagnostics[] = [...parsedConfig.diagnostics]
  const sessions: SessionMetrics[] = []

  const outcomes = await Promise.all(
    parsedConfig.collectors.map(async (collector) => {
      try {
        const fetched = await fetchCollectorSessions(collector, { timeoutMs, fetchImpl })
        return { collector, sessions: fetched, error: undefined }
      } catch (error) {
        return {
          collector,
          sessions: [] as SessionMetrics[],
          error: error instanceof Error ? error.message : '请求失败'
        }
      }
    })
  )

  for (const outcome of outcomes) {
    const prior = previousSuccess[outcome.collector.key]
    const hasPrior = typeof prior === 'number' && Number.isFinite(prior)
    if (outcome.error) {
      if (hasPrior) nextSuccess[outcome.collector.key] = prior
      diagnostics.push({
        name: outcome.collector.name,
        error: outcome.error,
        ...(hasPrior ? { lastSuccessAt: prior } : {})
      })
      continue
    }
    const successAt = now()
    nextSuccess[outcome.collector.key] = successAt
    diagnostics.push({
      name: outcome.collector.name,
      lastSuccessAt: successAt
    })
    sessions.push(...outcome.sessions)
  }

  return { sessions, diagnostics, lastSuccessAt: nextSuccess }
}

export function mergeRemoteSessions(
  localSessions: readonly SessionMetrics[],
  remoteSessions: readonly SessionMetrics[]
): SessionMetrics[] {
  const localKeys = new Set(localSessions.map((session) => session.key))
  const seen = new Set<string>()
  const merged = [...localSessions]
  for (const session of remoteSessions) {
    if (localKeys.has(session.key) || seen.has(session.key)) continue
    seen.add(session.key)
    merged.push(session)
  }
  return merged
}
