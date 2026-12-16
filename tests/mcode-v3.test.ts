import assert from 'node:assert/strict'
import fs from 'node:fs'
import { createRequire } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { clearMcodeCache, scanMcodeSessions } from '../src/adapters/mcode.ts'
import { pickActiveSession } from '../src/selection.ts'

const req = createRequire(import.meta.url)

function withTempDir(fn: (dir: string) => void): void {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'orca-turn-metrics-lean-v3-'))
  try {
    fn(dir)
  } finally {
    clearMcodeCache()
    fs.rmSync(dir, { recursive: true, force: true })
  }
}

/** Real on-disk shape (atuinsh/atuin#4902): manifest has no workspace. */
function writeMcodeSession(home: string, id: string, lines: unknown[]): string {
  const dirName = `02-57-27-477-session_${Buffer.from(id).toString('base64url')}`
  const dir = path.join(home, '.minimax', 'v2', 'sessions', '2026', '12', '16', dirName)
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(
    path.join(dir, 'manifest.json'),
    JSON.stringify({
      schemaVersion: 1,
      sessionId: id,
      createdAtMs: 1796321180876,
      updatedAtMs: 1796321180876,
      source: 'local-runtime',
      layout: 'v2-final-dated-session',
      paths: { sessionDir: dir }
    })
  )
  const file = path.join(dir, 'messages.jsonl')
  fs.writeFileSync(file, lines.map((l) => JSON.stringify(l)).join('\n'))
  return file
}

test('mcode: multi-call turn stays one turn, durMs does not overlap', () => {
  withTempDir((home) => {
    const t0 = Date.now() - 60_000
    writeMcodeSession(home, 'mvs_turn1', [
      { message_id: 'u1', message: { role: 'user', content: '修 bug', timestamp: t0 } },
      {
        message_id: 'a1',
        message: {
          role: 'assistant', model: 'MiniMax-M3.1-Flash', timestamp: t0 + 10_000,
          usage: { input: 500, output: 100, cacheRead: 4500, cacheWrite: 0, totalTokens: 5100 }
        }
      },
      { message_id: 't1', message: { role: 'toolResult', toolCallId: 'c1', timestamp: t0 + 40_000 } },
      {
        message_id: 'a2',
        message: {
          role: 'assistant', model: 'MiniMax-M3.1-Flash', timestamp: t0 + 50_000,
          usage: { input: 200, output: 100, cacheRead: 4800, cacheWrite: 0, totalTokens: 5100 }
        }
      }
    ])
    const sessions = scanMcodeSessions(home, 24)
    assert.equal(sessions.length, 1)
    const s = sessions[0]
    assert.equal(s.turnCount, 1)
    assert.equal(s.turns.length, 1)
    assert.equal(s.latestTurn?.input, 700)
    assert.equal(s.latestTurn?.cached, 9300)
    // gen time = 10s (user->a1) + 10s (toolResult->a2), tool exec excluded;
    // v2 summed 10s + 50s and reported ~3.3 tok/s instead of 10.
    assert.equal(s.latestTurn?.tps, 10)
    assert.equal(s.latestTurn?.ttftMs, null)
  })
})

test('mcode: additive usage口径 (input excludes cacheRead), aliases not summed, dup message_id dropped', () => {
  withTempDir((home) => {
    const now = Date.now()
    const assistant = {
      message_id: 'a1',
      message: {
        role: 'assistant', model: 'MiniMax-M3.1-Flash', timestamp: now,
        // Verified public sample: 20540 + 3 + 3200 + 0 = totalTokens 23743.
        usage: {
          input: 20540, inputTokens: 20540, output: 3, outputTokens: 3,
          cacheRead: 3200, cacheWrite: 0, totalTokens: 23743
        }
      }
    }
    writeMcodeSession(home, 'mvs_additive', [
      { message_id: 'u1', message: { role: 'user', content: 'hi', timestamp: now - 1000 } },
      assistant,
      assistant
    ])
    const s = scanMcodeSessions(home, 24)[0]
    assert.equal(s.totals.input, 20540)
    assert.equal(s.totals.cached, 3200)
    assert.equal(s.totals.output, 3)
    assert.equal(s.totals.totalTokens, 23743)
    assert.equal(s.totals.cachePct, 13)
  })
})

