import { timingSafeEqual } from 'node:crypto'
import http from 'node:http'
import type {
  ContextSnapshot,
  MagpieAttribution,
  SessionMetrics,
  TurnMetric,
  UnattributedModelUsage,
  UnattributedUsage,
  UsageBucket
} from './protocol.ts'

const MAX_SNAPSHOT_SESSIONS = 200
const MAX_TURNS_PER_SESSION = 30

export interface RemoteSnapshotPayload {
  version: 1
  name: string
  generatedAt: number
  sessions: SessionMetrics[]
}

export interface StartRemoteSnapshotOptions {
  token: string
  name?: string
  bind?: string
  port?: number
  getSessions: () => readonly SessionMetrics[]
  now?: () => number
}

export interface RemoteSnapshotHandle {
  host: string
  port: number
  url: string
  stop: () => Promise<void>
}

function pickFields<T extends object>(source: T, keys: readonly string[]): T {
  const out: Record<string, unknown> = {}
  for (const key of keys) {
    const value = (source as Record<string, unknown>)[key]
    if (value !== undefined) out[key] = value
  }
  return out as T
}

const CONTEXT_KEYS = [
  'input', 'cached', 'cacheWrite', 'output', 'reasoning', 'totalTokens', 'cachePct'
] as const
const TURN_KEYS = [
  'turnIndex', 'startedAt', 'endedAt', 'model', 'input', 'cached', 'cacheWrite', 'output',
  'reasoning', 'ttftMs', 'genMs', 'durMs', 'tps', 'live', 'endModel', 'endContextTokens',
  'endContextMeasured', 'contextDeltaTokens'
] as const
const USAGE_BUCKET_KEYS = [
  'date', 'model', 'input', 'cached', 'cacheWrite', 'output', 'reasoning', 'totalTokens',
  'turns', 'calls', 'ttftSumMs', 'ttftCount', 'timedOut', 'timedGenMs'
] as const
const MODEL_USAGE_KEYS = [
  'model', 'input', 'cached', 'cacheWrite', 'output', 'reasoning', 'totalTokens'
] as const
const UNATTRIBUTED_KEYS = [
  'input', 'cached', 'cacheWrite', 'output', 'reasoning', 'totalTokens', 'turns'
] as const
const MAGPIE_KEYS = [
  'aliasModel', 'provider', 'served', 'tries', 'backendChanged', 'affinityKept', 'affinityWhy',
  'note', 'at'
] as const
const SESSION_KEYS = [
  'key', 'source', 'sessionId', 'title', 'cwd', 'branch', 'model', 'updatedAt', 'lastTurnAt',
  'running', 'turnCount', 'totals', 'latestTurn', 'latestContext', 'avgTps', 'avgTtftMs', 'turns',
  'usageBuckets', 'unattributedUsage', 'sessionIdAliases', 'contextWindowTokens',
  'hasMeasuredContext', 'inFocusedWorkspace', 'originRoot', 'remoteName', 'remoteHost', 'magpie'
] as const

function pickContext(value: ContextSnapshot): ContextSnapshot {
  return pickFields(value, CONTEXT_KEYS)
}

function pickTurn(value: TurnMetric): TurnMetric {
  return pickFields(value, TURN_KEYS)
}

function pickUsageBucket(value: UsageBucket): UsageBucket {
  return pickFields(value, USAGE_BUCKET_KEYS)
}

function pickModelUsage(value: UnattributedModelUsage): UnattributedModelUsage {
  return pickFields(value, MODEL_USAGE_KEYS)
}

function pickUnattributedUsage(value: UnattributedUsage): UnattributedUsage {
  const out = pickFields(value, UNATTRIBUTED_KEYS) as UnattributedUsage
  if (value.byModel) out.byModel = value.byModel.map(pickModelUsage)
  return out
}

function pickMagpie(value: MagpieAttribution): MagpieAttribution {
  return pickFields(value, MAGPIE_KEYS)
}

