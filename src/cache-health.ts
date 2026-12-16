import { estimateColdVsWarmCost, estimateCostUsd, lookupModelPrice } from './pricing.ts'
import {
  normalizeModelName,
  type AgentSource,
  type CacheFreshnessStatus,
  type CacheHealthInfo,
  type ResolvedLanguage,
  type SessionMetrics,
  type TurnMetric
} from './protocol.ts'

export { estimateColdVsWarmCost, estimateCostUsd, lookupModelPrice }
export type { CacheFreshnessStatus, CacheHealthInfo }

function visibleCarryOverOutput(output: number | undefined, reasoning: number | undefined): number {
  const o = Math.max(0, Number.isFinite(output) ? Number(output) : 0)
  const r = Math.max(0, Number.isFinite(reasoning) ? Number(reasoning) : 0)
  return Math.max(0, o - Math.min(o, r))
}

export const DEFAULT_CACHE_TTL_MINUTES = 0
export const DEFAULT_COMPACT_RECOMMEND_K = 120

interface AutoTtlRule {
  pattern: RegExp
  minutes: number
  provider: string
}

// Pass 1: Match specific model family names first so proxy/cloud wrappers
// (e.g. openrouter/deepseek/..., amazon/claude-..., google/claude-...) resolve to the actual model family.
const MODEL_FAMILY_TTL_RULES: AutoTtlRule[] = [
  { pattern: /deepseek/i, minutes: 60, provider: 'DeepSeek' },
  { pattern: /gemini|gemma/i, minutes: 10, provider: 'Gemini' },
  { pattern: /claude|sonnet|opus|haiku/i, minutes: 5, provider: 'Claude' },
  {
    pattern: /gpt-|gpt4|gpt5|chatgpt|codex|(?:^|[/:_\s-])o[134](?:$|[/:_\s.-])/i,
    minutes: 5,
    provider: 'OpenAI'
  },
  { pattern: /qwen|qwq/i, minutes: 5, provider: 'Qwen' },
  { pattern: /glm-|glm4|glm5|chatglm|\bglm\b/i, minutes: 5, provider: 'GLM' },
  { pattern: /kimi|moonshot/i, minutes: 5, provider: 'Kimi' },
  { pattern: /grok/i, minutes: 5, provider: 'Grok' },
  { pattern: /doubao|(?:^|[/:_\s-])seed-/i, minutes: 5, provider: 'Doubao' },
  { pattern: /minimax|abab/i, minutes: 5, provider: 'MiniMax' },
  { pattern: /mistral|codestral|devstral|pixtral|mixtral/i, minutes: 5, provider: 'Mistral' },
  { pattern: /(?:^|[/:_\s-])nova-/i, minutes: 5, provider: 'Nova' },
  { pattern: /llama/i, minutes: 5, provider: 'Llama' }
]

