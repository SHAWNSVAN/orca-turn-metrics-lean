import assert from 'node:assert/strict'
import http from 'node:http'
import net from 'node:net'
import test from 'node:test'
import type { ContextSnapshot, SessionMetrics, TurnMetric } from '../src/protocol.ts'
import {
  buildSnapshotPayload,
  startRemoteSnapshotServer,
  type StartRemoteSnapshotOptions
} from '../src/remote-snapshot.ts'

const TOKEN = ['unit', 'token', 'value'].join('-')
const SESSION_KEYS = new Set(
  ('key source sessionId title cwd branch model updatedAt lastTurnAt running turnCount totals ' +
    'latestTurn latestContext avgTps avgTtftMs turns usageBuckets unattributedUsage ' +
    'sessionIdAliases contextWindowTokens hasMeasuredContext inFocusedWorkspace originRoot ' +
    'remoteName remoteHost magpie').split(' ')
)

function ctx(overrides: Partial<ContextSnapshot> = {}): ContextSnapshot {
  return {
    input: 0, cached: 0, cacheWrite: 0, output: 0, reasoning: 0, totalTokens: 0, cachePct: 0,
    ...overrides
  }
}

function fakeTurn(): TurnMetric {
  return {
    turnIndex: 1, startedAt: 1699999990000, endedAt: 1699999999000, model: 'group/executor',
    input: 60, cached: 15, cacheWrite: 2, output: 20, reasoning: 5, ttftMs: 120, genMs: 400,
    durMs: 800, tps: 50, live: false, endModel: 'group/executor', endContextTokens: 32000,
    endContextMeasured: true, contextDeltaTokens: 100
  }
}

function fakeSession(overrides: Partial<SessionMetrics> = {}): SessionMetrics {
  return {
    key: 'pi:local-1', source: 'pi', sessionId: 'local-1', title: '指标会话',
    cwd: '/home/user/project', updatedAt: 1700000000000, lastTurnAt: 1699999999000,
    running: false, turnCount: 2,
    totals: ctx({ input: 120, cached: 30, cacheWrite: 5, output: 40, reasoning: 10, totalTokens: 195, cachePct: 24 }),
    latestTurn: fakeTurn(),
    latestContext: ctx({ input: 60, cached: 15, cacheWrite: 2, output: 20, reasoning: 5, totalTokens: 32000, cachePct: 24 }),
    avgTps: 50, avgTtftMs: 120, turns: [], ...overrides
  }
}

interface HttpResponse {
  status: number
  body: string
  json: () => any
}

function request(url: string, headers: Record<string, string> = {}): Promise<HttpResponse> {
  return new Promise((resolve, reject) => {
    const req = http.request(url, { method: 'GET', headers, agent: false }, (res) => {
      const chunks: Buffer[] = []
      res.on('data', (chunk: Buffer) => chunks.push(chunk))
      res.on('end', () => {
        const body = Buffer.concat(chunks).toString('utf8')
        resolve({ status: res.statusCode ?? 0, body, json: () => JSON.parse(body) })
      })
    })
    req.on('error', reject)
    req.end()
  })
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer()
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const address = server.address()
      if (!address || typeof address === 'string') return reject(new Error('no tcp address'))
      const port = address.port
      server.close(() => resolve(port))
    })
  })
}

function bindPort(port: number): Promise<net.Server> {
  return new Promise((resolve, reject) => {
    const server = net.createServer()
    server.once('error', reject)
    server.listen(port, '127.0.0.1', () => resolve(server))
  })
}

function closeServer(server: net.Server): Promise<void> {
  return new Promise((resolve) => server.close(() => resolve()))
}

function startOptions(overrides: Partial<StartRemoteSnapshotOptions> = {}): StartRemoteSnapshotOptions {
  return {
    token: TOKEN, name: 'PC-WSL', port: 0, getSessions: () => [fakeSession()],
    now: () => 1800000000000, ...overrides
  }
}

