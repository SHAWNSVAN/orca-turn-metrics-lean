import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { collectAllSessions, parseExtraHomeRoots } from '../src/adapters/index.ts'
import { pickActiveSession } from '../src/selection.ts'
import { AgentsListBackoff } from '../src/worker.ts'
import type { PluginConfig, SessionMetrics } from '../src/protocol.ts'

function fakeSession(overrides: Partial<SessionMetrics>): SessionMetrics {
  return {
    key: 'pi:x',
    source: 'pi',
    sessionId: 'x',
    title: 't',
    cwd: '/home/shawn/proj',
    updatedAt: 1000,
    running: false,
    turnCount: 1,
    totals: { input: 1, cached: 9, cacheWrite: 0, output: 1, reasoning: 0, totalTokens: 11, cachePct: 90 },
    latestTurn: null,
    latestContext: null,
    avgTps: null,
    avgTtftMs: null,
    turns: [],
    ...overrides
  } as SessionMetrics
}

test('v9: parseExtraHomeRoots keeps UNC paths intact (string, array, quoted)', () => {
  const unc = '\\\\wsl.localhost\\Ubuntu\\home\\shawn'
  assert.deepEqual(parseExtraHomeRoots(unc), [unc])
  assert.deepEqual(parseExtraHomeRoots([unc]), [unc])
  assert.deepEqual(parseExtraHomeRoots(`"${unc}", D:\\other`), [unc, 'D:\\other'])
  assert.deepEqual(parseExtraHomeRoots(''), [])
  assert.deepEqual(parseExtraHomeRoots(undefined), [])
})

test('v9: focused workspace with no match falls back to most recent extra-root session', () => {
  const wslOld = fakeSession({
    key: 'pi:old@root', sessionId: 'old', updatedAt: 2000,
    originRoot: '\\\\wsl.localhost\\Ubuntu\\home\\shawn'
  })
  const wslNew = fakeSession({
    key: 'pi:new@root', sessionId: 'new', updatedAt: 9000,
    originRoot: '\\\\wsl.localhost\\Ubuntu\\home\\shawn'
  })
  const localOther = fakeSession({
    key: 'pi:local', sessionId: 'local', cwd: 'D:/elsewhere/proj', updatedAt: 9500
  })
  const r = pickActiveSession([localOther, wslOld, wslNew], {
    pinnedKey: null,
    focusedPath: 'C:/Users/shawn',
    hasFocusedWorkspace: true,
    workspaceSessionPrefixes: new Set()
  })
  // Extra-root most recent wins; the newer LOCAL other-workspace session is not borrowed.
  assert.equal(r.session?.sessionId, 'new')
  assert.equal(r.followMode, 'extra-root-fallback')

  // No extra-root sessions: still honest empty, never local borrowing.
  const r2 = pickActiveSession([localOther], {
    pinnedKey: null,
    focusedPath: 'C:/Users/shawn',
    hasFocusedWorkspace: true,
    workspaceSessionPrefixes: new Set()
  })
  assert.equal(r2.session, null)
  assert.equal(r2.followMode, 'empty-chat')
})

test('v9: extra-root fixture session is collected and fallback-displayed', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tm-lean-v9-'))
  try {
    const localHome = path.join(dir, 'local')
    const wslHome = path.join(dir, 'wsl')
    fs.mkdirSync(localHome, { recursive: true })
    const sessDir = path.join(wslHome, '.pi', 'agent', 'sessions', 'proj')
    fs.mkdirSync(sessDir, { recursive: true })
    const now = new Date().toISOString()
    fs.writeFileSync(
      path.join(sessDir, '2026-12-16_sess-wsl-1.jsonl'),
      [
        JSON.stringify({ type: 'session', id: 'sess-wsl-1', cwd: '/home/shawn/proj', timestamp: now }),
        JSON.stringify({ type: 'message', timestamp: now, message: { role: 'user', content: 'hi', timestamp: now } }),
        JSON.stringify({
          type: 'message', timestamp: now,
          message: {
            role: 'assistant', model: 'group/executor', provider: 'magpie', timestamp: now,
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
    const sessions = collectAllSessions(cfg, localHome, 24)
    const wsl = sessions.find((s) => s.originRoot === wslHome)
    assert.ok(wsl, 'extra-root pi session collected')
    const r = pickActiveSession(sessions, {
      pinnedKey: null,
      focusedPath: 'C:/Users/shawn',
      hasFocusedWorkspace: true,
      workspaceSessionPrefixes: new Set()
    })
    assert.equal(r.session?.key, wsl.key)
    assert.equal(r.followMode, 'extra-root-fallback')
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('v9: agents.list failure backoff skips retries for 60s per workspace', () => {
  const b = new AgentsListBackoff()
  let calls = 0
  const attempt = (ws: string, now: number, fail: boolean) => {
    if (!b.shouldCall(ws, now)) return 'skipped'
    calls++
    if (fail) b.recordFailure(ws, now)
    else b.recordSuccess(ws)
    return 'called'
  }
  assert.equal(attempt('ws-wsl', 0, true), 'called')
  assert.equal(attempt('ws-wsl', 3000, true), 'skipped')
  assert.equal(attempt('ws-wsl', 30_000, true), 'skipped')
  assert.equal(calls, 1)
  // Another workspace is not backed off, and its success must not clear
  // ws-wsl's backoff (v10: alternating switches no longer retry+spam).
  assert.equal(attempt('ws-local', 31_000, false), 'called')
  assert.equal(attempt('ws-wsl', 32_000, true), 'skipped')
  // Backoff expires 60s after the failure.
  assert.equal(attempt('ws-wsl', 60_000, true), 'called')
  assert.equal(attempt('ws-wsl', 60_000 + 59_000, true), 'skipped')
  assert.equal(attempt('ws-wsl', 60_000 + 60_000, false), 'called')
})
