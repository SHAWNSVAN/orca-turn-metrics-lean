// v12: conversation name follows Orca rename (domain conversationName /
// host API title override the adapter's first-message title) + WSL
// extra-root diagnostics (scan stats, fallback-blocked reason, panel line).
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { createRequire } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import vm from 'node:vm'
import { collectAllSessions, getExtraRootScanStats } from '../src/adapters/index.ts'
import { orcaAppDataRoots } from '../src/adapters/common.ts'
import { applyHostSessionTitles, loadOrcaDomainIndex } from '../src/orca-domain.ts'
import { pickActiveSession } from '../src/selection.ts'
import type { PluginConfig, SessionMetrics } from '../src/protocol.ts'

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

test('v12: host name override priority user > domain auto > host title > first message', () => {
  const s = fakeSession({ sessionId: 'sess-1', sessionIdAliases: ['2026-12-16_sess-1'] })
  const domain = new Map([['sess-1', { name: '改名测试-Orca插件验证', source: 'user' }]])
  const host = new Map([['sess-1', '宿主标题']])
  assert.equal(applyHostSessionTitles([s], domain, host)[0].title, '改名测试-Orca插件验证')
  // Rename again: next refresh re-applies, no session-log mtime involved.
  domain.set('sess-1', { name: '第二次改名', source: 'user' })
  assert.equal(applyHostSessionTitles([s], domain, host)[0].title, '第二次改名')
  // Domain auto name beats host title; host title beats first message.
  assert.equal(
    applyHostSessionTitles([s], new Map([['2026-12-16_sess-1', { name: '自动命名' }]]), host)[0].title,
    '自动命名'
  )
  assert.equal(applyHostSessionTitles([s], null, host)[0].title, '宿主标题')
  // Generic host placeholders never override; no name anywhere keeps adapter title.
  assert.equal(applyHostSessionTitles([s], null, new Map([['sess-1', 'pi']]))[0].title, '首条用户消息')
  assert.equal(applyHostSessionTitles([s], null, null)[0].title, '首条用户消息')
  // Other adapters match the same way (by sessionId/aliases).
  const codex = fakeSession({ key: 'codex:y', source: 'codex', sessionId: 'thread-y' })
  assert.equal(
    applyHostSessionTitles([codex], new Map([['thread-y', { name: 'Codex 改名', source: 'user' }]]), null)[0].title,
    'Codex 改名'
  )
})

