// v11: panel selection lag / stickiness fixes.
//  - pin yields when focused hint names another session
//  - focus A->B switch follows B (incl. old/expired B)
//  - extra-root cache invalidation forces rescan
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { collectAllSessions, invalidateExtraRootCache } from '../src/adapters/index.ts'
import type { PluginConfig, SessionMetrics } from '../src/protocol.ts'
import { pickActiveSession } from '../src/selection.ts'

function fakeSession(o: Partial<SessionMetrics>): SessionMetrics {
  return {
    key: 'pi:a@root', source: 'pi', sessionId: 'a', title: 'A',
    cwd: '/home/shawn/proj', updatedAt: 9000, running: false, turnCount: 1,
    totals: { input: 1, cached: 9, cacheWrite: 0, output: 1, reasoning: 0, totalTokens: 11, cachePct: 90 },
    latestTurn: null,
    latestContext: { input: 1, cached: 9, cacheWrite: 0, output: 0, reasoning: 0, totalTokens: 1000, cachePct: 90 },
    avgTps: null, avgTtftMs: null, turns: [], originRoot: '/wsl/home/shawn', ...o
  } as SessionMetrics
}
const baseOpts = {
  pinnedKey: null, workspaceSessionPrefixes: new Set<string>(),
  hasFocusedWorkspace: true, focusedPath: 'C:\\Users\\shawn'
}
const A = fakeSession({})
const B = fakeSession({ key: 'pi:b@root', sessionId: 'b', title: 'B', updatedAt: 1000 })

test('pin yields when focused hint names another session', () => {
  const r = pickActiveSession([A, B], {
    ...baseOpts, pinnedKey: A.key,
    focusedHint: { surface: 'chat', providerSessionId: 'b', agent: 'pi' }
  } as any)
  assert.equal(r.session?.key, B.key)
})

test('pin holds when no focused hint', () => {
  const r = pickActiveSession([A, B], { ...baseOpts, pinnedKey: A.key } as any)
  assert.equal(r.session?.key, A.key)
  assert.equal(r.followMode, 'pinned')
})

test('focus switch A->B shows B even if B is old/expired', () => {
  const r = pickActiveSession([A, B], {
    ...baseOpts,
    focusedHint: { surface: 'chat', providerSessionId: 'b', agent: 'pi' }
  } as any)
  assert.equal(r.session?.key, B.key)
})

test('extra-root cache invalidation forces rescan', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tm-v11-'))
  const sessDir = path.join(root, '.pi', 'agent', 'sessions', '--home-shawn-proj--')
  fs.mkdirSync(sessDir, { recursive: true })
  const file = path.join(sessDir, '2026-12-16T00-00-00-000Z_aaa.jsonl')
  const line = (id: string) => [
    JSON.stringify({ type: 'session', version: 3, id, timestamp: new Date().toISOString(), cwd: '/home/shawn/proj' }),
    JSON.stringify({ type: 'message', id: 'm1', timestamp: new Date().toISOString(), message: { role: 'assistant', model: 'group/executor', usage: { input: 100, output: 10, cacheRead: 900, cacheWrite: 0, totalTokens: 1010 }, timestamp: new Date().toISOString() } })
  ].join('\n')
  fs.writeFileSync(file, line('aaa'))
  const config = {
    enabledSources: { pi: true, codex: true }, extraHomeRoots: root,
    piSessionsPath: '', hermesStatePath: '', opencodeDbPath: ''
  } as unknown as PluginConfig
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tm-v11-home-'))
  const first = collectAllSessions(config, home, 24, [])
  assert.ok(first.some((s) => s.sessionId.includes('aaa')), JSON.stringify(first.map((s) => s.sessionId)))
  // New conversation appears in extra root; cached scan would miss it.
  fs.writeFileSync(path.join(sessDir, '2026-12-16T01-00-00-000Z_bbb.jsonl'), line('bbb'))
  invalidateExtraRootCache()
  const second = collectAllSessions(config, home, 24, [])
  assert.ok(second.some((s) => s.sessionId.includes('bbb')), 'new session visible after invalidation: ' + JSON.stringify(second.map((s) => s.sessionId)))
})