test('payload keeps only SessionMetrics metric fields, drops transcript/prompt/log data, and caps size', () => {
  const leaky = {
    ...fakeSession({ turns: Array.from({ length: 35 }, (_, turnIndex) => ({ ...fakeTurn(), turnIndex })) }),
    transcript: 'SECRET_TRANSCRIPT', prompt: 'SECRET_PROMPT', fullLog: 'SECRET_LOG',
    conversation: 'SECRET_CONVERSATION'
  } as unknown as SessionMetrics
  ;(leaky.totals as any).transcript = 'SECRET_TOTALS_TRANSCRIPT'
  ;(leaky.turns[0] as any).prompt = 'SECRET_TURN_PROMPT'
  ;(leaky.latestTurn as any).transcript = 'SECRET_LATEST_TURN_TRANSCRIPT'

  const payload = buildSnapshotPayload('PC-WSL', [leaky], 1800000000000)
  assert.equal(payload.version, 1)
  assert.equal(payload.name, 'PC-WSL')
  assert.equal(payload.generatedAt, 1800000000000)
  const session = payload.sessions[0]
  assert.ok(Object.keys(session).every((key) => SESSION_KEYS.has(key)))
  assert.equal(session.turns.length, 30)
  assert.equal(session.totals.input, 120)
  const serialized = JSON.stringify(payload)
  for (const forbidden of ['SECRET', 'transcript', 'prompt', 'fullLog', 'conversation']) {
    assert.ok(!serialized.includes(forbidden), forbidden)
  }

  const many = Array.from({ length: 250 }, (_, i) =>
    fakeSession({ key: `pi:s-${i}`, sessionId: `s-${i}` })
  )
  assert.equal(buildSnapshotPayload('PC', many, 1).sessions.length, 200)

  const tagged = buildSnapshotPayload(
    'PC', [fakeSession({ remoteName: 'MacBook', remoteHost: 'mac.tailnet' })], 2
  )
  assert.equal(tagged.sessions[0].remoteName, 'MacBook')
  assert.equal(tagged.sessions[0].remoteHost, 'mac.tailnet')
})

test('authorized GET /v1/snapshot returns 200 metric JSON on default loopback bind', async (t) => {
  const handle = await startRemoteSnapshotServer(startOptions())
  t.after(() => handle.stop())
  assert.equal(handle.host, '127.0.0.1')
  assert.ok(handle.port > 0)
  assert.equal(handle.url, `http://127.0.0.1:${handle.port}`)

  const res = await fetch(`${handle.url}/v1/snapshot`, {
    headers: { Authorization: `Bearer ${TOKEN}` }
  })
  assert.equal(res.status, 200)
  assert.match(res.headers.get('content-type') ?? '', /^application\/json/)
  assert.equal(res.headers.get('cache-control'), 'no-store')
  const body = await res.json()
  assert.deepEqual(Object.keys(body).sort(), ['generatedAt', 'name', 'sessions', 'version'])
  assert.equal(body.version, 1)
  assert.equal(body.name, 'PC-WSL')
  assert.equal(body.generatedAt, 1800000000000)
  assert.equal(body.sessions.length, 1)
  assert.equal(body.sessions[0].key, 'pi:local-1')
  assert.equal(body.sessions[0].latestTurn.tps, 50)
})

test('empty sessions payload returns 200 with an empty list', async (t) => {
  const handle = await startRemoteSnapshotServer(startOptions({ getSessions: () => [] }))
  t.after(() => handle.stop())
  const res = await fetch(`${handle.url}/v1/snapshot`, {
    headers: { Authorization: `Bearer ${TOKEN}` }
  })
  assert.equal(res.status, 200)
  const body = await res.json()
  assert.deepEqual(body.sessions, [])
  assert.equal(body.version, 1)
})

test('lowercase bearer scheme and query parameters do not weaken auth', async (t) => {
  const handle = await startRemoteSnapshotServer(startOptions())
  t.after(() => handle.stop())
  const ok = await fetch(`${handle.url}/v1/snapshot?foo=bar&token=${TOKEN}`, {
    headers: { authorization: `bearer ${TOKEN}` }
  })
  assert.equal(ok.status, 200)
  const queryOnly = await fetch(`${handle.url}/v1/snapshot?token=${TOKEN}`)
  assert.equal(queryOnly.status, 401)
})

