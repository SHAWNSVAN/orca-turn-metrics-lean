import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import test, { after } from 'node:test'
import vm from 'node:vm'
import type { ContextSnapshot, MetricsStatePayload, SessionMetrics, TurnMetric } from '../src/protocol.ts'
import { buildSnapshotPayload } from '../src/remote-snapshot.ts'
import {
  collectRemoteSessions,
  mergeRemoteSessions,
  parseRemoteCollectors
} from '../src/remote-collector.ts'
import { orderSessionsForDisplay, pickActiveSession } from '../src/selection.ts'
import activate, { deactivate } from '../src/worker.ts'

const TOKEN = ['collector', 'secret', 'token'].join('-')
const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'tm-remote-collector-'))
const originalHome = process.env.HOME
const originalXdgCache = process.env.XDG_CACHE_HOME
process.env.HOME = tmpHome
process.env.XDG_CACHE_HOME = path.join(tmpHome, '.cache')

function writeLocalPiFixture(): void {
  const dir = path.join(tmpHome, '.pi', 'agent', 'sessions', 'proj')
  fs.mkdirSync(dir, { recursive: true })
  const nowMs = Date.now()
  const userTs = new Date(nowMs - 1000).toISOString()
  const assistantTs = new Date(nowMs).toISOString()
  const lines = [
    { type: 'session', cwd: '/work/local-proj', id: 'local-1' },
    {
      type: 'message',
      timestamp: userTs,
      message: { role: 'user', content: '本地会话', timestamp: userTs }
    },
    {
      type: 'message',
      timestamp: assistantTs,
      message: {
        role: 'assistant',
        model: 'gpt-5',
        provider: 'openai',
        usage: { input: 100, cached: 50, output: 10 },
        timestamp: assistantTs
      }
    }
  ]
  fs.writeFileSync(
    path.join(dir, '2026-12-16_local-1.jsonl'),
    lines.map((line) => JSON.stringify(line)).join('\n'),
    'utf8'
  )
}
writeLocalPiFixture()

after(() => {
  deactivate()
  process.env.HOME = originalHome
  if (originalXdgCache === undefined) delete process.env.XDG_CACHE_HOME
  else process.env.XDG_CACHE_HOME = originalXdgCache
  fs.rmSync(tmpHome, { recursive: true, force: true })
})

function ctx(overrides: Partial<ContextSnapshot> = {}): ContextSnapshot {
  return {
    input: 0, cached: 0, cacheWrite: 0, output: 0, reasoning: 0, totalTokens: 0, cachePct: 0,
    ...overrides
  }
}

function fakeTurn(): TurnMetric {
  return {
    turnIndex: 1, startedAt: 1700000000000, endedAt: 1700000000500, model: 'group/executor',
    input: 60, cached: 15, cacheWrite: 2, output: 20, reasoning: 5, ttftMs: 120, genMs: 400,
    durMs: 800, tps: 50, live: false, endModel: 'group/executor', endContextTokens: 32000,
    endContextMeasured: true, contextDeltaTokens: 100
  }
}

function fakeSession(overrides: Partial<SessionMetrics> = {}): SessionMetrics {
  return {
    key: 'pi:local-1', source: 'pi', sessionId: 'local-1', title: '远端会话',
    cwd: '/work/remote-proj', updatedAt: 1700000000000, lastTurnAt: 1700000000500,
    running: false, turnCount: 2,
    totals: ctx({ input: 120, cached: 30, cacheWrite: 5, output: 40, reasoning: 10, totalTokens: 195, cachePct: 24 }),
    latestTurn: fakeTurn(),
    latestContext: ctx({ input: 60, cached: 15, cacheWrite: 2, output: 20, reasoning: 8, totalTokens: 32000, cachePct: 24 }),
    avgTps: 50, avgTtftMs: 120, turns: [], ...overrides
  }
}

type MockMode = 'ok' | '401' | 'badjson' | 'badpayload' | 'hang'

interface MockCollector {
  url: string
  host: string
  token: string
  sessions: SessionMetrics[]
  hits: Array<{ path: string; auth: string }>
  setMode: (mode: MockMode) => void
  close: () => Promise<void>
}

function listen(server: http.Server): Promise<number> {
  return new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const address = server.address()
      if (!address || typeof address === 'string') return reject(new Error('no tcp address'))
      resolve(address.port)
    })
  })
}

