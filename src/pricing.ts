import {
  normalizeModelName,
  type ModelPricePerM,
  type PricingCoverage,
  type SessionCostModelBreakdown,
  type SessionCostSummary,
  type SessionMetrics
} from './protocol.ts'

export type { ModelPricePerM, SessionCostModelBreakdown, SessionCostSummary }

/**
 * Private proxy/group/local prefixes that NEVER have official public API rates.
 * Checked before stripping provider/router prefixes so e.g. `group/nyro-gpt` or
 * `ollama/qwen2.5` are always honestly treated as unpriced.
 */
const PRIVATE_OR_LOCAL_PREFIX_RE = /(?:^|\/)(?:group|private|local|ollama|lmstudio|vllm|custom)\//i

/**
 * Internal agent component IDs, custom proxy/router aliases, free/promo/stealth aliases,
 * or synthetic placeholders that lack standalone official vendor API rate cards and must
 * NEVER be guessed.
 */
const UNPRICED_ALIAS_OR_COMPONENT_RE =
  /(?:^|[-_/: ])(?:worker|orchestrator|nyro|opencode-go|hungerg|seaglass|synthetic|unknown|promo)(?:$|[-_/: ])|(?:^|[-_:])free$/i

/**
 * Verified official published vendor API list prices (USD per 1M tokens).
 * Ordered from most specific to least specific within each provider family.
 */