// Pass 2: Match explicit vendor prefixes when the model suffix itself is generic/unrecognized.
const PROVIDER_PREFIX_TTL_RULES: AutoTtlRule[] = [
  { pattern: /(?:^|\/)deepseek\//i, minutes: 60, provider: 'DeepSeek' },
  { pattern: /(?:^|\/)google\//i, minutes: 10, provider: 'Gemini' },
  { pattern: /(?:^|\/)anthropic\//i, minutes: 5, provider: 'Claude' },
  { pattern: /(?:^|\/)openai\//i, minutes: 5, provider: 'OpenAI' },
  { pattern: /(?:^|\/)(?:dashscope|alibaba|qwen)\//i, minutes: 5, provider: 'Qwen' },
  { pattern: /(?:^|\/)(?:zhipu|z-ai)\//i, minutes: 5, provider: 'GLM' },
  { pattern: /(?:^|\/)moonshot\//i, minutes: 5, provider: 'Kimi' },
  { pattern: /(?:^|\/)(?:x-ai|xai)\//i, minutes: 5, provider: 'Grok' },
  { pattern: /(?:^|\/)(?:bytedance|volcengine)\//i, minutes: 5, provider: 'Doubao' },
  { pattern: /(?:^|\/)minimax\//i, minutes: 5, provider: 'MiniMax' },
  { pattern: /(?:^|\/)mistral\//i, minutes: 5, provider: 'Mistral' },
  { pattern: /(?:^|\/)amazon\//i, minutes: 5, provider: 'Nova' },
  { pattern: /(?:^|\/)meta\//i, minutes: 5, provider: 'Llama' }
]

const AGENT_FALLBACK_TTL: Record<AgentSource, { minutes: number; provider: string }> = {
  antigravity: { minutes: 10, provider: 'Antigravity' },
  gemini: { minutes: 10, provider: 'Gemini' },
  claude: { minutes: 5, provider: 'Claude' },
  codex: { minutes: 5, provider: 'Codex' },
  opencode: { minutes: 5, provider: 'OpenCode' },
  pi: { minutes: 5, provider: 'pi' },
  hermes: { minutes: 5, provider: 'Hermes' },
  dsh: { minutes: 60, provider: 'DeepSeek' },
  zcode: { minutes: 5, provider: 'ZCode' },
  copilot: { minutes: 5, provider: 'GitHub Copilot' },
  omp: { minutes: 5, provider: 'OMP' },
  'prime-agent': { minutes: 5, provider: 'Prime Agent' },
  openclaw: { minutes: 5, provider: 'OpenClaw' },
  qoder: { minutes: 5, provider: 'Qoder CLI' },
  kimi: { minutes: 5, provider: 'Kimi' },
  muse: { minutes: 5, provider: 'Muse' },
  devin: { minutes: 5, provider: 'Devin' },
  jcode: { minutes: 5, provider: 'Jcode' },
  droid: { minutes: 5, provider: 'Droid' },
  'qwen-code': { minutes: 5, provider: 'Qwen' }
}

export function resolveAutoCacheTtl(
  source?: AgentSource | null,
  model?: string | null
): { effectiveTtlMinutes: number; ttlProvider?: string } {
  const normModel = typeof model === 'string' ? model.trim() : ''
  if (normModel) {
    for (const rule of MODEL_FAMILY_TTL_RULES) {
      if (rule.pattern.test(normModel)) {
        return { effectiveTtlMinutes: rule.minutes, ttlProvider: rule.provider }
      }
    }
    for (const rule of PROVIDER_PREFIX_TTL_RULES) {
      if (rule.pattern.test(normModel)) {
        return { effectiveTtlMinutes: rule.minutes, ttlProvider: rule.provider }
      }
    }
  }
  if (source && AGENT_FALLBACK_TTL[source]) {
    const fb = AGENT_FALLBACK_TTL[source]
    return { effectiveTtlMinutes: fb.minutes, ttlProvider: fb.provider }
  }
  return { effectiveTtlMinutes: 5 }
}

export function defaultAutoCacheTtlMinutes(
  source?: AgentSource | null,
  model?: string | null
): number {
  return resolveAutoCacheTtl(source, model).effectiveTtlMinutes
}

export function resolveEffectiveCacheTtl(
  configuredMinutes: number,
  source?: AgentSource | null,
  model?: string | null
): { effectiveTtlMinutes: number; isAutoTtl: boolean; ttlProvider?: string } {
  const safe = Number.isFinite(configuredMinutes) ? Math.max(0, configuredMinutes) : 0
  if (safe === 0) {
    const auto = resolveAutoCacheTtl(source, model)
    return {
      effectiveTtlMinutes: auto.effectiveTtlMinutes,
      isAutoTtl: true,
      ttlProvider: auto.ttlProvider
    }
  }
  return {
    effectiveTtlMinutes: safe,
    isAutoTtl: false
  }
}

export interface ComputeCacheHealthOptions {
  nowMs?: number
  enableCacheExpiryWarning?: boolean
  cacheTtlMinutes: number
  compactRecommendK: number
}

export const CACHE_EXPIRY_MIN_PREV_CONTEXT = 4000
export const CACHE_EXPIRY_MIN_ENTRY_RATIO = 0.85
export const CACHE_EXPIRY_MAX_CACHED_RATIO = 0.5
export const CACHE_EXPIRY_MIN_EXPIRED_TOKENS = 2000

/**
 * Estimates prompt footprint carried into the next turn from latestContext
 * (input + cached + cacheWrite + visible assistant output, excluding reasoning).
 */
export function computeColdResendTokens(session: SessionMetrics | null | undefined): number {
  if (!session) return 0
  if (session.hasMeasuredContext === false) return 0
  if (session.latestTurn?.endContextMeasured === false) return 0
  const ctx = session.latestContext
  if (ctx) {
    const promptTokens =
      Math.max(0, ctx.input || 0) +
      Math.max(0, ctx.cached || 0) +
      Math.max(0, ctx.cacheWrite || 0)
    // Require real measured prompt tokens; output-only rows must not report fake prompt resend tokens.
    if (promptTokens <= 0) return 0
    return promptTokens + visibleCarryOverOutput(ctx.output, ctx.reasoning)
  }
  const latest = session.latestTurn
  if (!latest) return 0
  if (typeof latest.endContextTokens === 'number' && Number.isFinite(latest.endContextTokens)) {
    return Math.max(0, latest.endContextTokens)
  }
  const latestPrompt =
    Math.max(0, latest.input || 0) +
    Math.max(0, latest.cached || 0) +
    Math.max(0, latest.cacheWrite || 0)
  if (latestPrompt <= 0) return 0
  return latestPrompt + visibleCarryOverOutput(latest.output, latest.reasoning)
}

export function computeCacheHealth(
  session: SessionMetrics | null | undefined,
  opts: ComputeCacheHealthOptions
): CacheHealthInfo {
  const nowMs = typeof opts.nowMs === 'number' && Number.isFinite(opts.nowMs) ? opts.nowMs : Date.now()
  const cacheTtlMinutes =
    typeof opts.cacheTtlMinutes === 'number' && Number.isFinite(opts.cacheTtlMinutes)
      ? Math.max(0, opts.cacheTtlMinutes)
      : DEFAULT_CACHE_TTL_MINUTES
  const compactRecommendK =
    typeof opts.compactRecommendK === 'number' && Number.isFinite(opts.compactRecommendK)
      ? Math.max(0, opts.compactRecommendK)
      : DEFAULT_COMPACT_RECOMMEND_K

  const featureEnabled = opts.enableCacheExpiryWarning !== false
  const model = session?.model || session?.latestTurn?.model
  const { effectiveTtlMinutes, isAutoTtl, ttlProvider } = resolveEffectiveCacheTtl(
    cacheTtlMinutes,
    session?.source,
    model
  )
  const ttlMs = Math.round(effectiveTtlMinutes * 60_000)
  const enabled = featureEnabled && ttlMs > 0
  const coldResendTokens = computeColdResendTokens(session)
  const lastActivityAt = session
    ? session.latestTurn?.endedAt || session.latestTurn?.startedAt || session.updatedAt || 0
    : 0
  const idleMs = lastActivityAt > 0 ? Math.max(0, nowMs - lastActivityAt) : 0
  const isRunning = Boolean(session?.running || session?.latestTurn?.live)

  let status: CacheFreshnessStatus
  if (!enabled || coldResendTokens <= 0 || lastActivityAt <= 0) {
    status = 'disabled'
  } else if (idleMs >= ttlMs) {
    status = 'cold'
  } else if (isRunning) {
    status = 'running'
  } else if (ttlMs - idleMs > 0 && ttlMs - idleMs <= Math.min(60_000, ttlMs * 0.25)) {
    status = 'expiring'
  } else {
    status = 'warm'
  }

  const remainingMs =
    enabled && lastActivityAt > 0
      ? status === 'running'
        ? ttlMs
        : Math.max(0, ttlMs - idleMs)
      : 0

  const costEst =
    coldResendTokens > 0 ? estimateColdVsWarmCost(model, coldResendTokens) : null

  const suggestCompact =
    compactRecommendK > 0 &&
    (status === 'cold' || status === 'expiring') &&
    coldResendTokens >= compactRecommendK * 1000

  return {
    enabled,
    status,
    coldResendTokens,
    lastActivityAt,
    idleMs,
    ttlMs,
    remainingMs,
    cacheTtlMinutes,
    effectiveTtlMinutes,
    isAutoTtl,
    ...(ttlProvider ? { ttlProvider } : {}),
    compactRecommendK,
    coldCostUsd: costEst ? costEst.coldCostUsd : null,
    warmCostUsd: costEst ? costEst.warmCostUsd : null,
    extraCostUsd: costEst ? costEst.extraCostUsd : null,
    suggestCompact,
    model
  }
}

/**
 * Annotates chronological turns with `cacheExpiredTokens` when an actual post-hoc
 * prompt cache miss / expiry recompute occurred between consecutive turns.
 *
 * Uses per-turn entry prompt fields (`entryInput`, `entryCached`, `entryCacheWrite`)
 * and previous turn exit context (`endContextTokens`) to avoid false positives on
 * multi-call tool turns and `/compact` context drops.
 */
export function annotateCacheExpiryTurns(turnsChronological: TurnMetric[]): TurnMetric[] {
  if (!Array.isArray(turnsChronological) || turnsChronological.length < 2) {
    return turnsChronological
  }

  for (let i = 1; i < turnsChronological.length; i++) {
    const prev = turnsChronological[i - 1]
    const cur = turnsChronological[i]

    // Require strictly consecutive turns (missing/unmeasured intervening turns invalidate comparison).
    if (
      typeof prev.turnIndex === 'number' &&
      typeof cur.turnIndex === 'number' &&
      cur.turnIndex !== prev.turnIndex + 1
    ) {
      delete cur.cacheExpiredTokens
      continue
    }

    // Switching models mid-session naturally resets provider prompt cache; never flag as TTL expiry.
    // Compare previous turn's final call model against current turn's entry call model (handles A -> B -> A multi-call turns).
    const prevModel = normalizeModelName(prev.endModel ?? prev.model)?.toLowerCase()
    const curModel = normalizeModelName(cur.entryModel ?? cur.model)?.toLowerCase()
    if (prevModel && curModel && prevModel !== curModel) {
      delete cur.cacheExpiredTokens
      continue
    }

    // If the previous turn's final call was output-only (no measured prompt tokens),
    // never fall back to summed multi-call prompt totals as a fake end context.
    if (prev.endContextMeasured === false) {
      delete cur.cacheExpiredTokens
      continue
    }

    const prevPromptSum =
      Math.max(0, prev.input) + Math.max(0, prev.cached) + Math.max(0, prev.cacheWrite)
    const prevHasExplicitEnd =
      typeof prev.endContextTokens === 'number' && Number.isFinite(prev.endContextTokens)
    const prevContext = prevHasExplicitEnd
      ? Math.max(0, prev.endContextTokens!)
      : prevPromptSum > 0
        ? prevPromptSum + visibleCarryOverOutput(prev.output, prev.reasoning)
        : 0

    if (prevContext < CACHE_EXPIRY_MIN_PREV_CONTEXT) {
      delete cur.cacheExpiredTokens
      continue
    }

    const entryInput = Math.max(
      0,
      typeof cur.entryInput === 'number' && Number.isFinite(cur.entryInput) ? cur.entryInput : cur.input
    )
    const entryCached = Math.max(
      0,
      typeof cur.entryCached === 'number' && Number.isFinite(cur.entryCached) ? cur.entryCached : cur.cached
    )
    const entryCacheWrite = Math.max(
      0,
      typeof cur.entryCacheWrite === 'number' && Number.isFinite(cur.entryCacheWrite)
        ? cur.entryCacheWrite
        : cur.cacheWrite
    )
    const entryPrompt = entryInput + entryCached + entryCacheWrite

    // Ignore /compact or context resets where prompt shrinks significantly
    if (entryPrompt < prevContext * CACHE_EXPIRY_MIN_ENTRY_RATIO) {
      delete cur.cacheExpiredTokens
      continue
    }

    if (entryCached < prevContext * CACHE_EXPIRY_MAX_CACHED_RATIO) {
      const expired = Math.max(0, Math.min(prevContext, entryPrompt) - entryCached)
      if (expired >= CACHE_EXPIRY_MIN_EXPIRED_TOKENS) {
        cur.cacheExpiredTokens = Math.round(expired)
        continue
      }
    }

    delete cur.cacheExpiredTokens
  }

  return turnsChronological
}

export function formatDurationShort(
  ms: number,
  opts?: { includeSecondsUnderTenMin?: boolean; roundUp?: boolean; lang?: ResolvedLanguage }
): string {
  const safeMs = Math.max(0, Number.isFinite(ms) ? ms : 0)
  const totalSec = opts?.roundUp ? Math.ceil(safeMs / 1000) : Math.floor(safeMs / 1000)
  if (totalSec < 60) return `${totalSec}s`
  const totalMin = Math.floor(totalSec / 60)
  if (totalMin < 60) {
    const sec = totalSec % 60
    if (opts?.includeSecondsUnderTenMin && totalMin < 10 && sec > 0) {
      return `${totalMin}m ${sec}s`
    }
    return `${totalMin}m`
  }
  const totalHours = Math.floor(totalMin / 60)
  if (totalHours < 24) {
    const remMin = totalMin % 60
    return remMin > 0 ? `${totalHours}h ${remMin}m` : `${totalHours}h`
  }
  const days = Math.floor(totalHours / 24)
  return opts?.lang === 'zh' ? `${days}天` : `${days}d`
}

export function formatUsdCompact(usd: number | null | undefined): string | null {
  if (usd == null || !Number.isFinite(usd) || usd <= 0) return null
  if (usd < 0.01) return '<$0.01'
  if (usd < 10) return `$${usd.toFixed(2)}`
  return `$${usd.toFixed(1)}`
}
