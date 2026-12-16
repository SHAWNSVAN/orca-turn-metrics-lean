import assert from 'node:assert/strict'
import fs from 'node:fs'
import { createRequire } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { scanHermesSessions } from '../src/adapters/hermes.ts'
import { scanMcodeSessions } from '../src/adapters/mcode.ts'
import { scanOpenCodeSessions } from '../src/adapters/opencode.ts'
import { resolveFocusedAgentInfo } from '../src/selection.ts'

const req = createRequire(import.meta.url)

function withTempDir(fn: (dir: string) => void): void {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'orca-turn-metrics-lean-test-'))
  try {
    fn(dir)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
}

test('lean adapters: hermes/opencode/mcode recognised, codebuddy honest no-log', () => {
  for (const id of ['hermes', 'opencode', 'minimax-code', 'mcode']) {
    assert.equal(resolveFocusedAgentInfo(id)?.hasLocalMetrics, true, id)
  }
  const cb = resolveFocusedAgentInfo('codebuddy')
  assert.equal(cb?.name, 'CodeBuddy')
  assert.equal(cb?.hasLocalMetrics, false)
})

test('parses OpenCode sqlite session with cache + TTFT', () => {
  withTempDir((home) => {
    const { DatabaseSync } = req('node:sqlite') as { DatabaseSync: new (p: string) => any }
    const dbPath = path.join(home, 'opencode.db')
    const db = new DatabaseSync(dbPath)
    const now = Date.now()
    db.exec(`
      CREATE TABLE session (id TEXT PRIMARY KEY, directory TEXT, title TEXT, model TEXT,
        time_updated INTEGER, time_busy INTEGER, time_idle INTEGER);
      CREATE TABLE message (id TEXT PRIMARY KEY, session_id TEXT, type TEXT,
        time_created INTEGER, time_updated INTEGER, data TEXT);
    `)
    db.prepare('INSERT INTO session VALUES (?,?,?,?,?,?,?)')
      .run('ses_test1', '/repo', 'Fix bug', 'deepseek-v4.1-flash', now, null, now)
    db.prepare('INSERT INTO message VALUES (?,?,?,?,?,?)')
      .run('m1', 'ses_test1', 'user', now - 5000, now - 5000, JSON.stringify({ role: 'user' }))
    db.prepare('INSERT INTO message VALUES (?,?,?,?,?,?)').run(
      'm2', 'ses_test1', 'assistant', now - 4000, now,
      JSON.stringify({
        role: 'assistant', modelID: 'deepseek-v4.1-flash', providerID: 'opencode-go',
        tokens: { input: 1000, output: 200, reasoning: 50, cache: { read: 9000, write: 100 } },
        time: { created: now - 4000, firstToken: now - 3000, completed: now }
      })
    )
    db.close()
    const sessions = scanOpenCodeSessions(home, dbPath, 24)
    assert.equal(sessions.length, 1)
    assert.equal(sessions[0].source, 'opencode')
    assert.ok(sessions[0].totals.totalTokens > 0)
    assert.ok(sessions[0].totals.cachePct > 80)
  })
})

test('parses Hermes state.db session totals', () => {
  withTempDir((home) => {
    const { DatabaseSync } = req('node:sqlite') as { DatabaseSync: new (p: string) => any }
    const root = path.join(home, '.hermes')
    fs.mkdirSync(root, { recursive: true })
    const db = new DatabaseSync(path.join(root, 'state.db'))
    const nowSec = Math.floor(Date.now() / 1000)
    db.exec(`
      CREATE TABLE sessions (id TEXT PRIMARY KEY, source TEXT NOT NULL, title TEXT, model TEXT,
        cwd TEXT, started_at REAL NOT NULL, ended_at REAL, message_count INTEGER DEFAULT 0,
        input_tokens INTEGER DEFAULT 0, output_tokens INTEGER DEFAULT 0,
        cache_read_tokens INTEGER DEFAULT 0, cache_write_tokens INTEGER DEFAULT 0,
        reasoning_tokens INTEGER DEFAULT 0);
      CREATE TABLE messages (id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT NOT NULL,
        role TEXT NOT NULL, content TEXT, timestamp REAL NOT NULL, token_count INTEGER);
    `)
    db.prepare('INSERT INTO sessions VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)').run(
      'hermes-1', 'cli', 'Hermes task', 'deepseek-v4.1-flash', '/repo',
      nowSec - 600, nowSec, 4, 2000, 300, 18000, 0, 100
    )
    db.close()
    const sessions = scanHermesSessions(home, '', 24)
    assert.equal(sessions.length, 1)
    assert.equal(sessions[0].source, 'hermes')
    assert.ok(sessions[0].totals.totalTokens > 0)
  })
})