export const MODEL_PRICING: Array<{ pattern: RegExp; price: ModelPricePerM }> = [
  // Anthropic Claude (official claude.com / anthropic.com API list prices)
  { pattern: /^claude[-_ ]?opus[-_ ]?5[.-]5[-_ ]?fast\b/i, price: { input: 8, cached: 0.4, cacheWrite: 10, output: 40 } },
  { pattern: /^claude[-_ ]?opus[-_ ]?5[.-]5\b|^claude[-_ ]?5[.-]5[-_ ]?opus\b/i, price: { input: 4, cached: 0.2, cacheWrite: 5, output: 20 } },
  { pattern: /^claude[-_ ]?opus[-_ ]?5(?:[.-]0)?(?:$|[-_ ](?:latest|thinking|fast|medium|high|low)\b)|^claude[-_ ]?5(?:[.-]0)?[-_ ]?opus\b/i, price: { input: 5, cached: 0.5, cacheWrite: 6.25, output: 25 } },
  { pattern: /^claude[-_ ]?fable[-_ ]?5[.-]2\b|^claude[-_ ]?5[.-]2[-_ ]?fable\b/i, price: { input: 8, cached: 0.2, cacheWrite: 10, output: 40 } },
  { pattern: /^claude[-_ ]?sonnet[-_ ]?5[.-]5\b|^claude[-_ ]?5[.-]5[-_ ]?sonnet\b/i, price: { input: 2, cached: 0.1, cacheWrite: 2.5, output: 10 } },
  { pattern: /^claude[-_ ]?sonnet[-_ ]?5(?:[.-]0)?(?:$|[-_ ](?:latest|thinking|fast|medium|high|low)\b)|^claude[-_ ]?5(?:[.-]0)?[-_ ]?sonnet\b/i, price: { input: 2, cached: 0.2, cacheWrite: 2.5, output: 10 } },
  { pattern: /^claude[-_ ]?haiku[-_ ]?5[.-]5\b|^claude[-_ ]?5[.-]5[-_ ]?haiku\b/i, price: { input: 0.1, cached: 0.01, cacheWrite: 0.125, output: 0.5 } },
  { pattern: /^claude[-_ ]?opus[-_ ]?4[.-][5-8]\b|^claude[-_ ]?4[.-][5-8][-_ ]?opus\b/i, price: { input: 5, cached: 0.5, cacheWrite: 6.25, output: 25 } },
  { pattern: /^claude[-_ ]?opus[-_ ]?4(?:[.-][01])?(?:$|[-_ ](?:latest|thinking|fast|medium|high|low)\b)|^claude[-_ ]?4(?:[.-][01])?[-_ ]?opus\b/i, price: { input: 15, cached: 1.5, cacheWrite: 18.75, output: 75 } },
  {
    pattern: /^claude[-_ ]?sonnet[-_ ]?4(?:[.-][056])?(?:$|[-_ ](?:latest|thinking|fast|medium|high|low)\b)|^claude[-_ ]?4(?:[.-][056])?[-_ ]?sonnet\b|^claude[-_ ]?3[.-][57][-_ ]?sonnet\b/i,
    price: { input: 3, cached: 0.3, cacheWrite: 3.75, output: 15 }
  },
  { pattern: /^claude[-_ ]?haiku[-_ ]?4[.-]5\b|^claude[-_ ]?4[.-]5[-_ ]?haiku\b/i, price: { input: 1, cached: 0.1, cacheWrite: 1.25, output: 5 } },
  {
    pattern: /^claude[-_ ]?haiku[-_ ]?4(?:[.-]0)?(?:$|[-_ ](?:latest|thinking)\b)|^claude[-_ ]?3[.-]5[-_ ]?haiku\b/i,
    price: { input: 0.8, cached: 0.08, cacheWrite: 1, output: 4 }
  },

  // OpenAI (official openai.com API list prices)
  { pattern: /^gpt[-_ ]?6[.-][23][-_ ]?astra\b/i, price: { input: 8, cached: 0.4, cacheWrite: 10, output: 40 } },
  { pattern: /^gpt[-_ ]?6(?:[.-]0)?[-_ ]?astra\b/i, price: { input: 10, cached: 1, cacheWrite: 10, output: 50 } },
  { pattern: /^gpt[-_ ]?6(?:[.-][012])?[-_ ]?sol\b/i, price: { input: 2, cached: 0.1, cacheWrite: 2.5, output: 10 } },
  { pattern: /^gpt[-_ ]?6(?:[.-][01])?[-_ ]?terra\b/i, price: { input: 1, cached: 0.05, cacheWrite: 1.25, output: 5 } },
  { pattern: /^gpt[-_ ]?6(?:[.-]0)?[-_ ]?luna\b/i, price: { input: 0.1, cached: 0.01, cacheWrite: 0.125, output: 0.5 } },
  { pattern: /^gpt[-_ ]?5[.-]6[-_ ]?sol\b/i, price: { input: 5, cached: 0.5, cacheWrite: 5, output: 30 } },
  { pattern: /^gpt[-_ ]?5[.-]6[-_ ]?terra\b/i, price: { input: 2, cached: 0.2, cacheWrite: 2, output: 12 } },
  { pattern: /^gpt[-_ ]?5[.-]6[-_ ]?luna\b/i, price: { input: 0.2, cached: 0.02, cacheWrite: 0.2, output: 1.2 } },
  { pattern: /^gpt[-_ ]?5[.-][45][-_ ]?pro\b/i, price: { input: 30, cached: 30, cacheWrite: 30, output: 180 } },
  { pattern: /^gpt[-_ ]?5[.-]5(?:$|[-_ ](?:codex|chat|latest|high|medium|low)\b)/i, price: { input: 5, cached: 0.5, cacheWrite: 5, output: 30 } },
  { pattern: /^gpt[-_ ]?5[.-]4[-_ ]?nano\b/i, price: { input: 0.2, cached: 0.02, cacheWrite: 0.2, output: 1.25 } },
  { pattern: /^gpt[-_ ]?5[.-]4[-_ ]?mini\b/i, price: { input: 0.75, cached: 0.075, cacheWrite: 0.75, output: 4.5 } },
  { pattern: /^gpt[-_ ]?5[.-]4(?:$|[-_ ](?:codex|chat|latest|high|medium|low)\b)/i, price: { input: 2.5, cached: 0.25, cacheWrite: 2.5, output: 15 } },
  { pattern: /^gpt[-_ ]?5[.-]2[-_ ]?pro\b/i, price: { input: 21, cached: 21, cacheWrite: 21, output: 168 } },
  { pattern: /^gpt[-_ ]?5[.-][23](?:$|[-_ ](?:codex|chat|latest|high|medium|low)\b)(?![-_ ]?(?:mini|nano|pro)\b)/i, price: { input: 1.75, cached: 0.175, cacheWrite: 1.75, output: 14 } },
  { pattern: /^gpt[-_ ]?5[-_ ]?pro\b/i, price: { input: 15, cached: 15, cacheWrite: 15, output: 120 } },
  { pattern: /^gpt[-_ ]?5(?:[.-]1)?[-_ ]?(?:codex[-_ ]?)?nano\b/i, price: { input: 0.05, cached: 0.005, cacheWrite: 0.05, output: 0.4 } },
  { pattern: /^gpt[-_ ]?5(?:[.-]1)?[-_ ]?(?:codex[-_ ]?)?mini\b/i, price: { input: 0.25, cached: 0.025, cacheWrite: 0.25, output: 2 } },
  { pattern: /^gpt[-_ ]?5(?:[.-]1)?(?:$|[-_ ](?:codex|chat|turbo|latest|high|medium|low)\b)(?![-_ ]?(?:mini|nano|pro)\b)|^codex[-_ ]?mini\b/i, price: { input: 1.25, cached: 0.125, cacheWrite: 1.25, output: 10 } },
  { pattern: /^gpt[-_ ]?4\.1[-_ ]?nano\b/i, price: { input: 0.1, cached: 0.025, cacheWrite: 0.1, output: 0.4 } },
  { pattern: /^gpt[-_ ]?4\.1[-_ ]?mini\b/i, price: { input: 0.4, cached: 0.1, cacheWrite: 0.4, output: 1.6 } },
  { pattern: /^gpt[-_ ]?4\.1\b/i, price: { input: 2, cached: 0.5, cacheWrite: 2, output: 8 } },
  { pattern: /^gpt[-_ ]?4o[-_ ]?mini\b/i, price: { input: 0.15, cached: 0.075, cacheWrite: 0.15, output: 0.6 } },
  { pattern: /^(?:chatgpt[-_ ]?)?gpt[-_ ]?4o\b|^chatgpt[-_ ]?4o\b/i, price: { input: 2.5, cached: 1.25, cacheWrite: 2.5, output: 10 } },
  { pattern: /^o4[-_ ]?mini\b/i, price: { input: 1.1, cached: 0.275, cacheWrite: 1.1, output: 4.4 } },
  { pattern: /^o3[-_ ]?mini\b/i, price: { input: 1.1, cached: 0.55, cacheWrite: 1.1, output: 4.4 } },
  { pattern: /^o3(?:$|[-_ ](?:high|medium|low)\b)/i, price: { input: 2, cached: 0.5, cacheWrite: 2, output: 8 } },
  { pattern: /^o1(?:$|[-_ ](?:preview|high|medium|low)\b)/i, price: { input: 15, cached: 7.5, cacheWrite: 15, output: 60 } },

  // Google Gemini (official ai.google.dev API list prices)
  { pattern: /^gemini[-_ ]?4[-_ ]?carbon\b/i, price: { input: 4, cached: 0.2, cacheWrite: 4, output: 20 } },
  { pattern: /^gemini[-_ ]?4[-_ ]?neon\b/i, price: { input: 3, cached: 0.15, cacheWrite: 3, output: 15 } },
  { pattern: /^gemini[-_ ]?4[-_ ]?hydrogen\b/i, price: { input: 1.5, cached: 0.075, cacheWrite: 1.5, output: 7.5 } },
  { pattern: /^gemini[-_ ]?3\.8[-_ ]?flash\b/i, price: { input: 0.75, cached: 0.075, cacheWrite: 0.75, output: 3.75 } },
  { pattern: /^gemini[-_ ]?3(?:\.[01])?[-_ ]?pro\b/i, price: { input: 2, cached: 0.2, cacheWrite: 2, output: 12 } },
  { pattern: /^gemini[-_ ]?3(?:\.0)?[-_ ]?flash\b/i, price: { input: 0.5, cached: 0.05, cacheWrite: 0.5, output: 3 } },
  { pattern: /^gemini[-_ ]?2(?:\.0|\.5)?[-_ ]?flash[-_ ]?lite\b/i, price: { input: 0.1, cached: 0.025, cacheWrite: 0.1, output: 0.4 } },
  { pattern: /^gemini[-_ ]?2\.0[-_ ]?flash\b/i, price: { input: 0.1, cached: 0.025, cacheWrite: 0.1, output: 0.4 } },
  { pattern: /^gemini[-_ ]?2\.5[-_ ]?flash\b/i, price: { input: 0.3, cached: 0.03, cacheWrite: 0.3, output: 2.5 } },
  { pattern: /^gemini[-_ ]?2\.5[-_ ]?pro\b/i, price: { input: 1.25, cached: 0.125, cacheWrite: 1.25, output: 10 } },

  // DeepSeek (official api-docs.deepseek.com standard list prices)
  { pattern: /^deepseek[-_ ]?v4(?:\.\d+)?[-_ ]?pro\b/i, price: { input: 1.32, cached: 0.044, cacheWrite: 1.32, output: 3.96 } },
  { pattern: /^deepseek[-_ ]?(?:v4(?:\.\d+)?[-_ ]?)?flash\b/i, price: { input: 0.3, cached: 0.006, cacheWrite: 0.3, output: 1.2 } },
  { pattern: /^deepseek[-_ ]?(?:r1|reasoner)\b/i, price: { input: 0.55, cached: 0.14, cacheWrite: 0.55, output: 2.19 } },
  { pattern: /^deepseek[-_ ]?(?:v3(?:[.-][12])?|chat|coder)\b/i, price: { input: 0.27, cached: 0.07, cacheWrite: 0.27, output: 1.1 } },

  // Alibaba Qwen (official Model Studio / DashScope API list prices)
  { pattern: /^qwen[-_ ]?(?:turbo|flash)\b|^qwen3\.8[-_ ]?flash\b/i, price: { input: 0.15, cached: 0.03, cacheWrite: 0.15, output: 0.47 } },
  { pattern: /^qwen4[-_ ]?max\b/i, price: { input: 1.5, cached: 0.3, cacheWrite: 1.5, output: 4.5 } },
  { pattern: /^qwen3\.8[-_ ]?max\b/i, price: { input: 2, cached: 0.4, cacheWrite: 2, output: 6 } },
  { pattern: /^qwen(?:2\.5|3)?[-_ ]?coder\b/i, price: { input: 0.3, cached: 0.06, cacheWrite: 0.3, output: 1.2 } },
  { pattern: /^qwen(?:3)?[-_ ]?max\b/i, price: { input: 1.6, cached: 0.32, cacheWrite: 1.6, output: 6.4 } },
  { pattern: /^(?:qwen(?:2\.5|3|[-_ ]?plus)|qwq)\b/i, price: { input: 0.4, cached: 0.08, cacheWrite: 0.4, output: 1.6 } },

  // Zhipu GLM (official Z.ai API list prices)
  { pattern: /^glm[-_ ]?5[.-]3[-_ ]?flashx\b/i, price: { input: 0.37, cached: 0.075, cacheWrite: 0.37, output: 1.25 } },
  { pattern: /^glm[-_ ]?5[.-]3[-_ ]?flash\b/i, price: { input: 0.15, cached: 0.03, cacheWrite: 0.15, output: 0.5 } },
  { pattern: /^glm[-_ ]?5[.-]3(?:$|[-_ ](?:plus|pro|latest|thinking)\b)/i, price: { input: 1.4, cached: 0.26, cacheWrite: 1.4, output: 4.4 } },
  { pattern: /^glm[-_ ]?5(?:$|[-_ ](?:plus|pro|latest|thinking)\b)/i, price: { input: 1, cached: 0.2, cacheWrite: 1, output: 3.2 } },
  { pattern: /^glm[-_ ]?4(?:[.-]5)?[-_ ]?(?:air|flash)\b/i, price: { input: 0.2, cached: 0.04, cacheWrite: 0.2, output: 1.1 } },
  { pattern: /^glm[-_ ]?4(?:[.-][567]|[-_ ]?plus)?(?:$|[-_ ](?:plus|pro|latest|thinking)\b)/i, price: { input: 0.6, cached: 0.11, cacheWrite: 0.6, output: 2.2 } },

  // Moonshot Kimi (official Moonshot API list prices)
  { pattern: /^kimi[-_ ]?k2[.-][67]\b/i, price: { input: 0.95, cached: 0.19, cacheWrite: 0.95, output: 4 } },
  { pattern: /^(?:kimi[-_ ]?k2(?:\.5)?|moonshot[-_ ]?v1)\b/i, price: { input: 0.6, cached: 0.15, cacheWrite: 0.6, output: 2.5 } },

  // MiniMax (official MiniMax API list prices)
  { pattern: /^minimax[-_ ]?m3(?:\.[015])?[-_ ]?flash\b/i, price: { input: 0.15, cached: 0.015, cacheWrite: 0.15, output: 0.6 } },
  { pattern: /^minimax[-_ ]?(?:m[123](?:\.[15])?|text)(?:$|[-_ ](?:pro|plus|latest|highspeed)\b)/i, price: { input: 0.3, cached: 0.03, cacheWrite: 0.3, output: 1.2 } },

  // xAI Grok (official xAI API list prices)
  { pattern: /^grok[-_ ]?4[.-]7\b/i, price: { input: 2, cached: 0.5, cacheWrite: 2, output: 6 } },
  { pattern: /^grok[-_ ]?(?:3[-_ ]?mini|4[-_ ]?fast)\b/i, price: { input: 0.3, cached: 0.075, cacheWrite: 0.3, output: 0.5 } },
  { pattern: /^grok[-_ ]?[234]\b/i, price: { input: 3, cached: 0.75, cacheWrite: 3, output: 15 } },

  // Mistral (official Mistral API list prices)
  { pattern: /^(?:codestral|devstral)\b/i, price: { input: 0.3, cached: 0.3, cacheWrite: 0.3, output: 0.9 } },
  { pattern: /^mistral[-_ ]?small\b/i, price: { input: 0.1, cached: 0.1, cacheWrite: 0.1, output: 0.3 } },
  { pattern: /^mistral[-_ ]?large\b/i, price: { input: 2, cached: 2, cacheWrite: 2, output: 6 } },

  // ByteDance Doubao / Seed (official Volcengine Ark API list prices)
  { pattern: /^(?:doubao[-_ ]?(?:seed|1[.-]5[-_ ]?pro)|seed[-_ ]?1[.-]6)\b/i, price: { input: 0.12, cached: 0.024, cacheWrite: 0.12, output: 0.3 } },

  // Amazon Nova (official AWS Bedrock API list prices)
  { pattern: /^nova[-_ ]?micro\b/i, price: { input: 0.035, cached: 0.00875, cacheWrite: 0.035, output: 0.14 } },
  { pattern: /^nova[-_ ]?lite\b/i, price: { input: 0.06, cached: 0.015, cacheWrite: 0.06, output: 0.24 } },
  { pattern: /^nova[-_ ]?pro\b/i, price: { input: 0.8, cached: 0.2, cacheWrite: 0.8, output: 3.2 } }
]

