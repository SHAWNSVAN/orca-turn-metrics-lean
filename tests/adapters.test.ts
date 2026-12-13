import assert from 'node:assert/strict'
import fs from 'node:fs'
import { createRequire } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { parseAntigravityFile, scanAntigravitySessions } from '../src/adapters/antigravity.ts'
import { parseClaudeFile } from '../src/adapters/claude.ts'
import { parseCodexFile } from '../src/adapters/codex.ts'
import { orcaAppDataRoots } from '../src/adapters/common.ts'
import { parseGeminiFile } from '../src/adapters/gemini.ts'
import {
  discoverHermesSources,
  parseHermesFile,
  scanHermesDb,
  scanHermesSessions
} from '../src/adapters/hermes.ts'
import { collectAllSessions } from '../src/adapters/index.ts'
import { scanOpenCodeSessions } from '../src/adapters/opencode.ts'
import { parsePiFile } from '../src/adapters/pi.ts'
import {
  loadOrcaDomainIndex,
  normalizeNativeIdVariants,
  resolveWorkspaceDomainMatch,
  workspaceLookupKeys,
  type OrcaDomainIndex
} from '../src/orca-domain.ts'
import { formatStatusBarText, type PluginConfig, type SessionMetrics } from '../src/protocol.ts'
import {
  extractFocusedSessionHint,
  matchesSessionId,
  matchesSessionIdSet,
  normalizeAgentHint,
  orderSessionsForDisplay,
  pickActiveSession
} from '../src/selection.ts'

const req = createRequire(import.meta.url)

function withTempDir(fn: (dir: string) => void): void {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'orca-turn-metrics-test-'))
  try {
    fn(dir)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
}

test('parses Claude JSONL turns, cache, TTFT and TPS accurately', () => {
  withTempDir((dir) => {
    const file = path.join(dir, 'sess-1.jsonl')
    const lines = [
      JSON.stringify({
        type: 'user',
        timestamp: '2026-12-08T10:00:00.000Z',
        cwd: 'E:/repo',
        gitBranch: 'main',
        sessionId: 'sess-claude-1',
        message: { role: 'user', content: 'Explain this bug' }
      }),
      JSON.stringify({
        type: 'api-request',
        id: 'req-1',
        timestamp: '2026-12-08T10:00:00.200Z',
        params: { model: 'claude-sonnet-4-5' }
      }),
      JSON.stringify({
        type: 'assistant',
        timestamp: '2026-12-08T10:00:02.200Z',
        requestId: 'req-1',
        message: {
          id: 'msg-1',
          model: 'claude-sonnet-4-5',
          usage: {
            input_tokens: 1000,
            cache_read_input_tokens: 9000,
            cache_creation_input_tokens: 0,
            output_tokens: 200
          }
        }
      }),
      JSON.stringify({
        type: 'assistant',
        timestamp: '2026-12-08T10:00:04.200Z',
        requestId: 'req-1',
        message: {
          id: 'msg-1',
          model: 'claude-sonnet-4-5',
          usage: {
            input_tokens: 1000,
            cache_read_input_tokens: 9000,
            cache_creation_input_tokens: 0,
            output_tokens: 400
          }
        }
      }),
      // Tool result user row must NOT increment human turn count
      JSON.stringify({
        type: 'user',
        timestamp: '2026-12-08T10:00:04.300Z',
        message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: 'ok' }] }
      })
    ]
    fs.writeFileSync(file, lines.join('\n'), 'utf8')
    const s = parseClaudeFile(file, Date.now())
    assert.ok(s)
    assert.equal(s.turnCount, 1)
    assert.equal(s.totals.totalTokens, 10400)
    assert.equal(s.totals.cachePct, 90)
    assert.equal(s.latestTurn?.ttftMs, 2000)
    assert.equal(Math.round(s.latestTurn?.tps || 0), 200)
    const bar = formatStatusBarText(s, 'session', false)
    assert.match(bar, /10\.4k tokens • 90% 缓存 │ 1 回合 │ TTFT 2\.0s │ 200\.0 tok\/s/)
  })
})

test('parses Codex JSONL turns and token_count without double counting', () => {
  withTempDir((dir) => {
    const file = path.join(dir, 'rollout-12345678-1234-1234-1234-1234567890ab.jsonl')
    const lines = [
      JSON.stringify({
        type: 'session_meta',
        timestamp: '2026-12-08T10:00:00.000Z',
        payload: { id: '12345678-1234-1234-1234-1234567890ab', cwd: 'E:/repo', git: { branch: 'feat' } }
      }),
      JSON.stringify({
        type: 'event_msg',
        timestamp: '2026-12-08T10:00:00.500Z',
        payload: { type: 'task_started' }
      }),
      JSON.stringify({
        type: 'turn_context',
        timestamp: '2026-12-08T10:00:00.600Z',
        payload: { model: 'gpt-5-codex', cwd: 'E:/repo' }
      }),
      JSON.stringify({
        type: 'response_item',
        timestamp: '2026-12-08T10:00:02.600Z',
        payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Done.' }] }
      }),
      JSON.stringify({
        type: 'event_msg',
        timestamp: '2026-12-08T10:00:06.600Z',
        payload: {
          type: 'token_count',
          info: {
            last_token_usage: {
              input_tokens: 10000,
              cached_input_tokens: 6000,
              output_tokens: 400
            },
            total_token_usage: { total_tokens: 10400 }
          }
        }
      })
    ]
    fs.writeFileSync(file, lines.join('\n'), 'utf8')
    const s = parseCodexFile(file, Date.now())
    assert.ok(s)
    assert.equal(s.turnCount, 1)
    assert.equal(s.totals.input, 4000)
    assert.equal(s.totals.cached, 6000)
    assert.equal(s.totals.cachePct, 60)
    assert.equal(s.latestTurn?.ttftMs, 2000)
    assert.equal(Math.round(s.latestTurn?.tps || 0), 100)
  })
})

test('parses Gemini CLI and pi session files', () => {
  withTempDir((dir) => {
    const gemDir = path.join(dir, 'proj', 'chats')
    fs.mkdirSync(gemDir, { recursive: true })
    fs.writeFileSync(path.join(dir, 'proj', '.project_root'), 'E:/repo', 'utf8')
    const gemFile = path.join(gemDir, 'chat-1.json')
    fs.writeFileSync(
      gemFile,
      JSON.stringify({
        sessionId: 'gem-1',
        startTime: '2026-12-08T10:00:00.000Z',
        messages: [
          { id: '1', type: 'user', content: 'Hi', timestamp: '2026-12-08T10:00:01.000Z' },
          {
            id: '2',
            type: 'gemini',
            model: 'gemini-2.5-pro',
            timestamp: '2026-12-08T10:00:03.000Z',
            tokens: { input: 2000, cached: 1000, output: 150, thoughts: 50 }
          }
        ]
      }),
      'utf8'
    )
    const gs = parseGeminiFile(gemFile, Date.now())
    assert.ok(gs)
    assert.equal(gs.turnCount, 1)
    assert.equal(gs.totals.totalTokens, 2200)
    assert.equal(gs.totals.cachePct, 50)
    assert.equal(Math.round(gs.latestTurn?.tps || 0), 100)

    const piFile = path.join(dir, 'pi-1.jsonl')
    fs.writeFileSync(
      piFile,
      [
        JSON.stringify({ type: 'session', cwd: 'E:/repo' }),
        JSON.stringify({
          type: 'message',
          timestamp: '2026-12-08T10:00:00.000Z',
          message: { role: 'user', content: 'Test pi' }
        }),
        JSON.stringify({
          type: 'message',
          timestamp: '2026-12-08T10:00:02.000Z',
          message: {
            role: 'assistant',
            model: 'claude-sonnet-4',
            durationMs: 2000,
            usage: { input: 500, cacheRead: 1500, output: 120, reasoning: 80 }
          }
        })
      ].join('\n'),
      'utf8'
    )
    const ps = parsePiFile(piFile, Date.now())
    assert.ok(ps)
    assert.equal(ps.turnCount, 1)
    assert.equal(ps.totals.cachePct, 75)
    assert.equal(Math.round(ps.latestTurn?.tps || 0), 100)
  })
})

