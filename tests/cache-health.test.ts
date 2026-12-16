import assert from 'node:assert/strict'
import fs from 'node:fs'
import { createRequire } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import vm from 'node:vm'
import { buildSessionMetrics, type RawStep } from '../src/adapters/common.ts'
import { parseAntigravityFile } from '../src/adapters/antigravity.ts'
import { parseClaudeFile } from '../src/adapters/claude.ts'
import { parseCodexFile } from '../src/adapters/codex.ts'
import { parseGeminiFile } from '../src/adapters/gemini.ts'
import { parseHermesFile, scanHermesDb } from '../src/adapters/hermes.ts'
import { scanOpenCodeSessions } from '../src/adapters/opencode.ts'
import { parsePiFile } from '../src/adapters/pi.ts'
import {
  annotateCacheExpiryTurns,
  computeCacheHealth,
  estimateColdVsWarmCost,
  formatDurationShort,
  resolveAutoCacheTtl
} from '../src/cache-health.ts'
import { estimateCostUsd } from '../src/history.ts'
import { buildStatusBarTooltip, formatStatusBarTooltip } from '../src/i18n.ts'
import {
  ALL_SOURCES,
  STATUS_BAR_TEXT_MAX_LEN,
  STATUS_BAR_TOOLTIP_MAX_LEN,
  formatStatusBarText,
  type MetricsStatePayload,
  type SessionMetrics,
  type TurnMetric
} from '../src/protocol.ts'
import activate, {
  deactivate,
  normalizeCacheTtlMinutes,
  normalizeCompactRecommendK
} from '../src/worker.ts'

const CJK_RE = /[\u4e00-\u9fff\u3000-\u303f\uff00-\uffef]/

function makeSession(overrides: Partial<SessionMetrics> = {}): SessionMetrics {
  const baseTs = 1_700_000_000_000
  return {
    key: 'claude:s-cache',
    source: 'claude',
    sessionId: 's-cache',
    title: 'Cache freshness test',
    model: 'claude-sonnet-4-5',
    updatedAt: baseTs,
    running: false,
    turnCount: 6,
    totals: {
      input: 12_000,
      cached: 180_000,
      cacheWrite: 15_000,
      output: 12_500,
      reasoning: 8_000,
      totalTokens: 219_500,
      cachePct: 87
    },
    latestTurn: {
      turnIndex: 6,
      startedAt: baseTs - 4_000,
      endedAt: baseTs,
      model: 'claude-sonnet-4-5',
      input: 1_200,
      cached: 58_000,
      cacheWrite: 1_500,
      output: 4_500,
      reasoning: 3_500,
      ttftMs: 1100,
      genMs: 2500,
      durMs: 3600,
      tps: 85.4,
      live: false
    },
    latestContext: {
      input: 1_200,
      cached: 58_000,
      cacheWrite: 1_500,
      output: 4_500,
      reasoning: 3_500,
      totalTokens: 65_200,
      cachePct: 96
    },
    avgTps: 85.4,
    avgTtftMs: 1100,
    turns: [],
    ...overrides
  }
}

test('computeCacheHealth evaluates all freshness states, TTL boundaries, reasoning exclusion, and suggestCompact rules', () => {
  const t0 = 1_700_000_000_000
  const s = makeSession({ updatedAt: t0 })

  // 1. Auto TTL (cacheTtlMinutes = 0 -> Gemini/Antigravity 10m, Claude/OpenAI/etc. 5m, DeepSeek 60m)
  const autoAgy = computeCacheHealth(
    makeSession({ source: 'antigravity', model: 'gemini-4-neon-high', updatedAt: t0 }),
    {
      nowMs: t0 + 7 * 60_000,
      cacheTtlMinutes: 0,
      compactRecommendK: 120
    }
  )
  assert.equal(autoAgy.enabled, true)
  assert.equal(autoAgy.isAutoTtl, true)
  assert.equal(autoAgy.effectiveTtlMinutes, 10)
  assert.equal(autoAgy.ttlProvider, 'Gemini')
  assert.equal(autoAgy.status, 'warm', '7m idle under 10m Auto Gemini/Antigravity window stays warm')

  const autoGemini = computeCacheHealth(
    makeSession({ source: 'gemini', model: 'gemini-2.5-pro', updatedAt: t0 }),
    {
      nowMs: t0 + 10 * 60_000,
      cacheTtlMinutes: 0,
      compactRecommendK: 120
    }
  )
  assert.equal(autoGemini.effectiveTtlMinutes, 10)
  assert.equal(autoGemini.isAutoTtl, true)
  assert.equal(autoGemini.ttlProvider, 'Gemini')
  assert.equal(autoGemini.status, 'cold')

  for (const src of ['claude', 'codex', 'opencode', 'pi', 'hermes'] as const) {
    const autoOther = computeCacheHealth(makeSession({ source: src, model: undefined, updatedAt: t0 }), {
      nowMs: t0 + 6 * 60_000,
      cacheTtlMinutes: 0,
      compactRecommendK: 120
    })
    assert.equal(autoOther.effectiveTtlMinutes, 5, `${src} Auto TTL must default to 5m`)
    assert.equal(autoOther.isAutoTtl, true)
    assert.equal(autoOther.status, 'cold')
  }

  // Explicit custom TTL overrides Auto for all agents
  const customAgy = computeCacheHealth(makeSession({ source: 'antigravity', updatedAt: t0 }), {
    nowMs: t0 + 12 * 60_000,
    cacheTtlMinutes: 15,
    compactRecommendK: 120
  })
  assert.equal(customAgy.isAutoTtl, false)
  assert.equal(customAgy.effectiveTtlMinutes, 15)
  assert.equal(customAgy.status, 'warm')

  // Default 120k threshold: 57.9k does NOT trigger; 125k DOES trigger; custom 80k triggers at 85k; 0 disables
  const under120k = computeCacheHealth(
    makeSession({
      latestContext: { input: 1_900, cached: 55_000, cacheWrite: 0, output: 1_000, reasoning: 0, totalTokens: 57_900, cachePct: 97 }
    }),
    { nowMs: t0 + 600_000, cacheTtlMinutes: 0, compactRecommendK: 120 }
  )
  assert.equal(under120k.status, 'cold')
  assert.equal(under120k.suggestCompact, false, '57.9k must not trigger 120k threshold')

  const over120k = computeCacheHealth(
    makeSession({
      latestContext: { input: 2_000, cached: 122_000, cacheWrite: 0, output: 1_000, reasoning: 0, totalTokens: 125_000, cachePct: 98 }
    }),
    { nowMs: t0 + 600_000, cacheTtlMinutes: 0, compactRecommendK: 120 }
  )
  assert.equal(over120k.suggestCompact, true, '125k must trigger 120k threshold')

  const custom80k = computeCacheHealth(
    makeSession({
      latestContext: { input: 2_000, cached: 82_000, cacheWrite: 0, output: 1_000, reasoning: 0, totalTokens: 85_000, cachePct: 98 }
    }),
    { nowMs: t0 + 600_000, cacheTtlMinutes: 0, compactRecommendK: 80 }
  )
  assert.equal(custom80k.suggestCompact, true, '85k must trigger custom 80k threshold')

  // 1b. Disabled ONLY via enableCacheExpiryWarning = false (or sub-ms float that rounds to 0ms)
  const toggledOff = computeCacheHealth(s, {
    nowMs: t0 + 600_000,
    enableCacheExpiryWarning: false,
    cacheTtlMinutes: 0,
    compactRecommendK: 120
  })
  assert.equal(toggledOff.enabled, false)
  assert.equal(toggledOff.status, 'disabled')
  assert.equal(toggledOff.remainingMs, 0)
  assert.equal(toggledOff.suggestCompact, false)

  const tinyTtl = computeCacheHealth(s, { nowMs: t0, cacheTtlMinutes: 1e-7, compactRecommendK: 120 })
  assert.equal(tinyTtl.ttlMs, 0)
  assert.equal(tinyTtl.enabled, false)
  assert.equal(tinyTtl.status, 'disabled')

  // 2. Disabled when no session or zero context
  const noSession = computeCacheHealth(null, { nowMs: t0, cacheTtlMinutes: 5, compactRecommendK: 50 })
  assert.equal(noSession.status, 'disabled')
  assert.equal(noSession.coldResendTokens, 0)

  const zeroCtx = computeCacheHealth(
    makeSession({
      latestContext: { input: 0, cached: 0, cacheWrite: 0, output: 5000, reasoning: 5000, totalTokens: 5000, cachePct: 0 }
    }),
    { nowMs: t0 + 60_000, cacheTtlMinutes: 5, compactRecommendK: 50 }
  )
  assert.equal(zeroCtx.coldResendTokens, 0, 'reasoning tokens must be excluded from coldResendTokens')
  assert.equal(zeroCtx.status, 'disabled')

  // 3. Running (or latestTurn.live) with fresh activity (idleMs < ttlMs) -> 'running'
  const running = computeCacheHealth(makeSession({ running: true, updatedAt: t0 }), {
    nowMs: t0 + 30_000,
    cacheTtlMinutes: 5,
    compactRecommendK: 50
  })
  assert.equal(running.status, 'running')
  assert.equal(running.remainingMs, 300_000)
  assert.equal(running.suggestCompact, false)
  assert.equal(running.coldResendTokens, 61_700, 'input+cached+cacheWrite+output excluding 3500 reasoning')

  const liveTurnOnly = computeCacheHealth(
    makeSession({ running: false, updatedAt: t0, latestTurn: { ...s.latestTurn!, live: true } }),
    { nowMs: t0 + 30_000, cacheTtlMinutes: 5, compactRecommendK: 50 }
  )
  assert.equal(liveTurnOnly.status, 'running')
  assert.equal(liveTurnOnly.remainingMs, 300_000)
  assert.equal(liveTurnOnly.suggestCompact, false)

  // 3b. Defense-in-depth: even if session.running is true, idleMs >= ttlMs (e.g. 1 day old) MUST return 'cold'
  const staleRunning = computeCacheHealth(makeSession({ running: true, updatedAt: t0 }), {
    nowMs: t0 + 86_400_000,
    cacheTtlMinutes: 5,
    compactRecommendK: 50
  })
  assert.equal(staleRunning.status, 'cold')
  assert.equal(staleRunning.remainingMs, 0)
  assert.equal(staleRunning.suggestCompact, true)
  assert.equal(formatDurationShort(staleRunning.idleMs, { lang: 'zh' }), '1天')
  assert.equal(formatDurationShort(staleRunning.idleMs, { lang: 'en' }), '1d')

  // 4. Warm (5m TTL, idle 2m -> remaining 3m > 60s)
  const warm = computeCacheHealth(s, { nowMs: t0 + 120_000, cacheTtlMinutes: 5, compactRecommendK: 50 })
  assert.equal(warm.status, 'warm')
  assert.equal(warm.idleMs, 120_000)
  assert.equal(warm.remainingMs, 180_000)
  assert.equal(warm.suggestCompact, false)

  // 5. Expiring (5m TTL, remaining <= min(60s, 25% of 300s = 75s) = 60s)
  const stillWarm = computeCacheHealth(s, { nowMs: t0 + 239_000, cacheTtlMinutes: 5, compactRecommendK: 50 })
  assert.equal(stillWarm.status, 'warm')
  assert.equal(stillWarm.remainingMs, 61_000)

  const expiring = computeCacheHealth(s, { nowMs: t0 + 240_000, cacheTtlMinutes: 5, compactRecommendK: 50 })
  assert.equal(expiring.status, 'expiring')
  assert.equal(expiring.remainingMs, 60_000)
  assert.equal(expiring.suggestCompact, true)

  // 6. 1-minute TTL boundary: expiring threshold is min(60s, 15s) = 15s
  const oneMinWarm = computeCacheHealth(s, { nowMs: t0 + 44_000, cacheTtlMinutes: 1, compactRecommendK: 50 })
  assert.equal(oneMinWarm.status, 'warm')
  const oneMinExpiring = computeCacheHealth(s, { nowMs: t0 + 45_000, cacheTtlMinutes: 1, compactRecommendK: 50 })
  assert.equal(oneMinExpiring.status, 'expiring')
  assert.equal(oneMinExpiring.remainingMs, 15_000)

  // 7. 60-minute TTL boundary: expiring threshold capped at 60s
  const sixtyMinWarm = computeCacheHealth(s, { nowMs: t0 + 58 * 60_000, cacheTtlMinutes: 60, compactRecommendK: 50 })
  assert.equal(sixtyMinWarm.status, 'warm')
  const sixtyMinExpiring = computeCacheHealth(s, { nowMs: t0 + 59 * 60_000, cacheTtlMinutes: 60, compactRecommendK: 50 })
  assert.equal(sixtyMinExpiring.status, 'expiring')

  // 8. Cold (idle >= ttlMs)
  const cold = computeCacheHealth(s, { nowMs: t0 + 300_000, cacheTtlMinutes: 5, compactRecommendK: 50 })
  assert.equal(cold.status, 'cold')
  assert.equal(cold.remainingMs, 0)
  assert.equal(cold.idleMs, 300_000)
  assert.equal(cold.suggestCompact, true)

  // 9. suggestCompact threshold boundaries (compactRecommendK = 0 disables banner; exact threshold triggers)
  const bannerOff = computeCacheHealth(s, { nowMs: t0 + 600_000, cacheTtlMinutes: 5, compactRecommendK: 0 })
  assert.equal(bannerOff.status, 'cold')
  assert.equal(bannerOff.suggestCompact, false)

  const justBelow = computeCacheHealth(
    makeSession({
      latestContext: { input: 49_999, cached: 0, cacheWrite: 0, output: 0, reasoning: 0, totalTokens: 49_999, cachePct: 0 }
    }),
    { nowMs: t0 + 600_000, cacheTtlMinutes: 5, compactRecommendK: 50 }
  )
  assert.equal(justBelow.suggestCompact, false)

  const exactAt = computeCacheHealth(
    makeSession({
      latestContext: { input: 50_000, cached: 0, cacheWrite: 0, output: 0, reasoning: 0, totalTokens: 50_000, cachePct: 0 }
    }),
    { nowMs: t0 + 600_000, cacheTtlMinutes: 5, compactRecommendK: 50 }
  )
  assert.equal(exactAt.suggestCompact, true)
})