async function startMockCollector(
  token: string,
  sessions: SessionMetrics[],
  name = 'PC-WSL'
): Promise<MockCollector> {
  let mode: MockMode = 'ok'
  const hits: Array<{ path: string; auth: string }> = []
  const server = http.createServer((req, res) => {
    hits.push({ path: req.url ?? '', auth: String(req.headers.authorization ?? '') })
    if (mode === 'hang') return
    if (mode === 'badjson') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end('not-json')
      return
    }
    if (mode === 'badpayload') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ version: 2, sessions: [] }))
      return
    }
    if (mode === '401' || req.headers.authorization !== `Bearer ${token}`) {
      res.writeHead(401, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ error: 'unauthorized' }))
      return
    }
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify(buildSnapshotPayload(name, sessions, Date.now())))
  })
  const port = await listen(server)
  let closed = false
  return {
    url: `http://127.0.0.1:${port}`,
    host: `127.0.0.1:${port}`,
    token,
    sessions,
    hits,
    setMode: (next) => {
      mode = next
    },
    close: () => {
      if (closed) return Promise.resolve()
      closed = true
      server.closeAllConnections()
      return new Promise((resolve) => server.close(() => resolve()))
    }
  }
}

async function freePort(): Promise<number> {
  const server = net.createServer()
  const port = await listen(server)
  await new Promise<void>((resolve) => server.close(() => resolve()))
  return port
}

interface FakeOrca {
  orca: any
  logs: string[]
  settings: Record<string, unknown>
  call: (name: string, input?: unknown) => Promise<any>
  getState: () => Promise<MetricsStatePayload>
}

function makeOrca(initialSettings: Record<string, unknown> = {}): FakeOrca {
  const settings: Record<string, unknown> = { ...initialSettings }
  const settingsHandlers: Array<() => void> = []
  const rpc = new Map<string, (input?: unknown) => Promise<unknown>>()
  const logs: string[] = []
  const disposable = () => ({ dispose() {} })
  const orca: any = {
    settings: {
      get: async () => ({ ...settings }),
      set: async (key: string, value: unknown) => {
        settings[key] = value
      },
      onDidChange: (fn: () => void) => {
        settingsHandlers.push(fn)
        return disposable()
      }
    },
    storage: {
      get: async () => null,
      set: async () => {},
      onDidChange: () => disposable()
    },
    host: {
      has: () => false,
      call: async () => null
    },
    panels: {
      handle: (name: string, fn: (input?: unknown) => Promise<unknown>) => {
        rpc.set(name, fn)
        return disposable()
      },
      post: () => {}
    },
    commands: { register: () => disposable() },
    events: { on: () => disposable() },
    log: (line: unknown) => {
      logs.push(String(line))
    }
  }
  return {
    orca,
    logs,
    settings,
    call: async (name, input) => await rpc.get(name)!(input),
    getState: async () => (await rpc.get('getState')!({})) as MetricsStatePayload
  }
}

async function waitFor<T>(
  check: () => Promise<T | undefined | false> | T | undefined | false,
  timeoutMs = 5000
): Promise<T> {
  const start = Date.now()
  let lastError: unknown
  while (Date.now() - start < timeoutMs) {
    try {
      const value = await check()
      if (value) return value as T
    } catch (error) {
      lastError = error
    }
    await new Promise((resolve) => setTimeout(resolve, 25))
  }
  throw new Error(
    `timed out waiting for condition${lastError instanceof Error ? `: ${lastError.message}` : ''}`
  )
}

function localSessionOf(state: MetricsStatePayload): SessionMetrics | undefined {
  return state.sessions.find((s) => s.source === 'pi' && !s.remoteName)
}

function remoteSessionsOf(state: MetricsStatePayload): SessionMetrics[] {
  return state.sessions.filter((s) => Boolean(s.remoteName))
}

