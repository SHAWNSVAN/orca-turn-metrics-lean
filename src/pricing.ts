import type { PricingCoverage } from './protocol.ts'

export interface ModelPricePerM {
  input: number
  cached: number
  cacheWrite: number
  output: number
}

export const MODEL_PRICING: Array<{ pattern: RegExp; price: ModelPricePerM }> = [
  { pattern: /claude[-_ ]?opus[-_ ]?4/i, price: { input: 15, cached: 1.5, cacheWrite: 18.75, output: 75 } },
  {
    pattern: /claude[-_ ]?sonnet[-_ ]?4|claude[-_ ]?3[.-]7[-_ ]?sonnet|claude[-_ ]?3[.-]5[-_ ]?sonnet/i,
    price: { input: 3, cached: 0.3, cacheWrite: 3.75, output: 15 }
  },
  {
    pattern: /claude[-_ ]?haiku[-_ ]?4|claude[-_ ]?3[.-]5[-_ ]?haiku/i,
    price: { input: 0.8, cached: 0.08, cacheWrite: 1, output: 4 }
  },
  { pattern: /gpt[-_ ]?5[.-]?mini|o4[-_ ]?mini|o3[-_ ]?mini/i, price: { input: 0.25, cached: 0.025, cacheWrite: 0.25, output: 2 } },
  { pattern: /gpt[-_ ]?5|codex/i, price: { input: 1.25, cached: 0.125, cacheWrite: 1.25, output: 10 } },
  { pattern: /gpt[-_ ]?4o[-_ ]?mini/i, price: { input: 0.15, cached: 0.075, cacheWrite: 0.15, output: 0.6 } },
  { pattern: /gpt[-_ ]?4o|gpt[-_ ]?4\.1/i, price: { input: 2, cached: 0.5, cacheWrite: 2, output: 8 } },
  { pattern: /o3\b|o1\b/i, price: { input: 2, cached: 0.5, cacheWrite: 2, output: 8 } },
  { pattern: /gemini[-_ ]?(2\.5|3|4)[-_ .]*(flash|lite)/i, price: { input: 0.3, cached: 0.03, cacheWrite: 0.3, output: 2.5 } },
  { pattern: /gemini[-_ ]?(2\.5|3|4)/i, price: { input: 1.25, cached: 0.125, cacheWrite: 1.25, output: 10 } },
  { pattern: /deepseek/i, price: { input: 0.27, cached: 0.07, cacheWrite: 0.27, output: 1.1 } },
  { pattern: /qwen/i, price: { input: 0.4, cached: 0.08, cacheWrite: 0.4, output: 1.6 } }
]

export function lookupModelPrice(model: string | undefined): ModelPricePerM | null {
  if (!model) return null
  const matched = MODEL_PRICING.find((p) => p.pattern.test(model))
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