test('collectAllSessions handles empty or real home directory without throwing', () => {
  withTempDir((emptyHome) => {
    const cfg: PluginConfig = {
      clickOpenMode: 'sidebar',
      defaultPanelTab: 'history',
      popoverAutoClose: true,
      tokenScope: 'session',
      statusBarPreset: 'full',
      statusBarSections: ['tokens', 'cache', 'reasoning', 'turns', 'ttft', 'speed'],
      panelTheme: 'auto',
      language: 'auto',
      showAgentPrefix: false,
      pollIntervalSec: 3,
      enableCacheExpiryWarning: true,
      cacheTtlMinutes: 0,
      compactRecommendK: 120,
      opencodeDbPath: '',
      piSessionsPath: '',
      hermesStatePath: '',
      enabledSources: {
        antigravity: true,
        claude: true,
        codex: true,
        opencode: true,
        gemini: true,
        pi: true,
        hermes: true
      }
    }
    const sessions = collectAllSessions(cfg, emptyHome, 3)
    assert.ok(Array.isArray(sessions))
  })
})

test('parses Hermes Agent state.db (session totals, per-message usage, profiles) and JSONL files', () => {
  withTempDir((home) => {
    const { DatabaseSync } = req('node:sqlite') as { DatabaseSync: new (p: string) => any }
    const hermesRoot = path.join(home, '.hermes')
    const profileRoot = path.join(hermesRoot, 'profiles', 'worker-a')
    const legacyDir = path.join(hermesRoot, 'sessions')
    fs.mkdirSync(profileRoot, { recursive: true })
    fs.mkdirSync(legacyDir, { recursive: true })

    // 1. Primary state.db with CanonicalUsage session-level totals + messages table
    const mainDbPath = path.join(hermesRoot, 'state.db')
    const db = new DatabaseSync(mainDbPath)
    const nowSec = Math.floor(Date.now() / 1000)
    db.exec(`
      CREATE TABLE sessions (
        id TEXT PRIMARY KEY,
        source TEXT NOT NULL,
        title TEXT,
        model TEXT,
        cwd TEXT,
        started_at REAL NOT NULL,
        ended_at REAL,
        message_count INTEGER DEFAULT 0,
        input_tokens INTEGER DEFAULT 0,
        output_tokens INTEGER DEFAULT 0,
        cache_read_tokens INTEGER DEFAULT 0,
        cache_write_tokens INTEGER DEFAULT 0,
        reasoning_tokens INTEGER DEFAULT 0
      );
      CREATE TABLE messages (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        session_id TEXT NOT NULL,
        role TEXT NOT NULL,
        content TEXT,
        timestamp REAL NOT NULL,
        token_count INTEGER,
        usage TEXT,
        ttft_ms REAL,
        duration_ms REAL
      );
    `)
    db.prepare(
      `INSERT INTO sessions (id, source, title, model, cwd, started_at, ended_at, message_count, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, reasoning_tokens)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      'hermes-sess-1',
      'cli',
      'Audit billing pipeline',
      'anthropic/claude-sonnet-4-5',
      'E:/projects/billing',
      nowSec - 30,
      nowSec - 10,
      2,
      2000,
      400,
      8000,
      0,
      100
    )
    db.prepare(
      `INSERT INTO messages (session_id, role, content, timestamp, token_count, usage, ttft_ms, duration_ms)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
    ).run('hermes-sess-1', 'user', 'Audit billing pipeline', nowSec - 20, null, null, null, null)
    db.prepare(
      `INSERT INTO messages (session_id, role, content, timestamp, token_count, usage, ttft_ms, duration_ms)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
    ).run('hermes-sess-1', 'assistant', 'Done auditing.', nowSec - 16, 400, null, 1000, 3000)

    // 2. Session with per-message usage JSON
    db.prepare(
      `INSERT INTO sessions (id, source, title, model, cwd, started_at, ended_at, message_count, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, reasoning_tokens)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      'hermes-sess-2',
      'tui',
      '',
      'openai/gpt-5',
      'E:/projects/billing',
      nowSec - 60,
      nowSec - 40,
      4,
      1500,
      300,
      4500,
      0,
      50
    )
    db.prepare(
      `INSERT INTO messages (session_id, role, content, timestamp, usage, ttft_ms, duration_ms)
       VALUES (?, ?, ?, ?, ?, ?, ?)`
    ).run('hermes-sess-2', 'user', 'Fix flaky test', nowSec - 55, null, null, null)
    db.prepare(
      `INSERT INTO messages (session_id, role, content, timestamp, usage, ttft_ms, duration_ms)
       VALUES (?, ?, ?, ?, ?, ?, ?)`
    ).run(
      'hermes-sess-2',
      'assistant',
      'Patched.',
      nowSec - 50,
      JSON.stringify({ input_tokens: 1500, cache_read_tokens: 4500, output_tokens: 300, reasoning_tokens: 50 }),
      500,
      2500
    )
    db.close()

    // 3. Profile state.db with minimal schema (no cwd, no cache_write_tokens, no messages table)
    const profileDbPath = path.join(profileRoot, 'state.db')
    const pdb = new DatabaseSync(profileDbPath)
    pdb.exec(`
      CREATE TABLE sessions (
        id TEXT PRIMARY KEY,
        model TEXT,
        started_at REAL NOT NULL,
        ended_at REAL,
        message_count INTEGER DEFAULT 0,
        input_tokens INTEGER DEFAULT 0,
        output_tokens INTEGER DEFAULT 0,
        cache_read_tokens INTEGER DEFAULT 0
      );
    `)
    pdb.prepare(
      `INSERT INTO sessions (id, model, started_at, ended_at, message_count, input_tokens, output_tokens, cache_read_tokens)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
    ).run('hermes-prof-1', 'deepseek-r1', nowSec - 100, nowSec - 90, 4, 1000, 250, 3000)
    pdb.close()

    // 4. Legacy JSONL file
    const legacyFile = path.join(legacyDir, 'hermes-legacy-1.jsonl')
    fs.writeFileSync(
      legacyFile,
      [
        JSON.stringify({ type: 'session_meta', session_id: 'hermes-legacy-1', cwd: 'E:/projects/legacy', model: 'gpt-4o' }),
        JSON.stringify({ role: 'user', content: 'Summarize logs', timestamp: new Date((nowSec - 200) * 1000).toISOString() }),
        JSON.stringify({
          role: 'assistant',
          content: 'Summary ready',
          timestamp: new Date((nowSec - 196) * 1000).toISOString(),
          usage: { prompt_tokens: 4000, prompt_tokens_details: { cached_tokens: 3000 }, completion_tokens: 200 }
        })
      ].join('\n'),
      'utf8'
    )

    const dbSessions = scanHermesDb(mainDbPath, 10)
    assert.equal(dbSessions.length, 2)
    const s1 = dbSessions.find((s) => s.sessionId === 'hermes-sess-1')!
    assert.ok(s1)
    assert.equal(s1.source, 'hermes')
    assert.equal(s1.model, 'claude-sonnet-4-5')
    assert.equal(s1.cwd, 'E:/projects/billing')
    assert.equal(s1.turnCount, 1)
    assert.equal(s1.totals.input, 2000)
    assert.equal(s1.totals.cached, 8000)
    assert.equal(s1.totals.output, 400)
    assert.equal(s1.totals.totalTokens, 10400)
    assert.equal(s1.totals.cachePct, 80)
    assert.equal(s1.latestTurn?.ttftMs, 1000)
    // effectiveGenMs = durMs(3000) - ttftMs(1000) = 2000ms => 400 / 2s = 200 tok/s
    assert.equal(Math.round(s1.latestTurn?.tps || 0), 200)
    const hrmBar = formatStatusBarText(s1, 'session', true)
    assert.match(hrmBar, /^\[HRM\] 10\.4k (tokens|tok) • 80%.*推理 25%/)
    assert.ok(hrmBar.length <= 64)

    const s2 = dbSessions.find((s) => s.sessionId === 'hermes-sess-2')!
    assert.ok(s2)
    assert.equal(s2.title, 'Fix flaky test')
    assert.equal(s2.totals.cachePct, 75)
    assert.equal(s2.latestTurn?.ttftMs, 500)
    assert.equal(Math.round(s2.latestTurn?.tps || 0), 150)

    const legacy = parseHermesFile(legacyFile, Date.now())
    assert.ok(legacy)
    assert.equal(legacy.totals.input, 1000)
    assert.equal(legacy.totals.cached, 3000)
    assert.equal(legacy.totals.output, 200)
    assert.equal(legacy.totals.cachePct, 75)

    // Full scan discovers main db, profile db, and legacy JSONL
    const all = scanHermesSessions(home, undefined, 20)
    assert.equal(all.length, 4)
    assert.ok(all.some((s) => s.sessionId === 'hermes-prof-1' && s.totals.cachePct === 75))
    assert.equal(normalizeAgentHint('hermes'), 'hermes')
    assert.equal(normalizeAgentHint('hermes-agent'), 'hermes')
  })
})

test('Hermes regression tests: open sessions past 24 newer sessions, null/0 fallbacks, override non-pollution, env isolation, timeless mtime, DB-over-JSONL dedup', () => {
  withTempDir((home) => {
    const { DatabaseSync } = req('node:sqlite') as { DatabaseSync: new (p: string) => any }
    const hermesRoot = path.join(home, '.hermes')
    const legacyDir = path.join(hermesRoot, 'sessions')
    const extraDir = path.join(hermesRoot, 'plugins', 'other')
    fs.mkdirSync(legacyDir, { recursive: true })
    fs.mkdirSync(extraDir, { recursive: true })

    // Unrelated JSON file inside override root must NOT be ingested when state.db exists
    fs.writeFileSync(
      path.join(extraDir, 'unrelated.json'),
      JSON.stringify({
        id: 'unrelated-polluter',
        messages: [
          { role: 'user', content: 'noise' },
          { role: 'assistant', content: 'noise', usage: { input_tokens: 999, output_tokens: 111 } }
        ]
      }),
      'utf8'
    )

    const dbPath = path.join(hermesRoot, 'state.db')
    const db = new DatabaseSync(dbPath)
    const nowSec = Math.floor(Date.now() / 1000)
    db.exec(`
      CREATE TABLE sessions (
        id TEXT PRIMARY KEY,
        title TEXT,
        model TEXT,
        started_at REAL,
        ended_at REAL,
        message_count INTEGER DEFAULT 0,
        input_tokens INTEGER DEFAULT 0,
        prompt_tokens INTEGER DEFAULT 0,
        output_tokens INTEGER DEFAULT 0,
        completion_tokens INTEGER DEFAULT 0,
        cache_read_tokens INTEGER DEFAULT 0
      );
      CREATE TABLE messages (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        session_id TEXT NOT NULL,
        role TEXT NOT NULL,
        content TEXT,
        timestamp REAL,
        ttft_ms REAL DEFAULT 0,
        first_token_ms REAL,
        duration_ms REAL DEFAULT 0,
        latency_ms REAL
      );
    `)

    // 1. Long-lived OPEN session started 2 hours ago, with a fresh message 2 seconds ago
    db.prepare(
      `INSERT INTO sessions (id, title, model, started_at, ended_at, message_count, input_tokens, prompt_tokens, output_tokens, completion_tokens, cache_read_tokens)
       VALUES (?, ?, ?, ?, NULL, 4, 0, 5000, 0, 400, 3000)`
    ).run('20261211_160000_open01', 'Long running worker', 'gpt-5', nowSec - 7200)
    db.prepare(
      `INSERT INTO messages (session_id, role, content, timestamp, ttft_ms, first_token_ms, duration_ms, latency_ms)
       VALUES (?, 'user', 'Keep working', ?, 0, NULL, 0, NULL)`
    ).run('20261211_160000_open01', nowSec - 5)
    db.prepare(
      `INSERT INTO messages (session_id, role, content, timestamp, ttft_ms, first_token_ms, duration_ms, latency_ms)
       VALUES (?, 'assistant', 'Still active', ?, 0, 500, 0, 2500)`
    ).run('20261211_160000_open01', nowSec - 2)

    // 2. 30 newer closed short sessions (> limit 24)
    const insSess = db.prepare(
      `INSERT INTO sessions (id, title, model, started_at, ended_at, message_count, input_tokens, output_tokens, cache_read_tokens)
       VALUES (?, ?, 'gpt-5', ?, ?, 2, 100, 50, 100)`
    )
    for (let i = 0; i < 30; i++) {
      const t = nowSec - 600 + i * 10
      insSess.run(`20261211_1750${String(i).padStart(2, '0')}_closed`, `Cron #${i}`, t, t + 5)
    }

    // 3. Timeless row (started_at = 0, ended_at = NULL) should fall back to db mtime, not Date.now()
    db.prepare(
      `INSERT INTO sessions (id, title, model, started_at, ended_at, message_count, input_tokens, output_tokens, cache_read_tokens)
       VALUES ('timeless-1', 'Timeless', 'gpt-5', 0, NULL, 2, 200, 50, 0)`
    ).run()
    db.close()

    // Sparser legacy JSONL with SAME sessionId as rich open DB session must NOT overwrite DB record
    const sparseJsonl = path.join(legacyDir, '20261211_160000_open01.jsonl')
    fs.writeFileSync(
      sparseJsonl,
      [
        JSON.stringify({ type: 'session_meta', session_id: '20261211_160000_open01', model: 'gpt-5' }),
        JSON.stringify({ role: 'user', content: 'sparse' }),
        JSON.stringify({ role: 'assistant', content: 'sparse', usage: { input_tokens: 10, output_tokens: 5 } })
      ].join('\n'),
      'utf8'
    )

    // Override pointing to hermesRoot should find state.db + sessions/* only, NOT plugins/other/unrelated.json
    const discovered = discoverHermesSources(home, hermesRoot)
    assert.equal(discovered.dbPaths.length, 1)
    assert.ok(!discovered.sessionFiles.some((f) => f.endsWith('unrelated.json')))

    // HERMES_HOME env var must NOT leak when scanning a non-default temp homeDir
    const prevHermesHome = process.env.HERMES_HOME
    process.env.HERMES_HOME = hermesRoot
    try {
      withTempDir((emptyOtherHome) => {
        const isolated = discoverHermesSources(emptyOtherHome)
        assert.equal(isolated.dbPaths.length, 0)
        assert.equal(isolated.sessionFiles.length, 0)
      })
    } finally {
      if (prevHermesHome === undefined) delete process.env.HERMES_HOME
      else process.env.HERMES_HOME = prevHermesHome
    }

    const sessions = scanHermesSessions(home, undefined, 24)
    assert.equal(sessions.length, 24)
    // Open long-lived session MUST be retained and ranked #1 (running)
    const open = sessions.find((s) => s.sessionId === '20261211_160000_open01')!
    assert.ok(open, 'open long-lived session must not be dropped past 24 newer sessions')
    assert.equal(open.running, true)
    // input_tokens=0 / output_tokens=0 fell back to prompt_tokens(5000)-cached(3000)=2000 & completion_tokens=400
    assert.equal(open.totals.input, 2000)
    assert.equal(open.totals.cached, 3000)
    assert.equal(open.totals.output, 400)
    // ttft_ms=0 / duration_ms=0 fell back to first_token_ms=500 & latency_ms=2500 => genMs=2000 => 200 tok/s
    assert.equal(open.latestTurn?.ttftMs, 500)
    assert.equal(Math.round(open.latestTurn?.tps || 0), 200)
    // Sparser legacy JSONL did NOT overwrite richer DB record
    assert.equal(open.totals.totalTokens, 5400)

    // Backdate state.db mtime by 40 days to verify timeless row respects maxAgeMs cutoff
    const oldTime = new Date(Date.now() - 40 * 86_400_000)
    fs.utimesSync(dbPath, oldTime, oldTime)
    const recentOnly = scanHermesDb(dbPath, 40, 30 * 86_400_000)
    assert.ok(!recentOnly.some((s) => s.sessionId === 'timeless-1'))
  })
})

