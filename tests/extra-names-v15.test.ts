// v15: renamed WSL chats show their new name in the panel. The name lives
// in the WSL Orca DB (<extra root>/.orca/agent-session-domain.db), which
// the PC-local domain index never sees; extra-root names merge under local
// names (names only, 15s throttle, last-good on failure).
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { createRequire } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import vm from 'node:vm'
import { orcaAppDataRoots } from '../src/adapters/common.ts'
import {
  applyHostSessionTitles,
  extraNameDbPath,
  invalidateExtraRootNameCache,
  loadExtraRootSessionNames,
  loadOrcaDomainIndex,
  readDomainSessionNames,
  mergeSessionNames
} from '../src/orca-domain.ts'
import type { SessionMetrics } from '../src/protocol.ts'

const req = createRequire(import.meta.url)

function fakeSession(overrides: Partial<SessionMetrics>): SessionMetrics {
  return {
    key: 'pi:x', source: 'pi', sessionId: 'x', title: '首条用户消息',
    cwd: '/home/shawn/proj', updatedAt: 1000, running: false, turnCount: 1,
    totals: { input: 1, cached: 9, cacheWrite: 0, output: 1, reasoning: 0, totalTokens: 11, cachePct: 90 },
    latestTurn: null, latestContext: null, avgTps: null, avgTtftMs: null, turns: [],
    ...overrides
  } as SessionMetrics
}

interface FixtureRecord {
  sessionId: string
  adoptedNativeId?: string
  name?: string
  source?: string
}

function writeDomainDb(dbPath: string, records: FixtureRecord[]): void {
  fs.mkdirSync(path.dirname(dbPath), { recursive: true })
  const { DatabaseSync } = req('node:sqlite') as any
  const db = new DatabaseSync(dbPath)
  db.exec(`CREATE TABLE IF NOT EXISTS agent_session_records
    (session_id TEXT PRIMARY KEY, adopted_native_id TEXT, record_json TEXT);
    CREATE TABLE IF NOT EXISTS journal_chat_state
    (session_id TEXT PRIMARY KEY, workspace_id TEXT, last_activity_at INTEGER)`)
  for (const r of records) {
    db.prepare('INSERT OR REPLACE INTO agent_session_records VALUES (?, ?, ?)').run(
      r.sessionId,
      r.adoptedNativeId ?? null,
      JSON.stringify({
        provider: 'pi',
        location: { workspaceId: 'folder:ws-wsl' },
        ...(r.name ? { conversationName: r.name } : {}),
        ...(r.source ? { conversationNameSource: r.source } : {}),
        updatedAt: 1000
      })
    )
  }
  db.close()
}

function tmpRoot(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix))
}

test('v15: extra-root name DB name merges and applies to the WSL session', () => {
  const wslHome = tmpRoot('tm-lean-v15-wsl-')
  try {
    writeDomainDb(extraNameDbPath(wslHome), [
      {
        sessionId: '69b915a8-orca-id',
        adoptedNativeId: '/home/shawn/.pi/agent/sessions/proj/2026-12-17_sess-wsl.jsonl',
        name: '测试 pi 插件契约 smoke',
        source: 'user'
      },
      { sessionId: 'unnamed-1', adoptedNativeId: '/home/shawn/.pi/agent/sessions/proj/2026-12-17_other.jsonl' }
    ])
    const { names, statuses } = loadExtraRootSessionNames([wslHome], 1_000_000)
    assert.equal(statuses[0].readable, true)
    assert.ok(statuses[0].nameCount >= 2)
    // Keyed by orca id and pi file stem, like the local index.
    assert.equal(names.get('69b915a8-orca-id')?.name, '测试 pi 插件契约 smoke')
    assert.equal(names.get('2026-12-17_sess-wsl')?.source, 'user')
    const s = fakeSession({ sessionId: '2026-12-17_sess-wsl', originRoot: wslHome })
    const merged = mergeSessionNames(new Map(), names)
    assert.equal(applyHostSessionTitles([s], merged, null)[0].title, '测试 pi 插件契约 smoke')
    // UNC root maps to the .orca DB under the WSL home, prefix preserved.
    assert.equal(
      extraNameDbPath('\\\\wsl.localhost\\Ubuntu\\home\\shawn'),
      '\\\\wsl.localhost\\Ubuntu\\home\\shawn\\.orca\\agent-session-domain.db'
    )
  } finally {
    fs.rmSync(wslHome, { recursive: true, force: true })
  }
})