test('shared pricing helper computes consistent cold vs warm costs for known models and null for unknown models', () => {
  const t0 = 1_700_000_000_000
  const s = makeSession({ model: 'claude-sonnet-4-5', updatedAt: t0 })
  const health = computeCacheHealth(s, { nowMs: t0 + 600_000, cacheTtlMinutes: 5, compactRecommendK: 50 })

  // 61,700 tokens on Claude Sonnet 4: $3/M input, $0.30/M cached
  assert.ok(health.coldCostUsd != null && Math.abs(health.coldCostUsd - 0.1851) < 1e-6)
  assert.ok(health.warmCostUsd != null && Math.abs(health.warmCostUsd - 0.01851) < 1e-6)
  assert.ok(health.extraCostUsd != null && Math.abs(health.extraCostUsd - (0.1851 - 0.01851)) < 1e-6)

  // Single source of truth matches history.ts estimateCostUsd
  const estDirect = estimateColdVsWarmCost('gpt-5-codex', 100_000)!
  assert.equal(estDirect.coldCostUsd, estimateCostUsd('gpt-5-codex', 100_000, 0, 0, 0))
  assert.equal(estDirect.warmCostUsd, estimateCostUsd('gpt-5-codex', 0, 100_000, 0, 0))

  // Unknown model returns null costs
  const unknown = computeCacheHealth(makeSession({ model: 'my-local-gguf-7b', latestTurn: { ...s.latestTurn!, model: 'my-local-gguf-7b' } }), {
    nowMs: t0 + 600_000,
    cacheTtlMinutes: 5,
    compactRecommendK: 50
  })
  assert.equal(unknown.coldCostUsd, null)
  assert.equal(unknown.warmCostUsd, null)
  assert.equal(unknown.extraCostUsd, null)
})

test('formatStatusBarText and formatStatusBarTooltip respect 64/256 limits, preserve warm text, and emit 0 CJK in EN across all 7 agents', () => {
  const t0 = 1_700_000_000_000
  const normal = makeSession({ updatedAt: t0 })
  const warmHealth = computeCacheHealth(normal, { nowMs: t0 + 60_000, cacheTtlMinutes: 5, compactRecommendK: 50 })
  const coldHealth = computeCacheHealth(normal, { nowMs: t0 + 12 * 60_000, cacheTtlMinutes: 5, compactRecommendK: 50 })

  // Warm status bar preserves exact existing text
  assert.equal(
    formatStatusBarText(normal, 'session', false, 'en', warmHealth),
    formatStatusBarText(normal, 'session', false, 'en')
  )
  assert.equal(
    formatStatusBarText(normal, 'session', false, 'zh', warmHealth),
    formatStatusBarText(normal, 'session', false, 'zh')
  )

  // Cold status bar shows compact cold alert
  const enCold = formatStatusBarText(normal, 'session', false, 'en', coldHealth)
  assert.match(enCold, /⚠Cold/)
  assert.doesNotMatch(enCold, CJK_RE)
  assert.ok(enCold.length <= STATUS_BAR_TEXT_MAX_LEN)

  const zhCold = formatStatusBarText(normal, 'session', false, 'zh', coldHealth)
  assert.match(zhCold, /⚠(缓存已过|已过期)/)
  assert.ok(zhCold.length <= STATUS_BAR_TEXT_MAX_LEN)

  // Tooltip includes freshness summary, cost, and /compact hint
  const enTip = formatStatusBarTooltip(normal, 'session', 'workspace-recent', 'sidebar', 'demo', 'en', coldHealth)
  assert.match(enTip, /Cache likely expired/)
  assert.match(enTip, /may recompute ~61\.7k/)
  assert.match(enTip, /try \/compact/)
  assert.doesNotMatch(enTip, CJK_RE)
  assert.ok(enTip.length <= STATUS_BAR_TOOLTIP_MAX_LEN)

  const zhTip = buildStatusBarTooltip(normal, 'session', 'workspace-recent', 'popover', 'demo', 'zh', coldHealth)
  assert.match(zhTip, /缓存可能已过期/)
  assert.match(zhTip, /续聊预计重算~61\.7k/)
  assert.match(zhTip, /建议\/compact/)
  assert.doesNotMatch(zhTip, /冷发/)
  assert.ok(zhTip.length <= STATUS_BAR_TOOLTIP_MAX_LEN)

  // Stress matrix across ALL 7 agents, EN + ZH, warm/expiring/cold + suggestCompact, extreme numbers + huge model name
  const extreme = makeSession({
    model: 'claude-opus-4-ultra-super-long-model-name-'.repeat(8),
    turnCount: 9999,
    updatedAt: t0,
    totals: {
      input: 500_000_000,
      cached: 750_000_000,
      cacheWrite: 10_000_000,
      output: 25_000_000,
      reasoning: 0,
      totalTokens: 1_285_000_000,
      cachePct: 99
    },
    latestContext: {
      input: 120_000,
      cached: 850_000,
      cacheWrite: 20_000,
      output: 9_900,
      reasoning: 0,
      totalTokens: 999_900,
      cachePct: 86
    },
    latestTurn: {
      turnIndex: 9999,
      startedAt: t0 - 130_000,
      endedAt: t0,
      input: 120_000,
      cached: 850_000,
      cacheWrite: 20_000,
      output: 9_900,
      reasoning: 0,
      ttftMs: 125_400,
      genMs: 3665,
      durMs: 129_065,
      tps: 1364.1,
      live: true
    },
    avgTtftMs: 125_400,
    avgTps: 1364.1
  })

  const healthModes = [
    computeCacheHealth(extreme, { nowMs: t0 + 60_000, cacheTtlMinutes: 5, compactRecommendK: 50 }),
    computeCacheHealth(extreme, { nowMs: t0 + 260_000, cacheTtlMinutes: 5, compactRecommendK: 50 }),
    computeCacheHealth(extreme, { nowMs: t0 + 20 * 60_000, cacheTtlMinutes: 5, compactRecommendK: 50 })
  ]

  for (const source of ALL_SOURCES) {
    const sess = { ...extreme, source }
    for (const h of healthModes) {
      for (const scope of ['session', 'turn', 'context'] as const) {
        for (const prefix of [false, true]) {
          for (const lang of ['en', 'zh'] as const) {
            const bar = formatStatusBarText(sess, scope, prefix, lang, h)
            assert.ok(
              bar.length <= STATUS_BAR_TEXT_MAX_LEN,
              `Status bar overflow (${bar.length} > ${STATUS_BAR_TEXT_MAX_LEN}): ${bar}`
            )
            assert.doesNotMatch(bar, /[\r\n]/)
            if (lang === 'en') {
              assert.doesNotMatch(bar, CJK_RE, `Stray CJK in EN bar: ${bar}`)
            }

            const tip = formatStatusBarTooltip(sess, scope, 'workspace-active', 'popover', 'ws-long-'.repeat(15), lang, h)
            assert.ok(
              tip.length <= STATUS_BAR_TOOLTIP_MAX_LEN,
              `Tooltip overflow (${tip.length} > ${STATUS_BAR_TOOLTIP_MAX_LEN}): ${tip}`
            )
            assert.doesNotMatch(tip, /[\r\n]/)
            if (lang === 'en') {
              assert.doesNotMatch(tip, CJK_RE, `Stray CJK in EN tooltip: ${tip}`)
              assert.match(tip, /Click to toggle popover$/)
            }
          }
        }
      }
    }
  }
})

