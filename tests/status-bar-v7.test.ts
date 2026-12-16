// v7: compact status bar restored (tokens • cache% │ tok/s only).
// (v13 removed the cache TTL alias rules that used to be tested here.)
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { formatStatusBarText, statusBarTone, type SessionMetrics } from '../src/protocol.ts'

function session(over: Partial<SessionMetrics>): SessionMetrics {
  return {
    key: 'k', source: 'pi', sessionId: 's', title: 't', updatedAt: 0, lastTurnAt: 0,
    running: false, turnCount: 1,
    totals: { input: 1000, cached: 9000, cacheWrite: 0, output: 500, reasoning: 0, totalTokens: 10500, cachePct: 90 },
    latestTurn: null, latestContext: null, avgTps: null, avgTtftMs: null, turns: [],
    ...over
  } as SessionMetrics
}

test('status bar short format: three fields, no wrap bait', () => {
  const text = formatStatusBarText(session({
    latestContext: { input: 19316, cached: 156284, cacheWrite: 0, output: 0, reasoning: 0, totalTokens: 175600, cachePct: 89 },
    latestTurn: { tps: 100.2 } as SessionMetrics['latestTurn']
  }))
  assert.equal(text, '175.6k • 89% 缓存 │ 100 tok/s')
  assert.ok(text.length <= 32)
  assert.doesNotMatch(text, /推理|回合|TTFT/)
})

test('status bar: no session is a dash, missing tps omits speed', () => {
  assert.equal(formatStatusBarText(null), '—')
  assert.equal(statusBarTone(null), 'neutral')
  assert.equal(formatStatusBarText(session({})), '10.5k • 90% 缓存')
})