test('Hermes timestamp-prefixed session IDs do not collide under strict prefix matching', () => {
  const s1 = makeFakeSession({
    key: 'hermes:20261211_180001_aaaaaa',
    source: 'hermes',
    sessionId: '20261211_180001_aaaaaa'
  })
  const s2 = makeFakeSession({
    key: 'hermes:20261211_180002_bbbbbb',
    source: 'hermes',
    sessionId: '20261211_180002_bbbbbb'
  })

  // Same first 12 chars ("20261211_180"), but both are full-length distinct IDs -> MUST NOT match
  assert.equal(matchesSessionId(s1, s2.sessionId), false)
  assert.equal(matchesSessionIdSet(s1, new Set([s2.sessionId])), false)

  // Genuine truncated prefix (>= 8 chars) -> MUST match
  assert.equal(matchesSessionId(s1, '20261211_180001'), true)
  assert.equal(matchesSessionIdSet(s1, new Set(['20261211_180001'])), true)
  assert.equal(matchesSessionId(s2, '20261211_180001'), false)
})

function makeFakeSession(overrides: Partial<SessionMetrics>): SessionMetrics {
  return {
    key: 'claude:s1',
    source: 'claude',
    sessionId: 'sess-default-1111',
    title: 'Test Session',
    cwd: 'E:/ws-a',
    updatedAt: 1000,
    running: false,
    turnCount: 1,
    totals: { input: 100, cached: 0, cacheWrite: 0, output: 50, reasoning: 0, totalTokens: 150, cachePct: 0 },
    latestTurn: null,
    latestContext: null,
    avgTps: null,
    avgTtftMs: null,
    turns: [],
    ...overrides
  }
}