function normalizePricingCandidate(raw: string | undefined): string | null {
  let s = String(raw || '').trim()
  if (!s || s === '<synthetic>' || s === 'unknown' || s === '未知模型' || s === '__unknown__') {
    return null
  }
  if (PRIVATE_OR_LOCAL_PREFIX_RE.test(s)) return null
  if (UNPRICED_ALIAS_OR_COMPONENT_RE.test(s)) return null

  // Strip provider/router prefixes (e.g. openrouter/anthropic/claude-sonnet-4-5, openai/gpt-5, zhipu/glm-4.7)
  if (s.includes('/')) {
    const parts = s.split('/').filter(Boolean)
    s = parts[parts.length - 1] || s
  }
  // Strip Bedrock/Vertex region/vendor dot prefixes (e.g. us.anthropic.claude-sonnet-4-5-v1:0)
  s = s.replace(/^(?:(?:us|eu|ap|global)\.)?(?:anthropic|amazon|meta|mistral|deepseek)\./i, '')
  s = s
    .replace(/\[\d+[km]\]$/i, '')
    .replace(/@[a-z0-9-]+$/i, '')
    .replace(/:(?:beta|latest|thinking|\d+)$/i, '')
    .replace(/-v\d+$/i, '')
    .replace(/-\d{4}-\d{2}-\d{2}$/, '')
    .replace(/-20\d{6}$/, '')
    .trim()

  if (!s || UNPRICED_ALIAS_OR_COMPONENT_RE.test(s)) return null
  return s
}