test('mcode: unchanged transcript is served from parse cache, changed file re-parsed', () => {
  withTempDir((home) => {
    const now = Date.now()
    const mk = (input: number) => [
      { message_id: 'u1', message: { role: 'user', content: 'hi', timestamp: now - 1000 } },
      {
        message_id: 'a1',
        message: {
          role: 'assistant', model: 'MiniMax-M3.1-Flash', timestamp: now,
          usage: { input, output: 10, cacheRead: 0, cacheWrite: 0 }
        }
      }
    ]
    const file = writeMcodeSession(home, 'mvs_cache1', mk(1000))
    const st = fs.statSync(file)
    assert.equal(scanMcodeSessions(home, 24)[0].totals.input, 1000)
    // Same size + same mtime, different content: cache must win (no re-read).
    writeMcodeSession(home, 'mvs_cache1', mk(2000))
    fs.utimesSync(file, st.atime, st.mtime)
    assert.equal(scanMcodeSessions(home, 24)[0].totals.input, 1000)
    // Bumped mtime: re-parse.
    const later = new Date(st.mtimeMs + 5000)
    fs.utimesSync(file, later, later)
    assert.equal(scanMcodeSessions(home, 24)[0].totals.input, 2000)
  })
})

test('mcode: cwd resolved from runtime-state.sqlite registry (both schema variants)', () => {
  withTempDir((home) => {
    const now = Date.now()
    writeMcodeSession(home, 'mvs_ws1', [
      { message_id: 'u1', message: { role: 'user', content: 'hi', timestamp: now - 1000 } },
      {
        message_id: 'a1',
        message: {
          role: 'assistant', model: 'MiniMax-M3.1-Flash', timestamp: now,
          usage: { input: 100, output: 10, cacheRead: 900, cacheWrite: 0 }
        }
      }
    ])
    const dbDir = path.join(home, '.minimax', 'v2', 'sqlite')
    fs.mkdirSync(dbDir, { recursive: true })
    const { DatabaseSync } = req('node:sqlite') as { DatabaseSync: new (p: string) => any }
    const db = new DatabaseSync(path.join(dbDir, 'runtime-state.sqlite'))
    db.exec(
      'CREATE TABLE local_runtime_sessions (session_id TEXT PRIMARY KEY, workspace_dir TEXT, record_json TEXT)'
    )
    db.prepare('INSERT INTO local_runtime_sessions VALUES (?,?,?)').run(
      'mvs_ws1',
      '/repo/project',
      JSON.stringify({ workspaceDir: '/elsewhere' })
    )
    db.close()
    const s = scanMcodeSessions(home, 24)[0]
    assert.equal(s.cwd, '/repo/project')
  })
})

test('focused CodeBuddy/Claude never borrows another agent session', () => {
  withTempDir((home) => {
    const now = Date.now()
    writeMcodeSession(home, 'mvs_other', [
      { message_id: 'u1', message: { role: 'user', content: 'hi', timestamp: now - 1000 } },
      {
        message_id: 'a1',
        message: {
          role: 'assistant', model: 'MiniMax-M3.1-Flash', timestamp: now,
          usage: { input: 100, output: 10, cacheRead: 900, cacheWrite: 0 }
        }
      }
    ])
    const sessions = scanMcodeSessions(home, 24)
    for (const agent of ['codebuddy', 'claude', 'cursor']) {
      const res = pickActiveSession(sessions, {
        pinnedKey: null,
        focusedPath: '/repo/project',
        hasFocusedWorkspace: true,
        workspaceSessionPrefixes: new Set(),
        focusedHint: { surface: 'terminal', terminalId: 't1', agent }
      })
      assert.equal(res.session, null, agent)
      assert.equal(res.followMode, 'unsupported-agent', agent)
      assert.equal(res.focusedAgent?.hasLocalMetrics, false, agent)
    }
  })
})
