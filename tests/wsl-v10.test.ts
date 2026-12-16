// v10: self-audit fixes for v9 cross-boundary fallback.
//  - status bar labels extra-root fallback numbers as non-current
//  - domain-known no-log workspace (CodeBuddy) is not covered by fallback
//  - known brand-new empty chat tab stays empty
//  - double-escaped UNC roots collapse; roots dedupe / trailing sep
//  - extra-root cache: running recomputed, enabled-source toggle invalidates
//  - magpie: routing files stat'ed once per refresh, UNC stat TTL 15s
//  - agents.list backoff is per-workspace (alternating switches don't spam)
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import vm from 'node:vm'
import { collectAllSessions, parseExtraHomeRoots } from '../src/adapters/index.ts'
import { enrichSessionsWithMagpie, lookupMagpieAttribution } from '../src/magpie.ts'
import { formatStatusBarText, type PluginConfig, type SessionMetrics } from '../src/protocol.ts'
import { pickActiveSession } from '../src/selection.ts'
import { AgentsListBackoff } from '../src/worker.ts'

function fakeSession(overrides: Partial<SessionMetrics>): SessionMetrics {
  return {
    key: 'pi:x@root',
    source: 'pi',
    sessionId: 'x',
    title: 't',
    cwd: '/home/shawn/proj',
    updatedAt: 9000,
    running: false,
    turnCount: 1,
    totals: { input: 1, cached: 9, cacheWrite: 0, output: 1, reasoning: 0, totalTokens: 11, cachePct: 90 },
    latestTurn: null,
    latestContext: { input: 1, cached: 9, cacheWrite: 0, output: 0, reasoning: 0, totalTokens: 175600, cachePct: 89 },
    avgTps: null,
    avgTtftMs: null,
    turns: [],
    originRoot: '\\\\wsl.localhost\\Ubuntu\\home\\shawn',
    ...overrides
  } as SessionMetrics
}

const baseOpts = {
  pinnedKey: null,
  focusedPath: 'C:/Users/shawn',
  hasFocusedWorkspace: true,
  workspaceSessionPrefixes: new Set<string>()
}

test('v10: status bar labels extra-root fallback as non-current, panel-age aside', () => {
  const s = fakeSession({})
  assert.equal(formatStatusBarText(s, 'extra-root-fallback'), '非当前·175.6k • 89% 缓存')
  assert.equal(formatStatusBarText(s, 'workspace-recent'), '175.6k • 89% 缓存')
  assert.equal(formatStatusBarText(s), '175.6k • 89% 缓存')
  assert.equal(formatStatusBarText(null, 'extra-root-fallback'), '—')
})

test('v10: domain-known CodeBuddy workspace is not covered by extra-root fallback', () => {
  const wslPi = fakeSession({})
  // No focus hint/tab (e.g. agents.list backed off): domain entries are the
  // only evidence, and they say this workspace belongs to CodeBuddy.
  const r = pickActiveSession([wslPi], {
    ...baseOpts,
    exactWorkspaceEntries: [{ id: 'cb-1', provider: 'codebuddy' }]
  })
  assert.equal(r.session, null)
  assert.equal(r.followMode, 'unsupported-agent')
  assert.equal(r.focusedAgent?.name, 'CodeBuddy')

  // Fully-tagged lean entries scope the borrow to those sources.
  const wslCodex = fakeSession({ key: 'codex:y@root', source: 'codex', sessionId: 'y', updatedAt: 9500 })
  const r2 = pickActiveSession([wslPi, wslCodex], {
    ...baseOpts,
    exactWorkspaceEntries: [{ id: 'pi-old', provider: 'pi' }]
  })
  assert.equal(r2.session?.sessionId, 'x')
  assert.equal(r2.followMode, 'extra-root-fallback')

  // Untagged entries keep v9 unscoped fallback (Sato WSL shape).
  const r3 = pickActiveSession([wslPi, wslCodex], {
    ...baseOpts,
    exactWorkspaceEntries: [{ id: 'unknown-1' }]
  })
  assert.equal(r3.session?.sessionId, 'y')
})