test('v15: local name wins collision, extra fills gaps, local map unmutated', () => {
  const dir = tmpRoot('tm-lean-v15-local-')
  const wslHome = tmpRoot('tm-lean-v15-wsl2-')
  try {
    const appRoot = orcaAppDataRoots(dir)[0]
    writeDomainDb(path.join(appRoot, 'agent-session-domain.db'), [
      { sessionId: 'shared-1', name: '本机名', source: 'user' }
    ])
    writeDomainDb(extraNameDbPath(wslHome), [
      { sessionId: 'shared-1', name: 'WSL 名', source: 'user' },
      { sessionId: 'wsl-only-1', name: '只有 WSL 有', source: 'user' }
    ])
    const index = loadOrcaDomainIndex(dir)
    const { names } = loadExtraRootSessionNames([wslHome], 2_000_000)
    const merged = mergeSessionNames(index.nameByIdVariant, names)
    assert.equal(merged.get('shared-1')?.name, '本机名')
    assert.equal(merged.get('wsl-only-1')?.name, '只有 WSL 有')
    // Cached local index must not absorb extra names.
    assert.equal(index.nameByIdVariant?.has('wsl-only-1'), false)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
    fs.rmSync(wslHome, { recursive: true, force: true })
  }
})

test('v15: missing DB tolerated, last good names kept when DB disappears', () => {
  const wslHome = tmpRoot('tm-lean-v15-missing-')
  try {
    // No .orca DB at all: silent, empty, unreadable status.
    let res = loadExtraRootSessionNames([wslHome], 3_000_000)
    assert.equal(res.names.size, 0)
    assert.equal(res.statuses[0].readable, false)
    // DB appears; explicit invalidation picks it up inside the window.
    writeDomainDb(extraNameDbPath(wslHome), [
      { sessionId: 'sess-a', name: '名字 A', source: 'user' }
    ])
    invalidateExtraRootNameCache()
    res = loadExtraRootSessionNames([wslHome], 3_001_000)
    assert.equal(res.names.get('sess-a')?.name, '名字 A')
    assert.equal(res.statuses[0].readable, true)
    // DB disappears (WSL stopped / locked): keep last good, no throw.
    fs.rmSync(path.join(wslHome, '.orca'), { recursive: true, force: true })
    invalidateExtraRootNameCache()
    res = loadExtraRootSessionNames([wslHome], 3_002_000)
    assert.equal(res.names.get('sess-a')?.name, '名字 A')
    assert.equal(res.statuses[0].readable, false)
    assert.ok(res.statuses[0].nameCount >= 1)
  } finally {
    fs.rmSync(wslHome, { recursive: true, force: true })
  }
})

test('v15: reads throttled to 15s, rename follows after the window', () => {
  const wslHome = tmpRoot('tm-lean-v15-throttle-')
  try {
    writeDomainDb(extraNameDbPath(wslHome), [
      { sessionId: 'sess-t', name: '旧名', source: 'user' }
    ])
    const t0 = 4_000_000
    assert.equal(loadExtraRootSessionNames([wslHome], t0).names.get('sess-t')?.name, '旧名')
    // Rename lands in the DB, but inside the window the cache serves —
    // no UNC stat/open per refresh (that wakes the distro).
    writeDomainDb(extraNameDbPath(wslHome), [
      { sessionId: 'sess-t', name: '新名', source: 'user' }
    ])
    assert.equal(loadExtraRootSessionNames([wslHome], t0 + 3_000).names.get('sess-t')?.name, '旧名')
    assert.equal(loadExtraRootSessionNames([wslHome], t0 + 14_999).names.get('sess-t')?.name, '旧名')
    // After 15s the next refresh re-reads and the rename shows.
    assert.equal(loadExtraRootSessionNames([wslHome], t0 + 15_000).names.get('sess-t')?.name, '新名')
  } finally {
    fs.rmSync(wslHome, { recursive: true, force: true })
  }
})

test('v15: roots change (settings edit) invalidates immediately', () => {
  const rootA = tmpRoot('tm-lean-v15-rootA-')
  const rootB = tmpRoot('tm-lean-v15-rootB-')
  try {
    writeDomainDb(extraNameDbPath(rootA), [{ sessionId: 'sess-a', name: 'A 名', source: 'user' }])
    writeDomainDb(extraNameDbPath(rootB), [{ sessionId: 'sess-b', name: 'B 名', source: 'user' }])
    const t0 = 5_000_000
    let res = loadExtraRootSessionNames([rootA], t0)
    assert.equal(res.names.get('sess-b'), undefined)
    // Adding a root in settings re-reads at once, not after 15s.
    res = loadExtraRootSessionNames([rootA, rootB], t0 + 1_000)
    assert.equal(res.names.get('sess-a')?.name, 'A 名')
    assert.equal(res.names.get('sess-b')?.name, 'B 名')
    assert.equal(res.statuses.length, 2)
    // Removing all roots clears names.
    res = loadExtraRootSessionNames([], t0 + 2_000)
    assert.equal(res.names.size, 0)
    assert.equal(res.statuses.length, 0)
  } finally {
    fs.rmSync(rootA, { recursive: true, force: true })
    fs.rmSync(rootB, { recursive: true, force: true })
  }
})

