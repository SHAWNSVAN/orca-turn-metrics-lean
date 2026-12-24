import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import vm from 'node:vm'
import type { ContextSnapshot, SessionMetrics, TurnMetric } from '../src/protocol.ts'
import {
  BEACON_MAX_CHARS,
  BEACON_PREFIX,
  RemoteBeaconReader,
  decodeBeaconLine,
  encodeBeaconLines,
  mergeRemoteSessions,
  orcaCliCandidates,
  parseBeaconLines,
  parseHostList,
  resolveOrcaCliCommand,
  type CliRunner
} from '../src/remote-beacons.ts'

function ctx(overrides: Partial<ContextSnapshot> = {}): ContextSnapshot {
  return {
    input: 100,
    cached: 50,
    cacheWrite: 0,
    output: 20,
    reasoning: 5,
    totalTokens: 175,
    cachePct: 33,
    ...overrides
  }
}

function turn(overrides: Partial<TurnMetric> = {}): TurnMetric {
  return {
    turnIndex: 1,
    startedAt: 1_700_000_000_000,
    endedAt: 1_700_000_000_500,
    model: 'group/executor',
    input: 100,
    cached: 50,
    cacheWrite: 0,
    output: 20,
    reasoning: 5,
    ttftMs: 120,
    genMs: 400,
    durMs: 600,
    tps: 50,
    live: false,
    ...overrides
  }
}

function session(key: string, overrides: Partial<SessionMetrics> = {}): SessionMetrics {
  return {
    key,
    source: 'pi',
    sessionId: key,
    title: `会话 ${key}`,
    cwd: '/work/proj',
    branch: 'main',
    model: 'group/executor',
    updatedAt: 1_700_000_000_000,
    lastTurnAt: 1_700_000_000_500,
    running: false,
    turnCount: 3,
    totals: ctx(),
    latestTurn: turn(),
    latestContext: ctx({ totalTokens: 32_000 }),
    avgTps: 50,
    avgTtftMs: 120,
    turns: [turn()],
    originRoot: undefined,
    ...overrides
  }
}

function logsEnvelope(lines: Array<string | object>): string {
  return JSON.stringify({
    ok: true,
    result: { lines: lines.map((line) => (typeof line === 'string' ? { line } : line)) }
  })
}

function hostEnvelope(hosts: unknown[]): string {
  return JSON.stringify({ ok: true, result: { hosts } })
}

test('beacon encoding packs many sessions into bounded lines and reassembles', () => {
  const sessions = Array.from({ length: 20 }, (_, i) =>
    session(`pi:session-${i}`, { title: '一个稍微长一点的会话标题'.repeat(3) })
  )
  const lines = encodeBeaconLines(sessions, {
    host: 'ShawnLanPC',
    run: 'run-1',
    seq: 7,
    at: 1_700_000_000_000
  })
  assert.ok(lines.length > 1, 'expected multiple parts')
  for (const line of lines) {
    assert.ok(line.startsWith(BEACON_PREFIX))
    assert.ok(line.length <= BEACON_MAX_CHARS, `line too long: ${line.length}`)
  }
  const parsed = parseBeaconLines(lines.map((line) => ({ line })))
  assert.ok(parsed)
  assert.equal(parsed.run, 'run-1')
  assert.equal(parsed.seq, 7)
  assert.equal(parsed.sessions.length, sessions.length)
  assert.deepEqual(
    parsed.sessions.map((s) => s.key),
    sessions.map((s) => s.key)
  )
  assert.equal(parsed.sessions[0].latestTurn?.tps, 50)
  assert.equal(parsed.sessions[0].totals.totalTokens, 175)

  const first = JSON.parse(lines[0].slice(BEACON_PREFIX.length))
  assert.equal(first.v, 1)
  assert.equal(first.part, 0)
  assert.equal(first.parts, lines.length)
})

test('oversized session is progressively trimmed to fit without leaking extra fields', () => {
  const huge = session('pi:huge', {
    title: '长标题'.repeat(2000),
    cwd: '/very/long/path/'.repeat(1000),
    branch: 'branch-'.repeat(1000),
    turns: Array.from({ length: 100 }, (_, i) => turn({ turnIndex: i })),
    usageBuckets: Array.from({ length: 500 }, (_, i) => ({
      date: '2026-12-01',
      model: 'm'.repeat(200),
      input: i,
      cached: 0,
      cacheWrite: 0,
      output: 1,
      reasoning: 0,
      totalTokens: 1,
      turns: 1,
      calls: 1
    })),
    unattributedUsage: {
      input: 1,
      cached: 0,
      cacheWrite: 0,
      output: 1,
      reasoning: 0,
      totalTokens: 2,
      turns: 1
    },
    // Fields outside the SessionMetrics wire contract must never be emitted.
    transcript: 'SECRET_TRANSCRIPT_CONTENT',
    prompt: 'SECRET_PROMPT_CONTENT',
    logPath: '/secret/log/path'
  } as unknown as Partial<SessionMetrics>)
  const lines = encodeBeaconLines([huge], {
    host: 'win',
    run: 'run-big',
    seq: 1,
    at: 1_700_000_000_000
  })
  assert.equal(lines.length, 1)
  assert.ok(lines[0].length <= BEACON_MAX_CHARS)
  assert.ok(!lines[0].includes('SECRET_TRANSCRIPT_CONTENT'))
  assert.ok(!lines[0].includes('SECRET_PROMPT_CONTENT'))
  assert.ok(!lines[0].includes('/secret/log/path'))
  const parsed = parseBeaconLines(lines)
  assert.ok(parsed)
  assert.equal(parsed.sessions.length, 1)
  assert.equal(parsed.sessions[0].key, 'pi:huge')
  assert.equal(parsed.sessions[0].source, 'pi')
  assert.ok(parsed.sessions[0].title.length <= 200)
  assert.ok(parsed.sessions[0].turns.length <= 10)
  assert.equal(parsed.sessions[0].usageBuckets, undefined)
})