test('v12: domain index reads conversationName from agent-session-domain.db, rename invalidates cache', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tm-lean-v12-home-'))
  try {
    const appRoot = orcaAppDataRoots(dir)[0]
    fs.mkdirSync(appRoot, { recursive: true })
    const dbPath = path.join(appRoot, 'agent-session-domain.db')
    const { DatabaseSync } = req('node:sqlite') as any
    const writeRecord = (name: string) => {
      const db = new DatabaseSync(dbPath)
      db.exec(`CREATE TABLE IF NOT EXISTS agent_session_records
        (session_id TEXT PRIMARY KEY, adopted_native_id TEXT, record_json TEXT);
        CREATE TABLE IF NOT EXISTS journal_chat_state
        (session_id TEXT PRIMARY KEY, workspace_id TEXT, last_activity_at INTEGER)`)
      db.prepare('INSERT OR REPLACE INTO agent_session_records VALUES (?, ?, ?)').run(
        'orca-sess-1',
        '/home/shawn/.pi/agent/sessions/proj/2026-12-16_sess-1.jsonl',
        JSON.stringify({
          provider: 'pi',
          location: { workspaceId: 'folder:ws-1' },
          conversationName: name,
          conversationNameSource: 'user',
          updatedAt: 1000
        })
      )
      db.close()
      const t = new Date(Date.now() + Math.random() * 1000 + 5000)
      fs.utimesSync(dbPath, t, t)
    }
    writeRecord('改名测试-Orca插件验证')
    let index = loadOrcaDomainIndex(dir)
    // Keyed by orca id, native file stem, and full native path variants.
    assert.equal(index.nameByIdVariant?.get('orca-sess-1')?.name, '改名测试-Orca插件验证')
    assert.equal(index.nameByIdVariant?.get('2026-12-16_sess-1')?.source, 'user')
    const s = fakeSession({ sessionId: '2026-12-16_sess-1' })
    assert.equal(applyHostSessionTitles([s], index.nameByIdVariant, null)[0].title, '改名测试-Orca插件验证')
    // Rename in Orca (DB write only): sig cache must not serve the old name.
    writeRecord('改回 Orca插件测试')
    index = loadOrcaDomainIndex(dir)
    assert.equal(applyHostSessionTitles([s], index.nameByIdVariant, null)[0].title, '改回 Orca插件测试')
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('v12: extra-root scan stats report counts, readability, scan time', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tm-lean-v12-diag-'))
  try {
    const localHome = path.join(dir, 'local')
    const wslHome = path.join(dir, 'wsl')
    const missing = path.join(dir, 'no-such-home')
    fs.mkdirSync(localHome, { recursive: true })
    const sessDir = path.join(wslHome, '.pi', 'agent', 'sessions', 'proj')
    fs.mkdirSync(sessDir, { recursive: true })
    const now = new Date().toISOString()
    fs.writeFileSync(
      path.join(sessDir, '2026-12-16_sess-wsl-diag.jsonl'),
      [
        JSON.stringify({ type: 'session', id: 'sess-wsl-diag', cwd: '/home/shawn/proj', timestamp: now }),
        JSON.stringify({ type: 'message', timestamp: now, message: { role: 'user', content: 'hi', timestamp: now } }),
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
      extraHomeRoots: `${wslHome},${missing}`,
      piSessionsPath: '', hermesStatePath: '', opencodeDbPath: '',
      enabledSources: { pi: true, codex: true }
    } as unknown as PluginConfig
    const sessions = collectAllSessions(cfg, localHome, 24)
    assert.equal(sessions.filter((x) => x.originRoot === wslHome).length, 1)
    const stats = getExtraRootScanStats()
    const wslStat = stats.find((r) => r.root === wslHome)
    assert.equal(wslStat?.sessionCount, 1)
    assert.equal(wslStat?.readable, true)
    assert.ok((wslStat?.lastScanAt ?? 0) > 0)
    const missStat = stats.find((r) => r.root === missing)
    assert.equal(missStat?.sessionCount, 0)
    assert.equal(missStat?.readable, false)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('v12: fallback-blocked reason explains scanned-but-not-shown extra-root sessions', () => {
  const wsl = fakeSession({ key: 'pi:w@root', sessionId: 'w', originRoot: '/wsl/home' })
  // Focused workspace records are all CodeBuddy (no local log): honest empty + reason.
  const r = pickActiveSession([wsl], {
    pinnedKey: null,
    focusedPath: 'C:/Users/shawn',
    hasFocusedWorkspace: true,
    workspaceSessionPrefixes: new Set(),
    exactWorkspaceEntries: [{ id: 'cb-1', provider: 'codebuddy' }]
  })
  assert.equal(r.session, null)
  assert.match(r.fallbackBlockedReason || '', /无本地.*日志/)
  // Unsupported focused agent: reason names the guard.
  const r2 = pickActiveSession([wsl], {
    pinnedKey: null,
    focusedPath: 'C:/Users/shawn',
    hasFocusedWorkspace: true,
    workspaceSessionPrefixes: new Set(),
    focusedHint: { surface: 'chat', orcaSessionId: 'cb-9', agent: 'codebuddy' }
  })
  assert.equal(r2.session, null)
  assert.match(r2.fallbackBlockedReason || '', /无本地用量日志/)
  // Fallback actually shown: no blocked reason.
  const r3 = pickActiveSession([wsl], {
    pinnedKey: null,
    focusedPath: 'C:/Users/shawn',
    hasFocusedWorkspace: true,
    workspaceSessionPrefixes: new Set()
  })
  assert.equal(r3.session?.sessionId, 'w')
  assert.equal(r3.fallbackBlockedReason, undefined)
})

test('v12: panel diagnostics line shows roots, counts, blocked reason, unset hint', async () => {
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
  const base = {
    stateSeq: 1, config: {}, focusedAgent: null,
    active: null
  }
  let els = load({
    ...base,
    diagnostics: {
      extraHomeRoots: ['\\\\wsl.localhost\\Ubuntu\\home\\shawn'],
      roots: [{ root: '\\\\wsl.localhost\\Ubuntu\\home\\shawn', sessionCount: 3, lastScanAt: Date.now(), readable: true }],
      localSessionCount: 2,
      fallbackNote: '聚焦 agent 无本地用量日志，额外根回退被挡（不借其他会话数字）'
    }
  })
  await new Promise((r) => setTimeout(r, 10))
  assert.equal(els.diag.hidden, false)
  assert.match(els.diag.textContent, /会话 3/)
  assert.match(els.diag.textContent, /本机会话 2/)
  assert.match(els.diag.textContent, /回退被挡/)

  els = load({ ...base, diagnostics: { extraHomeRoots: [], roots: [], localSessionCount: 0 } })
  await new Promise((r) => setTimeout(r, 10))
  assert.match(els.diag.textContent, /extraHomeRoots 未设置/)
  assert.match(els.diag.textContent, /wsl\.localhost/)
})