test('pickActiveSession prioritizes focused session hint and focused workspace over background running', () => {
  const sWsARunning = makeFakeSession({
    key: 'claude:wsA-1',
    source: 'claude',
    sessionId: 'aaaa1111-0000-0000-0000-000000000001',
    cwd: 'E:/ws-a',
    running: true,
    updatedAt: 5000
  })
  const sWsBIdle1 = makeFakeSession({
    key: 'codex:wsB-1',
    source: 'codex',
    sessionId: 'bbbb2222-0000-0000-0000-000000000002',
    cwd: 'E:/ws-b',
    running: false,
    updatedAt: 4000
  })
  const sWsBIdle2 = makeFakeSession({
    key: 'antigravity:wsB-2',
    source: 'antigravity',
    sessionId: 'cccc3333-0000-0000-0000-000000000003',
    cwd: 'E:/ws-b',
    running: false,
    updatedAt: 3000
  })
  const all = [sWsARunning, sWsBIdle1, sWsBIdle2]

  // Switching to ws-b should NOT get hijacked by a background running session in ws-a
  const rWsB = pickActiveSession(all, {
    pinnedKey: null,
    focusedPath: 'E:/ws-b',
    workspaceSessionPrefixes: new Set()
  })
  assert.equal(rWsB.session?.key, 'codex:wsB-1')
  assert.equal(rWsB.followMode, 'workspace-recent')

  // Forward-compatible activeAgent hint (PR #56974) selects exact tab within ws-b
  const hint = extractFocusedSessionHint({
    workspaceId: 'ws-b',
    activeAgent: {
      surface: 'chat',
      orcaSessionId: 'orca-chat-9',
      providerSessionId: 'cccc3333-0000-0000-0000-000000000003',
      terminalId: null,
      agent: 'antigravity'
    }
  })
  const rHint = pickActiveSession(all, {
    pinnedKey: null,
    focusedPath: 'E:/ws-b',
    workspaceSessionPrefixes: new Set(),
    focusedHint: hint
  })
  assert.equal(rHint.session?.key, 'antigravity:wsB-2')
  assert.equal(rHint.followMode, 'focused-session')

  // Same-workspace agent.status.changed session switches immediately
  const rEvent = pickActiveSession(all, {
    pinnedKey: null,
    focusedPath: 'E:/ws-b',
    workspaceSessionPrefixes: new Set(),
    lastEventSessionId: 'cccc3333-0000-0000-0000-000000000003'
  })
  assert.equal(rEvent.session?.key, 'antigravity:wsB-2')
  assert.equal(rEvent.followMode, 'workspace-active')

  // Display order puts focused workspace sessions first
  const ordered = orderSessionsForDisplay(all, {
    focusedPath: 'E:/ws-b',
    workspaceSessionPrefixes: new Set()
  })
  assert.equal(ordered[0].key, 'codex:wsB-1')
  assert.equal(ordered[0].inFocusedWorkspace, true)
  assert.equal(ordered[1].key, 'antigravity:wsB-2')
  assert.equal(ordered[1].inFocusedWorkspace, true)
  assert.equal(ordered[2].key, 'claude:wsA-1')
  assert.equal(ordered[2].inFocusedWorkspace, false)
})

test('shared-path sibling workspaces count independently and never borrow each other', () => {
  const sConv1 = makeFakeSession({
    key: 'antigravity:11111111-1111-1111-1111-111111111111',
    source: 'antigravity',
    sessionId: '11111111-1111-1111-1111-111111111111',
    cwd: '/tmp/shared-workspace',
    running: true,
    updatedAt: 9000
  })
  const sConv2 = makeFakeSession({
    key: 'antigravity:22222222-2222-2222-2222-222222222222',
    source: 'antigravity',
    sessionId: '22222222-2222-2222-2222-222222222222',
    cwd: '/tmp/shared-workspace',
    running: false,
    updatedAt: 8000
  })
  const all = [sConv1, sConv2]

  // Switching to sibling conversation #2 (same cwd!) must select conv2 even while conv1 is running
  const r2 = pickActiveSession(all, {
    pinnedKey: null,
    focusedPath: '/tmp/shared-workspace',
    workspaceSessionPrefixes: new Set(),
    exactWorkspaceNativeIds: ['22222222-2222-2222-2222-222222222222'],
    otherWorkspaceNativeIds: new Set(['11111111-1111-1111-1111-111111111111']),
    strictWorkspaceIsolation: true
  })
  assert.equal(r2.session?.key, sConv2.key)
  assert.equal(r2.followMode, 'focused-session')

  // Switching to a brand-new empty sibling conversation (same cwd!) must show 0 tokens, NOT conv1
  const rEmpty = pickActiveSession(all, {
    pinnedKey: null,
    focusedPath: '/tmp/shared-workspace',
    workspaceSessionPrefixes: new Set(),
    exactWorkspaceNativeIds: [],
    otherWorkspaceNativeIds: new Set([
      '11111111-1111-1111-1111-111111111111',
      '22222222-2222-2222-2222-222222222222'
    ]),
    strictWorkspaceIsolation: true
  })
  assert.equal(rEmpty.session, null)
  assert.equal(rEmpty.followMode, 'workspace-empty')
})

test('resolveWorkspaceDomainMatch resolves workspace aliases and pi paths cleanly', () => {
  const wsA = 'repo-1::/tmp/shared::workspace:aaaaaaaa-1111-2222-3333-444444444444'
  const wsB = 'repo-1::/tmp/shared::workspace:bbbbbbbb-1111-2222-3333-444444444444'
  const piNative = '/home/user/.pi/agent/sessions/proj/2026-12-01_pi-session-1.jsonl'

  const recordsByWorkspaceKey = new Map()
  const recA = {
    orcaSessionId: 'orca-a',
    workspaceId: wsA,
    provider: 'antigravity',
    adoptedNativeId: 'native-a-12345678',
    nativeIds: ['native-a-12345678'],
    lastActivityAt: 2000
  }
  const recB = {
    orcaSessionId: 'orca-b',
    workspaceId: wsB,
    provider: 'pi',
    adoptedNativeId: piNative,
    nativeIds: [piNative],
    lastActivityAt: 1000
  }
  for (const k of workspaceLookupKeys(wsA)) recordsByWorkspaceKey.set(k, [recA])
  for (const k of workspaceLookupKeys(wsB)) recordsByWorkspaceKey.set(k, [recB])

  const workspaceKeyByNativeId = new Map<string, string>()
  for (const v of normalizeNativeIdVariants('native-a-12345678')) workspaceKeyByNativeId.set(v, wsA.toLowerCase())
  for (const v of normalizeNativeIdVariants(piNative)) workspaceKeyByNativeId.set(v, wsB.toLowerCase())

  const idx: OrcaDomainIndex = {
    recordsByWorkspaceKey,
    activeOrcaSessionByWorkspaceKey: new Map(),
    workspaceKeyByNativeId
  }

  const mA = resolveWorkspaceDomainMatch(wsA, idx)
  const mBAlias = resolveWorkspaceDomainMatch('wt2:local:bbbbbbbb-1111-2222-3333-444444444444', idx)

  assert.equal(mA.hasWorkspaceRecord, true)
  assert.deepEqual(mA.nativeIds, ['native-a-12345678'])
  assert.equal(mBAlias.hasWorkspaceRecord, true)
  assert.ok(mBAlias.nativeIds.includes('2026-12-01_pi-session-1'))
  assert.ok(mBAlias.otherWorkspaceNativeIds.has('native-a-12345678'))
})