test('part reassembly adopts only the newest complete beacon and ignores bad/missing parts', () => {
  const s1 = session('pi:one')
  const s2 = session('pi:two')
  const seq1 = encodeBeaconLines([s1], { host: 'win', run: 'r1', seq: 1, at: 1000 })
  const seq2Parts = encodeBeaconLines(
    [s2, session('pi:three')],
    { host: 'win', run: 'r1', seq: 2, at: 2000 }
  )
  assert.ok(seq2Parts.length >= 1)
  const bad = 'TURNMETRICS1 {not-json'
  const wrongVersion = BEACON_PREFIX + JSON.stringify({ v: 2, run: 'r2', seq: 9, at: 9000, part: 0, parts: 1, sessions: [] })
  // Newer beacon is missing its last part -> seq1 stays the newest complete.
  const missingLast = seq2Parts.length > 1 ? seq2Parts.slice(0, -1) : [
    BEACON_PREFIX + JSON.stringify({ v: 1, run: 'r1', seq: 3, at: 3000, part: 0, parts: 2, sessions: [s2] })
  ]
  const withMissing = parseBeaconLines([
    ...seq1.map((line) => ({ line })),
    bad,
    wrongVersion,
    ...missingLast.map((line) => ({ line }))
  ])
  assert.ok(withMissing)
  assert.equal(withMissing.seq, 1)
  assert.equal(withMissing.sessions[0].key, 'pi:one')

  // Once the missing part arrives, the complete newer beacon wins.
  const completeNewer = parseBeaconLines([
    ...seq1.map((line) => ({ line })),
    ...seq2Parts.map((line) => ({ line }))
  ])
  assert.ok(completeNewer)
  assert.equal(completeNewer.seq, 2)
  assert.deepEqual(
    completeNewer.sessions.map((s) => s.key),
    ['pi:two', 'pi:three']
  )
  assert.equal(decodeBeaconLine(bad), null)
  assert.equal(decodeBeaconLine(wrongVersion), null)
})

test('host list filter keeps only connected paired environment hosts and dedupes', () => {
  const hosts = parseHostList(
    hostEnvelope([
      { kind: 'local', id: 'local', name: 'this machine' },
      { kind: 'environment', id: 'win', name: 'win', runtimeId: 'rt-1', connected: true },
      { kind: 'environment', id: 'win-relayed', name: 'win', runtimeId: 'rt-1' },
      { kind: 'ssh', id: 'ssh:box', name: 'box', connected: true },
      { kind: 'environment', id: 'offline', name: 'offline', status: 'disconnected' },
      { kind: 'environment', id: 'mac', name: 'mac', connection: { connected: false } },
      { kind: 'environment', id: 'linux', name: 'linux', connected: true }
    ])
  )
  assert.deepEqual(
    hosts.map((h) => h.id),
    ['win', 'linux']
  )
  assert.equal(hosts[0].name, 'win')
  assert.throws(() => parseHostList(JSON.stringify({ ok: false, error: { message: 'boom' } })), /boom/)
})

test('CLI command resolution prefers ORCA_CLI_COMMAND and packaged launchers', () => {
  assert.equal(
    resolveOrcaCliCommand({ ORCA_CLI_COMMAND: '/custom/orca' }, 'linux', { exists: () => false }),
    '/custom/orca'
  )
  const packaged = resolveOrcaCliCommand(
    {},
    'darwin',
    {
      execPath: '/Applications/Orca.app/Contents/MacOS/Orca',
      resourcesPath: '/Applications/Orca.app/Contents/Resources',
      exists: (file) => file === '/Applications/Orca.app/Contents/Resources/bin/orca'
    }
  )
  assert.equal(packaged, '/Applications/Orca.app/Contents/Resources/bin/orca')
  assert.ok(orcaCliCandidates({}, 'linux', { exists: () => false }).includes('orca'))
})