test('v15: WAL DB snapshot fallback reads uncheckpointed rename and cleans temp', () => {
  const wslHome = tmpRoot('tm-lean-v15-wal-')
  const before = new Set(
    fs.readdirSync(os.tmpdir()).filter((n) => n.startsWith('turn-metrics-name-db-'))
  )
  try {
    const dbPath = extraNameDbPath(wslHome)
    fs.mkdirSync(path.dirname(dbPath), { recursive: true })
    const { DatabaseSync } = req('node:sqlite') as any
    const db = new DatabaseSync(dbPath)
    db.exec(`PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0;
      CREATE TABLE agent_session_records
        (session_id TEXT PRIMARY KEY, adopted_native_id TEXT, record_json TEXT)`)
    db.prepare('INSERT INTO agent_session_records VALUES (?, ?, ?)').run(
      'wal-1',
      '/home/shawn/.pi/agent/sessions/proj/2026-12-17_wal.jsonl',
      JSON.stringify({
        provider: 'pi',
        location: { workspaceId: 'folder:ws-wal' },
        conversationName: 'WAL 新名',
        conversationNameSource: 'user',
        updatedAt: 2000
      })
    )
    // Writer stays open so the rename lives only in -wal (like WSL Orca).
    assert.ok(fs.existsSync(dbPath + '-wal'))
    const names = readDomainSessionNames(dbPath, { forceSnapshot: true })
    assert.equal(names.get('wal-1')?.name, 'WAL 新名')
    assert.equal(names.get('2026-12-17_wal')?.source, 'user')
    db.close()
    const leaked = fs
      .readdirSync(os.tmpdir())
      .filter((n) => n.startsWith('turn-metrics-name-db-') && !before.has(n))
    assert.deepEqual(leaked, [])
  } finally {
    fs.rmSync(wslHome, { recursive: true, force: true })
  }
})

test('v15: unreadable name DB keeps last good names and exposes failure reason', () => {
  const wslHome = tmpRoot('tm-lean-v15-bad-')
  try {
    const dbPath = extraNameDbPath(wslHome)
    fs.mkdirSync(path.dirname(dbPath), { recursive: true })
    fs.writeFileSync(dbPath, 'not a sqlite database')
    invalidateExtraRootNameCache()
    const res = loadExtraRootSessionNames([wslHome], 6_000_000)
    assert.equal(res.statuses[0].readable, false)
    assert.ok(res.statuses[0].error && res.statuses[0].error.length > 0)
    assert.match(res.statuses[0].error!, /direct: .*; snapshot: /)
  } finally {
    fs.rmSync(wslHome, { recursive: true, force: true })
  }
})

test('v15: panel diagnostics line shows name DB status', async () => {
  const appJs = fs.readFileSync(new URL('../panel/app.js', import.meta.url), 'utf8')
  const fakeEl = (): any => ({
    textContent: '', innerHTML: '', hidden: false, attrs: {} as Record<string, string>,
    listeners: {} as Record<string, Function>,
    classList: { toggle() {}, contains: () => false },
    setAttribute(k: string, v: string) { this.attrs[k] = v },
    getAttribute(k: string) { return this.attrs[k] ?? null },
    addEventListener(t: string, fn: Function) { this.listeners[t] = fn }
  })
  const load = (payload: unknown) => {
    const els: Record<string, any> = {}
    for (const id of ['liveBadge', 'groups', 'cacheCard', 'turns', 'refreshBtn', 'cacheWarnBtn', 'diag']) {
      els[id] = fakeEl()
    }
    const sandbox: any = {
      document: { getElementById: (id: string) => els[id] },
      window: { orca: { plugin: { request: async () => payload, on: () => {} } } },
      console
    }
    vm.createContext(sandbox)
    vm.runInContext(appJs, sandbox)
    return els
  }
  const base = { stateSeq: 1, config: {}, focusedAgent: null, active: null }
  let els = load({
    ...base,
    diagnostics: {
      extraHomeRoots: ['\\\\wsl.localhost\\Ubuntu\\home\\shawn'],
      roots: [{
        root: '\\\\wsl.localhost\\Ubuntu\\home\\shawn', sessionCount: 3,
        lastScanAt: Date.now(), readable: true, nameCount: 35, nameDbReadable: true
      }],
      localSessionCount: 2
    }
  })
  await new Promise((r) => setTimeout(r, 10))
  assert.match(els.diag.textContent, /会话名库 35 个名字/)

  els = load({
    ...base,
    diagnostics: {
      extraHomeRoots: ['\\\\wsl.localhost\\Ubuntu\\home\\shawn'],
      roots: [{
        root: '\\\\wsl.localhost\\Ubuntu\\home\\shawn', sessionCount: 0,
        lastScanAt: Date.now(), readable: false, nameCount: 35, nameDbReadable: false,
        nameDbError: 'file is not a database'
      }],
      localSessionCount: 2
    }
  })
  await new Promise((r) => setTimeout(r, 10))
  assert.match(els.diag.textContent, /会话名库不可读（保留 35 个名字）/)
  assert.match(els.diag.textContent, /原因 file is not a database/)
})

test('v15: manifest/package version bumped to 0.15.0 in sync', () => {
  const manifest = JSON.parse(fs.readFileSync(new URL('../orca-plugin.json', import.meta.url), 'utf8'))
  const pkg = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
  assert.equal(manifest.version, '0.15.0')
  assert.equal(pkg.version, '0.15.0')
})