test('post-hoc cache-miss detection handles full expiry, partial expiry, /compact drop, and multi-call turns accurately', () => {
  // 1. Full expiry + partial expiry via direct annotateCacheExpiryTurns (single-call fallback)
  const makeTurn = (turnIndex: number, overrides: Partial<TurnMetric>): TurnMetric => ({
    turnIndex,
    startedAt: turnIndex * 1000,
    endedAt: turnIndex * 1000 + 500,
    input: 0,
    cached: 0,
    cacheWrite: 0,
    output: 500,
    reasoning: 0,
    ttftMs: 500,
    genMs: 400,
    durMs: 900,
    tps: 50,
    live: false,
    ...overrides
  })

  const turns = annotateCacheExpiryTurns([
    makeTurn(1, { input: 59_500, cached: 0, output: 500 }), // endContext = 60,000
    makeTurn(2, { input: 61_000, cached: 0, output: 500 }), // full expiry -> 60,000
    makeTurn(3, { input: 51_500, cached: 10_000, output: 500 }), // partial expiry -> min(61500, 61500) - 10000 = 51,500
    makeTurn(4, { input: 14_000, cached: 0, output: 400 }) // /compact prompt drop (14k < 62k*0.85) -> MUST NOT trigger
  ])
  assert.equal(turns[0].cacheExpiredTokens, undefined)
  assert.equal(turns[1].cacheExpiredTokens, 60_000)
  assert.equal(turns[2].cacheExpiredTokens, 51_500)
  assert.equal(turns[3].cacheExpiredTokens, undefined)

  // 2. Multi-call turn with differing call counts via buildSessionMetrics (NO false positive!)
  // Turn 1 has 4 tool calls (summed cached = 207,500, final context = 55,000)
  // Turn 2 has 1 warm call (entryCached = 54,500) -> MUST NOT be flagged as miss!
  // Turn 3 has 3 calls where Call 1 had cold cache expiry (entryCached = 0, entryCacheWrite = 56,000)
  // and Calls 2-3 hit cache -> MUST flag Turn 3 with ~55,900 expired tokens!
  const steps: RawStep[] = [
    // Turn 1 (4 calls)
    { turnIndex: 1, startedAt: 1000, endedAt: 1500, input: 1000, cached: 50_000, cacheWrite: 0, output: 500, reasoning: 0 },
    { turnIndex: 1, startedAt: 1600, endedAt: 2000, input: 500, cached: 51_500, cacheWrite: 0, output: 500, reasoning: 0 },
    { turnIndex: 1, startedAt: 2100, endedAt: 2500, input: 500, cached: 52_500, cacheWrite: 0, output: 500, reasoning: 0 },
    { turnIndex: 1, startedAt: 2600, endedAt: 3000, input: 500, cached: 53_500, cacheWrite: 0, output: 1000, reasoning: 0 },
    // Turn 2 (1 warm call; endContext = 55,900)
    { turnIndex: 2, startedAt: 10_000, endedAt: 11_000, input: 1000, cached: 54_500, cacheWrite: 0, output: 400, reasoning: 0 },
    // Turn 3 (idle 20m -> Call 1 expires cache, Calls 2-3 re-hit cache)
    { turnIndex: 3, startedAt: 1_211_000, endedAt: 1_213_000, input: 1000, cached: 0, cacheWrite: 55_500, output: 500, reasoning: 0 },
    { turnIndex: 3, startedAt: 1_214_000, endedAt: 1_215_000, input: 500, cached: 57_000, cacheWrite: 0, output: 500, reasoning: 0 },
    { turnIndex: 3, startedAt: 1_216_000, endedAt: 1_217_000, input: 500, cached: 58_000, cacheWrite: 0, output: 500, reasoning: 0 }
  ]

  const built = buildSessionMetrics({
    source: 'claude',
    sessionId: 'multi-call',
    title: 'Multi-call session',
    model: 'claude-sonnet-4-5',
    updatedAt: 1_217_000,
    turnCount: 3,
    steps
  })
  assert.ok(built)
  const t1 = built.turns.find((t) => t.turnIndex === 1)!
  const t2 = built.turns.find((t) => t.turnIndex === 2)!
  const t3 = built.turns.find((t) => t.turnIndex === 3)!

  assert.equal(t1.endContextTokens, 55_000)
  assert.equal(t2.entryCached, 54_500)
  assert.equal(t2.cacheExpiredTokens, undefined, 'Multi-call -> single warm call must not false-positive')
  assert.equal(t3.entryCached, 0)
  assert.equal(t3.cacheExpiredTokens, 55_900, 'Call 1 cold expiry inside multi-call turn must be caught')
})

test('worker normalizes cacheTtlMinutes & compactRecommendK, handles setCacheExpiryConfig RPC, and reacts to settings.onDidChange', async () => {
  assert.equal(normalizeCacheTtlMinutes(undefined), 0)
  assert.equal(normalizeCacheTtlMinutes(''), 0)
  assert.equal(normalizeCacheTtlMinutes('   '), 0)
  assert.equal(normalizeCacheTtlMinutes(0), 0)
  assert.equal(normalizeCacheTtlMinutes(-5), 0)
  assert.equal(normalizeCacheTtlMinutes(2000), 1440)
  assert.equal(normalizeCacheTtlMinutes(15), 15)

  assert.equal(normalizeCompactRecommendK(undefined), 120)
  assert.equal(normalizeCompactRecommendK('   '), 120)
  assert.equal(normalizeCompactRecommendK(0), 0)
  assert.equal(normalizeCompactRecommendK(-10), 0)
  assert.equal(normalizeCompactRecommendK(9999), 2000)
  assert.equal(normalizeCompactRecommendK(80), 80)

  const settingsStore: Record<string, unknown> = {
    language: 'en',
    enableAntigravity: false,
    enableClaude: false,
    enableCodex: false,
    enableOpenCode: false,
    enableGemini: false,
    enablePi: false,
    enableHermes: false,
    enableDsh: false,
    enableZcode: false,
    enableCopilot: false,
    enableOmp: false,
    enablePrimeAgent: false,
    enableOpenClaw: false,
    enableQoder: false,
    enableKimi: false,
    enableMuse: false,
    enableDevin: false,
    enableJcode: false,
    enableDroid: false,
    enableQwenCode: false
  }
  const rpcHandlers = new Map<string, (input: unknown) => Promise<unknown>>()
  const settingsListeners: Array<() => void> = []
  const postedStates: MetricsStatePayload[] = []

  const mockOrca: any = {
    api: { major: 1, minor: 10 },
    settings: {
      get: async () => ({ ...settingsStore }),
      set: async (k: string, v: unknown) => {
        settingsStore[k] = v
      },
      onDidChange: (fn: () => void) => {
        settingsListeners.push(fn)
        return { dispose() {} }
      }
    },
    panels: {
      handle: (name: string, fn: (input: unknown) => Promise<unknown>) => {
        rpcHandlers.set(name, fn)
        return { dispose() {} }
      },
      post: (event: string, payload: unknown) => {
        if (event === 'metrics.updated') postedStates.push(payload as MetricsStatePayload)
      }
    },
    commands: { register: () => ({ dispose() {} }) },
    events: { on: () => ({ dispose() {} }) },
    host: {
      has: (method: string) => method === 'statusBar.update',
      call: async () => ({ ok: true })
    },
    log: () => undefined
  }

  activate(mockOrca)
  try {
    const getState = rpcHandlers.get('getState')!
    const setConfig = rpcHandlers.get('setCacheExpiryConfig')!
    assert.ok(setConfig)

    const s1 = (await getState(undefined)) as MetricsStatePayload
    assert.equal(s1.config.cacheTtlMinutes, 0)
    assert.equal(s1.config.compactRecommendK, 120)
    assert.equal(s1.cacheHealth.enabled, true)
    assert.equal(s1.cacheHealth.isAutoTtl, true)
    assert.equal(s1.cacheHealth.status, 'disabled') // no active session yet

    // RPC validates & clamps custom values and persists to settings
    const clamped = (await setConfig({ cacheTtlMinutes: 9999, compactRecommendK: -5 })) as MetricsStatePayload
    assert.equal(clamped.config.cacheTtlMinutes, 1440)
    assert.equal(clamped.config.compactRecommendK, 0)
    assert.equal(settingsStore.cacheTtlMinutes, 1440)
    assert.equal(settingsStore.compactRecommendK, 0)

    const custom = (await setConfig({ cacheTtlMinutes: 12, compactRecommendK: 85 })) as MetricsStatePayload
    assert.equal(custom.config.cacheTtlMinutes, 12)
    assert.equal(custom.config.compactRecommendK, 85)
    assert.equal(custom.cacheHealth.isAutoTtl, false)
    assert.equal(custom.cacheHealth.effectiveTtlMinutes, 12)

    settingsStore.enableCacheExpiryWarning = false
    settingsStore.cacheTtlMinutes = 0
    settingsStore.compactRecommendK = 120
    for (const fn of settingsListeners) fn()
    await new Promise((r) => setTimeout(r, 30))

    const latest = postedStates[postedStates.length - 1]
    assert.ok(latest)
    assert.equal(latest.config.cacheTtlMinutes, 0)
    assert.equal(latest.config.compactRecommendK, 120)
    assert.equal(latest.cacheHealth.enabled, false)
  } finally {
    deactivate()
  }
})

test('worker updates status bar immediately when a real session transitions from warm to cold across refresh ticks', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tm-cache-worker-'))
  const realNow = Date.now()
  const turnTs = realNow - 60_000 // 1 minute ago -> warm under 5m TTL
  const piFile = path.join(tmpDir, 'sess-warm-cold.jsonl')
  const lines = [
    JSON.stringify({ type: 'session', cwd: tmpDir }),
    JSON.stringify({
      type: 'message',
      timestamp: new Date(turnTs - 2000).toISOString(),
      message: { role: 'user', content: 'Review architecture', timestamp: turnTs - 2000 }
    }),
    JSON.stringify({
      type: 'message',
      timestamp: new Date(turnTs).toISOString(),
      message: {
        role: 'assistant',
        model: 'claude-sonnet-4-5',
        timestamp: turnTs,
        durationMs: 2000,
        usage: { input: 2000, cacheRead: 58_000, cacheWrite: 0, output: 1000, reasoning: 0 }
      }
    })
  ]
  fs.writeFileSync(piFile, lines.join('\n') + '\n', 'utf8')
  const mtimeSec = turnTs / 1000
  fs.utimesSync(piFile, mtimeSec, mtimeSec)

  const settingsStore: Record<string, unknown> = {
    language: 'en',
    cacheTtlMinutes: 5,
    compactRecommendK: 50,
    piSessionsPath: tmpDir,
    enableAntigravity: false,
    enableClaude: false,
    enableCodex: false,
    enableOpenCode: false,
    enableGemini: false,
    enablePi: true,
    enableHermes: false,
    enableDsh: false,
    enableZcode: false,
    enableCopilot: false,
    enableOmp: false,
    enablePrimeAgent: false,
    enableOpenClaw: false,
    enableQoder: false,
    enableKimi: false,
    enableMuse: false,
    enableDevin: false,
    enableJcode: false,
    enableDroid: false,
    enableQwenCode: false
  }
  const rpcHandlers = new Map<string, (input: unknown) => Promise<unknown>>()
  const settingsListeners: Array<() => void> = []
  const statusUpdates: Array<{ text: string; tone: string; tooltip: string }> = []

  const mockOrca: any = {
    api: { major: 1, minor: 10 },
    settings: {
      get: async () => ({ ...settingsStore }),
      set: async (k: string, v: unknown) => {
        settingsStore[k] = v
      },
      onDidChange: (fn: () => void) => {
        settingsListeners.push(fn)
        return { dispose() {} }
      }
    },
    panels: {
      handle: (name: string, fn: (input: unknown) => Promise<unknown>) => {
        rpcHandlers.set(name, fn)
        return { dispose() {} }
      },
      post: () => undefined
    },
    commands: { register: () => ({ dispose() {} }) },
    events: { on: () => ({ dispose() {} }) },
    host: {
      has: (method: string) => method === 'statusBar.update',
      call: async (method: string, params: any) => {
        if (method === 'statusBar.update') {
          statusUpdates.push({ text: params.text, tone: params.tone, tooltip: params.tooltip })
        }
        return { ok: true }
      }
    },
    log: () => undefined
  }

  const origDateNow = Date.now
  let fakeNow = realNow
  Date.now = () => fakeNow

  activate(mockOrca)
  try {
    const getState = rpcHandlers.get('getState')!
    const refreshRpc = rpcHandlers.get('refresh')!

    const warmState = (await getState(undefined)) as MetricsStatePayload
    assert.ok(warmState.active)
    assert.equal(warmState.cacheHealth.status, 'warm')
    assert.match(warmState.statusBarText, /% cache/)
    assert.doesNotMatch(warmState.statusBarText, /⚠Cold/)

    const updatesBeforeCold = statusUpdates.length
    assert.ok(updatesBeforeCold >= 1)

    // Advance time by 10 minutes -> session flips from warm to cold without any file change
    fakeNow = realNow + 10 * 60_000
    const coldState = (await refreshRpc(undefined)) as MetricsStatePayload
    assert.equal(coldState.cacheHealth.status, 'cold')
    assert.equal(coldState.cacheHealth.suggestCompact, true)
    assert.match(coldState.statusBarText, /⚠Cold/)
    assert.equal(coldState.statusBarTone, 'warning')
    assert.ok(statusUpdates.length > updatesBeforeCold, 'statusBar.update must fire on warm -> cold flip')
    const lastUpdate = statusUpdates[statusUpdates.length - 1]
    assert.match(lastUpdate.text, /⚠Cold/)
    assert.equal(lastUpdate.tone, 'warning')
    assert.match(lastUpdate.tooltip, /Cache likely expired/)
    assert.match(lastUpdate.tooltip, /try \/compact/)

    // Setting enableCacheExpiryWarning = false via settings.onDidChange immediately clears cold warning on status bar
    settingsStore.enableCacheExpiryWarning = false
    for (const fn of settingsListeners) fn()
    await new Promise((r) => setTimeout(r, 30))
    const clearedUpdate = statusUpdates[statusUpdates.length - 1]
    assert.match(clearedUpdate.text, /% cache/)
    assert.doesNotMatch(clearedUpdate.text, /⚠Cold/)
  } finally {
    Date.now = origDateNow
    deactivate()
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})