test('v10: known empty new chat tab stays empty; unknown-provider tab keeps fallback', () => {
  const wslPi = fakeSession({})
  const known = pickActiveSession([wslPi], {
    ...baseOpts,
    activeTabOrcaSessionId: 'tab-new',
    activeTabNativeIds: [],
    activeTabProvider: 'pi'
  })
  assert.equal(known.session, null)
  assert.equal(known.followMode, 'empty-chat')

  const unknown = pickActiveSession([wslPi], {
    ...baseOpts,
    activeTabOrcaSessionId: 'tab-unsynced',
    activeTabNativeIds: [],
    activeTabProvider: null
  })
  assert.equal(unknown.session?.sessionId, 'x')
  assert.equal(unknown.followMode, 'extra-root-fallback')
})

test('v10: parseExtraHomeRoots collapses double-escaped UNC, dedupes, strips trailing sep', () => {
  const unc = '\\\\wsl.localhost\\Ubuntu\\home\\shawn'
  assert.deepEqual(parseExtraHomeRoots('\\\\\\\\wsl.localhost\\Ubuntu\\home\\shawn'), [unc])
  assert.deepEqual(parseExtraHomeRoots(`${unc}\\, ${unc}`), [unc])
  assert.deepEqual(parseExtraHomeRoots('D:\\'), ['D:\\'])
})

test('v10: extra-root cache recomputes running and honours enabled-source toggle', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tm-lean-v10-'))
  const realNow = Date.now
  try {
    const localHome = path.join(dir, 'local')
    const wslHome = path.join(dir, 'wsl')
    fs.mkdirSync(localHome, { recursive: true })
    const sessDir = path.join(wslHome, '.pi', 'agent', 'sessions', 'proj')
    fs.mkdirSync(sessDir, { recursive: true })
    const now = new Date().toISOString()
    fs.writeFileSync(
      path.join(sessDir, '2026-12-16_sess-v10.jsonl'),
      [
        JSON.stringify({ type: 'session', id: 'sess-v10', cwd: '/home/shawn/proj', timestamp: now }),
        JSON.stringify({
          type: 'message', timestamp: now,
          message: {
            role: 'assistant', model: 'group/executor', timestamp: now,
            usage: { input: 100, output: 50, cacheRead: 900, cacheWrite: 0, totalTokens: 1050 }
          }
        })
      ].join('\n')
    )
    const cfg = {
      extraHomeRoots: wslHome,
      piSessionsPath: '', hermesStatePath: '', opencodeDbPath: '',
      enabledSources: { pi: true, codex: true }
    } as unknown as PluginConfig
    const t0 = realNow()
    let sessions = collectAllSessions(cfg, localHome, 24)
    assert.equal(sessions.find((s) => s.originRoot)?.running, true)
    // 10s later: cache hit (<15s TTL) but pi running window (8s) passed.
    Date.now = () => t0 + 10_000
    sessions = collectAllSessions(cfg, localHome, 24)
    assert.equal(sessions.find((s) => s.originRoot)?.running, false)
    // Disabling pi invalidates the cache immediately.
    ;(cfg as any).enabledSources = { pi: false, codex: true }
    sessions = collectAllSessions(cfg, localHome, 24)
    assert.equal(sessions.some((s) => s.originRoot && s.source === 'pi'), false)
  } finally {
    Date.now = realNow
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

function routingDir(records: unknown[]): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'magpie-v10-'))
  const now = new Date()
  const p = (n: number) => String(n).padStart(2, '0')
  const name = `${now.getFullYear()}-${p(now.getMonth() + 1)}-${p(now.getDate())}.jsonl`
  fs.writeFileSync(path.join(dir, name), records.map((r) => JSON.stringify(r)).join('\n') + '\n')
  return dir
}