function pickSession(value: SessionMetrics): SessionMetrics {
  const out = pickFields(value, SESSION_KEYS)
  out.totals = pickContext(value.totals)
  out.latestTurn = value.latestTurn ? pickTurn(value.latestTurn) : null
  out.latestContext = value.latestContext ? pickContext(value.latestContext) : null
  out.turns = value.turns.slice(0, MAX_TURNS_PER_SESSION).map(pickTurn)
  if (value.usageBuckets) out.usageBuckets = value.usageBuckets.map(pickUsageBucket)
  if (value.unattributedUsage) out.unattributedUsage = pickUnattributedUsage(value.unattributedUsage)
  if (value.sessionIdAliases) out.sessionIdAliases = [...value.sessionIdAliases]
  if (value.magpie) out.magpie = pickMagpie(value.magpie)
  return out
}

export function buildSnapshotPayload(
  name: string,
  sessions: readonly SessionMetrics[],
  generatedAt = Date.now()
): RemoteSnapshotPayload {
  return {
    version: 1,
    name,
    generatedAt,
    sessions: sessions.slice(0, MAX_SNAPSHOT_SESSIONS).map(pickSession)
  }
}

function isAuthorized(header: string | string[] | undefined, token: string): boolean {
  if (typeof header !== 'string') return false
  const match = /^Bearer (.+)$/i.exec(header)
  if (!match) return false
  const given = Buffer.from(match[1])
  const expected = Buffer.from(token)
  return given.length === expected.length && timingSafeEqual(given, expected)
}

function sendJson(
  res: http.ServerResponse,
  status: number,
  body: unknown,
  headers: Record<string, string> = {}
): void {
  const data = JSON.stringify(body)
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(data),
    'Cache-Control': 'no-store',
    ...headers
  })
  res.end(data)
}

function formatHost(host: string): string {
  return host.includes(':') ? `[${host}]` : host
}

export async function startRemoteSnapshotServer(
  options: StartRemoteSnapshotOptions
): Promise<RemoteSnapshotHandle> {
  const { token, name = '', bind = '127.0.0.1', port = 4318, getSessions, now = Date.now } = options
  if (typeof token !== 'string' || token.trim().length === 0) {
    throw new Error('remote snapshot server requires a non-empty bearer token')
  }

  const server = http.createServer((req, res) => {
    const method = req.method ?? ''
    if (method !== 'GET') {
      sendJson(res, 405, { error: 'method not allowed' }, { Allow: 'GET' })
      return
    }
    let pathname: string
    try {
      pathname = new URL(req.url ?? '/', 'http://localhost').pathname
    } catch {
      sendJson(res, 400, { error: 'bad request' })
      return
    }
    if (pathname !== '/v1/snapshot') {
      sendJson(res, 404, { error: 'not found' })
      return
    }
    if (!isAuthorized(req.headers.authorization, token)) {
      sendJson(res, 401, { error: 'unauthorized' }, { 'WWW-Authenticate': 'Bearer' })
      return
    }
    try {
      sendJson(res, 200, buildSnapshotPayload(name, getSessions(), now()))
    } catch {
      sendJson(res, 500, { error: 'snapshot unavailable' })
    }
  })

  await new Promise<void>((resolve, reject) => {
    const onError = (error: Error): void => {
      server.removeListener('listening', onListening)
      reject(error)
    }
    const onListening = (): void => {
      server.removeListener('error', onError)
      resolve()
    }
    server.once('error', onError)
    server.once('listening', onListening)
    server.listen(port, bind)
  })
  server.on('error', () => {})

  const address = server.address()
  if (!address || typeof address === 'string') {
    await new Promise<void>((resolve) => server.close(() => resolve()))
    throw new Error('remote snapshot server is not listening on a TCP address')
  }

  let stopPromise: Promise<void> | null = null
  const stop = (): Promise<void> => {
    if (stopPromise) return stopPromise
    stopPromise = new Promise<void>((resolve) => {
      server.close(() => resolve())
      server.closeAllConnections()
    })
    return stopPromise
  }

  return {
    host: address.address,
    port: address.port,
    url: `http://${formatHost(address.address)}:${address.port}`,
    stop
  }
}