test('Live Session UI patches Cache Freshness card in place across warm -> expiring -> cold and renders turn cold badges', () => {
  const repoDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
  const i18nCode = fs.readFileSync(path.join(repoDir, 'panel', 'i18n.js'), 'utf8')
  const appCode = fs.readFileSync(path.join(repoDir, 'panel', 'app.js'), 'utf8')

  const makeNode = (id = '') => {
    const classes = new Set<string>()
    const attrs = new Map<string, string>()
    const node: any = {
      id,
      textContent: '',
      innerHTML: '',
      title: '',
      checked: false,
      style: { setProperty: () => undefined },
      dataset: {},
      children: [] as any[],
      className: '',
      parentNode: null as any,
      classList: {
        add: (...c: string[]) => c.forEach((x) => classes.add(x)),
        remove: (...c: string[]) => c.forEach((x) => classes.delete(x)),
        toggle: (c: string, force?: boolean) => {
          const on = force === undefined ? !classes.has(c) : Boolean(force)
          if (on) classes.add(c)
          else classes.delete(c)
          return on
        },
        contains: (c: string) => classes.has(c)
      },
      setAttribute: (k: string, v: string) => attrs.set(k, String(v)),
      getAttribute: (k: string) => attrs.get(k) ?? null,
      removeAttribute: (k: string) => attrs.delete(k),
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
      querySelectorAll: () => [],
      querySelector: () => null,
      appendChild: (c: any) => {
        c.parentNode = node
        node.children.push(c)
        return c
      },
      insertBefore: (c: any, ref: any) => {
        c.parentNode = node
        const idx = ref ? node.children.indexOf(ref) : -1
        if (idx >= 0) node.children.splice(idx, 0, c)
        else node.children.push(c)
        return c
      },
      remove: () => undefined
    }
    return node
  }

  const elements = new Map<string, any>()
  const getEl = (id: string) => {
    let n = elements.get(id)
    if (!n) {
      n = makeNode(id)
      elements.set(id, n)
    }
    return n
  }
  const docEl = makeNode('html')
  const sandbox: any = {
    URLSearchParams,
    console,
    Date,
    Math,
    Number,
    String,
    Array,
    Object,
    Map,
    Set,
    Promise,
    JSON,
    Intl,
    encodeURIComponent,
    setTimeout,
    clearTimeout,
    requestAnimationFrame: () => 0,
    cancelAnimationFrame: () => undefined,
    performance: { now: () => 0 },
    matchMedia: () => ({ matches: false, addEventListener: () => undefined, removeEventListener: () => undefined }),
    navigator: { language: 'en-US', languages: ['en-US'] },
    localStorage: { getItem: () => null, setItem: () => undefined },
    getComputedStyle: () => ({ getPropertyValue: () => '', visibility: 'visible', color: 'rgb(0,0,0)' }),
    document: {
      documentElement: docEl,
      title: '',
      hidden: false,
      visibilityState: 'visible',
      body: makeNode('body'),
      getElementById: getEl,
      querySelectorAll: () => [],
      createElement: () => makeNode(),
      addEventListener: () => undefined,
      removeEventListener: () => undefined
    },
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
    location: { search: '' },
    innerWidth: 340,
    innerHeight: 680
  }
  sandbox.window = sandbox
  sandbox.globalThis = sandbox

  vm.runInNewContext(i18nCode, sandbox, { filename: 'panel/i18n.js' })
  vm.runInNewContext(appCode, sandbox, { filename: 'panel/app.js' })

  const ui = sandbox.TurnMetricsUI
  const t0 = 1_700_000_000_000
  const sess = makeSession({
    updatedAt: t0,
    turns: [
      {
        turnIndex: 6,
        startedAt: t0 - 4000,
        endedAt: t0,
        input: 59_000,
        cached: 1_000,
        cacheWrite: 0,
        output: 1_000,
        reasoning: 0,
        ttftMs: 1200,
        genMs: 2500,
        durMs: 3700,
        tps: 78,
        live: false,
        cacheExpiredTokens: 58_400
      }
    ]
  })
  const warmHealth = computeCacheHealth(sess, { nowMs: t0 + 108_000, cacheTtlMinutes: 5, compactRecommendK: 50 })

  ui.render(
    {
      updatedAt: t0 + 108_000,
      focusedWorkspace: null,
      config: {
        clickOpenMode: 'sidebar',
        defaultPanelTab: 'live',
        popoverAutoClose: true,
        tokenScope: 'session',
        panelTheme: 'dark',
        language: 'en',
        showAgentPrefix: false,
        pollIntervalSec: 3,
        cacheTtlMinutes: 5,
        compactRecommendK: 50,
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
      },
      resolvedLanguage: 'en',
      selectedKey: sess.key,
      pinnedKey: null,
      followMode: 'workspace-recent',
      active: sess,
      cacheHealth: warmHealth,
      sessions: [sess],
      statusBarText: formatStatusBarText(sess, 'session', false, 'en', warmHealth),
      statusBarTone: 'accent'
    },
    { immediate: true }
  )

  try {
    // 1. Warm state rendered in Live card (state-differentiated, plain copy without TTL/冷发)
    assert.equal(getEl('cacheHealthCard').style.display, 'flex')
    assert.match(getEl('chStatusText').textContent, /Cache Warm · ~3m 12s left/)
    assert.equal(getEl('chTtlNote').textContent, 'Est. 5m · 50k')
    assert.match(getEl('chConfigBtn').title, /local logs/)
    assert.match(getEl('chResendText').textContent, /Est\. prompt resend 61\.7k tokens \(reply soon to keep cache\)/)
    assert.match(getEl('chCostText').textContent, /Hit ~\$0\.02 · Expired ~\$0\.19/)
    assert.equal(getEl('chAdviceBanner').style.display, 'none')

    // 2. Client-side tick transitions warm -> expiring -> cold with objective threshold banner
    ui.renderCacheHealth(warmHealth, t0 + 258_000) // 42s remaining -> expiring
    assert.match(getEl('chStatusText').textContent, /Cache Expiring · ~42s left/)
    assert.match(getEl('chResendText').textContent, /If expired, next reply recomputes ~61\.7k tokens/)
    assert.match(getEl('chCostText').textContent, /Recompute ~\$0\.19 \(vs ~\$0\.02 hit\)/)
    assert.equal(getEl('chAdviceBanner').style.display, 'flex')
    assert.equal(getEl('chAdviceText').textContent, 'Above 50k alert threshold — run /compact or start a new chat to save quota')

    ui.renderCacheHealth(warmHealth, t0 + 12 * 60_000) // idle 12m -> cold
    assert.match(getEl('chStatusText').textContent, /Cache Likely Expired · Idle 12m/)
    assert.match(getEl('chResendText').textContent, /Replying now may recompute ~61\.7k tokens/)
    assert.match(getEl('chCostText').textContent, /Recompute ~\$0\.19 \(vs ~\$0\.02 hit\)/)
    assert.equal(getEl('mCache').textContent, '⚠Cold')
    assert.equal(getEl('chAdviceBanner').style.display, 'flex')

    // 3. Post-hoc turn badge & header summary (honest non-definitive wording)
    assert.equal(getEl('turnMissSummary').style.display, 'inline-flex')
    assert.match(getEl('turnMissSummary').textContent, /⚠ 1 likely miss · 58\.4k/)
    const row = getEl('turnList').children[0]
    assert.equal(row._refs.coldBadge.style.display, 'inline-flex')
    assert.equal(row._refs.coldBadge.textContent, 'Likely miss 58.4k')

    // 3b. Running state in ZH & EN + Auto 10m Antigravity/Gemini header pill + provider tooltip
    const runningHealth = computeCacheHealth(
      { ...sess, source: 'antigravity', model: 'gemini-2.5-pro', running: true },
      { nowMs: t0 + 5_000, cacheTtlMinutes: 0, compactRecommendK: 120 }
    )
    ui.renderCacheHealth(runningHealth)
    assert.equal(getEl('chStatusText').textContent, 'Active · Cache Hot')
    assert.equal(getEl('chTtlNote').textContent, 'Auto 10m · 120k')
    assert.match(getEl('chConfigBtn').title, /Auto 10m estimate for Gemini/)
    assert.match(getEl('chResendText').textContent, /reuses cache while active/)
    assert.match(getEl('chCostText').textContent, /Hit ~<\$0\.01 · Expired ~\$0\.08/)

    ui.applyPanelLanguage('zh', 'zh')
    ui.renderCacheHealth(runningHealth)
    assert.equal(getEl('chStatusText').textContent, '正在对话 · 缓存热')
    assert.equal(getEl('chTtlNote').textContent, '自动 10m · 阈值 120k')
    assert.match(getEl('chConfigBtn').title, /模型厂家 Gemini 自动采用 10 分钟保鲜估算/)
    assert.match(getEl('chConfigBtn').title, /本机真实日志/)
    assert.match(getEl('chResendText').textContent, /预计复用量 61\.7k tokens（继续聊可直接复用缓存）/)
    assert.match(getEl('chCostText').textContent, /命中约 <\$0\.01 · 过期重算约 \$0\.08/)

    // 3b-2. DeepSeek 60m Auto badge + tooltip in ZH & EN
    const deepseekHealth = computeCacheHealth(
      { ...sess, source: 'opencode', model: 'openrouter/deepseek/deepseek-v4.1-flash', running: false },
      { nowMs: t0 + 120_000, cacheTtlMinutes: 0, compactRecommendK: 120 }
    )
    ui.renderCacheHealth(deepseekHealth, t0 + 120_000)
    assert.equal(getEl('chTtlNote').textContent, '自动 60m · 阈值 120k')
    assert.match(getEl('chConfigBtn').title, /模型厂家 DeepSeek 自动采用 60 分钟保鲜估算/)
    assert.match(getEl('chStatusText').textContent, /缓存有效 · 约剩 58m/)
    ui.applyPanelLanguage('en', 'en')
    ui.renderCacheHealth(deepseekHealth, t0 + 120_000)
    assert.equal(getEl('chTtlNote').textContent, 'Auto 60m · 120k')
    assert.match(getEl('chConfigBtn').title, /Auto 60m estimate for DeepSeek/)
    assert.doesNotMatch(getEl('chConfigBtn').title, CJK_RE)
    assert.match(getEl('chStatusText').textContent, /Cache Warm · ~58m left/)
    ui.applyPanelLanguage('zh', 'zh')

    // 3c. Inline editor opens with current config and background ticks do NOT clobber typed input
    ui.setChConfigEditorOpen(true)
    assert.equal(getEl('chConfigEditor').style.display, 'flex')
    getEl('chCompactInput').value = '85'
    getEl('chTtlInput').value = '12'
    ui.renderCacheHealth(runningHealth)
    assert.equal(getEl('chCompactInput').value, '85', 'background tick must not overwrite user input')
    assert.equal(getEl('chTtlInput').value, '12', 'background tick must not overwrite user input')
    ui.setChConfigEditorOpen(false)
    assert.equal(getEl('chConfigEditor').style.display, 'none')
    ui.applyPanelLanguage('en', 'en')

    // 4. Disabling enableCacheExpiryWarning hides card, hides turn cache-miss badges, and updates toggle button
    const toggledOffHealth = computeCacheHealth(sess, {
      nowMs: t0 + 12 * 60_000,
      enableCacheExpiryWarning: false,
      cacheTtlMinutes: 5,
      compactRecommendK: 50
    })
    ui.render(
      {
        updatedAt: t0 + 12 * 60_000,
        focusedWorkspace: null,
        config: {
          clickOpenMode: 'sidebar',
          defaultPanelTab: 'live',
          popoverAutoClose: true,
          tokenScope: 'session',
          panelTheme: 'dark',
          language: 'en',
          showAgentPrefix: false,
          pollIntervalSec: 3,
          enableCacheExpiryWarning: false,
          cacheTtlMinutes: 5,
          compactRecommendK: 50,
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
        },
        resolvedLanguage: 'en',
        selectedKey: sess.key,
        pinnedKey: null,
        followMode: 'workspace-recent',
        active: sess,
        cacheHealth: toggledOffHealth,
        sessions: [sess],
        statusBarText: formatStatusBarText(sess, 'session', false, 'en', toggledOffHealth),
        statusBarTone: 'neutral'
      },
      { immediate: true }
    )
    assert.equal(getEl('cacheHealthCard').style.display, 'none')
    assert.equal(getEl('turnMissSummary').style.display, 'none')
    assert.equal(getEl('turnList').children[0]._refs.coldBadge.style.display, 'none')
    assert.equal(getEl('cacheAlertToggleBtn').textContent, 'Cache Alert: Off')
    assert.equal(getEl('cacheAlertToggleBtn').classList.contains('on'), false)
  } finally {
    ui.disposePanel()
  }
})

