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
import { collectAllSessions } from '../src/adapters/index.ts'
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