test('live partitioned profile_state_document_parts overrides stale legacy workspaceSession for bot folder', () => {
  const { DatabaseSync } = req('node:sqlite') as { DatabaseSync: new (p: string, o?: object) => any }
  withTempDir((home) => {
    const orcaRoot = orcaAppDataRoots(home)[0]
    const profileDir = path.join(orcaRoot, 'profiles', 'local-default')
    fs.mkdirSync(profileDir, { recursive: true })

    const wsId = 'folder:d7eef2db-bfc6-41b9-a4c0-5da327a840d7'
    const repoWsCanonical = 'repo-1::C:/Users/Test/orca/workspaces/proj/quahog'
    const repoWsAlias = 'wt2:local:634ebb8a-7aae-4fcf-95e5-3c92c0bad87d'
    const oldOpenCodeOrcaId = 'b4713f15-35ca-4c9d-a3fb-727b25bcba6b'
    const oldOpenCodeNativeId = 'ses_ded96b4fcffeCMU6Z9o2WDaZ0b'
    const freshAgyOrcaId = 'd3e42538-a338-499a-896c-2a7d2bef305b'
    const freshAgyNativeId = '67984802-8d4d-402b-ac81-ff41ac50b06e'
    const quahogOrcaId = '34313efa-be3a-4aab-b81f-47abe9c1773f'
    const quahogNativeId = '5728fb25-2f06-43ba-85b5-dfa4a0ae8cca'

    const nowMs = Date.now()
    const twoDaysAgo = nowMs - 2 * 86_400_000
    const oneMinAgo = nowMs - 60_000

    // 1. Seed agent-session-domain.db with 2-day-old OpenCode session + 1-min-old Antigravity session
    const domDb = new DatabaseSync(path.join(orcaRoot, 'agent-session-domain.db'))
    domDb.exec(`
      CREATE TABLE agent_session_records (
        session_id TEXT PRIMARY KEY,
        adopted_native_id TEXT,
        record_json TEXT NOT NULL
      );
      CREATE TABLE journal_chat_state (
        session_id TEXT PRIMARY KEY,
        workspace_id TEXT,
        last_activity_at INTEGER
      );
      CREATE TABLE agent_session_tabs (
        tab_id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL,
        position INTEGER NOT NULL
      );
    `)
    const insRec = domDb.prepare(
      'INSERT INTO agent_session_records (session_id, adopted_native_id, record_json) VALUES (?, ?, ?)'
    )
    const insJournal = domDb.prepare(
      'INSERT INTO journal_chat_state (session_id, workspace_id, last_activity_at) VALUES (?, ?, ?)'
    )
    insRec.run(
      oldOpenCodeOrcaId,
      oldOpenCodeNativeId,
      JSON.stringify({
        provider: 'opencode',
        updatedAt: twoDaysAgo,
        location: { workspaceId: wsId }
      })
    )
    insJournal.run(oldOpenCodeOrcaId, wsId, twoDaysAgo)
    insRec.run(
      freshAgyOrcaId,
      freshAgyNativeId,
      JSON.stringify({
        provider: 'antigravity',
        updatedAt: oneMinAgo,
        location: { workspaceId: wsId }
      })
    )
    insJournal.run(freshAgyOrcaId, wsId, oneMinAgo)
    insRec.run(
      quahogOrcaId,
      quahogNativeId,
      JSON.stringify({
        provider: 'antigravity',
        updatedAt: oneMinAgo,
        location: { workspaceId: repoWsCanonical }
      })
    )
    insJournal.run(quahogOrcaId, repoWsCanonical, oneMinAgo)
    // Only the new Antigravity session tab is currently open (old OpenCode tab was closed)
    domDb
      .prepare('INSERT INTO agent_session_tabs (tab_id, session_id, position) VALUES (?, ?, ?)')
      .run(`structured-agent-session-${freshAgyOrcaId}`, freshAgyOrcaId, 1)
    domDb.close()

    // 2. Seed profile-state.db with STALE legacy profile_state_documents AND LIVE profile_state_document_parts
    const psDb = new DatabaseSync(path.join(profileDir, 'profile-state.db'))
    psDb.exec(`
      CREATE TABLE profile_state_documents (
        domain TEXT PRIMARY KEY,
        payload TEXT NOT NULL
      );
      CREATE TABLE profile_state_document_parts (
        domain TEXT NOT NULL,
        part_key TEXT NOT NULL,
        ordinal INTEGER NOT NULL DEFAULT 0,
        payload TEXT NOT NULL,
        PRIMARY KEY (domain, part_key)
      );
    `)
    // Stale legacy document points to 2-day-old OpenCode session!
    psDb.prepare('INSERT INTO profile_state_documents (domain, payload) VALUES (?, ?)').run(
      'workspaceSession',
      JSON.stringify({
        tabGroups: {
          [wsId]: [
            {
              id: `headless-terminals:${wsId}`,
              activeTabId: `structured-agent-session-${oldOpenCodeOrcaId}`
            }
          ]
        },
        activeGroupIdByWorktree: { [wsId]: `headless-terminals:${wsId}` }
      })
    )
    // Live partitioned parts point to fresh Antigravity session + new worktree alias!
    const insPart = psDb.prepare(
      'INSERT INTO profile_state_document_parts (domain, part_key, ordinal, payload) VALUES (?, ?, 0, ?)'
    )
    insPart.run(
      'workspaceSession',
      JSON.stringify(['tabGroups', wsId]),
      JSON.stringify([
        {
          id: `headless-terminals:${wsId}`,
          activeTabId: `structured-agent-session-${freshAgyOrcaId}`
        }
      ])
    )
    insPart.run(
      'workspaceSession',
      JSON.stringify(['activeGroupIdByWorktree', wsId]),
      JSON.stringify(`headless-terminals:${wsId}`)
    )
    insPart.run(
      'worktreeIdentityAliases',
      JSON.stringify([`local|${repoWsCanonical}`]),
      JSON.stringify([repoWsAlias])
    )
    psDb.close()

    // 3. Create brand-new text-only Antigravity transcript (listing chat-scratch BEFORE real bot cwd)
    const agyLogsDir = path.join(
      orcaRoot,
      'agy-sessions',
      'd68497dcaf21d3c8f5a9dd50d40501d8',
      'brain',
      freshAgyNativeId,
      '.system_generated',
      'logs'
    )
    fs.mkdirSync(agyLogsDir, { recursive: true })
    const agyTranscript = path.join(agyLogsDir, 'transcript_full.jsonl')
    fs.writeFileSync(
      agyTranscript,
      [
        JSON.stringify({
          step_index: 0,
          type: 'USER_INPUT',
          created_at: new Date(oneMinAgo - 15_000).toISOString(),
          content:
            'Active Workspaces:\n- C:/Users/Test/AppData/Roaming/orca/chat-scratch/d68497dc\n- C:/Users/Test/.orca/bots/on-call-handoff\nCommand Working Directory: C:/Users/Test/.orca/bots/on-call-handoff\n<USER_REQUEST>\n你好\n</USER_REQUEST>'
        }),
        JSON.stringify({
          step_index: 1,
          type: 'PLANNER_RESPONSE',
          model: 'gemini-4-neon-medium',
          input_tokens: 32456,
          output_tokens: 944,
          cache_read_tokens: 0,
          created_at: new Date(oneMinAgo).toISOString()
        })
      ].join('\n'),
      'utf8'
    )

    // 4. Create older 2-day-old OpenCode DB session in the same bot folder
    const ocDbPath = path.join(home, 'opencode.db')
    const ocDb = new DatabaseSync(ocDbPath)
    ocDb.exec(`
      CREATE TABLE session (
        id TEXT PRIMARY KEY,
        directory TEXT,
        title TEXT,
        model TEXT,
        time_updated INTEGER,
        time_busy INTEGER,
        time_idle INTEGER
      );
      CREATE TABLE message (
        id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL,
        type TEXT,
        time_created INTEGER,
        time_updated INTEGER,
        data TEXT
      );
    `)
    ocDb
      .prepare(
        'INSERT INTO session (id, directory, title, model, time_updated, time_busy, time_idle) VALUES (?, ?, ?, ?, ?, NULL, ?)'
      )
      .run(
        oldOpenCodeNativeId,
        'C:/Users/Test/.orca/bots/on-call-handoff',
        'On-call handoff setup',
        'glm-5.3',
        twoDaysAgo,
        twoDaysAgo
      )
    ocDb
      .prepare('INSERT INTO message (id, session_id, type, time_created, time_updated, data) VALUES (?, ?, ?, ?, ?, ?)')
      .run('m1', oldOpenCodeNativeId, 'user', twoDaysAgo - 5000, twoDaysAgo - 5000, JSON.stringify({ role: 'user' }))
    ocDb
      .prepare('INSERT INTO message (id, session_id, type, time_created, time_updated, data) VALUES (?, ?, ?, ?, ?, ?)')
      .run(
        'm2',
        oldOpenCodeNativeId,
        'assistant',
        twoDaysAgo - 4000,
        twoDaysAgo,
        JSON.stringify({
          role: 'assistant',
          modelID: 'glm-5.3',
          tokens: { input: 69900, output: 1200, cache: { read: 97300, write: 0 } },
          time: { created: twoDaysAgo - 4000, completed: twoDaysAgo }
        })
      )
    ocDb.close()

    const idx = loadOrcaDomainIndex(home)
    const match = resolveWorkspaceDomainMatch(wsId, idx)
    assert.equal(match.hasWorkspaceRecord, true)
    assert.equal(match.nativeIds[0], freshAgyNativeId)
    assert.equal(match.orcaSessionIds[0], freshAgyOrcaId)

    // Partitioned worktreeIdentityAliases must also resolve wt2:local:... alias
    const quahogMatch = resolveWorkspaceDomainMatch(repoWsAlias, idx)
    assert.equal(quahogMatch.hasWorkspaceRecord, true)
    assert.equal(quahogMatch.nativeIds[0], quahogNativeId)

    const agySessions = scanAntigravitySessions(home, 24, match.nativeIds)
    const ocSessions = scanOpenCodeSessions(home, ocDbPath, 24)
    assert.equal(agySessions.length, 1)
    assert.equal(agySessions[0].cwd, 'C:/Users/Test/.orca/bots/on-call-handoff')
    assert.equal(ocSessions.length, 1)

    const all = [...agySessions, ...ocSessions].sort((a, b) => b.updatedAt - a.updatedAt)
    const picked = pickActiveSession(all, {
      pinnedKey: null,
      focusedPath: 'C:/Users/Test/.orca/bots/on-call-handoff',
      workspaceSessionPrefixes: new Set(),
      exactWorkspaceNativeIds: match.nativeIds,
      otherWorkspaceNativeIds: match.otherWorkspaceNativeIds,
      strictWorkspaceIsolation: true
    })
    assert.equal(picked.session?.source, 'antigravity')
    assert.equal(picked.session?.sessionId, freshAgyNativeId)
    assert.equal(picked.session?.model, 'gemini-4-neon-medium')
  })
})

