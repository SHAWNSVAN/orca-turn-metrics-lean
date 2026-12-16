// v13: cache-expiry window estimate deleted; panel shows last-turn time
// (absolute + relative) instead. Automatic prefix caches have no hard
// TTL, so idle time is a fact and the window was a guess.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import vm from 'node:vm'
import { formatLastTurnTime, resolveLastTurnAt, type SessionMetrics } from '../src/protocol.ts'
import { buildSessionMetrics } from '../src/adapters/common.ts'

const at = (y: number, mo: number, d: number, h: number, mi: number) =>
  new Date(y, mo - 1, d, h, mi).getTime()

test('formatLastTurnTime: just now / minutes / hours / cross-day / cross-year', () => {
  const now = at(2026, 12, 16, 21, 55)
  assert.equal(formatLastTurnTime(now - 30_000, now), '21:54 · 刚刚')
  assert.equal(formatLastTurnTime(at(2026, 12, 16, 21, 43), now), '21:43 · 12 分钟前')
  assert.equal(formatLastTurnTime(at(2026, 12, 16, 19, 55), now), '19:55 · 2 小时前')
  assert.equal(formatLastTurnTime(at(2026, 12, 16, 19, 30), now), '19:30 · 2 小时 25 分钟前')
  assert.equal(formatLastTurnTime(at(2026, 12, 15, 21, 43), now), '12月15日 21:43 · 1 天前')
  assert.equal(formatLastTurnTime(at(2026, 12, 13, 9, 0), now), '12月13日 09:00 · 3 天前')
  assert.equal(formatLastTurnTime(at(2025, 12, 31, 23, 59), at(2026, 1, 1, 0, 30)), '2025年12月31日 23:59 · 31 分钟前')
  // future / unknown clamp instead of negative ages
  assert.equal(formatLastTurnTime(now + 120_000, now), '21:57 · 刚刚')
  assert.equal(formatLastTurnTime(0, now), '—')
})

test('buildSessionMetrics records lastTurnAt from newest step, updatedAt fallback', () => {
  const t1 = at(2026, 12, 16, 21, 0)
  const t2 = at(2026, 12, 16, 21, 43)
  const s = buildSessionMetrics({
    source: 'pi', sessionId: 's1', title: 't', updatedAt: t2 + 999_000, turnCount: 2,
    steps: [
      { turnIndex: 1, startedAt: t1, endedAt: t1 + 60_000, input: 100, cached: 0, cacheWrite: 0, output: 10, reasoning: 0, ttftMs: null, genMs: null, durMs: null },
      { turnIndex: 2, startedAt: t2 - 60_000, endedAt: t2, input: 100, cached: 900, cacheWrite: 0, output: 10, reasoning: 0, ttftMs: null, genMs: null, durMs: null }
    ] as never
  })
  assert.equal(s?.lastTurnAt, t2)
  assert.equal(resolveLastTurnAt(s), t2)

  const noTs = buildSessionMetrics({
    source: 'pi', sessionId: 's2', title: 't', updatedAt: t1, turnCount: 1,
    steps: [
      { turnIndex: 1, startedAt: 0, endedAt: 0, input: 100, cached: 0, cacheWrite: 0, output: 10, reasoning: 0, ttftMs: null, genMs: null, durMs: null }
    ] as never
  })
  assert.equal(noTs?.lastTurnAt, t1)
  assert.equal(resolveLastTurnAt(null), 0)
  assert.equal(resolveLastTurnAt({ updatedAt: t1 } as SessionMetrics), t1)
})

test('manifest: cache settings gone, leftover keys are simply unread', () => {
  const manifest = JSON.parse(readFileSync(new URL('../orca-plugin.json', import.meta.url), 'utf8'))
  const keys = manifest.contributes.settings.map((x: { key: string }) => x.key)
  for (const gone of ['enableCacheExpiryWarning', 'cacheTtlMinutes', 'cacheTtlRules', 'compactRecommendK']) {
    assert.ok(!keys.includes(gone), gone)
  }
  assert.equal(manifest.version, '0.15.0')
})

test('panel renders 最后对话 absolute + relative, no cache card', async () => {
  const appJs = readFileSync(new URL('../panel/app.js', import.meta.url), 'utf8')
  assert.doesNotMatch(appJs, /cacheHealth|缓存预警|估算窗口/)
  const els: Record<string, any> = {}
  for (const id of ['liveBadge', 'groups', 'turns', 'refreshBtn']) {
    els[id] = {
      textContent: '', innerHTML: '', hidden: false,
      classList: { toggle() {} },
      setAttribute() {}, getAttribute: () => null, addEventListener() {}
    }
  }
  const lastTurnAt = Date.now() - 12 * 60_000
  const d = new Date(lastTurnAt)
  const hhmm = `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`
  const payload = {
    stateSeq: 1, config: {}, focusedAgent: null,
    active: {
      title: 'pi 会话', source: 'pi', model: 'group/executor', running: false,
      turnCount: 20, avgTps: 100.7, updatedAt: lastTurnAt, lastTurnAt,
      latestTurn: { tps: 88.5, ttftMs: null, endedAt: lastTurnAt },
      latestContext: { totalTokens: 211700 },
      totals: { totalTokens: 34700000, input: 2970000, cached: 31500000, cacheWrite: 0, output: 213600, reasoning: 70000, cachePct: 91 },
      turns: []
    }
  }
  const sandbox: any = {
    document: { getElementById: (id: string) => els[id] },
    window: { orca: { plugin: { request: async () => payload, on: () => {} } } },
    console
  }
  sandbox.window.document = sandbox.document
  vm.createContext(sandbox)
  vm.runInContext(appJs, sandbox)
  await new Promise((r) => setImmediate(r))
  assert.match(els.groups.innerHTML, /最后对话/)
  assert.ok(els.groups.innerHTML.includes(`${hhmm} · 12 分钟前`), els.groups.innerHTML)
})