export function lookupModelPrice(model: string | undefined): ModelPricePerM | null {
  const candidate = normalizePricingCandidate(model)
  if (!candidate) return null
  const matched = MODEL_PRICING.find((p) => p.pattern.test(candidate))
  return matched ? matched.price : null
}

export function hasPublicModelRate(model: string | undefined): boolean {
  return lookupModelPrice(model) !== null
}

export function computePricingCoverage(
  pricedTokens: number,
  unpricedTokens: number,
  unpricedModelCount: number
): PricingCoverage {
  const priced = Math.max(0, Number.isFinite(pricedTokens) ? pricedTokens : 0)
  const unpriced = Math.max(0, Number.isFinite(unpricedTokens) ? unpricedTokens : 0)
  const total = priced + unpriced
  let coveragePct = 0
  if (total > 0) {
    if (unpriced === 0) {
      coveragePct = 100
    } else if (priced === 0) {
      coveragePct = 0
    } else {
      coveragePct = Math.min(99, Math.max(1, Math.round((priced / total) * 100)))
    }
  }
  return {
    pricedTokens: priced,
    unpricedTokens: unpriced,
    unpricedModelCount: Math.max(0, Math.round(unpricedModelCount)),
    coveragePct
  }
}

export function estimateCostUsd(
  model: string | undefined,
  input: number,
  cached: number,
  cacheWrite: number,
  output: number
): number | null {
  const price = lookupModelPrice(model)
  if (!price) return null
  const usd =
    (Math.max(0, input) * price.input +
      Math.max(0, cached) * price.cached +
      Math.max(0, cacheWrite) * price.cacheWrite +
      Math.max(0, output) * price.output) /
    1_000_000
  return Number.isFinite(usd) ? usd : null
}