test('closed stale legacy activeTabId yields to open tab and bots domain fallback works', () => {
  const { DatabaseSync } = req('node:sqlite') as { DatabaseSync: new (p: string, o?: object) => any }
  withTempDir((home) => {
    const orcaRoot = orcaAppDataRoots(home)[0]
    const profileDir = path.join(orcaRoot, 'profiles', 'local-default')
    fs.mkdirSync(profileDir, { recursive: true })

    const ws1 = 'folder:11111111-2222-3333-4444-555555555555'
    const ws2 = 'folder:aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee'
    const closedOldOrca = '10000000-0000-0000-0000-000000000001'
    const openNewOrca = '20000000-0000-0000-0000-000000000002'
    const botChatOrca = '30000000-0000-0000-0000-000000000003'
    const botOtherOrca = '40000000-0000-0000-0000-000000000004'

    const domDb = new DatabaseSync(path.join(orcaRoot, 'agent-session-domain.db'))
    domDb.exec(`
      CREATE TABLE agent_session_records (session_id TEXT PRIMARY KEY, adopted_native_id TEXT, record_json TEXT NOT NULL);
      CREATE TABLE journal_chat_state (session_id TEXT PRIMARY KEY, workspace_id TEXT, last_activity_at INTEGER);
      CREATE TABLE agent_session_tabs (tab_id TEXT PRIMARY KEY, session_id TEXT NOT NULL, position INTEGER NOT NULL);
    `)
    const insR = domDb.prepare('INSERT INTO agent_session_records VALUES (?, ?, ?)')
    const insJ = domDb.prepare('INSERT INTO journal_chat_state VALUES (?, ?, ?)')
    insR.run(closedOldOrca, 'native-closed-old', JSON.stringify({ provider: 'opencode', updatedAt: 1000, location: { workspaceId: ws1 } }))
    insJ.run(closedOldOrca, ws1, 1000)
    insR.run(openNewOrca, 'native-open-new', JSON.stringify({ provider: 'antigravity', updatedAt: 2000, location: { workspaceId: ws1 } }))
    insJ.run(openNewOrca, ws1, 2000)
    insR.run(botChatOrca, 'native-bot-chat', JSON.stringify({ provider: 'antigravity', updatedAt: 1500, location: { workspaceId: ws2 } }))
    insJ.run(botChatOrca, ws2, 1500)
    insR.run(botOtherOrca, 'native-bot-other', JSON.stringify({ provider: 'opencode', updatedAt: 1800, location: { workspaceId: ws2 } }))
    insJ.run(botOtherOrca, ws2, 1800)
    domDb.prepare('INSERT INTO agent_session_tabs VALUES (?, ?, 1)').run(`structured-agent-session-${openNewOrca}`, openNewOrca)
    domDb.close()

    // Legacy profile_state_documents only (no parts table): stale closed tab in ws1 + bots fallback in ws2
    const psDb = new DatabaseSync(path.join(profileDir, 'profile-state.db'))
    psDb.exec('CREATE TABLE profile_state_documents (domain TEXT PRIMARY KEY, payload TEXT NOT NULL);')
    psDb.prepare('INSERT INTO profile_state_documents VALUES (?, ?)').run(
      'workspaceSession',
      JSON.stringify({
        tabGroups: {
          [ws1]: [{ id: 'g1', activeTabId: `structured-agent-session-${closedOldOrca}` }]
        }
      })
    )
    psDb.prepare('INSERT INTO profile_state_documents VALUES (?, ?)').run(
      'bots',
      JSON.stringify([
        {
          id: 'bot-1',
          folderWorkspaceId: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee',
          chatSessionId: botChatOrca
        }
      ])
    )
    psDb.close()

    const idx = loadOrcaDomainIndex(home)
    const m1 = resolveWorkspaceDomainMatch(ws1, idx)
    assert.equal(m1.nativeIds[0], 'native-open-new')

    const m2 = resolveWorkspaceDomainMatch(`id:${ws2}`, idx)
    assert.equal(m2.nativeIds[0], 'native-bot-chat')
  })
})