test('parseRemoteCollectors: empty/invalid/duplicate configs are safe and token-free', () => {
  assert.deepEqual(parseRemoteCollectors(''), { collectors: [], diagnostics: [] })
  assert.deepEqual(parseRemoteCollectors('   '), { collectors: [], diagnostics: [] })
  assert.deepEqual(parseRemoteCollectors(undefined), { collectors: [], diagnostics: [] })

  const parsed = parseRemoteCollectors(
    JSON.stringify([{ name: ' PC ', url: 'http://127.0.0.1:4318/?token=leak#x', token: TOKEN }])
  )
  assert.equal(parsed.collectors.length, 1)
  assert.equal(parsed.collectors[0].name, 'PC')
  assert.equal(parsed.collectors[0].baseUrl, 'http://127.0.0.1:4318')
  assert.equal(parsed.collectors[0].endpoint, 'http://127.0.0.1:4318/v1/snapshot')
  assert.equal(parsed.collectors[0].host, '127.0.0.1:4318')
  assert.ok(parsed.collectors[0].sessionPrefix.startsWith('remote:PC:'))
  assert.equal(parsed.diagnostics.length, 0)

  const basePath = parseRemoteCollectors(
    JSON.stringify([{ name: 'P', url: 'http://host:1/base/', token: TOKEN }])
  )
  assert.equal(basePath.collectors[0].endpoint, 'http://host:1/base/v1/snapshot')

  const deduped = parseRemoteCollectors(
    JSON.stringify([
      { name: 'P', url: 'http://host:1/', token: TOKEN },
      { name: 'P', url: 'http://host:1', token: 'other' }
    ])
  )
  assert.equal(deduped.collectors.length, 1)

  const invalidCases = [
    `{bad json ${TOKEN}`,
    JSON.stringify({ token: TOKEN }),
    JSON.stringify([null, 5, { name: 'P', url: '', token: TOKEN }, { name: 'Q', url: 'ftp://h', token: TOKEN }])
  ]
  for (const raw of invalidCases) {
    const result = parseRemoteCollectors(raw)
    assert.ok(result.diagnostics.length > 0)
    assert.ok(!JSON.stringify(result.diagnostics).includes(TOKEN))
  }
  assert.equal(
    parseRemoteCollectors(JSON.stringify([{ name: 'P', url: '', token: TOKEN }])).collectors.length,
    0
  )
})

test('collectRemoteSessions: 200 snapshot tags source, prefixes keys, and stays token-free', async (t) => {
  const server = await startMockCollector(TOKEN, [fakeSession()])
  t.after(() => server.close())
  const rawConfig = JSON.stringify([{ name: 'PC-WSL', url: `${server.url}/`, token: TOKEN }])
  const collectorKey = parseRemoteCollectors(rawConfig).collectors[0].key

  let clock = 1800000000000
  const first = await collectRemoteSessions(rawConfig, { now: () => clock })
  assert.equal(first.sessions.length, 1)
  const remote = first.sessions[0]
  assert.ok(remote.key.startsWith(parseRemoteCollectors(rawConfig).collectors[0].sessionPrefix))
  assert.ok(remote.key.endsWith(fakeSession().key))
  assert.equal(remote.remoteName, 'PC-WSL')
  assert.equal(remote.remoteHost, server.host)
  assert.equal(remote.originRoot, `remote://PC-WSL@${server.host}`)
  assert.equal(remote.turns.length, 0)
  assert.equal(remote.totals.totalTokens, 195)
  assert.deepEqual(first.diagnostics, [{ name: 'PC-WSL', lastSuccessAt: 1800000000000 }])
  assert.equal(first.lastSuccessAt[collectorKey], 1800000000000)
  assert.deepEqual(server.hits[0], {
    path: '/v1/snapshot',
    auth: `Bearer ${TOKEN}`
  })
  assert.ok(!JSON.stringify(first.diagnostics).includes(TOKEN))

  clock = 1800000001000
  const second = await collectRemoteSessions(rawConfig, {
    now: () => clock,
    lastSuccessAt: first.lastSuccessAt
  })
  assert.equal(second.sessions.length, 1)
  assert.equal(second.sessions[0].key, remote.key)
  assert.deepEqual(second.diagnostics, [{ name: 'PC-WSL', lastSuccessAt: 1800000001000 }])
})

