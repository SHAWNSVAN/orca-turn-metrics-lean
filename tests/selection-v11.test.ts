// v11: panel selection lag / stickiness fixes.
//  - pin yields when focused hint names another session
//  - focus A->B switch follows B (incl. old/expired B)
//  - extra-root cache invalidation forces rescan
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { collectAllSessions } from '../src/adapters/index.ts'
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