test('remote reader merges sessions with key prefix/remoteName, preserves local and last snapshot', async () => {
  const remoteSession = session('pi:remote-1', {
    originRoot: '\\\\wsl.localhost\\Ubuntu\\home\\shawn'
  })
  const beacon = encodeBeaconLines([remoteSession], {
    host: 'win',
    run: 'run-win',
    seq: 1,
    at: 1_700_000_000_000
  })
  let mode: 'ok' | 'plugin-error' | 'host-error' | 'bad-json' = 'ok'
  const calls: string[][] = []
  const runner: CliRunner = async (args) => {
    calls.push([...args])
    if (args[0] === 'host') {
      if (mode === 'host-error') throw new Error('host list timed out')
      return {
        stdout: hostEnvelope([
          { kind: 'environment', id: 'win', name: 'win', connected: true },
          { kind: 'environment', id: 'broken', name: 'broken', connected: true }
        ])
      }
    }
    if (args.includes('win')) {
      if (mode === 'plugin-error') throw new Error('plugin logs timed out')
      return { stdout: logsEnvelope(beacon.map((line) => ({ line }))) }
    }
    if (mode === 'bad-json') return { stdout: 'not-json' }
    throw new Error('remote plugin not installed')
  }

  const reader = new RemoteBeaconReader({ runner, timeoutMs: 50, now: () => 123456 })
  await reader.poll()
  assert.ok(calls.some((args) => args[0] === 'plugin' && args.includes('win') && args.includes('--environment')))
  const remote = reader.getSessions()
  assert.equal(remote.length, 1)
  assert.equal(remote[0].key, 'remote:win:pi:remote-1')
  assert.equal(remote[0].remoteName, 'win')
  assert.equal(remote[0].remoteHost, 'win')
  assert.equal(remote[0].originRoot, '\\\\wsl.localhost\\Ubuntu\\home\\shawn')

  const local = session('pi:remote-1')
  const merged = mergeRemoteSessions([local], remote)
  assert.equal(merged.length, 2)
  assert.equal(merged[0], local)
  assert.equal(merged[0].key, 'pi:remote-1')
  assert.equal(merged[1].key, 'remote:win:pi:remote-1')
  assert.ok(merged.some((s) => s.remoteName === 'win'))

  // Diagnostics: broken host isolated, win succeeds.
  const firstDiag = reader.getDiagnostics()
  assert.deepEqual(
    firstDiag.map((d) => [d.id, d.sessionCount, Boolean(d.error)]),
    [
      ['win', 1, false],
      ['broken', 0, true]
    ]
  )

  // A transient CLI failure keeps the last complete snapshot and records an error.
  mode = 'plugin-error'
  await reader.poll()
  assert.equal(reader.getSessions().length, 1)
  assert.match(reader.getDiagnostics().find((d) => d.id === 'win')?.error ?? '', /timed out/)

  // Bad JSON on one host is isolated too.
  mode = 'bad-json'
  await reader.poll()
  assert.equal(reader.getSessions().length, 1)

  // Even a host-list failure preserves the last snapshot.
  mode = 'host-error'
  await reader.poll()
  assert.equal(reader.getSessions().length, 1)
  assert.match(reader.getDiagnostics()[0].error ?? '', /host list/)
})

test('panel shows remote diagnostics and has no session list UI', async () => {
  const appJs = readFileSync(new URL('../panel/app.js', import.meta.url), 'utf8')
  function fakeElement() {
    const el: any = {
      textContent: '',
      innerHTML: '',
      hidden: false,
      listeners: {} as Record<string, Function>,
      setAttribute() {},
      getAttribute() {
        return null
      },
      addEventListener(type: string, fn: Function) {
        this.listeners[type] = fn
      }
    }
    return el
  }
  const els: Record<string, any> = {}
  for (const id of ['liveBadge', 'groups', 'turns', 'refreshBtn', 'diag']) {
    els[id] = fakeElement()
  }
  const rpcCalls: Array<[string, any]> = []
  const payload = {
    stateSeq: 1,
    config: {},
    selectedKey: null,
    pinnedKey: null,
    followMode: 'workspace-recent',
    active: {
      key: 'remote:win:pi:1',
      source: 'pi',
      title: '远端会话',
      model: 'gpt-test',
      remoteName: 'win',
      remoteHost: 'win',
      totals: {},
      latestTurn: null
    },
    focusedAgent: null,
    sessions: [
      {
        key: 'remote:win:pi:1',
        source: 'pi',
        title: '远端会话',
        remoteName: 'win',
        remoteHost: 'win',
        updatedAt: 1000
      }
    ],
    diagnostics: {
      localSessionCount: 0,
      remoteHosts: [
        { id: 'win', name: 'win', sessionCount: 1 },
        { id: 'nas', name: 'nas', sessionCount: 0, error: 'timeout' }
      ]
    }
  }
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
  await new Promise((resolve) => setImmediate(resolve))
  assert.doesNotMatch(appJs, /sessionListHtml|会话列表|data-key|pinSession/)
  assert.doesNotMatch(els.groups.innerHTML, /会话列表|data-key=/)
  assert.match(els.groups.innerHTML, /远端 win@win/)
  assert.match(els.diag.textContent, /远端 win：1 sessions/)
  assert.match(els.diag.textContent, /远端 nas：错误 timeout/)
  assert.ok(!rpcCalls.some(([name]) => name === 'pinSession'))
})