test('mergeRemoteSessions: keeps local sessions, rejects key collisions, is idempotent', () => {
  const local = fakeSession({ key: 'pi:local-1', title: 'LOCAL' })
  const remoteA = fakeSession({
    key: 'remote:PC:http%3A%2F%2Fhost:pi:local-1',
    title: 'REMOTE',
    remoteName: 'PC',
    remoteHost: 'host',
    originRoot: 'remote://PC@host'
  })
  const remoteB = fakeSession({
    key: 'remote:OTHER:http%3A%2F%2Fother:pi:local-1',
    title: 'OTHER',
    remoteName: 'OTHER',
    remoteHost: 'other',
    originRoot: 'remote://OTHER@other'
  })
  const once = mergeRemoteSessions([local], [remoteA, remoteA, remoteB])
  assert.equal(once.length, 3)
  assert.equal(once.filter((s) => s.key === remoteA.key).length, 1)
  assert.equal(once[0].key, local.key)
  assert.equal(once[0].title, 'LOCAL')
  const repeated = mergeRemoteSessions([local], once.slice(1))
  assert.deepEqual(repeated.map((s) => s.key), once.map((s) => s.key))

  const colliding = mergeRemoteSessions([local], [{ ...remoteA, key: local.key }])
  assert.equal(colliding.length, 1)
  assert.equal(colliding[0].title, 'LOCAL')
})

test('collectRemoteSessions: 401 keeps lastSuccessAt, records error, never throws or leaks token', async (t) => {
  const server = await startMockCollector(TOKEN, [fakeSession()])
  server.setMode('401')
  t.after(() => server.close())
  const rawConfig = JSON.stringify([{ name: 'PC-WSL', url: server.url, token: TOKEN }])
  const collectorKey = parseRemoteCollectors(rawConfig).collectors[0].key
  const result = await collectRemoteSessions(rawConfig, {
    now: () => 1800000000000,
    lastSuccessAt: { [collectorKey]: 1799999999000 }
  })
  assert.equal(result.sessions.length, 0)
  assert.equal(result.diagnostics.length, 1)
  assert.equal(result.diagnostics[0].name, 'PC-WSL')
  assert.match(result.diagnostics[0].error || '', /401/)
  assert.equal(result.diagnostics[0].lastSuccessAt, 1799999999000)
  assert.equal(result.lastSuccessAt[collectorKey], 1799999999000)
  const serialized = JSON.stringify(result)
  assert.ok(!serialized.includes(TOKEN))
})

test('collectRemoteSessions: invalid JSON/payload, timeout, and unreachable are isolated errors', async (t) => {
  const badJson = await startMockCollector(TOKEN, [fakeSession()])
  badJson.setMode('badjson')
  t.after(() => badJson.close())
  const jsonResult = await collectRemoteSessions(
    JSON.stringify([{ name: 'BadJson', url: badJson.url, token: TOKEN }])
  )
  assert.equal(jsonResult.sessions.length, 0)
  assert.match(jsonResult.diagnostics[0].error || '', /JSON/)

  const badPayload = await startMockCollector(TOKEN, [fakeSession()])
  badPayload.setMode('badpayload')
  t.after(() => badPayload.close())
  const payloadResult = await collectRemoteSessions(
    JSON.stringify([{ name: 'BadPayload', url: badPayload.url, token: TOKEN }])
  )
  assert.equal(payloadResult.sessions.length, 0)
  assert.match(payloadResult.diagnostics[0].error || '', /格式无效/)

  const hang = await startMockCollector(TOKEN, [fakeSession()])
  hang.setMode('hang')
  t.after(() => hang.close())
  const startedAt = Date.now()
  const timeoutResult = await collectRemoteSessions(
    JSON.stringify([{ name: 'Hang', url: hang.url, token: TOKEN }]),
    { timeoutMs: 80 }
  )
  assert.ok(Date.now() - startedAt < 2000)
  assert.equal(timeoutResult.sessions.length, 0)
  assert.match(timeoutResult.diagnostics[0].error || '', /超时/)

  const port = await freePort()
  const unreachable = await collectRemoteSessions(
    JSON.stringify([{ name: 'Down', url: `http://127.0.0.1:${port}`, token: TOKEN }]),
    { timeoutMs: 1000 }
  )
  assert.equal(unreachable.sessions.length, 0)
  assert.ok(unreachable.diagnostics[0].error)
  for (const result of [jsonResult, payloadResult, timeoutResult, unreachable]) {
    assert.ok(!JSON.stringify(result).includes(TOKEN))
  }
})