test('missing or wrong bearer token returns 401 without leaking the token', async (t) => {
  const handle = await startRemoteSnapshotServer(startOptions())
  t.after(() => handle.stop())
  const cases: Array<Record<string, string>> = [
    {}, { Authorization: 'Bearer wrong-token' }, { Authorization: `Basic ${TOKEN}` },
    { Authorization: 'Bearer' }, { Authorization: `Bearer ${TOKEN} extra` }, { Authorization: TOKEN }
  ]
  for (const headers of cases) {
    const res = await fetch(`${handle.url}/v1/snapshot`, { headers })
    assert.equal(res.status, 401, JSON.stringify(headers))
    assert.equal(res.headers.get('www-authenticate'), 'Bearer')
    assert.ok(!(await res.text()).includes(TOKEN))
  }
})

test('non-GET returns 405 and unknown paths return 404', async (t) => {
  const handle = await startRemoteSnapshotServer(startOptions())
  t.after(() => handle.stop())
  for (const method of ['POST', 'PUT', 'DELETE', 'PATCH', 'HEAD']) {
    const res = await fetch(`${handle.url}/v1/snapshot`, {
      method, headers: { Authorization: `Bearer ${TOKEN}` }
    })
    assert.equal(res.status, 405, method)
    assert.equal(res.headers.get('allow'), 'GET')
  }
  const unauthPost = await fetch(`${handle.url}/v1/snapshot`, { method: 'POST' })
  assert.equal(unauthPost.status, 405)
  for (const path of ['/', '/v1/snapshot/', '/v1/other', '/v2/snapshot']) {
    const res = await fetch(`${handle.url}${path}`, {
      headers: { Authorization: `Bearer ${TOKEN}` }
    })
    assert.equal(res.status, 404, path)
  }
})

test('empty or whitespace token refuses to start and never binds the port', async () => {
  const port = await freePort()
  for (const token of ['', '   ', undefined]) {
    await assert.rejects(
      startRemoteSnapshotServer(startOptions({ token: token as any, port })),
      /bearer token/
    )
  }
  const server = await bindPort(port)
  await closeServer(server)
})

test('duplicate requests and repeated start/stop cycles release the port without leaks', async () => {
  const auth = { Authorization: `Bearer ${TOKEN}` }
  const first = await startRemoteSnapshotServer(startOptions({ port: 0 }))
  const port = first.port
  try {
    const responses = await Promise.all(
      Array.from({ length: 12 }, () => request(`${first.url}/v1/snapshot`, auth))
    )
    for (const res of responses) {
      assert.equal(res.status, 200)
      assert.equal(res.json().sessions.length, 1)
    }
  } finally {
    await first.stop()
    await first.stop()
  }
  for (let cycle = 0; cycle < 3; cycle += 1) {
    const handle = await startRemoteSnapshotServer(startOptions({ port }))
    try {
      assert.equal(handle.port, port)
      assert.equal((await request(`${handle.url}/v1/snapshot`, auth)).status, 200)
    } finally {
      await handle.stop()
      await handle.stop()
    }
  }
  const rebound = await bindPort(port)
  await closeServer(rebound)
  await assert.rejects(request(`http://127.0.0.1:${port}/v1/snapshot`, auth))
})

test('token never appears in logs during start, auth failures, and stop', async (t) => {
  const written: string[] = []
  const original = { log: console.log, info: console.info, warn: console.warn, error: console.error }
  const capture = (...args: unknown[]) => {
    written.push(args.map(String).join(' '))
  }
  console.log = capture
  console.info = capture
  console.warn = capture
  console.error = capture
  t.after(() => Object.assign(console, original))
  const handle = await startRemoteSnapshotServer(startOptions())
  await fetch(`${handle.url}/v1/snapshot`)
  await fetch(`${handle.url}/v1/snapshot`, { headers: { Authorization: `Bearer ${TOKEN}` } })
  await handle.stop()
  assert.ok(written.every((line) => !line.includes(TOKEN)))
})