test('SQLite WAL writes invalidate OpenCode and Antigravity adapter caches without main .db mtime change', () => {
  const { DatabaseSync } = req('node:sqlite') as { DatabaseSync: new (p: string, o?: object) => any }
  withTempDir((dir) => {
    const nowMs = Date.now()
    const ocDbPath = path.join(dir, 'opencode.db')
    const writer = new DatabaseSync(ocDbPath)
    writer.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA wal_autocheckpoint = 0;
      CREATE TABLE session (
        id TEXT PRIMARY KEY,
        directory TEXT,
        title TEXT,
        model TEXT,
        time_updated INTEGER,
        time_busy INTEGER,
        time_idle INTEGER
      );
      CREATE TABLE message (
        id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL,
        type TEXT,
        time_created INTEGER,
        time_updated INTEGER,
        data TEXT
      );
    `)
    writer
      .prepare('INSERT INTO session VALUES (?, ?, ?, ?, ?, NULL, ?)')
      .run('ses_wal_1', dir, 'First turn', 'glm-5.3', nowMs - 20_000, nowMs - 20_000)
    writer
      .prepare('INSERT INTO message VALUES (?, ?, ?, ?, ?, ?)')
      .run('u1', 'ses_wal_1', 'user', nowMs - 22_000, nowMs - 22_000, JSON.stringify({ role: 'user' }))
    writer
      .prepare('INSERT INTO message VALUES (?, ?, ?, ?, ?, ?)')
      .run(
        'a1',
        'ses_wal_1',
        'assistant',
        nowMs - 21_000,
        nowMs - 20_000,
        JSON.stringify({
          role: 'assistant',
          modelID: 'glm-5.3',
          tokens: { input: 1000, output: 200, cache: { read: 0, write: 0 } },
          time: { created: nowMs - 21_000, completed: nowMs - 20_000 }
        })
      )
    writer.exec('PRAGMA wal_checkpoint(TRUNCATE);')

    const firstScan = scanOpenCodeSessions(dir, ocDbPath, 8)
    assert.equal(firstScan.length, 1)
    assert.equal(firstScan[0].totals.totalTokens, 1200)

    const mainBefore = fs.statSync(ocDbPath)
    // Write a new message strictly into -wal (autocheckpoint is disabled)
    writer
      .prepare('UPDATE session SET time_updated = ? WHERE id = ?')
      .run(nowMs - 10_000, 'ses_wal_1')
    writer
      .prepare('INSERT INTO message VALUES (?, ?, ?, ?, ?, ?)')
      .run('u2', 'ses_wal_1', 'user', nowMs - 12_000, nowMs - 12_000, JSON.stringify({ role: 'user' }))
    writer
      .prepare('INSERT INTO message VALUES (?, ?, ?, ?, ?, ?)')
      .run(
        'a2',
        'ses_wal_1',
        'assistant',
        nowMs - 11_000,
        nowMs - 10_000,
        JSON.stringify({
          role: 'assistant',
          modelID: 'glm-5.3',
          tokens: { input: 500, output: 300, cache: { read: 1000, write: 0 } },
          time: { created: nowMs - 11_000, completed: nowMs - 10_000 }
        })
      )
    const walStat = fs.statSync(`${ocDbPath}-wal`)
    assert.ok(walStat.size > 0, 'WAL file must hold uncheckpointed write')
    const mainAfter = fs.statSync(ocDbPath)
    assert.equal(mainAfter.size, mainBefore.size)

    const secondScan = scanOpenCodeSessions(dir, ocDbPath, 8)
    assert.equal(secondScan.length, 1)
    assert.equal(secondScan[0].totals.totalTokens, 3000)
    writer.close()

    // Antigravity DB WAL invalidation: updating trajectory_metadata_blob in -wal must refresh cwd
    const convId = '99999999-aaaa-bbbb-cccc-dddddddddddd'
    const agyBase = path.join(dir, 'agy-root')
    const convDir = path.join(agyBase, 'conversations')
    const logsDir = path.join(agyBase, 'brain', convId, '.system_generated', 'logs')
    fs.mkdirSync(convDir, { recursive: true })
    fs.mkdirSync(logsDir, { recursive: true })
    const transcriptPath = path.join(logsDir, 'transcript_full.jsonl')
    fs.writeFileSync(
      transcriptPath,
      [
        JSON.stringify({ step_index: 0, type: 'USER_INPUT', created_at: new Date(nowMs - 10_000).toISOString() }),
        JSON.stringify({
          step_index: 1,
          type: 'PLANNER_RESPONSE',
          model: 'gemini-4-neon-medium',
          input_tokens: 4000,
          output_tokens: 200,
          cache_read_tokens: 0,
          created_at: new Date(nowMs - 9_000).toISOString()
        })
      ].join('\n'),
      'utf8'
    )
    const agyDbPath = path.join(convDir, `${convId}.db`)
    const agyWriter = new DatabaseSync(agyDbPath)
    agyWriter.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA wal_autocheckpoint = 0;
      CREATE TABLE trajectory_metadata_blob (id TEXT PRIMARY KEY, data BLOB);
      CREATE TABLE steps (idx INTEGER PRIMARY KEY, metadata BLOB);
    `)
    agyWriter
      .prepare('INSERT INTO trajectory_metadata_blob VALUES (?, ?)')
      .run('main', Buffer.from('file:///C:/Users/Test/AppData/Roaming/orca/chat-scratch/abc', 'utf8'))
    agyWriter.exec('PRAGMA wal_checkpoint(TRUNCATE);')

    const agy1 = parseAntigravityFile(transcriptPath, nowMs - 9_000)
    assert.equal(agy1?.cwd, 'C:/Users/Test/AppData/Roaming/orca/chat-scratch/abc')

    // Now update metadata in WAL ONLY to include real workspace path after chat-scratch
    agyWriter
      .prepare('UPDATE trajectory_metadata_blob SET data = ? WHERE id = ?')
      .run(
        Buffer.from(
          'file:///C:/Users/Test/AppData/Roaming/orca/chat-scratch/abc\0file:///C:/Users/Test/.orca/bots/on-call-handoff',
          'utf8'
        ),
        'main'
      )
    const agy2 = parseAntigravityFile(transcriptPath, nowMs - 9_000)
    assert.equal(agy2?.cwd, 'C:/Users/Test/.orca/bots/on-call-handoff')
    agyWriter.close()
  })
})