test('collectRemoteSessions: multiple collectors mix success and failure independently', async (t) => {
  const good = await startMockCollector(TOKEN, [fakeSession({ key: 'pi:good-1', sessionId: 'good-1' })], 'Good')
  const bad = await startMockCollector(TOKEN, [fakeSession({ key: 'pi:bad-1' })])
  bad.setMode('401')
  t.after(async () => {
    await good.close()
    await bad.close()
  })
  const rawConfig = JSON.stringify([
    { name: 'Good', url: good.url, token: TOKEN },
    { name: 'Bad', url: bad.url, token: TOKEN }
  ])
  const result = await collectRemoteSessions(rawConfig, { now: () => 1800000000000 })
  assert.equal(result.sessions.length, 1)
  assert.equal(result.sessions[0].remoteName, 'Good')
  assert.equal(result.diagnostics.length, 2)
  assert.deepEqual(result.diagnostics[0], { name: 'Good', lastSuccessAt: 1800000000000 })
  assert.equal(result.diagnostics[1].name, 'Bad')
  assert.match(result.diagnostics[1].error || '', /401/)
  assert.equal(result.diagnostics[1].lastSuccessAt, undefined)
})

test('remote session selection: cwd match becomes current, otherwise extra-root fallback with tag', () => {
  const remote = fakeSession({
    key: 'remote:PC:http%3A%2F%2Fhost:pi:remote-1',
    sessionId: 'remote-1',
    cwd: '/work/proj',
    updatedAt: 1000,
    remoteName: 'PC',
    remoteHost: 'host',
    originRoot: 'remote://PC@host'
  })
  const local = fakeSession({
    key: 'pi:local-1',
    sessionId: 'local-1',
    title: 'LOCAL',
    cwd: '/work/other',
    updatedAt: 9000
  })
  const opts = {
    pinnedKey: null,
    hasFocusedWorkspace: true,
    workspaceSessionPrefixes: new Set<string>()
  }
  const focusedMatch = pickActiveSession([local, remote], { ...opts, focusedPath: '/work/proj' })
  assert.equal(focusedMatch.session?.key, remote.key)
  assert.equal(focusedMatch.followMode, 'workspace-recent')
  assert.equal(focusedMatch.session?.remoteName, 'PC')

  const fallback = pickActiveSession([local, remote], { ...opts, focusedPath: '/work/empty' })
  assert.equal(fallback.session?.key, remote.key)
  assert.equal(fallback.followMode, 'extra-root-fallback')
  assert.equal(fallback.session?.remoteName, 'PC')

  const ordered = orderSessionsForDisplay([local, remote], {
    focusedPath: '/work/proj',
    workspaceSessionPrefixes: new Set<string>()
  })
  assert.deepEqual(ordered.map((s) => [s.key, s.inFocusedWorkspace]), [
    [remote.key, true],
    [local.key, false]
  ])
})