test('v10: magpie enrich stats routing files once per refresh, UNC negative-cached', () => {
  const dir = routingDir([
    { time: new Date().toISOString(), session: 's1', model: 'group/executor', provider: 'opencode-go', served: 'deepseek-v4.1-flash', tries: [{}] }
  ])
  const uncDir = '//wsl.localhost/Ubuntu/home/shawn/.config/magpie/routing'
  const sessions = Array.from({ length: 24 }, (_, i) =>
    fakeSession({ key: `k${i}`, sessionId: `s${i + 1}`, originRoot: undefined })
  )
  const origStat = fs.statSync
  let stats = 0
  let uncStats = 0
  ;(fs as any).statSync = (...args: any[]) => {
    stats++
    if (String(args[0]).startsWith('//')) uncStats++
    return (origStat as any)(...args)
  }
  try {
    enrichSessionsWithMagpie(sessions, [dir, uncDir])
    // 2 dirs x 2 days, not 24 sessions x 2 dirs x 2 days (=96 in v9).
    assert.ok(stats <= 4, `stats=${stats}`)
    assert.equal(sessions[0].magpie?.served, 'deepseek-v4.1-flash')
    stats = 0
    uncStats = 0
    enrichSessionsWithMagpie(sessions, [dir, uncDir])
    assert.equal(uncStats, 0, 'UNC dir stat must be TTL-cached incl. missing files')
  } finally {
    ;(fs as any).statSync = origStat
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('v10: magpie UNC routing attribution lags at most the 15s stat TTL', () => {
  const dir = routingDir([
    { time: new Date().toISOString(), session: 's-unc', model: 'group/executor', provider: 'opencode-go', served: 'model-a', tries: [{}] }
  ])
  try {
    const uncDir = `/${dir}` // '//tmp/...' — UNC-shaped, still readable on POSIX
    const t0 = Date.now()
    assert.equal(lookupMagpieAttribution(['s-unc'], [uncDir], t0)?.served, 'model-a')
    const now = new Date()
    const p = (n: number) => String(n).padStart(2, '0')
    const file = path.join(dir, `${now.getFullYear()}-${p(now.getMonth() + 1)}-${p(now.getDate())}.jsonl`)
    fs.appendFileSync(
      file,
      JSON.stringify({ time: new Date().toISOString(), session: 's-unc', model: 'group/executor', provider: 'other', served: 'model-b', tries: [{}] }) + '\n'
    )
    assert.equal(lookupMagpieAttribution(['s-unc'], [uncDir], t0 + 1000)?.served, 'model-a')
    assert.equal(lookupMagpieAttribution(['s-unc'], [uncDir], t0 + 16_000)?.served, 'model-b')
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('v10: agents.list backoff survives alternating workspace switches', () => {
  const b = new AgentsListBackoff()
  assert.equal(b.shouldCall('ws-a', 0), true)
  b.recordFailure('ws-a', 0)
  assert.equal(b.shouldCall('ws-b', 1000), true)
  b.recordFailure('ws-b', 1000)
  // v9 single-slot: both of these retried (and logged) on every switch.
  assert.equal(b.shouldCall('ws-a', 2000), false)
  assert.equal(b.shouldCall('ws-b', 2000), false)
  b.recordSuccess('ws-b')
  assert.equal(b.shouldCall('ws-b', 3000), true)
  assert.equal(b.shouldCall('ws-a', 3000), false)
  assert.equal(b.shouldCall('ws-a', 60_000), true)
})

test('v10: panel fallback label shows session age when stale', async () => {
  const appJs = fs.readFileSync(new URL('../panel/app.js', import.meta.url), 'utf8')
  const els: Record<string, any> = {}
  const mkEl = () => ({
    textContent: '', innerHTML: '', hidden: false, attrs: {} as Record<string, string>,
    listeners: {} as Record<string, Function>,
    classList: { toggle() {}, contains: () => false },
    setAttribute(k: string, v: string) { this.attrs[k] = v },
    getAttribute(k: string) { return this.attrs[k] ?? null },
    addEventListener(t: string, fn: Function) { this.listeners[t] = fn }
  })
  for (const id of ['liveBadge', 'groups', 'cacheCard', 'turns', 'refreshBtn', 'cacheWarnBtn']) {
    els[id] = mkEl()
  }
  els.cacheWarnBtn.attrs['aria-pressed'] = 'true'
  const payload = {
    stateSeq: 1,
    config: {},
    followMode: 'extra-root-fallback',
    active: {
      title: 'wsl pi', source: 'pi', model: 'group/executor', running: false,
      updatedAt: Date.now() - 3 * 86_400_000,
      originRoot: '\\\\wsl.localhost\\Ubuntu\\home\\shawn',
      turnCount: 5, avgTps: null, latestTurn: null,
      latestContext: { totalTokens: 1000 },
      totals: { totalTokens: 2000, input: 100, cached: 900, cacheWrite: 0, output: 50, reasoning: 0, cachePct: 90 },
      turns: []
    }
  }
  const sandbox: any = {
    document: { getElementById: (id: string) => els[id] },
    window: { orca: { plugin: { request: async () => payload, on: () => {} } } },
    console
  }
  vm.createContext(sandbox)
  vm.runInContext(appJs, sandbox)
  await new Promise((r) => setImmediate(r))
  assert.match(els.groups.innerHTML, /非当前工作区（最近活跃 · 3天前）/)
})