test('empty new chat tab and empty focused workspace stay on empty-chat without leaking sibling or global-fallback', () => {
  const { DatabaseSync } = req('node:sqlite') as { DatabaseSync: new (p: string, o?: object) => any }
  const fangtoothRunning = makeFakeSession({
    key: 'antigravity:fangtooth-live-1',
    source: 'antigravity',
    sessionId: 'fangtooth-live-11111111',
    title: '你好',
    cwd: 'C:/Users/Test/orca/workspaces/demo/fangtooth',
    running: true,
    updatedAt: 9000
  })
  const ospreySibling = makeFakeSession({
    key: 'opencode:ses_osprey_sibling',
    source: 'opencode',
    sessionId: 'ses_osprey_sibling',
    title: '问候',
    cwd: 'C:/Users/Test/orca/workspaces/demo/osprey',
    running: false,
    updatedAt: 8500
  })
  const ospreyTerminalCli = makeFakeSession({
    key: 'claude:cli-osprey-1',
    source: 'claude',
    sessionId: 'cli-osprey-11111111',
    title: 'Terminal CLI run',
    cwd: 'C:/Users/Test/orca/workspaces/demo/osprey',
    running: false,
    updatedAt: 8600
  })
  const all = [fangtoothRunning, ospreyTerminalCli, ospreySibling]

  // 1. Focused workspace with an EMPTY new chat tab (sibling tab exists in same workspace + running session in fangtooth)
  const rEmptyActiveTab = pickActiveSession(all, {
    pinnedKey: null,
    focusedPath: 'C:/Users/Test/orca/workspaces/demo/osprey',
    hasFocusedWorkspace: true,
    workspaceSessionPrefixes: new Set(['ses_osprey_sibling']),
    activeTabOrcaSessionId: '43b995f6-48ee-417c-ba79-a46c96e1507d',
    activeTabNativeIds: [],
    exactWorkspaceNativeIds: ['ses_osprey_sibling'],
    otherWorkspaceNativeIds: new Set(['fangtooth-live-11111111']),
    strictWorkspaceIsolation: true
  })
  assert.equal(rEmptyActiveTab.session, null)
  assert.equal(rEmptyActiveTab.followMode, 'empty-chat')
  assert.equal(
    formatStatusBarText(rEmptyActiveTab.session, 'session', false, 'zh'),
    '0 tokens • 0% 缓存 │ 0 回合 │ TTFT -- │ -- tok/s'
  )
  assert.equal(
    formatStatusBarText(rEmptyActiveTab.session, 'session', false, 'en'),
    '0 tokens • 0% cache │ 0 turns │ TTFT -- │ -- tok/s'
  )

  // 2. Manual pin STILL works even while sitting on an empty new chat tab
  const rPinned = pickActiveSession(all, {
    pinnedKey: fangtoothRunning.key,
    focusedPath: 'C:/Users/Test/orca/workspaces/demo/osprey',
    hasFocusedWorkspace: true,
    workspaceSessionPrefixes: new Set(),
    activeTabOrcaSessionId: '43b995f6-48ee-417c-ba79-a46c96e1507d',
    activeTabNativeIds: []
  })
  assert.equal(rPinned.session?.key, fangtoothRunning.key)
  assert.equal(rPinned.followMode, 'pinned')

  // 3. Focused brand-new workspace with 0 sessions -> empty-chat (NEVER fangtooth global-fallback)
  const rBrandNewWs = pickActiveSession(all, {
    pinnedKey: null,
    focusedPath: 'C:/Users/Test/orca/workspaces/demo/brand-new-wt',
    hasFocusedWorkspace: true,
    workspaceSessionPrefixes: new Set()
  })
  assert.equal(rBrandNewWs.session, null)
  assert.equal(rBrandNewWs.followMode, 'empty-chat')

  // 4. Populated active chat tab selects that exact tab's session
  const rPopulatedTab = pickActiveSession(all, {
    pinnedKey: null,
    focusedPath: 'C:/Users/Test/orca/workspaces/demo/osprey',
    hasFocusedWorkspace: true,
    workspaceSessionPrefixes: new Set(),
    activeTabOrcaSessionId: 'orca-tab-sibling',
    activeTabNativeIds: ['ses_osprey_sibling'],
    exactWorkspaceNativeIds: ['ses_osprey_sibling']
  })
  assert.equal(rPopulatedTab.session?.key, ospreySibling.key)
  assert.equal(rPopulatedTab.followMode, 'focused-session')

  // 5. No active chat tab (e.g. terminal tab running CLI in osprey) still picks osprey's latest CLI session
  const rTerminalTab = pickActiveSession(all, {
    pinnedKey: null,
    focusedPath: 'C:/Users/Test/orca/workspaces/demo/osprey',
    hasFocusedWorkspace: true,
    workspaceSessionPrefixes: new Set(),
    activeTabOrcaSessionId: null,
    activeTabNativeIds: []
  })
  assert.equal(rTerminalTab.session?.key, ospreyTerminalCli.key)
  assert.equal(rTerminalTab.followMode, 'workspace-recent')

  // 6. No focused workspace (dashboard / settings) falls back to global-fallback
  const rNoWorkspace = pickActiveSession(all, {
    pinnedKey: null,
    hasFocusedWorkspace: false,
    workspaceSessionPrefixes: new Set()
  })
  assert.equal(rNoWorkspace.session?.key, fangtoothRunning.key)
  assert.equal(rNoWorkspace.followMode, 'global-fallback')

  // 7. End-to-end Orca DB check: osprey with sibling OpenCode tab + active empty OpenCode 2 Chat tab + terminal tab check
  withTempDir((home) => {
    const orcaRoot = orcaAppDataRoots(home)[0]
    const profileDir = path.join(orcaRoot, 'profiles', 'local-default')
    fs.mkdirSync(profileDir, { recursive: true })

    const ospreyWs = 'repo-1::C:/Users/Test/orca/workspaces/demo/osprey'
    const ospreyAlias = 'wt2:local:cf091592-ad7d-459f-a641-b8cf3d02072c'
    const termWs = 'repo-1::C:/Users/Test/orca/workspaces/demo/term-ws'
    const siblingOrcaId = '11111111-1111-1111-1111-111111111111'
    const emptyChatOrcaId = '43b995f6-48ee-417c-ba79-a46c96e1507d'

    const domDb = new DatabaseSync(path.join(orcaRoot, 'agent-session-domain.db'))
    domDb.exec(`
      CREATE TABLE agent_session_records (session_id TEXT PRIMARY KEY, adopted_native_id TEXT, record_json TEXT NOT NULL);
      CREATE TABLE journal_chat_state (session_id TEXT PRIMARY KEY, workspace_id TEXT, last_activity_at INTEGER);
      CREATE TABLE agent_session_tabs (tab_id TEXT PRIMARY KEY, session_id TEXT NOT NULL, position INTEGER NOT NULL);
    `)
    domDb
      .prepare('INSERT INTO agent_session_records VALUES (?, ?, ?)')
      .run(
        siblingOrcaId,
        'ses_osprey_sibling',
        JSON.stringify({ provider: 'opencode', updatedAt: 8500, location: { workspaceId: ospreyWs } })
      )
    domDb.prepare('INSERT INTO journal_chat_state VALUES (?, ?, ?)').run(siblingOrcaId, ospreyWs, 8500)
    domDb
      .prepare('INSERT INTO agent_session_records VALUES (?, ?, ?)')
      .run(
        emptyChatOrcaId,
        null,
        JSON.stringify({ provider: 'opencode2', updatedAt: 9000, location: { workspaceId: ospreyWs }, providerHandleChain: [] })
      )
    domDb.prepare('INSERT INTO journal_chat_state VALUES (?, ?, ?)').run(emptyChatOrcaId, ospreyWs, 0)
    domDb.prepare('INSERT INTO agent_session_tabs VALUES (?, ?, 1)').run(`structured-agent-session-${siblingOrcaId}`, siblingOrcaId)
    domDb.prepare('INSERT INTO agent_session_tabs VALUES (?, ?, 2)').run(`structured-agent-session-${emptyChatOrcaId}`, emptyChatOrcaId)
    domDb.close()

    const psDb = new DatabaseSync(path.join(profileDir, 'profile-state.db'))
    psDb.exec(`
      CREATE TABLE profile_state_document_parts (
        domain TEXT NOT NULL,
        part_key TEXT NOT NULL,
        ordinal INTEGER NOT NULL DEFAULT 0,
        payload TEXT NOT NULL,
        PRIMARY KEY (domain, part_key)
      );
    `)
    const insPart = psDb.prepare(
      'INSERT INTO profile_state_document_parts (domain, part_key, ordinal, payload) VALUES (?, ?, 0, ?)'
    )
    insPart.run('worktreeIdentityAliases', JSON.stringify([`local|${ospreyWs}`]), JSON.stringify([ospreyAlias]))
    insPart.run(
      'workspaceSession',
      JSON.stringify(['tabGroups', ospreyWs]),
      JSON.stringify([{ id: 'g1', activeTabId: `structured-agent-session-${emptyChatOrcaId}` }])
    )
    insPart.run('workspaceSession', JSON.stringify(['activeGroupIdByWorktree', ospreyWs]), JSON.stringify('g1'))
    // Workspace whose active tab is a terminal tab (NOT a structured agent chat tab)
    insPart.run(
      'workspaceSession',
      JSON.stringify(['tabGroups', termWs]),
      JSON.stringify([{ id: 'g2', activeTabId: 'terminal-pane-999' }])
    )
    insPart.run('workspaceSession', JSON.stringify(['activeTabTypeByWorktree', termWs]), JSON.stringify('terminal'))
    psDb.close()

    const idx = loadOrcaDomainIndex(home)
    const mOsprey = resolveWorkspaceDomainMatch(ospreyAlias, idx)
    assert.equal(mOsprey.activeTabOrcaSessionId, emptyChatOrcaId)
    assert.deepEqual(mOsprey.activeTabNativeIds, [])
    // Sibling tab's nativeId is still tracked for workspace ownership, but activeTabNativeIds is empty!
    assert.ok(mOsprey.nativeIds.includes('ses_osprey_sibling'))

    const pickedOsprey = pickActiveSession(all, {
      pinnedKey: null,
      focusedPath: 'C:/Users/Test/orca/workspaces/demo/osprey',
      hasFocusedWorkspace: true,
      workspaceSessionPrefixes: new Set(),
      activeTabOrcaSessionId: mOsprey.activeTabOrcaSessionId,
      activeTabNativeIds: mOsprey.activeTabNativeIds,
      exactWorkspaceNativeIds: mOsprey.nativeIds,
      otherWorkspaceNativeIds: mOsprey.otherWorkspaceNativeIds,
      strictWorkspaceIsolation: true
    })
    assert.equal(pickedOsprey.session, null)
    assert.equal(pickedOsprey.followMode, 'empty-chat')

    // Terminal tab workspace does NOT set activeTabOrcaSessionId so terminal CLI sessions still match
    const mTerm = resolveWorkspaceDomainMatch(termWs, idx)
    assert.equal(mTerm.activeTabOrcaSessionId, null)
  })
})