test('worker: remote collector merges remote sessions, shows source tags/diagnostics, local stays, refresh is idempotent', async (t) => {
  const remoteSession = fakeSession({
    key: 'pi:remote-1',
    sessionId: 'remote-1',
    title: '远端 PC 会话',
    cwd: '/work/remote-proj',
    updatedAt: Date.now() + 60_000
  })
  const server = await startMockCollector(TOKEN, [remoteSession], 'PC-WSL')
  const fake = makeOrca({
    remoteCollectors: JSON.stringify([{ name: 'PC-WSL', url: server.url, token: TOKEN }])
  })
  t.after(async () => {
    deactivate()
    await server.close()
  })

  activate(fake.orca)
  const initial = await waitFor(async () => {
    const state = await fake.getState()
    return remoteSessionsOf(state).length ? state : undefined
  })
  const local = localSessionOf(initial)
  assert.ok(local, 'local session must still be present')
  assert.equal(local.title, '本地会话')
  assert.equal(remoteSessionsOf(initial).length, 1)
  const remote = remoteSessionsOf(initial)[0]
  assert.equal(remote.remoteName, 'PC-WSL')
  assert.equal(remote.remoteHost, server.host)
  assert.equal(remote.originRoot, `remote://PC-WSL@${server.host}`)
  assert.ok(remote.key.startsWith('remote:PC-WSL:'))
  assert.ok(remote.key.endsWith('pi:remote-1'))
  assert.notEqual(remote.key, local.key)
  assert.ok(initial.diagnostics?.localSessionCount != null && initial.diagnostics.localSessionCount >= 1)
  assert.equal(initial.diagnostics?.remoteCollectors?.length, 1)
  assert.equal(initial.diagnostics?.remoteCollectors?.[0].name, 'PC-WSL')
  assert.equal(typeof initial.diagnostics?.remoteCollectors?.[0].lastSuccessAt, 'number')
  assert.equal(initial.diagnostics?.remoteCollectors?.[0].error, undefined)
  assert.ok(!JSON.stringify(initial.diagnostics).includes(TOKEN))
  assert.ok(!fake.logs.join('\n').includes(TOKEN))

  await fake.call('refresh')
  await fake.call('refresh')
  const repeated = await fake.call('refresh')
  assert.equal(remoteSessionsOf(repeated).filter((s) => s.key === remote.key).length, 1)
  const repeatedLocal = localSessionOf(repeated)
  assert.ok(repeatedLocal)
  assert.equal(repeatedLocal.title, '本地会话')

  const pinned = await fake.call('pinSession', { key: remote.key })
  assert.equal(pinned.pinnedKey, remote.key)
  assert.equal(pinned.selectedKey, remote.key)
  assert.equal(pinned.active?.remoteName, 'PC-WSL')
  assert.equal(pinned.followMode, 'pinned')
  assert.ok(pinned.statusBarText && pinned.statusBarText !== '—')

  server.setMode('401')
  const priorSuccessAt = pinned.diagnostics?.remoteCollectors?.[0].lastSuccessAt
  const failed = await fake.call('refresh')
  const failedDiag = failed.diagnostics?.remoteCollectors?.[0]
  assert.match(failedDiag?.error || '', /401/)
  assert.equal(failedDiag?.lastSuccessAt, priorSuccessAt)
  assert.ok(localSessionOf(failed), 'local session must survive collector failure')
  assert.ok(!JSON.stringify(failed.diagnostics).includes(TOKEN))

  server.setMode('ok')
  const recovered = await fake.call('refresh')
  const recoveredDiag = recovered.diagnostics?.remoteCollectors?.[0]
  assert.equal(recoveredDiag?.error, undefined)
  assert.ok((recoveredDiag?.lastSuccessAt ?? 0) >= (failedDiag?.lastSuccessAt ?? 0))
  assert.equal(remoteSessionsOf(recovered).length, 1)

  await server.close()
  const stopped = await fake.call('refresh')
  const stoppedDiag = stopped.diagnostics?.remoteCollectors?.[0]
  assert.ok(stoppedDiag?.error)
  assert.equal(stoppedDiag?.lastSuccessAt, recoveredDiag?.lastSuccessAt)
  assert.ok(localSessionOf(stopped), 'local session must remain after collector stops')
})

test('worker: multiple collectors keep good results while reporting failing collector', async (t) => {
  const good = await startMockCollector(TOKEN, [fakeSession({ key: 'pi:good-1', sessionId: 'good-1', title: 'GOOD' })], 'Good')
  const bad = await startMockCollector(TOKEN, [fakeSession({ key: 'pi:bad-1' })])
  bad.setMode('401')
  const fake = makeOrca({
    remoteCollectors: JSON.stringify([
      { name: 'Good', url: good.url, token: TOKEN },
      { name: 'Bad', url: bad.url, token: TOKEN }
    ])
  })
  t.after(async () => {
    deactivate()
    await good.close()
    await bad.close()
  })
  activate(fake.orca)
  const state = await fake.call('refresh')
  const remotes = remoteSessionsOf(state)
  assert.equal(remotes.length, 1)
  assert.equal(remotes[0].remoteName, 'Good')
  assert.ok(localSessionOf(state))
  const diags = state.diagnostics?.remoteCollectors || []
  assert.equal(diags.length, 2)
  assert.equal(diags.find((d: any) => d.name === 'Good')?.error, undefined)
  assert.match(diags.find((d: any) => d.name === 'Bad')?.error || '', /401/)
})