test('worker setCacheExpiryWarningEnabled RPC and settings.onDidChange toggle status bar, tooltip, and panel state cleanly', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tm-toggle-rpc-'))
  const realNow = Date.now()
  const turnTs = realNow - 10 * 60_000 // 10m ago -> cold when enabled
  const piFile = path.join(tmpDir, 'sess-toggle.jsonl')
  fs.writeFileSync(
    piFile,
    [
      JSON.stringify({ type: 'session', cwd: tmpDir }),
      JSON.stringify({
        type: 'message',
        timestamp: new Date(turnTs - 2000).toISOString(),
        message: { role: 'user', content: 'Toggle test', timestamp: turnTs - 2000 }
      }),
      JSON.stringify({
        type: 'message',
        timestamp: new Date(turnTs).toISOString(),
        message: {
          role: 'assistant',
          model: 'claude-sonnet-4-5',
          timestamp: turnTs,
          durationMs: 2000,
          usage: { input: 2000, cacheRead: 58_000, cacheWrite: 0, output: 1000, reasoning: 0 }
        }
      })
    ].join('\n') + '\n',
    'utf8'
  )
  fs.utimesSync(piFile, turnTs / 1000, turnTs / 1000)

  const settingsStore: Record<string, unknown> = {
    language: 'en',
    enableCacheExpiryWarning: true,
    cacheTtlMinutes: 5,
    compactRecommendK: 50,
    piSessionsPath: tmpDir,
    enableAntigravity: false,
    enableClaude: false,
    enableCodex: false,
    enableOpenCode: false,
    enableGemini: false,
    enablePi: true,
    enableHermes: false,
    enableDsh: false,
    enableZcode: false,
    enableCopilot: false,
    enableOmp: false,
    enablePrimeAgent: false,
    enableOpenClaw: false,
    enableQoder: false,
    enableKimi: false,
    enableMuse: false,
    enableDevin: false,
    enableJcode: false,
    enableDroid: false,
    enableQwenCode: false
  }
  const rpcHandlers = new Map<string, (input: unknown) => Promise<unknown>>()
  const settingsListeners: Array<() => void> = []
  const statusUpdates: Array<{ text: string; tone: string; tooltip: string }> = []

  const mockOrca: any = {
    api: { major: 1, minor: 10 },
    settings: {
      get: async () => ({ ...settingsStore }),
      set: async (k: string, v: unknown) => {
        settingsStore[k] = v
      },
      onDidChange: (fn: () => void) => {
        settingsListeners.push(fn)
        return { dispose() {} }
      }
    },
    panels: {
      handle: (name: string, fn: (input: unknown) => Promise<unknown>) => {
        rpcHandlers.set(name, fn)
        return { dispose() {} }
      },
      post: () => undefined
    },
    commands: { register: () => ({ dispose() {} }) },
    events: { on: () => ({ dispose() {} }) },
    host: {
      has: (method: string) => method === 'statusBar.update',
      call: async (method: string, params: any) => {
        if (method === 'statusBar.update') {
          statusUpdates.push({ text: params.text, tone: params.tone, tooltip: params.tooltip })
        }
        return { ok: true }
      }
    },
    log: () => undefined
  }

  activate(mockOrca)
  try {
    const getState = rpcHandlers.get('getState')!
    const setToggle = rpcHandlers.get('setCacheExpiryWarningEnabled')!
    assert.ok(setToggle)

    const initial = (await getState(undefined)) as MetricsStatePayload
    assert.equal(initial.config.enableCacheExpiryWarning, true)
    assert.equal(initial.cacheHealth.status, 'cold')
    assert.match(initial.statusBarText, /⚠Cold/)
    assert.match(statusUpdates[statusUpdates.length - 1].tooltip, /Cache likely expired/)

    // Turn OFF via RPC -> persists to settings and immediately restores clean status bar & tooltip
    const offState = (await setToggle({ enabled: false })) as MetricsStatePayload
    assert.equal(settingsStore.enableCacheExpiryWarning, false)
    assert.equal(offState.config.enableCacheExpiryWarning, false)
    assert.equal(offState.cacheHealth.enabled, false)
    assert.equal(offState.cacheHealth.status, 'disabled')
    assert.match(offState.statusBarText, /% cache/)
    assert.doesNotMatch(offState.statusBarText, /⚠Cold/)
    const barOff = statusUpdates[statusUpdates.length - 1]
    assert.doesNotMatch(barOff.text, /⚠Cold/)
    assert.doesNotMatch(barOff.tooltip, /Cache likely expired|Cache warm|Cache expiring/)
    assert.doesNotMatch(barOff.text, CJK_RE)
    assert.doesNotMatch(barOff.tooltip, CJK_RE)
    assert.ok(barOff.text.length <= STATUS_BAR_TEXT_MAX_LEN)
    assert.ok(barOff.tooltip.length <= STATUS_BAR_TOOLTIP_MAX_LEN)

    // Turn back ON via Orca Settings (settings.onDidChange) -> immediately re-enables cold warning
    settingsStore.enableCacheExpiryWarning = true
    for (const fn of settingsListeners) fn()
    await new Promise((r) => setTimeout(r, 30))
    const barBackOn = statusUpdates[statusUpdates.length - 1]
    assert.match(barBackOn.text, /⚠Cold/)
    assert.match(barBackOn.tooltip, /Cache likely expired/)
    assert.equal(barBackOn.tone, 'warning')
  } finally {
    deactivate()
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})

test('regression: file adapter cache hits recompute running dynamically and worker transitions running -> warm -> expiring -> cold without file changes', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tm-running-lifecycle-'))
  const realNow = Date.now()
  const freshMtime = realNow - 1000 // 1s ago -> initially running: true!

  const piFile = path.join(tmpDir, 'sess-fresh.jsonl')
  fs.writeFileSync(
    piFile,
    [
      JSON.stringify({ type: 'session', cwd: tmpDir }),
      JSON.stringify({
        type: 'message',
        timestamp: new Date(freshMtime - 2000).toISOString(),
        message: { role: 'user', content: 'Implement feature', timestamp: freshMtime - 2000 }
      }),
      JSON.stringify({
        type: 'message',
        timestamp: new Date(freshMtime).toISOString(),
        message: {
          role: 'assistant',
          model: 'claude-sonnet-4-5',
          timestamp: freshMtime,
          durationMs: 1800,
          usage: { input: 2000, cacheRead: 58_000, cacheWrite: 0, output: 1000, reasoning: 0 }
        }
      })
    ].join('\n') + '\n',
    'utf8'
  )
  fs.utimesSync(piFile, freshMtime / 1000, freshMtime / 1000)

  const claudeFile = path.join(tmpDir, 'claude-fresh.jsonl')
  fs.writeFileSync(
    claudeFile,
    [
      JSON.stringify({ type: 'user', timestamp: new Date(freshMtime - 2000).toISOString(), message: { content: 'hi' } }),
      JSON.stringify({
        type: 'assistant',
        timestamp: new Date(freshMtime).toISOString(),
        message: {
          id: 'm1',
          model: 'claude-sonnet-4-5',
          usage: { input_tokens: 1000, cache_read_input_tokens: 5000, output_tokens: 200 }
        }
      })
    ].join('\n') + '\n',
    'utf8'
  )
  fs.utimesSync(claudeFile, freshMtime / 1000, freshMtime / 1000)

  const codexFile = path.join(tmpDir, 'codex-fresh.jsonl')
  fs.writeFileSync(
    codexFile,
    [
      JSON.stringify({ type: 'session_meta', timestamp: new Date(freshMtime - 3000).toISOString(), payload: { session_id: 'cdx-1', cwd: tmpDir } }),
      JSON.stringify({ type: 'event_msg', timestamp: new Date(freshMtime - 2000).toISOString(), payload: { type: 'user_message', message: 'hello' } }),
      JSON.stringify({
        type: 'token_usage_record',
        timestamp: new Date(freshMtime).toISOString(),
        payload: {
          usage: { input_tokens: 6000, cached_input_tokens: 5000, output_tokens: 200 },
          thread_token_usage: { total_tokens: 6200 }
        }
      })
    ].join('\n') + '\n',
    'utf8'
  )
  fs.utimesSync(codexFile, freshMtime / 1000, freshMtime / 1000)

  const geminiFile = path.join(tmpDir, 'gemini-fresh.json')
  fs.writeFileSync(
    geminiFile,
    JSON.stringify({
      sessionId: 'gem-1',
      startTime: new Date(freshMtime - 3000).toISOString(),
      messages: [
        { type: 'user', timestamp: new Date(freshMtime - 2000).toISOString(), content: 'hello' },
        {
          type: 'gemini',
          timestamp: new Date(freshMtime).toISOString(),
          model: 'gemini-2.5-pro',
          tokens: { input: 6000, cached: 5000, output: 200, thoughts: 0 }
        }
      ]
    }),
    'utf8'
  )
  fs.utimesSync(geminiFile, freshMtime / 1000, freshMtime / 1000)

  const hermesFile = path.join(tmpDir, 'hermes-fresh.jsonl')
  fs.writeFileSync(
    hermesFile,
    [
      JSON.stringify({ type: 'session', session_id: 'hrm-1', cwd: tmpDir, timestamp: new Date(freshMtime - 3000).toISOString() }),
      JSON.stringify({ role: 'user', content: 'hello', timestamp: new Date(freshMtime - 2000).toISOString() }),
      JSON.stringify({
        role: 'assistant',
        model: 'claude-sonnet-4-5',
        timestamp: new Date(freshMtime).toISOString(),
        usage: { input_tokens: 1000, cache_read_tokens: 5000, output_tokens: 200 }
      })
    ].join('\n') + '\n',
    'utf8'
  )
  fs.utimesSync(hermesFile, freshMtime / 1000, freshMtime / 1000)

  const origDateNow = Date.now
  let fakeNow = realNow
  Date.now = () => fakeNow

  try {
    // 1. Direct cache-hit check across file-based adapters (no file writes between calls)
    assert.equal(parsePiFile(piFile, freshMtime)?.running, true)
    assert.equal(parseClaudeFile(claudeFile, freshMtime)?.running, true)
    assert.equal(parseCodexFile(codexFile, freshMtime)?.running, true)
    assert.equal(parseGeminiFile(geminiFile, freshMtime)?.running, true)
    assert.equal(parseHermesFile(hermesFile, freshMtime)?.running, true)

    fakeNow = realNow + 15_000
    assert.equal(parsePiFile(piFile, freshMtime)?.running, false, 'pi cache hit must recompute running=false')
    assert.equal(parseClaudeFile(claudeFile, freshMtime)?.running, false, 'claude cache hit must recompute running=false')
    assert.equal(parseCodexFile(codexFile, freshMtime)?.running, false, 'codex cache hit must recompute running=false')
    assert.equal(parseGeminiFile(geminiFile, freshMtime)?.running, false, 'gemini cache hit must recompute running=false')
    assert.equal(parseHermesFile(hermesFile, freshMtime)?.running, false, 'hermes cache hit must recompute running=false')

    // 2. Full worker lifecycle with host runningPrefixes working -> idle (no cache poisoning!)
    fakeNow = realNow
    let hostWorking = true
    const rpcHandlers = new Map<string, (input: unknown) => Promise<unknown>>()
    const statusUpdates: Array<{ text: string; tone: string; tooltip: string }> = []

    const mockOrca: any = {
      api: { major: 1, minor: 10 },
      settings: {
        get: async () => ({
          language: 'en',
          cacheTtlMinutes: 5,
          compactRecommendK: 50,
          piSessionsPath: tmpDir,
          enableAntigravity: false,
          enableClaude: false,
          enableCodex: false,
          enableOpenCode: false,
          enableGemini: false,
          enablePi: true,
          enableHermes: false,
    enableDsh: false,
    enableZcode: false,
    enableCopilot: false,
    enableOmp: false,
    enablePrimeAgent: false,
    enableOpenClaw: false,
    enableQoder: false,
    enableKimi: false,
    enableMuse: false,
    enableDevin: false,
    enableJcode: false,
    enableDroid: false,
    enableQwenCode: false
        }),
        set: async () => undefined,
        onDidChange: () => ({ dispose() {} })
      },
      panels: {
        handle: (name: string, fn: (input: unknown) => Promise<unknown>) => {
          rpcHandlers.set(name, fn)
          return { dispose() {} }
        },
        post: () => undefined
      },
      commands: { register: () => ({ dispose() {} }) },
      events: { on: () => ({ dispose() {} }) },
      host: {
        has: (method: string) => method === 'statusBar.update' || method === 'agents.list',
        call: async (method: string, params: any) => {
          if (method === 'agents.list') {
            return {
              agents: hostWorking
                ? [{ sessionId: 'sess-fresh', state: 'working' }]
                : [{ sessionId: 'sess-fresh', state: 'idle' }]
            }
          }
          if (method === 'statusBar.update') {
            statusUpdates.push({ text: params.text, tone: params.tone, tooltip: params.tooltip })
          }
          return { ok: true }
        }
      },
      log: () => undefined
    }

    activate(mockOrca)
    try {
      const refreshRpc = rpcHandlers.get('refresh')!

      // T=0s: both mtime (<8s) and host working -> running
      const sRunning = (await refreshRpc(undefined)) as MetricsStatePayload
      assert.equal(sRunning.active?.running, true)
      assert.equal(sRunning.cacheHealth.status, 'running')
      assert.equal(sRunning.statusBarTone, 'success')

      // T=20s: host still working -> still running, even past 8s mtime
      fakeNow = realNow + 20_000
      const sHostRunning = (await refreshRpc(undefined)) as MetricsStatePayload
      assert.equal(sHostRunning.active?.running, true)
      assert.equal(sHostRunning.cacheHealth.status, 'running')

      // T=30s: host becomes idle -> MUST transition to warm (adapter cache was NOT poisoned!)
      hostWorking = false
      fakeNow = realNow + 30_000
      const sWarm = (await refreshRpc(undefined)) as MetricsStatePayload
      assert.equal(sWarm.active?.running, false)
      assert.equal(sWarm.cacheHealth.status, 'warm')

      // T=255s: ~44s remaining -> expiring + suggestCompact
      fakeNow = realNow + 255_000
      const sExpiring = (await refreshRpc(undefined)) as MetricsStatePayload
      assert.equal(sExpiring.cacheHealth.status, 'expiring')
      assert.equal(sExpiring.cacheHealth.suggestCompact, true)

      // T=360s: idle > 5m -> cold + ⚠Cold status bar update
      fakeNow = realNow + 360_000
      const sCold = (await refreshRpc(undefined)) as MetricsStatePayload
      assert.equal(sCold.cacheHealth.status, 'cold')
      assert.equal(sCold.statusBarTone, 'warning')
      assert.match(sCold.statusBarText, /⚠Cold/)
      const lastBar = statusUpdates[statusUpdates.length - 1]
      assert.match(lastBar.text, /⚠Cold/)
      assert.equal(lastBar.tone, 'warning')
    } finally {
      deactivate()
    }
  } finally {
    Date.now = origDateNow
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})