export interface ColdVsWarmCostEstimate {
  coldCostUsd: number
  warmCostUsd: number
  extraCostUsd: number
}

export function estimateColdVsWarmCost(
  model: string | undefined,
  tokens: number
): ColdVsWarmCostEstimate | null {
  if (!model || !Number.isFinite(tokens) || tokens <= 0) return null
  const price = lookupModelPrice(model)
  if (!price) return null
  const coldCostUsd = (tokens * price.input) / 1_000_000
  const warmCostUsd = (tokens * price.cached) / 1_000_000
  if (!Number.isFinite(coldCostUsd) || !Number.isFinite(warmCostUsd)) return null
  return {
    coldCostUsd,
    warmCostUsd,
    extraCostUsd: Math.max(0, coldCostUsd - warmCostUsd)
  }
}

const UNKNOWN_SESSION_MODEL_KEY = '未知模型'

/**
 * Computes consumed official vendor API cost for a single live session with exact parity
 * to Usage History (`src/history.ts`): aggregates per-model across `usageBuckets`
 * (pre-truncation, full session) plus any `unattributedUsage` residual, computes cache-read
 * savings vs standard input price, and returns honest pricing coverage (never $0.00 when unpriced).
 */
export function computeSessionCostSummary(
  session: SessionMetrics | null | undefined
): SessionCostSummary | null {
  if (!session) return null

  const byModel = new Map<
    string,
    { input: number; cached: number; cacheWrite: number; output: number }
  >()
  const addSlice = (
    rawModel: string | undefined,
    input: number,
    cached: number,
    cacheWrite: number,
    output: number
  ): void => {
    const sIn = Math.max(0, Number.isFinite(input) ? input : 0)
    const sCached = Math.max(0, Number.isFinite(cached) ? cached : 0)
    const sWrite = Math.max(0, Number.isFinite(cacheWrite) ? cacheWrite : 0)
    const sOut = Math.max(0, Number.isFinite(output) ? output : 0)
    if (sIn + sCached + sWrite + sOut <= 0) return
    const key = normalizeModelName(rawModel) || UNKNOWN_SESSION_MODEL_KEY
    let acc = byModel.get(key)
    if (!acc) {
      acc = { input: 0, cached: 0, cacheWrite: 0, output: 0 }
      byModel.set(key, acc)
    }
    acc.input += sIn
    acc.cached += sCached
    acc.cacheWrite += sWrite
    acc.output += sOut
  }

  const fallbackModel = session.model || session.latestTurn?.model
  const addUnattributed = (u: NonNullable<SessionMetrics['unattributedUsage']>): void => {
    if (Array.isArray(u.byModel) && u.byModel.length > 0) {
      let sumIn = 0
      let sumCached = 0
      let sumWrite = 0
      let sumOut = 0
      for (const m of u.byModel) {
        const mIn = Math.max(0, Number(m.input || 0))
        const mCached = Math.max(0, Number(m.cached || 0))
        const mWrite = Math.max(0, Number(m.cacheWrite || 0))
        const mOut = Math.max(0, Number(m.output || 0))
        sumIn += mIn
        sumCached += mCached
        sumWrite += mWrite
        sumOut += mOut
        addSlice(m.model || fallbackModel, mIn, mCached, mWrite, mOut)
      }
      addSlice(
        fallbackModel,
        Math.max(0, (u.input || 0) - sumIn),
        Math.max(0, (u.cached || 0) - sumCached),
        Math.max(0, (u.cacheWrite || 0) - sumWrite),
        Math.max(0, (u.output || 0) - sumOut)
      )
      return
    }
    addSlice(fallbackModel, u.input, u.cached, u.cacheWrite, u.output)
  }

  if (Array.isArray(session.usageBuckets)) {
    for (const b of session.usageBuckets) {
      addSlice(b.model, b.input, b.cached, b.cacheWrite, b.output)
    }
    if (session.unattributedUsage && session.unattributedUsage.totalTokens > 0) {
      addUnattributed(session.unattributedUsage)
    }
  } else if (Array.isArray(session.turns) && session.turns.length > 0) {
    let sumIn = 0
    let sumCached = 0
    let sumWrite = 0
    let sumOut = 0
    for (const t of session.turns) {
      const tIn = Math.max(0, t.input || 0)
      const tCached = Math.max(0, t.cached || 0)
      const tWrite = Math.max(0, t.cacheWrite || 0)
      const tOut = Math.max(0, t.output || 0)
      sumIn += tIn
      sumCached += tCached
      sumWrite += tWrite
      sumOut += tOut
      addSlice(t.model || session.model, tIn, tCached, tWrite, tOut)
    }
    if (session.unattributedUsage && session.unattributedUsage.totalTokens > 0) {
      addUnattributed(session.unattributedUsage)
    } else if (session.totals) {
      const remIn = Math.max(0, (session.totals.input || 0) - sumIn)
      const remCached = Math.max(0, (session.totals.cached || 0) - sumCached)
      const remWrite = Math.max(0, (session.totals.cacheWrite || 0) - sumWrite)
      const remOut = Math.max(0, (session.totals.output || 0) - sumOut)
      addSlice(fallbackModel, remIn, remCached, remWrite, remOut)
    }
  } else if (session.totals) {
    addSlice(
      fallbackModel,
      session.totals.input,
      session.totals.cached,
      session.totals.cacheWrite,
      session.totals.output
    )
  }

  const models: SessionCostModelBreakdown[] = []
  let totalCostUsd = 0
  let totalSavedUsd = 0
  let pricedTokens = 0
  let unpricedTokens = 0
  let unpricedModelCount = 0

  for (const [model, acc] of byModel.entries()) {
    const tok = acc.input + acc.cached + acc.cacheWrite + acc.output
    if (tok <= 0) continue
    const price = model === UNKNOWN_SESSION_MODEL_KEY ? null : lookupModelPrice(model)
    const cost = price ? estimateCostUsd(model, acc.input, acc.cached, acc.cacheWrite, acc.output) : null
    const saved =
      price && acc.cached > 0
        ? (acc.cached * Math.max(0, price.input - price.cached)) / 1_000_000
        : 0
    if (cost != null) {
      totalCostUsd += cost
      totalSavedUsd += saved
      pricedTokens += tok
    } else {
      unpricedTokens += tok
      unpricedModelCount += 1
    }
    models.push({
      model,
      totalTokens: tok,
      estimatedCostUsd: cost,
      savedUsd: Number.isFinite(saved) ? saved : 0,
      hasPublicRate: Boolean(price),
      officialRate: price
    })
  }

  models.sort((a, b) => {
    if (b.totalTokens !== a.totalTokens) return b.totalTokens - a.totalTokens
    return a.model.localeCompare(b.model)
  })

  const totalTokens = pricedTokens + unpricedTokens
  const pricingCoverage = computePricingCoverage(pricedTokens, unpricedTokens, unpricedModelCount)
  const primaryPriced = models.find((m) => m.hasPublicRate && m.officialRate)

  return {
    estimatedCostUsd: pricedTokens > 0 ? totalCostUsd : null,
    savedUsd: pricedTokens > 0 && Number.isFinite(totalSavedUsd) ? totalSavedUsd : 0,
    pricedTokens,
    totalTokens,
    pricingCoverage,
    hasUnpricedModels: unpricedModelCount > 0,
    officialRate: primaryPriced?.officialRate ?? null,
    ...(primaryPriced ? { primaryModel: primaryPriced.model } : {}),
    models
  }
}