test('worker: empty or invalid remoteCollectors never fetches and never breaks local sessions', async () => {
  const originalFetch = globalThis.fetch
  let fetchCount = 0
  globalThis.fetch = ((...args: Parameters<typeof fetch>) => {
    fetchCount++
    return originalFetch(...args)
  }) as typeof fetch
  try {
    const emptyFake = makeOrca({ remoteCollectors: '' })
    activate(emptyFake.orca)
    const emptyState = await emptyFake.call('refresh')
    assert.equal(fetchCount, 0)
    assert.ok(localSessionOf(emptyState))
    assert.deepEqual(emptyState.diagnostics?.remoteCollectors, [])
    deactivate()

    const invalidJson = makeOrca({ remoteCollectors: `[bad ${TOKEN}` })
    activate(invalidJson.orca)
    const invalidState = await invalidJson.call('refresh')
    assert.equal(fetchCount, 0)
    assert.ok(localSessionOf(invalidState))
    const invalidDiag = invalidState.diagnostics?.remoteCollectors?.[0]
    assert.ok(invalidDiag?.error)
    assert.ok(!JSON.stringify(invalidState.diagnostics).includes(TOKEN))
    assert.ok(!invalidJson.logs.join('\n').includes(TOKEN))
    deactivate()

    const invalidItems = makeOrca({
      remoteCollectors: JSON.stringify([{ name: 'P', url: 'ftp://host', token: TOKEN }, 5])
    })
    activate(invalidItems.orca)
    const itemsState = await invalidItems.call('refresh')
    assert.equal(fetchCount, 0)
    assert.ok(localSessionOf(itemsState))
    assert.ok(itemsState.diagnostics?.remoteCollectors?.[0]?.error)
    assert.ok(!JSON.stringify(itemsState.diagnostics).includes(TOKEN))
    deactivate()
  } finally {
    globalThis.fetch = originalFetch
    deactivate()
  }
})

function loadPanel(payload: unknown, token: string) {
  const els: Record<string, any> = {}
  for (const id of ['liveBadge', 'groups', 'turns', 'refreshBtn', 'diag']) {
    els[id] = {
      textContent: '',
      innerHTML: '',
      hidden: false,
      listeners: {} as Record<string, Function>,
      addEventListener(type: string, fn: Function) {
        this.listeners[type] = fn
      }
    }
  }
  const rpcCalls: Array<[string, any]> = []
  const appJs = fs.readFileSync(new URL('../panel/app.js', import.meta.url), 'utf8')
  const sandbox: any = {
    document: { getElementById: (id: string) => els[id] },
    window: {
      orca: {
        plugin: {
          request: async (name: string, input: any) => {
            rpcCalls.push([name, input])
            return name === 'getState' ? payload : null
          },
          on: () => {}
        }
      }
    },
    console
  }
  sandbox.window.document = sandbox.document
  vm.createContext(sandbox)
  vm.runInContext(appJs, sandbox)
  return { els, rpcCalls, token }
}

test('panel: renders remote source label, selectable session list, collector diagnostics without token', async () => {
  const local = fakeSession({ key: 'pi:local-1', title: '本地会话', cwd: '/work/local-proj' })
  const remote = fakeSession({
    key: 'remote:PC-WSL:http%3A%2F%2Fhost:pi:remote-1',
    title: '远端 PC 会话',
    remoteName: 'PC-WSL',
    remoteHost: 'host:4318',
    originRoot: 'remote://PC-WSL@host:4318'
  })
  const payload = {
    stateSeq: 1,
    config: {},
    focusedWorkspace: null,
    resolvedLanguage: 'zh',
    selectedKey: remote.key,
    pinnedKey: remote.key,
    followMode: 'pinned',
    active: remote,
    statusBarText: '32.0k • 24% 缓存',
    statusBarTone: 'neutral',
    sessions: [remote, local],
    diagnostics: {
      localSessionCount: 1,
      remoteCollectors: [
        { name: 'PC-WSL', error: 'HTTP 401', lastSuccessAt: 1800000000000 },
        { name: 'Healthy', lastSuccessAt: 1800000000000 }
      ]
    }
  }
  const { els, rpcCalls } = loadPanel(payload, TOKEN)
  await new Promise((r) => setImmediate(r))

  assert.match(els.groups.innerHTML, /远端 PC 会话/)
  assert.match(els.groups.innerHTML, /远端 PC-WSL@host:4318/)
  assert.match(els.groups.innerHTML, /data-key="remote:PC-WSL/)
  assert.match(els.groups.innerHTML, /本地会话/)
  assert.match(els.diag.textContent, /采集器 PC-WSL：错误 HTTP 401/)
  assert.match(els.diag.textContent, /最近成功/)
  assert.match(els.diag.textContent, /采集器 Healthy：正常/)
  assert.ok(!els.groups.innerHTML.includes(TOKEN))
  assert.ok(!els.diag.textContent.includes(TOKEN))

  els.groups.listeners.click({
    target: { closest: () => ({ getAttribute: () => remote.key }) }
  })
  await new Promise((r) => setImmediate(r))
  const pinCall = rpcCalls.find(([name]) => name === 'pinSession')
  assert.equal(pinCall?.[0], 'pinSession')
  assert.equal(pinCall?.[1].key, remote.key)
})