test('regression: worker getState refreshes stale updatedAt/cacheHealth and panel local re-renders do not drift cacheHealthClockOffset', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tm-getstate-fresh-'))
  const realNow = Date.now()
  const turnTs = realNow - 60_000 // 1m ago -> warm
  const piFile = path.join(tmpDir, 'sess-getstate.jsonl')
  fs.writeFileSync(
    piFile,
    [
      JSON.stringify({ type: 'session', cwd: tmpDir }),
      JSON.stringify({
        type: 'message',
        timestamp: new Date(turnTs - 1500).toISOString(),
        message: { role: 'user', content: 'Check getState', timestamp: turnTs - 1500 }
      }),
      JSON.stringify({
        type: 'message',
        timestamp: new Date(turnTs).toISOString(),
        message: {
          role: 'assistant',
          model: 'claude-sonnet-4-5',
          timestamp: turnTs,
          durationMs: 1500,
          usage: { input: 2000, cacheRead: 58_000, cacheWrite: 0, output: 1000, reasoning: 0 }
        }
      })
    ].join('\n') + '\n',
    'utf8'
  )
  fs.utimesSync(piFile, turnTs / 1000, turnTs / 1000)

  const rpcHandlers = new Map<string, (input: unknown) => Promise<unknown>>()
  const statusUpdates: Array<{ text: string; tone: string }> = []
  const mockOrca: any = {
    api: { major: 1, minor: 10 },
    settings: {
      get: async () => ({
        language: 'en',
        pollIntervalSec: 60,
        cacheTtlMinutes: 5,
        compactRecommendK: 50,
        piSessionsPath: tmpDir,
        enableAntigravity: false,
        enableClaude: false,
        enableCodex: false,
        enableOpenCode: false,
        enableGemini: false,
        enablePi: true,
        enableHermes: false,
    enableDsh: false,
    enableZcode: false,
    enableCopilot: false,
    enableOmp: false,
    enablePrimeAgent: false,
    enableOpenClaw: false,
    enableQoder: false,
    enableKimi: false,
    enableMuse: false,
    enableDevin: false,
    enableJcode: false,
    enableDroid: false,
    enableQwenCode: false
      }),
      set: async () => undefined,
      onDidChange: () => ({ dispose() {} })
    },
    panels: {
      handle: (name: string, fn: (input: unknown) => Promise<unknown>) => {
        rpcHandlers.set(name, fn)
        return { dispose() {} }
      },
      post: () => undefined
    },
    commands: { register: () => ({ dispose() {} }) },
    events: { on: () => ({ dispose() {} }) },
    host: {
      has: (method: string) => method === 'statusBar.update',
      call: async (method: string, params: any) => {
        if (method === 'statusBar.update') {
          statusUpdates.push({ text: params.text, tone: params.tone })
        }
        return { ok: true }
      }
    },
    log: () => undefined
  }

  const origDateNow = Date.now
  let fakeNow = realNow
  Date.now = () => fakeNow

  activate(mockOrca)
  try {
    const getState = rpcHandlers.get('getState')!
    const s1 = (await getState(undefined)) as MetricsStatePayload
    assert.equal(s1.cacheHealth.status, 'warm')
    assert.equal(s1.updatedAt, realNow)

    // Advance 6 minutes WITHOUT calling refresh -> getState must return fresh updatedAt & cold cacheHealth
    fakeNow = realNow + 6 * 60_000
    const s2 = (await getState(undefined)) as MetricsStatePayload
    assert.equal(s2.updatedAt, fakeNow)
    assert.equal(s2.cacheHealth.status, 'cold')
    assert.match(s2.statusBarText, /⚠Cold/)
    assert.equal(statusUpdates[statusUpdates.length - 1].tone, 'warning')
  } finally {
    Date.now = origDateNow
    deactivate()
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }

  // Panel side: local re-renders (e.g. lang switch) with stale state.updatedAt must NOT snap countdown backward
  const repoDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
  const i18nCode = fs.readFileSync(path.join(repoDir, 'panel', 'i18n.js'), 'utf8')
  const appCode = fs.readFileSync(path.join(repoDir, 'panel', 'app.js'), 'utf8')

  const makeNode = (id = '') => {
    const classes = new Set<string>()
    const attrs = new Map<string, string>()
    const node: any = {
      id,
      textContent: '',
      innerHTML: '',
      title: '',
      checked: false,
      style: { setProperty: () => undefined },
      dataset: {},
      children: [] as any[],
      className: '',
      parentNode: null as any,
      classList: {
        add: (...c: string[]) => c.forEach((x) => classes.add(x)),
        remove: (...c: string[]) => c.forEach((x) => classes.delete(x)),
        toggle: (c: string, force?: boolean) => {
          const on = force === undefined ? !classes.has(c) : Boolean(force)
          if (on) classes.add(c)
          else classes.delete(c)
          return on
        },
        contains: (c: string) => classes.has(c)
      },
      setAttribute: (k: string, v: string) => attrs.set(k, String(v)),
      getAttribute: (k: string) => attrs.get(k) ?? null,
      removeAttribute: (k: string) => attrs.delete(k),
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
      querySelectorAll: () => [],
      querySelector: () => null,
      appendChild: (c: any) => {
        c.parentNode = node
        node.children.push(c)
        return c
      },
      insertBefore: (c: any, ref: any) => {
        c.parentNode = node
        const idx = ref ? node.children.indexOf(ref) : -1
        if (idx >= 0) node.children.splice(idx, 0, c)
        else node.children.push(c)
        return c
      },
      remove: () => undefined
    }
    return node
  }

  const elements = new Map<string, any>()
  const getEl = (id: string) => {
    let n = elements.get(id)
    if (!n) {
      n = makeNode(id)
      elements.set(id, n)
    }
    return n
  }

  let panelNow = 1_700_000_180_000
  class FakeDate extends Date {
    static override now() {
      return panelNow
    }
  }
  const docEl = makeNode('html')
  const sandbox: any = {
    URLSearchParams,
    console,
    Date: FakeDate,
    Math,
    Number,
    String,
    Array,
    Object,
    Map,
    Set,
    Promise,
    JSON,
    Intl,
    encodeURIComponent,
    setTimeout,
    clearTimeout,
    requestAnimationFrame: () => 0,
    cancelAnimationFrame: () => undefined,
    performance: { now: () => 0 },
    matchMedia: () => ({ matches: false, addEventListener: () => undefined, removeEventListener: () => undefined }),
    navigator: { language: 'en-US', languages: ['en-US'] },
    localStorage: { getItem: () => null, setItem: () => undefined },
    getComputedStyle: () => ({ getPropertyValue: () => '', visibility: 'visible', color: 'rgb(0,0,0)' }),
    document: {
      documentElement: docEl,
      title: '',
      hidden: false,
      visibilityState: 'visible',
      body: makeNode('body'),
      getElementById: getEl,
      querySelectorAll: () => [],
      createElement: () => makeNode(),
      addEventListener: () => undefined,
      removeEventListener: () => undefined
    },
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
    location: { search: '' },
    innerWidth: 340,
    innerHeight: 680
  }
  sandbox.window = sandbox
  sandbox.globalThis = sandbox

  vm.runInNewContext(i18nCode, sandbox, { filename: 'panel/i18n.js' })
  vm.runInNewContext(appCode, sandbox, { filename: 'panel/app.js' })

  const ui = sandbox.TurnMetricsUI
  const t0 = 1_700_000_000_000
  const sess = makeSession({ updatedAt: t0 })
  const warmAt3m = computeCacheHealth(sess, { nowMs: panelNow, cacheTtlMinutes: 5, compactRecommendK: 50 })
  const initialPayload = {
    updatedAt: panelNow,
    focusedWorkspace: null,
    config: {
      clickOpenMode: 'sidebar',
      defaultPanelTab: 'live',
      popoverAutoClose: true,
      tokenScope: 'session',
      panelTheme: 'dark',
      language: 'en',
      showAgentPrefix: false,
      pollIntervalSec: 3,
      cacheTtlMinutes: 5,
      compactRecommendK: 50,
      opencodeDbPath: '',
      piSessionsPath: '',
      hermesStatePath: '',
      enabledSources: { antigravity: true, claude: true, codex: true, opencode: true, gemini: true, pi: true, hermes: true }
    },
    resolvedLanguage: 'en',
    selectedKey: sess.key,
    pinnedKey: null,
    followMode: 'workspace-recent',
    active: sess,
    cacheHealth: warmAt3m,
    sessions: [sess],
    statusBarText: formatStatusBarText(sess, 'session', false, 'en', warmAt3m),
    statusBarTone: 'accent'
  }

  try {
    ui.render(initialPayload, { immediate: true })
    assert.match(getEl('chStatusText').textContent, /Cache Warm · ~2m left/)

    // Advance client clock 150s -> now 5m30s idle (cold)
    panelNow += 150_000
    ui.renderCacheHealth(warmAt3m)
    assert.match(getEl('chStatusText').textContent, /Cache Likely Expired · Idle 5m/)

    // Simulate local re-render with stale updatedAt (e.g., langBtn / locale.host)
    ui.applyPanelLanguage('zh', 'zh')
    ui.render({ ...initialPayload, resolvedLanguage: 'zh' }, { immediate: true, preserveClockOffset: true })
    assert.match(getEl('chStatusText').textContent, /缓存可能已过期 · 已间隔 5m/)

    // Even without explicit preserveClockOffset, same state.updatedAt must not drift clock offset
    ui.render({ ...initialPayload, resolvedLanguage: 'en' }, { immediate: true })
    assert.match(getEl('chStatusText').textContent, /Cache Likely Expired · Idle 5m/)
  } finally {
    ui.disposePanel()
  }
})