test('parses mcode messages.jsonl usage', () => {
  withTempDir((home) => {
    const id = 'mvs_test123'
    const dirName = `2026-12-16-20-00-00-000-session_${Buffer.from(id).toString('base64url')}`
    const dir = path.join(home, '.minimax', 'v2', 'sessions', '2026', '12', '16', dirName)
    fs.mkdirSync(dir, { recursive: true })
    fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify({ workspaceDir: '/repo' }))
    const now = new Date().toISOString()
    fs.writeFileSync(
      path.join(dir, 'messages.jsonl'),
      [
        JSON.stringify({ role: 'user', content: '验证任务', timestamp: now }),
        JSON.stringify({
          role: 'assistant', model: 'MiniMax-M3.1-Flash', timestamp: now,
          content: [{ type: 'text', text: 'done' }],
          usage: { input: 500, output: 120, cacheRead: 4500, cacheWrite: 0 }
        })
      ].join('\n')
    )
    const sessions = scanMcodeSessions(home, 24)
    assert.equal(sessions.length, 1)
    assert.equal(sessions[0].source, 'mcode')
    assert.equal(sessions[0].sessionId, id)
    assert.ok(sessions[0].totals.cachePct > 80)
  })
})

test('extraHomeRoots: sessions scanned from an extra root (WSL home), missing root skipped', async () => {
  const { collectAllSessions, parseExtraHomeRoots } = await import('../src/adapters/index.ts')
  assert.deepEqual(parseExtraHomeRoots(' a, b;c\n d '), ['a', 'b', 'c', 'd'])
  assert.deepEqual(parseExtraHomeRoots(undefined), [])
  withTempDir((dir) => {
    const localHome = path.join(dir, 'win-home')
    const wslHome = path.join(dir, 'wsl-home')
    const sessDir = path.join(wslHome, '.codex', 'sessions', '2026', '12', '16')
    fs.mkdirSync(sessDir, { recursive: true })
    fs.mkdirSync(localHome, { recursive: true })
    const now = new Date().toISOString()
    const lines = [
      JSON.stringify({ type: 'session_meta', timestamp: now, payload: { id: 'aaaaaaaa-1111-2222-3333-444444444444', cwd: '/home/shawn/proj' } }),
      JSON.stringify({ type: 'event_msg', timestamp: now, payload: { type: 'task_started' } }),
      JSON.stringify({ type: 'turn_context', timestamp: now, payload: { model: 'gpt-5-codex', cwd: '/home/shawn/proj' } }),
      JSON.stringify({ type: 'response_item', timestamp: now, payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'ok' }] } }),
      JSON.stringify({ type: 'event_msg', timestamp: now, payload: { type: 'token_count', info: { last_token_usage: { input_tokens: 10000, cached_input_tokens: 9000, output_tokens: 100 }, total_token_usage: { total_tokens: 10100 } } } })
    ]
    fs.writeFileSync(path.join(sessDir, 'rollout-aaaaaaaa-1111-2222-3333-444444444444.jsonl'), lines.join('\n'), 'utf8')
    const cfg: any = {
      clickOpenMode: 'sidebar', defaultPanelTab: 'live', popoverAutoClose: true,
      panelTheme: 'auto', language: 'zh', pollIntervalSec: 3,
      extraHomeRoots: `${wslHome}, ${path.join(dir, 'does-not-exist')}`,
      opencodeDbPath: '', piSessionsPath: '', hermesStatePath: '',
      enabledSources: { codex: true, pi: true }
    }
    const sessions = collectAllSessions(cfg, localHome, 24)
    const hit = sessions.find((s) => s.source === 'codex')
    assert.ok(hit, 'codex session from extra root must be found')
    assert.equal(hit.originRoot, wslHome)
    assert.ok(hit.key.endsWith(`@${wslHome}`))
    assert.equal(hit.totals.cachePct, 90)
  })
})