test('regression: Hermes DB synthetic distributeByWeights turns do not trigger false-positive cacheExpiredTokens', () => {
  const req = createRequire(import.meta.url)
  const { DatabaseSync } = req('node:sqlite') as { DatabaseSync: new (p: string) => any }
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tm-hermes-synth-'))
  const dbPath = path.join(tmpDir, 'state.db')

  try {
    const db = new DatabaseSync(dbPath)
    db.exec(`
      CREATE TABLE sessions (
        id TEXT PRIMARY KEY,
        title TEXT,
        model TEXT,
        cwd TEXT,
        started_at INTEGER,
        ended_at INTEGER,
        last_activity_at INTEGER,
        input_tokens INTEGER,
        cache_read_tokens INTEGER,
        output_tokens INTEGER
      );
      CREATE TABLE messages (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        session_id TEXT,
        role TEXT,
        content TEXT,
        timestamp INTEGER,
        token_count INTEGER
      );
    `)

    const now = Date.now()
    // Session totals with <50% average cache rate and no per-message usage columns -> triggers distributeByWeights
    db.prepare(
      `INSERT INTO sessions (id, title, model, cwd, started_at, ended_at, last_activity_at, input_tokens, cache_read_tokens, output_tokens)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run('h-synth-1', 'Weighted Hermes', 'claude-sonnet-4-5', tmpDir, now - 60_000, now - 10_000, now - 10_000, 90_000, 10_000, 3_000)

    const insMsg = db.prepare(
      `INSERT INTO messages (session_id, role, content, timestamp, token_count) VALUES (?, ?, ?, ?, ?)`
    )
    insMsg.run('h-synth-1', 'user', 'Turn 1', now - 50_000, 100)
    insMsg.run('h-synth-1', 'assistant', 'Resp 1', now - 45_000, 1000)
    insMsg.run('h-synth-1', 'user', 'Turn 2', now - 35_000, 100)
    insMsg.run('h-synth-1', 'assistant', 'Resp 2', now - 30_000, 1000)
    insMsg.run('h-synth-1', 'user', 'Turn 3', now - 20_000, 100)
    insMsg.run('h-synth-1', 'assistant', 'Resp 3', now - 10_000, 1000)
    db.close()

    const sessions = scanHermesDb(dbPath, 10)
    assert.equal(sessions.length, 1)
    assert.equal(sessions[0].turns.length, 3)
    for (const t of sessions[0].turns) {
      assert.equal(
        t.cacheExpiredTokens,
        undefined,
        `Synthetic weighted Hermes turn #${t.turnIndex} must not be flagged as cache expiry`
      )
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})

test('regression: 1-day-old idle/waiting/cross-workspace sessions never report running=true or Cache Hot', async () => {
  const req = createRequire(import.meta.url)
  const { DatabaseSync } = req('node:sqlite') as { DatabaseSync: new (p: string) => any }
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tm-stale-running-'))
  const nowMs = Date.now()
  const oneDayAgo = nowMs - 26 * 3_600_000

  try {
    // 1. OpenCode session with unclosed time_busy > time_idle from 1 day ago must NOT report running=true
    const ocDbPath = path.join(tmpDir, 'opencode.db')
    const db = new DatabaseSync(ocDbPath)
    db.exec(`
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
        session_id TEXT,
        type TEXT,
        time_created INTEGER,
        time_updated INTEGER,
        data TEXT
      );
    `)
    db.prepare(
      `INSERT INTO session (id, directory, title, model, time_updated, time_busy, time_idle) VALUES (?, ?, ?, ?, ?, ?, ?)`
    ).run('oc-aborted', tmpDir, 'Aborted turn', 'claude-sonnet-4-5', oneDayAgo, oneDayAgo, oneDayAgo - 5000)
    db.prepare(
      `INSERT INTO message (id, session_id, type, time_created, time_updated, data) VALUES (?, ?, ?, ?, ?, ?)`
    ).run('m1', 'oc-aborted', 'user', oneDayAgo - 3000, oneDayAgo - 3000, JSON.stringify({ role: 'user' }))
    db.prepare(
      `INSERT INTO message (id, session_id, type, time_created, time_updated, data) VALUES (?, ?, ?, ?, ?, ?)`
    ).run(
      'm2',
      'oc-aborted',
      'assistant',
      oneDayAgo - 2000,
      oneDayAgo,
      JSON.stringify({
        role: 'assistant',
        modelID: 'claude-sonnet-4-5',
        time: { created: oneDayAgo - 2000, completed: oneDayAgo },
        tokens: { input: 2000, output: 800, cache: { read: 55_000, write: 0 } }
      })
    )
    db.close()

    const ocSessions = scanOpenCodeSessions(tmpDir, ocDbPath, 10)
    assert.equal(ocSessions.length, 1)
    assert.equal(ocSessions[0].running, false, 'Stale unclosed OpenCode time_busy must not report running=true')

    // 2. Antigravity session whose .db was checkpointed just now while transcript.jsonl is 1 day old must NOT report running=true
    const agyConvId = '51dbd41f-4c21-4218-a6fe-526949714c10'
    const agyLogsDir = path.join(tmpDir, 'brain', agyConvId, '.system_generated', 'logs')
    const agyConvDir = path.join(tmpDir, 'conversations')
    fs.mkdirSync(agyLogsDir, { recursive: true })
    fs.mkdirSync(agyConvDir, { recursive: true })
    const agyTranscript = path.join(agyLogsDir, 'transcript.jsonl')
    fs.writeFileSync(
      agyTranscript,
      [
        JSON.stringify({ type: 'USER_INPUT', step_index: 0, created_at: new Date(oneDayAgo - 4000).toISOString(), text: '<USER_REQUEST>你好</USER_REQUEST>' }),
        JSON.stringify({
          type: 'PLANNER_RESPONSE',
          step_index: 1,
          created_at: new Date(oneDayAgo).toISOString(),
          model: 'gemini-4-hydrogen-high',
          input_tokens: 2000,
          cache_read_tokens: 55_000,
          output_tokens: 400
        })
      ].join('\n') + '\n',
      'utf8'
    )
    fs.utimesSync(agyTranscript, oneDayAgo / 1000, oneDayAgo / 1000)
    // Touch sibling .db file at nowMs (simulating Orca SQLite checkpoint on restart)
    fs.writeFileSync(path.join(agyConvDir, `${agyConvId}.db`), 'stub')
    const agySess = parseAntigravityFile(agyTranscript, oneDayAgo)
    assert.ok(agySess)
    assert.equal(agySess.running, false, 'Antigravity .db checkpoint must not mark 1-day-old transcript as running')
    const agyHealth = computeCacheHealth(agySess, { nowMs, cacheTtlMinutes: 5, compactRecommendK: 50 })
    assert.equal(agyHealth.status, 'cold')

    // 3. Worker host overlay: waiting/blocked agents, loaded agent.listSessions running=true,
    //    cross-workspace working bots, and stale working flags must NEVER mark a 1-day-old session running=true
    const piDir = path.join(tmpDir, 'pi-sessions')
    fs.mkdirSync(piDir, { recursive: true })
    const piFile = path.join(piDir, 'bug-investigation-sess.jsonl')
    fs.writeFileSync(
      piFile,
      [
        JSON.stringify({ type: 'session', cwd: 'C:/Users/ASUS/.orca/bots/bug-investigation' }),
        JSON.stringify({
          type: 'message',
          timestamp: new Date(oneDayAgo - 3000).toISOString(),
          message: { role: 'user', content: '你好', timestamp: oneDayAgo - 3000 }
        }),
        JSON.stringify({
          type: 'message',
          timestamp: new Date(oneDayAgo).toISOString(),
          message: {
            role: 'assistant',
            model: 'gemini-4-hydrogen-high',
            timestamp: oneDayAgo,
            durationMs: 2000,
            usage: { input: 2400, cacheRead: 54_000, cacheWrite: 0, output: 1000, reasoning: 0 }
          }
        })
      ].join('\n') + '\n',
      'utf8'
    )
    fs.utimesSync(piFile, oneDayAgo / 1000, oneDayAgo / 1000)

    const rpcHandlers = new Map<string, (input: unknown) => Promise<unknown>>()
    const statusUpdates: Array<{ text: string; tone: string; tooltip: string }> = []
    const mockOrca: any = {
      api: { major: 1, minor: 10 },
      settings: {
        get: async () => ({
          language: 'zh',
          enableCacheExpiryWarning: true,
          cacheTtlMinutes: 5,
          compactRecommendK: 50,
          piSessionsPath: piDir,
          enableAntigravity: false,
          enableClaude: false,
          enableCodex: false,
          enableOpenCode: false,
          enableGemini: false,
          enablePi: true,
          enableHermes: false,
    enableDsh: false,
    enableZcode: false,
    enableCopilot: false,
    enableOmp: false,
    enablePrimeAgent: false,
    enableOpenClaw: false,
    enableQoder: false,
    enableKimi: false,
    enableMuse: false,
    enableDevin: false,
    enableJcode: false,
    enableDroid: false,
    enableQwenCode: false
        }),
        set: async () => undefined,
        onDidChange: () => ({ dispose() {} })
      },
      panels: {
        handle: (name: string, fn: (input: unknown) => Promise<unknown>) => {
          rpcHandlers.set(name, fn)
          return { dispose() {} }
        },
        post: () => undefined
      },
      commands: { register: () => ({ dispose() {} }) },
      events: { on: () => ({ dispose() {} }) },
      host: {
        has: (m: string) =>
          m === 'statusBar.update' ||
          m === 'workspace.readContext' ||
          m === 'agents.list' ||
          m === 'agent.listSessions',
        call: async (method: string, params: any) => {
          if (method === 'workspace.readContext') {
            return { workspaceId: 'ws-bug-inv', displayName: 'bug-investigation' }
          }
          if (method === 'agents.list') {
            return {
              agents: [
                // Idle tab in this workspace (waiting for user!) + running bot in ANOTHER workspace
                { sessionId: 'bug-investigation-sess', workspaceId: 'ws-bug-inv', state: 'waiting' },
                { sessionId: 'other-bot-sess', workspaceId: 'ws-other-bot', state: 'working' },
                // Even a stale 'working' state on the 1-day-old session must be blocked by staleness guard
                { sessionId: 'bug-investigation-sess', workspaceId: 'ws-other-bot', state: 'working' }
              ]
            }
          }
          if (method === 'agent.listSessions') {
            return {
              sessions: [
                // Orca keeps tab runtime attached (running: true) even though last turn was 1 day ago
                { sessionId: 'bug-investigation-sess', workspaceId: 'ws-bug-inv', running: true }
              ]
            }
          }
          if (method === 'statusBar.update') {
            statusUpdates.push({ text: params.text, tone: params.tone, tooltip: params.tooltip })
          }
          return { ok: true }
        }
      },
      log: () => undefined
    }

    activate(mockOrca)
    try {
      const refreshRpc = rpcHandlers.get('refresh')!
      const st = (await refreshRpc(undefined)) as MetricsStatePayload
      assert.ok(st.active)
      assert.equal(st.active.running, false, '1-day-old idle session must NEVER be marked running=true')
      assert.equal(st.cacheHealth.status, 'cold')
      assert.equal(st.cacheHealth.suggestCompact, true)
      assert.equal(st.statusBarTone, 'warning')
      assert.match(st.statusBarText, /⚠(缓存已过|已过期)/)
      assert.match(statusUpdates[statusUpdates.length - 1].tooltip, /已间隔1天/)
    } finally {
      deactivate()
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})

test('provider/model-aware Auto Cache TTL covers all 13 providers, proxy prefixes, cross-agent combos, fallback, and custom override', () => {
  const t0 = 1_700_000_000_000

  const providerCases: Array<[string, number, string]> = [
    // DeepSeek (60m)
    ['deepseek-chat', 60, 'DeepSeek'],
    ['deepseek-reasoner', 60, 'DeepSeek'],
    ['deepseek-v3', 60, 'DeepSeek'],
    ['deepseek-v4.1-flash', 60, 'DeepSeek'],
    ['deepseek-r1', 60, 'DeepSeek'],
    ['deepseek/custom-model', 60, 'DeepSeek'],
    ['openrouter/deepseek/deepseek-v4.1-flash', 60, 'DeepSeek'],
    ['opencode-go/deepseek-v4.1-flash', 60, 'DeepSeek'],
    // Google / Gemini (10m)
    ['gemini-4-neon-high', 10, 'Gemini'],
    ['gemini-2.5-pro', 10, 'Gemini'],
    ['gemma-3-27b', 10, 'Gemini'],
    ['google/gemini-2.5-pro', 10, 'Gemini'],
    ['google/custom-internal', 10, 'Gemini'],
    // Anthropic / Claude (5m)
    ['claude-sonnet-4-5', 5, 'Claude'],
    ['anthropic/claude-sonnet-4', 5, 'Claude'],
    ['sonnet-4', 5, 'Claude'],
    ['opus-4', 5, 'Claude'],
    ['haiku-3.5', 5, 'Claude'],
    ['amazon/claude-3-5-sonnet', 5, 'Claude'],
    // OpenAI (5m)
    ['gpt-5.4', 5, 'OpenAI'],
    ['gpt4o', 5, 'OpenAI'],
    ['gpt5-turbo', 5, 'OpenAI'],
    ['chatgpt-4o-latest', 5, 'OpenAI'],
    ['codex-mini', 5, 'OpenAI'],
    ['openai/gpt-5', 5, 'OpenAI'],
    ['o1', 5, 'OpenAI'],
    ['o3', 5, 'OpenAI'],
    ['o4', 5, 'OpenAI'],
    ['o1-preview', 5, 'OpenAI'],
    ['o3-mini', 5, 'OpenAI'],
    ['o4-mini', 5, 'OpenAI'],
    // Alibaba Qwen (5m)
    ['qwen3-coder', 5, 'Qwen'],
    ['qwq-32b', 5, 'Qwen'],
    ['dashscope/custom', 5, 'Qwen'],
    ['alibaba/qwen-max', 5, 'Qwen'],
    // Zhipu GLM (5m)
    ['glm-5.3', 5, 'GLM'],
    ['glm4-plus', 5, 'GLM'],
    ['glm5', 5, 'GLM'],
    ['chatglm-6b', 5, 'GLM'],
    ['zhipu/glm-4.7', 5, 'GLM'],
    ['z-ai/glm-5', 5, 'GLM'],
    // Moonshot / Kimi (5m)
    ['kimi-k2', 5, 'Kimi'],
    ['moonshot-v1-128k', 5, 'Kimi'],
    ['moonshot/kimi-k2', 5, 'Kimi'],
    // xAI Grok (5m)
    ['grok-3', 5, 'Grok'],
    ['x-ai/grok-4', 5, 'Grok'],
    ['xai/custom', 5, 'Grok'],
    // ByteDance Doubao / Seed (5m)
    ['doubao-1.5-pro', 5, 'Doubao'],
    ['seed-1.6-thinking', 5, 'Doubao'],
    ['bytedance/seed-coder', 5, 'Doubao'],
    ['volcengine/custom', 5, 'Doubao'],
    // MiniMax (5m)
    ['minimax-m2', 5, 'MiniMax'],
    ['abab6.5s-chat', 5, 'MiniMax'],
    // Mistral (5m)
    ['mistral-large', 5, 'Mistral'],
    ['codestral-latest', 5, 'Mistral'],
    ['devstral-small', 5, 'Mistral'],
    ['pixtral-12b', 5, 'Mistral'],
    ['mixtral-8x22b', 5, 'Mistral'],
    // Amazon Nova (5m)
    ['nova-pro', 5, 'Nova'],
    ['amazon/nova-lite', 5, 'Nova'],
    // Meta Llama (5m)
    ['llama-3.3-70b', 5, 'Llama'],
    ['meta/llama-4-scout', 5, 'Llama']
  ]

  for (const [model, expectedMin, expectedProvider] of providerCases) {
    const resolved = resolveAutoCacheTtl('opencode', model)
    assert.equal(resolved.effectiveTtlMinutes, expectedMin, `model "${model}" expected ${expectedMin}m`)
    assert.equal(resolved.ttlProvider, expectedProvider, `model "${model}" expected provider ${expectedProvider}`)
  }

  // Cross-agent combinations: model overrides agent source!
  // Claude on Antigravity -> 5m (Claude), Gemini on Antigravity -> 10m (Gemini)
  const claudeOnAgy = computeCacheHealth(
    makeSession({ source: 'antigravity', model: 'claude-sonnet-4', updatedAt: t0 }),
    { nowMs: t0 + 6 * 60_000, cacheTtlMinutes: 0, compactRecommendK: 120 }
  )
  assert.equal(claudeOnAgy.effectiveTtlMinutes, 5)
  assert.equal(claudeOnAgy.ttlProvider, 'Claude')
  assert.equal(claudeOnAgy.status, 'cold')

  const geminiOnAgy = computeCacheHealth(
    makeSession({ source: 'antigravity', model: 'gemini-4-neon-high', updatedAt: t0 }),
    { nowMs: t0 + 6 * 60_000, cacheTtlMinutes: 0, compactRecommendK: 120 }
  )
  assert.equal(geminiOnAgy.effectiveTtlMinutes, 10)
  assert.equal(geminiOnAgy.ttlProvider, 'Gemini')
  assert.equal(geminiOnAgy.status, 'warm')

  // DeepSeek on OpenCode -> 60m (DeepSeek); stays warm at 45m, expiring at 59m 30s, cold at 60m
  const dsSess = makeSession({
    source: 'opencode',
    model: 'openrouter/deepseek/deepseek-v4.1-flash',
    updatedAt: t0
  })
  const dsWarm = computeCacheHealth(dsSess, {
    nowMs: t0 + 45 * 60_000,
    cacheTtlMinutes: 0,
    compactRecommendK: 120
  })
  assert.equal(dsWarm.effectiveTtlMinutes, 60)
  assert.equal(dsWarm.ttlProvider, 'DeepSeek')
  assert.equal(dsWarm.status, 'warm')
  assert.equal(formatDurationShort(dsWarm.remainingMs, { roundUp: true }), '15m')

  const dsExpiring = computeCacheHealth(dsSess, {
    nowMs: t0 + 59 * 60_000 + 30_000,
    cacheTtlMinutes: 0,
    compactRecommendK: 120
  })
  assert.equal(dsExpiring.status, 'expiring')

  const dsCold = computeCacheHealth(dsSess, {
    nowMs: t0 + 65 * 60_000,
    cacheTtlMinutes: 0,
    compactRecommendK: 120
  })
  assert.equal(dsCold.status, 'cold')
  assert.equal(formatDurationShort(dsCold.idleMs), '1h 5m')

  // Unknown/missing model falls back to agent source (Antigravity/Gemini -> 10m, others -> 5m)
  const unknownAgy = computeCacheHealth(
    makeSession({
      source: 'antigravity',
      model: 'my-unlisted-custom-model',
      latestTurn: { ...makeSession().latestTurn!, model: 'my-unlisted-custom-model' },
      updatedAt: t0
    }),
    { nowMs: t0 + 8 * 60_000, cacheTtlMinutes: 0, compactRecommendK: 120 }
  )
  assert.equal(unknownAgy.effectiveTtlMinutes, 10)
  assert.equal(unknownAgy.ttlProvider, 'Antigravity')
  assert.equal(unknownAgy.status, 'warm')

  const unknownOpencode = computeCacheHealth(
    makeSession({
      source: 'opencode',
      model: 'custom-local-llm',
      latestTurn: { ...makeSession().latestTurn!, model: 'custom-local-llm' },
      updatedAt: t0
    }),
    { nowMs: t0 + 6 * 60_000, cacheTtlMinutes: 0, compactRecommendK: 120 }
  )
  assert.equal(unknownOpencode.effectiveTtlMinutes, 5)
  assert.equal(unknownOpencode.ttlProvider, 'OpenCode')
  assert.equal(unknownOpencode.status, 'cold')

  // Custom explicit cacheTtlMinutes > 0 overrides DeepSeek 60m and clears ttlProvider
  const dsCustom = computeCacheHealth(dsSess, {
    nowMs: t0 + 20 * 60_000,
    cacheTtlMinutes: 15,
    compactRecommendK: 120
  })
  assert.equal(dsCustom.isAutoTtl, false)
  assert.equal(dsCustom.effectiveTtlMinutes, 15)
  assert.equal(dsCustom.ttlProvider, undefined)
  assert.equal(dsCustom.status, 'cold')

  // Status bar <= 64 and tooltip <= 256 across all 7 agents & models with 0 stray CJK in EN
  const testModels = [
    'openrouter/deepseek/deepseek-v4.1-flash',
    'google/gemini-2.5-pro',
    'anthropic/claude-sonnet-4-5',
    'openai/o3-mini',
    'z-ai/glm-5.3'
  ]
  for (const src of ALL_SOURCES) {
    for (const mdl of testModels) {
      const sess = makeSession({
        source: src,
        model: mdl,
        latestTurn: { ...makeSession().latestTurn!, model: mdl },
        updatedAt: t0
      })
      for (const offset of [30_000, 70 * 60_000]) {
        const ch = computeCacheHealth(sess, {
          nowMs: t0 + offset,
          cacheTtlMinutes: 0,
          compactRecommendK: 50
        })
        for (const lang of ['en', 'zh'] as const) {
          const bar = formatStatusBarText(sess, 'session', true, lang, ch)
          const tip = formatStatusBarTooltip(sess, 'session', 'workspace-recent', 'sidebar', 'my-ws', lang, ch)
          assert.ok(bar.length <= STATUS_BAR_TEXT_MAX_LEN, `bar too long (${bar.length}): ${bar}`)
          assert.ok(tip.length <= STATUS_BAR_TOOLTIP_MAX_LEN, `tip too long (${tip.length}): ${tip}`)
          if (lang === 'en') {
            assert.doesNotMatch(bar, CJK_RE, `stray CJK in EN bar: ${bar}`)
            assert.doesNotMatch(tip, CJK_RE, `stray CJK in EN tip: ${tip}`)
          }
        }
      }
    }
  }
})
