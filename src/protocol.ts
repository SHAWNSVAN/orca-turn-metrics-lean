export type AgentSource =
  | 'antigravity'
  | 'claude'
  | 'codex'
  | 'opencode'
  | 'gemini'
  | 'pi'
  | 'hermes'
  | 'dsh'
  | 'zcode'
  | 'copilot'
  | 'omp'
  | 'prime-agent'
  | 'openclaw'
  | 'qoder'
  | 'kimi'
  | 'muse'
  | 'devin'
  | 'jcode'
  | 'droid'
  | 'qwen-code'

export interface FocusedAgentInfo {
  id: string
  name: string
  source: AgentSource | null
  hasLocalMetrics: boolean
}

export type TokenScope = 'session' | 'turn' | 'context'

export type StatusBarPreset = 'minimal' | 'standard' | 'full' | 'custom'

export type StatusBarSection = 'tokens' | 'cache' | 'reasoning' | 'turns' | 'ttft' | 'speed'

export type CollapsibleSectionId = 'controls' | 'cacheHealth' | 'turns' | 'sessions'

export const ALL_COLLAPSIBLE_SECTIONS: readonly CollapsibleSectionId[] = [
  'controls',
  'cacheHealth',
  'turns',
  'sessions'
] as const

const VALID_COLLAPSIBLE_SECTION_SET = new Set<string>(ALL_COLLAPSIBLE_SECTIONS)

export function normalizeCollapsedSections(v: unknown): CollapsibleSectionId[] {
  if (!Array.isArray(v)) return []
  const picked = new Set<CollapsibleSectionId>()
  for (const item of v) {
    if (typeof item === 'string' && VALID_COLLAPSIBLE_SECTION_SET.has(item)) {
      picked.add(item as CollapsibleSectionId)
    }
  }
  return ALL_COLLAPSIBLE_SECTIONS.filter((s) => picked.has(s))
}

const PRESERVED_LOCAL_OR_PRIVATE_SEG_RE = /^(?:group|private|local|ollama|lmstudio|vllm|custom)$/i

export function normalizeModelName(raw?: string | null, provider?: string | null): string | undefined {
  let m = String(raw || '').trim()
  if (!m || m === '<synthetic>' || m === 'unknown') return undefined
  const prov = String(provider || '').trim()
  if (prov) {
    const provLead = prov.split('/').filter(Boolean)[0] || prov
    const modelLead = m.split('/').filter(Boolean)[0] || ''
    if (
      PRESERVED_LOCAL_OR_PRIVATE_SEG_RE.test(provLead) &&
      !PRESERVED_LOCAL_OR_PRIVATE_SEG_RE.test(modelLead)
    ) {
      m = `${provLead}/${m}`
    } else if (!m.includes('/')) {
      m = `${prov}/${m}`
    }
  }
  m = m
    .replace(/\[\d+[km]\]$/i, '')
    .replace(/@[a-z0-9-]+$/i, '')
  const isFree = /:free$/i.test(m)
  m = m.replace(/:(free|beta|latest)$/i, '')
  let preservedPrefix = ''
  if (m.includes('/')) {
    const parts = m.split('/').filter(Boolean)
    const localSeg = parts.slice(0, -1).find((seg) => PRESERVED_LOCAL_OR_PRIVATE_SEG_RE.test(seg))
    if (localSeg) preservedPrefix = `${localSeg.toLowerCase()}/`
    m = parts[parts.length - 1] || m
  }
  m = m.replace(/-\d{4}-\d{2}-\d{2}$/, '').replace(/-20\d{6}$/, '').trim()
  if (!m) return undefined
  return `${preservedPrefix}${m}${isFree ? ':free' : ''}`
}

export const ALL_STATUS_BAR_SECTIONS: readonly StatusBarSection[] = [
  'tokens',
  'cache',
  'reasoning',
  'turns',
  'ttft',
  'speed'
] as const

export const DEFAULT_STATUS_BAR_SECTIONS: readonly StatusBarSection[] = [
  'tokens',
  'cache',
  'reasoning',
  'turns',
  'ttft',
  'speed'
] as const

export const PRESET_STATUS_BAR_SECTIONS: Record<
  Exclude<StatusBarPreset, 'custom'>,
  readonly StatusBarSection[]
> = {
  minimal: ['speed'],
  standard: ['tokens', 'cache', 'ttft', 'speed'],
  full: ['tokens', 'cache', 'reasoning', 'turns', 'ttft', 'speed']
}

const VALID_SECTION_SET = new Set<string>(ALL_STATUS_BAR_SECTIONS)

export function normalizeStatusBarPreset(v: unknown): StatusBarPreset {
  if (v === 'minimal' || v === 'standard' || v === 'full' || v === 'custom') return v
  return 'full'
}

export function normalizeStatusBarSections(v: unknown): StatusBarSection[] {
  if (v === undefined || v === null) return [...DEFAULT_STATUS_BAR_SECTIONS]
  const rawList: string[] = Array.isArray(v)
    ? v.map((x) => String(x || '').trim().toLowerCase())
    : typeof v === 'string'
      ? v
          .split(/[,\s|]+/)
          .map((x) => x.trim().toLowerCase())
          .filter(Boolean)
      : []
  const picked = new Set<StatusBarSection>()
  for (const item of rawList) {
    if (VALID_SECTION_SET.has(item)) {
      picked.add(item as StatusBarSection)
    }
  }
  const ordered = ALL_STATUS_BAR_SECTIONS.filter((s) => picked.has(s))
  // Guard: never allow an empty status bar; fall back cleanly to tokens + speed
  return ordered.length > 0 ? ordered : ['tokens', 'speed']
}

export function serializeStatusBarSections(sections: readonly StatusBarSection[]): string {
  return normalizeStatusBarSections(sections).join(',')
}

export function resolveEffectiveStatusBarSections(
  preset: StatusBarPreset,
  customSections?: readonly StatusBarSection[] | string
): StatusBarSection[] {
  const normPreset = normalizeStatusBarPreset(preset)
  if (normPreset === 'custom') {
    return normalizeStatusBarSections(customSections)
  }
  return [...PRESET_STATUS_BAR_SECTIONS[normPreset]]
}

export type PanelTheme = 'auto' | 'light' | 'dark'

export type LanguagePreference = 'auto' | 'zh' | 'en'

export type ResolvedLanguage = 'zh' | 'en'

export type HistoryRange = '365d' | '90d' | '30d' | '7d'

export type ValueDisplayMode = 'api-value' | 'tokens-only'

export function normalizeValueDisplayMode(v: unknown): ValueDisplayMode {
  return v === 'tokens-only' ? 'tokens-only' : 'api-value'
}

export function toLocalDateKey(ts: number): string {
  const d = new Date(ts)
  const y = d.getFullYear()
  const m = String(d.getMonth() + 1).padStart(2, '0')
  const day = String(d.getDate()).padStart(2, '0')
  return `${y}-${m}-${day}`
}

export type ClickOpenMode = 'sidebar' | 'popover'

export type PanelTab = 'history' | 'live'

export type FollowMode =
  | 'pinned'
  | 'focused-session'
  | 'workspace-active'
  | 'workspace-recent'
  | 'empty-chat'
  | 'workspace-empty'
  | 'unsupported-agent'
  | 'global-fallback'

export const ALL_SOURCES: AgentSource[] = [
  'antigravity',
  'claude',
  'codex',
  'opencode',
  'gemini',
  'pi',
  'hermes',
  'dsh',
  'zcode',
  'copilot',
  'omp',
  'prime-agent',
  'openclaw',
  'qoder',
  'kimi',
  'muse',
  'devin',
  'jcode',
  'droid',
  'qwen-code'
]

export const SOURCE_LABELS: Record<AgentSource, { name: string; tag: string; color: string }> = {
  antigravity: { name: 'Antigravity', tag: 'AGY', color: '#38bdf8' },
  claude: { name: 'Claude Code', tag: 'CC', color: '#ff8b6b' },
  codex: { name: 'Codex', tag: 'CDX', color: '#34d399' },
  opencode: { name: 'OpenCode', tag: 'OC', color: '#60a5fa' },
  gemini: { name: 'Gemini CLI', tag: 'GEM', color: '#c084fc' },
  pi: { name: 'pi', tag: 'pi', color: '#fbbf24' },
  hermes: { name: 'Hermes', tag: 'HRM', color: '#f472b6' },
  dsh: { name: 'DeepSeek Harness', tag: 'DSH', color: '#4f9dff' },
  zcode: { name: 'ZCode', tag: 'ZCD', color: '#2dd4bf' },
  copilot: { name: 'GitHub Copilot', tag: 'CPL', color: '#a78bfa' },
  omp: { name: 'OMP', tag: 'OMP', color: '#f59e0b' },
  'prime-agent': { name: 'Prime Agent', tag: 'PRM', color: '#22d3ee' },
  openclaw: { name: 'OpenClaw', tag: 'OCW', color: '#fb7185' },
  qoder: { name: 'Qoder CLI', tag: 'QDR', color: '#818cf8' },
  kimi: { name: 'Kimi', tag: 'KMI', color: '#38d9a9' },
  muse: { name: 'Muse', tag: 'MUS', color: '#e879f9' },
  devin: { name: 'Devin', tag: 'DVN', color: '#6ee7b7' },
  jcode: { name: 'Jcode', tag: 'JCD', color: '#93c5fd' },
  droid: { name: 'Droid', tag: 'DRD', color: '#fdba74' },
  'qwen-code': { name: 'Qwen Code', tag: 'QWN', color: '#c4b5fd' }
}

/**
 * Exhaustive catalog of all 47 CLI agents supported by Orca
 * (matching Orca's tui-agent-display-names.js).
 */
export const ORCA_TUI_AGENT_NAMES: Record<string, string> = {
  claude: 'Claude',
  'claude-agent-teams': 'Claude Agent Teams',
  codebuddy: 'CodeBuddy',
  openclaude: 'OpenClaude',
  codex: 'Codex',
  devin: 'Devin',
  ante: 'Ante',
  trae: 'Trae',
  muse: 'Muse',
  dsh: 'DeepSeek Harness',
  reasonix: 'Reasonix',
  zcode: 'ZCode',
  autohand: 'Autohand Code',
  opencode: 'OpenCode',
  opencode2: 'OpenCode 2',
  'mimo-code': 'MiMo Code',
  'minimax-code': 'MiniMax Code',
  pi: 'Pi',
  omp: 'OMP',
  'prime-agent': 'Prime Agent',
  qoder: 'Qoder CLI',
  'qoder-cn': 'Qoder CLI China',
  gemini: 'Gemini',
  antigravity: 'Antigravity',
  aider: 'Aider',
  goose: 'Goose',
  amp: 'Amp',
  kilo: 'Kilocode',
  kiro: 'Kiro',
  crush: 'Charm',
  aug: 'Auggie',
  cline: 'Cline',
  codebuff: 'Codebuff',
  freebuff: 'Freebuff',
  'command-code': 'Command Code',
  continue: 'Continue',
  cursor: 'Cursor',
  droid: 'Droid',
  kimi: 'Kimi',
  'mistral-vibe': 'Mistral Vibe',
  'qwen-code': 'Qwen Code',
  rovo: 'Rovo Dev',
  hermes: 'Hermes',
  openclaw: 'OpenClaw',
  copilot: 'GitHub Copilot',
  grok: 'Grok',
  jcode: 'Jcode'
}

export function resolveOrcaAgentDisplayName(rawAgent?: string | null): string {
  const clean = typeof rawAgent === 'string' ? rawAgent.trim() : ''
  if (!clean) return ''
  const low = clean.toLowerCase()
  if (ORCA_TUI_AGENT_NAMES[low]) return ORCA_TUI_AGENT_NAMES[low]
  if (low === 'agy') return 'Antigravity'
  if (low === 'claude-code') return 'Claude Code'
  if (low === 'gemini-cli') return 'Gemini CLI'
  if (low === 'hermes-agent') return 'Hermes'
  if (low === 'deepseek-harness') return 'DeepSeek Harness'
  if (low === 'kimi-code') return 'Kimi'
  if (low === 'qwen') return 'Qwen Code'
  if (low === 'cursor-agent') return 'Cursor'
  if (low === 'github-copilot') return 'GitHub Copilot'
  return clean
}

export type CacheFreshnessStatus = 'disabled' | 'running' | 'warm' | 'expiring' | 'cold'

export interface CacheHealthInfo {
  enabled: boolean
  status: CacheFreshnessStatus
  coldResendTokens: number
  lastActivityAt: number
  idleMs: number
  ttlMs: number
  remainingMs: number
  /** Configured setting value (0 = Auto by agent, 1..1440 = explicit custom minutes). */
  cacheTtlMinutes: number
  /** Effective TTL minutes actually applied (auto-resolved by provider/model or custom). */
  effectiveTtlMinutes: number
  /** True when using automatic provider/model cache window (cacheTtlMinutes === 0). */
  isAutoTtl: boolean
  /** Detected provider/model family label used for auto TTL (undefined when custom fixed TTL is set). */
  ttlProvider?: string
  compactRecommendK: number
  coldCostUsd: number | null
  warmCostUsd: number | null
  extraCostUsd: number | null
  suggestCompact: boolean
  model?: string
}

export interface TurnMetric {
  turnIndex: number
  startedAt: number
  endedAt: number
  model?: string
  input: number
  cached: number
  cacheWrite: number
  output: number
  reasoning: number
  /** First-token latency (ms) from user/request start to first response token. */
  ttftMs: number | null
  /** Effective generation duration (ms) used for tok/s calculation. */
  genMs: number | null
  /** Total step/turn wall duration (ms). */
  durMs: number | null
  tps: number | null
  live: boolean
  /** First model call prompt tokens of this turn (used for accurate cache-miss detection). */
  entryInput?: number
  entryCached?: number
  entryCacheWrite?: number
  /** Model reported on the first prompt-bearing call of this turn. */
  entryModel?: string
  /** Model reported on the final call of this turn. */
  endModel?: string
  /** Final model call context footprint at the end of this turn (omitted when final call lacks prompt usage). */
  endContextTokens?: number
  /** False when the turn's final call had no measured prompt tokens (output-only), suppressing fallback heuristics. */
  endContextMeasured?: boolean
  /** Net change in endContextTokens compared to the immediately preceding turn (omitted/null on first turn, synthetic turns, or cross-model transitions). */
  contextDeltaTokens?: number | null
  /** Estimated tokens recomputed uncached due to prompt cache expiry (>= 2000). */
  cacheExpiredTokens?: number
}

export interface ContextSnapshot {
  input: number
  cached: number
  cacheWrite: number
  output: number
  reasoning: number
  totalTokens: number
  cachePct: number
}

export interface UsageBucket {
  /** Local calendar date YYYY-MM-DD. */
  date: string
  /** Normalized model name (omitted when unknown). */
  model?: string
  input: number
  cached: number
  cacheWrite: number
  output: number
  reasoning: number
  totalTokens: number
  /** Turns primarily attributed to this date+model bucket (sum across buckets equals dated turns). */
  turns: number
  /** Raw model calls contributing to this bucket. */
  calls: number
  /** Timing sums for accurate range-filtered TTFT & tok/s aggregation. */
  ttftSumMs?: number
  ttftCount?: number
  timedOut?: number
  timedGenMs?: number
}

export interface UnattributedModelUsage {
  model?: string
  input: number
  cached: number
  cacheWrite: number
  output: number
  reasoning: number
  totalTokens: number
}

export interface UnattributedUsage {
  input: number
  cached: number
  cacheWrite: number
  output: number
  reasoning: number
  totalTokens: number
  turns: number
  /** Optional per-model breakdown for date-unknown/cross-day aggregates (used for accurate Live pricing). */
  byModel?: UnattributedModelUsage[]
}

export interface ModelPricePerM {
  input: number
  cached: number
  cacheWrite: number
  output: number
}

export interface PricingCoverage {
  pricedTokens: number
  unpricedTokens: number
  unpricedModelCount: number
  coveragePct: number
}

export interface SessionCostModelBreakdown {
  model: string
  totalTokens: number
  estimatedCostUsd: number | null
  savedUsd: number
  hasPublicRate: boolean
  officialRate: ModelPricePerM | null
}

export interface SessionCostSummary {
  estimatedCostUsd: number | null
  savedUsd: number
  pricedTokens: number
  totalTokens: number
  pricingCoverage: PricingCoverage
  hasUnpricedModels: boolean
  /** Official per-1M unit rate for the primary priced model in this session, if any. */
  officialRate: ModelPricePerM | null
  /** Primary model name associated with `officialRate`. */
  primaryModel?: string
  /** Per-model breakdown ordered by token volume descending. */
  models: SessionCostModelBreakdown[]
}

export interface SessionMetrics {
  key: string
  source: AgentSource
  sessionId: string
  title: string
  cwd?: string
  branch?: string
  model?: string
  updatedAt: number
  running: boolean
  turnCount: number
  /** Cumulative totals across all turns in this session. */
  totals: ContextSnapshot
  /** Latest turn aggregated totals (all model calls within the last user turn). */
  latestTurn: TurnMetric | null
  /** Latest single model call context footprint. */
  latestContext: ContextSnapshot | null
  /** Session-wide average speed across timed turns. */
  avgTps: number | null
  avgTtftMs: number | null
  /** Recent turns (newest first, up to 30). */
  turns: TurnMetric[]
  /** Compact pre-truncation per-date/per-model usage buckets across the full session. */
  usageBuckets?: UsageBucket[]
  /** Residual tokens that could not be attributed to a real dated turn (never dumped onto last day). */
  unattributedUsage?: UnattributedUsage
  /** Optional source-specific alternate session IDs (e.g. pi header UUID alongside filename stem). */
  sessionIdAliases?: string[]
  /** Explicitly logged model context window limit (tokens), ONLY when reported in session logs; never guessed. */
  contextWindowTokens?: number
  /** False when latestContext / endContextTokens come from synthetic weights or session-wide aggregates rather than real measured calls. */
  hasMeasuredContext?: boolean
  /** Whether this session belongs to the currently focused workspace. */
  inFocusedWorkspace?: boolean
}

export interface PluginConfig {
  clickOpenMode: ClickOpenMode
  defaultPanelTab: PanelTab
  popoverAutoClose: boolean
  tokenScope: TokenScope
  statusBarPreset: StatusBarPreset
  statusBarSections: StatusBarSection[]
  panelTheme: PanelTheme
  language: LanguagePreference
  showAgentPrefix: boolean
  pollIntervalSec: number
  enableCacheExpiryWarning: boolean
  cacheTtlMinutes: number
  compactRecommendK: number
  opencodeDbPath: string
  piSessionsPath: string
  hermesStatePath: string
  dshSessionsPath?: string
  zcodeDbPath?: string
  enabledSources: Partial<Record<AgentSource, boolean>>
}

export interface MetricsStatePayload {
  updatedAt: number
  /** Monotonic state revision assigned by worker so out-of-order replies/broadcasts never overwrite newer UI state. */
  stateSeq?: number
  focusedWorkspace: {
    id?: string
    name?: string
    path?: string
    branch?: string
  } | null
  config: PluginConfig
  resolvedLanguage: ResolvedLanguage
  selectedKey: string | null
  pinnedKey: string | null
  followMode: FollowMode
  /** Focused Orca agent identity when known (used for honest empty/unsupported-metrics display). */
  focusedAgent?: FocusedAgentInfo | null
  active: SessionMetrics | null
  /** Consumed official API cost estimate for the active live session (parity with Usage History). */
  activeCost?: SessionCostSummary | null
  cacheHealth: CacheHealthInfo
  sessions: SessionMetrics[]
  /** Persisted collapsed section IDs in Live Session view (stored via plugin storage:own). */
  collapsedSections?: CollapsibleSectionId[]
  /** Persisted Usage History & Live cost display mode (stored via plugin storage:own). */
  valueDisplayMode?: ValueDisplayMode
  statusBarText: string
  statusBarTone: 'neutral' | 'accent' | 'success' | 'warning' | 'danger'
}

export interface DailyModelBreakdown {
  model: string
  totalTokens: number
  sharePct: number
  estimatedCostUsd: number | null
  hasOfficialRate: boolean
}

export interface DailyHeatmapCell {
  date: string
  inputTokens: number
  cachedTokens: number
  cacheWriteTokens: number
  outputTokens: number
  reasoningTokens: number
  totalTokens: number
  cachePct: number
  sessions: number
  turns: number
  models: string[]
  /** Per-model breakdown for non-zero days (omitted on zero-token days to keep payloads lean). */
  modelBreakdown?: DailyModelBreakdown[]
  estimatedCostUsd: number | null
  pricingCoverage: PricingCoverage
  level: 0 | 1 | 2 | 3 | 4
}

export interface ModelUsageSummary {
  model: string
  sources: AgentSource[]
  sessionCount: number
  turnCount: number
  input: number
  cached: number
  cacheWrite: number
  output: number
  reasoning: number
  totalTokens: number
  cachePct: number
  avgTtftMs: number | null
  avgTps: number | null
  estimatedCostUsd: number | null
  hasPublicRate: boolean
  officialRate: ModelPricePerM | null
  pricingCoverage: PricingCoverage
  sharePct: number
}

export interface AgentUsageSummary {
  source: AgentSource
  sessionCount: number
  turnCount: number
  totalTokens: number
  cachedTokens: number
  cachePct: number
  sharePct: number
}

export interface ProjectUsageSummary {
  projectKey: string
  projectName: string
  projectPath?: string
  sources: AgentSource[]
  models: string[]
  sessionCount: number
  turnCount: number
  input: number
  cached: number
  cacheWrite: number
  output: number
  reasoning: number
  totalTokens: number
  cachePct: number
  avgTtftMs: number | null
  avgTps: number | null
  estimatedCostUsd: number | null
  pricingCoverage: PricingCoverage
  sharePct: number
}

export interface UsageHistoryPayload {
  generatedAt: number
  range: HistoryRange
  scanWindowDays: number
  perSourceSessionCap: number
  sessionCount: number
  turnCount: number
  totalTokens: number
  inputTokens: number
  cachedTokens: number
  cacheWriteTokens: number
  outputTokens: number
  reasoningTokens: number
  cachePct: number
  cacheSavedTokens: number
  activeDays: number
  currentStreakDays: number
  longestStreakDays: number
  estimatedCostUsd: number | null
  pricingCoverage: PricingCoverage
  unattributedTokens: number
  unattributedSessions: number
  heatmapDays: DailyHeatmapCell[]
  models: ModelUsageSummary[]
  agents: AgentUsageSummary[]
  projects: ProjectUsageSummary[]
}

export function calcCachePct(input: number, cached: number, cacheWrite = 0): number {
  const denom = Math.max(0, input) + Math.max(0, cached) + Math.max(0, cacheWrite)
  if (denom <= 0) return 0
  return Math.min(100, Math.max(0, Math.round((Math.max(0, cached) / denom) * 100)))
}

/**
 * Returns logged reasoning tokens as a percentage of total output tokens (0-100).
 * All adapters normalize `output` to include `reasoning` (never double-counted),
 * and the denominator clamps to `max(output, reasoning)` so percentages never exceed 100%.
 */
export function calcReasoningPct(output: number, reasoning: number): number {
  const r = Math.max(0, Number.isFinite(reasoning) ? reasoning : 0)
  if (r <= 0) return 0
  const o = Math.max(r, Number.isFinite(output) ? output : 0)
  if (o <= 0) return 0
  return Math.min(100, Math.max(0, Math.round((r / o) * 100)))
}

export const STATUS_BAR_TEXT_MAX_LEN = 64
export const STATUS_BAR_TOOLTIP_MAX_LEN = 256

export function fmtTokens(n: number): string {
  const v = Math.max(0, Number.isFinite(n) ? n : 0)
  if (v >= 1_000_000_000) return `${(v / 1_000_000_000).toFixed(2)}B`
  if (v >= 1_000_000) return `${(v / 1_000_000).toFixed(v >= 10_000_000 ? 1 : 2)}M`
  if (v >= 1_000) return `${(v / 1_000).toFixed(1)}k`
  return String(Math.round(v))
}

export function fmtTtft(ms: number | null | undefined): string {
  if (ms == null || !Number.isFinite(ms) || ms < 0) return 'TTFT --'
  if (ms < 1000) return `TTFT ${Math.round(ms)}ms`
  return `TTFT ${(ms / 1000).toFixed(1)}s`
}

export function fmtTps(tps: number | null | undefined, live = false): string {
  if (tps == null || !Number.isFinite(tps) || tps <= 0) return '-- tok/s'
  return `${live ? '~' : ''}${tps.toFixed(1)} tok/s`
}

export function pickScopeNumbers(
  session: SessionMetrics,
  scope: TokenScope
): {
  tokens: number
  cachePct: number
  output: number
  reasoning: number
  reasoningPct: number
} {
  if (scope === 'context' && session.latestContext) {
    const out = Math.max(0, session.latestContext.output || 0)
    const reas = Math.max(0, session.latestContext.reasoning || 0)
    return {
      tokens: session.latestContext.totalTokens,
      cachePct: session.latestContext.cachePct,
      output: out,
      reasoning: reas,
      reasoningPct: calcReasoningPct(out, reas)
    }
  }
  if (scope === 'turn' && session.latestTurn) {
    const t = session.latestTurn
    const out = Math.max(0, t.output || 0)
    const reas = Math.max(0, t.reasoning || 0)
    return {
      tokens: t.input + t.cached + t.cacheWrite + t.output,
      cachePct: calcCachePct(t.input, t.cached, t.cacheWrite),
      output: out,
      reasoning: reas,
      reasoningPct: calcReasoningPct(out, reas)
    }
  }
  const out = Math.max(0, session.totals.output || 0)
  const reas = Math.max(0, session.totals.reasoning || 0)
  return {
    tokens: session.totals.totalTokens,
    cachePct: session.totals.cachePct,
    output: out,
    reasoning: reas,
    reasoningPct: calcReasoningPct(out, reas)
  }
}

export function clampStatusBarText(raw: string, maxLen = STATUS_BAR_TEXT_MAX_LEN): string {
  const singleLine = raw.replace(/[\r\n]+/g, ' ').trim()
  if (singleLine.length <= maxLen) return singleLine
  if (maxLen <= 1) return singleLine.slice(0, Math.max(0, maxLen))
  return `${singleLine.slice(0, maxLen - 1).trimEnd()}…`
}

function composeSectionCandidates(params: {
  sections: readonly StatusBarSection[]
  isCustom: boolean
  lang: ResolvedLanguage
  prefix: string
  tok: string
  cachePct: number
  isCold: boolean
  reasoning: number
  reasoningPct: number
  turns: number
  ttftStr: string
  ttftShort: string
  tpsStr: string
  tpsShort: string
  tpsTight: string
}): string[] {
  const set = new Set<StatusBarSection>(params.sections)
  const hasTok = set.has('tokens')
  const hasCache = set.has('cache')
  const hasReas = set.has('reasoning') && (params.isCustom || params.reasoning > 0)
  const hasTurns = set.has('turns')
  const hasTtft = set.has('ttft')
  const hasSpeed = set.has('speed')
  const { lang, prefix, tok, cachePct, isCold, reasoning, reasoningPct, turns, ttftStr, ttftShort, tpsStr, tpsShort, tpsTight } = params

  const buildTier = (tier: number): string => {
    const sep = tier >= 4 ? '│' : ' │ '
    const dot = tier >= 3 ? '·' : ' • '
    const parts: string[] = []

    const coldLabel =
      lang === 'en' ? '⚠Cold' : tier >= 2 ? '⚠已过期' : '⚠缓存已过'

    if (hasTok && hasCache) {
      const tokPart =
        tier === 0 ? `${tok} tokens` : tier <= 3 ? `${tok} tok` : tok
      const cachePart = isCold
        ? coldLabel
        : lang === 'en'
          ? tier <= 1
            ? `${cachePct}% cache`
            : `${cachePct}%`
          : tier <= 1
            ? `${cachePct}% 缓存`
            : `${cachePct}%`
      parts.push(`${tokPart}${dot}${cachePart}`)
    } else if (hasTok) {
      const tokPart =
        tier === 0 ? `${tok} tokens` : tier <= 3 ? `${tok} tok` : tok
      parts.push(isCold ? `${tokPart}${dot}${coldLabel}` : tokPart)
    } else if (hasCache) {
      const cachePart = isCold
        ? coldLabel
        : lang === 'en'
          ? tier <= 2
            ? `${cachePct}% cache`
            : `${cachePct}%`
          : tier <= 2
            ? `${cachePct}% 缓存`
            : `${cachePct}%`
      parts.push(cachePart)
    } else if (isCold) {
      parts.push(coldLabel)
    }

    if (hasReas) {
      if (reasoning > 0) {
        if (lang === 'en') {
          parts.push(tier <= 3 ? `Reas ${reasoningPct}%` : `R${reasoningPct}%`)
        } else {
          parts.push(tier <= 2 ? `推理 ${reasoningPct}%` : `推${reasoningPct}%`)
        }
      } else {
        if (lang === 'en') {
          parts.push(tier <= 3 ? 'Reas --' : 'R--')
        } else {
          parts.push(tier <= 2 ? '推理 --' : '推--')
        }
      }
    }

    if (hasTurns) {
      if (lang === 'en') {
        const unit = turns === 1 ? 'turn' : 'turns'
        parts.push(tier <= 2 ? `${turns} ${unit}` : `${turns}t`)
      } else {
        parts.push(tier <= 2 ? `${turns} 回合` : tier === 3 ? `${turns}回合` : `${turns}轮`)
      }
    }

    if (hasTtft) {
      parts.push(tier <= 3 ? ttftStr : ttftShort)
    }

    if (hasSpeed) {
      parts.push(tier <= 1 ? tpsStr : tier <= 3 ? tpsShort : tpsTight)
    }

    return `${prefix}${parts.join(sep)}`
  }

  return [0, 1, 2, 3, 4, 5].map(buildTier)
}

export function formatStatusBarText(
  session: SessionMetrics | null,
  scope: TokenScope,
  showAgentPrefix: boolean,
  lang: ResolvedLanguage = 'zh',
  cacheHealth?: CacheHealthInfo | null,
  preset: StatusBarPreset = 'full',
  customSections?: readonly StatusBarSection[] | string,
  focusedAgent?: FocusedAgentInfo | null
): string {
  const effectivePreset = normalizeStatusBarPreset(preset)
  if (!session) {
    if (focusedAgent && !focusedAgent.hasLocalMetrics) {
      const name = focusedAgent.name || focusedAgent.id
      if (effectivePreset === 'minimal') {
        return clampStatusBarText(lang === 'en' ? `${name} · No logs` : `${name} · 无日志`)
      }
      return clampStatusBarText(
        lang === 'en' ? `${name} · No local token logs` : `${name} · 无本地 Token 日志`
      )
    }
    const emptyPrefix =
      showAgentPrefix && focusedAgent?.source && SOURCE_LABELS[focusedAgent.source]
        ? `[${SOURCE_LABELS[focusedAgent.source].tag}] `
        : ''
    if (effectivePreset === 'minimal') {
      return clampStatusBarText(`${emptyPrefix}0 tokens`)
    }
    if (effectivePreset === 'standard') {
      return clampStatusBarText(
        lang === 'en'
          ? `${emptyPrefix}0 tokens • 0% cache │ TTFT -- │ -- tok/s`
          : `${emptyPrefix}0 tokens • 0% 缓存 │ TTFT -- │ -- tok/s`
      )
    }
    if (effectivePreset === 'custom') {
      const sections = normalizeStatusBarSections(customSections)
      const candidates = composeSectionCandidates({
        sections,
        isCustom: true,
        lang,
        prefix: emptyPrefix,
        tok: '0',
        cachePct: 0,
        isCold: false,
        reasoning: 0,
        reasoningPct: 0,
        turns: 0,
        ttftStr: 'TTFT --',
        ttftShort: 'T --',
        tpsStr: '-- tok/s',
        tpsShort: '-- t/s',
        tpsTight: '--t/s'
      })
      for (const candidate of candidates) {
        if (candidate.length <= STATUS_BAR_TEXT_MAX_LEN) return candidate
      }
      return clampStatusBarText(candidates[candidates.length - 1])
    }
    const fullCandidates =
      lang === 'en'
        ? [
            `${emptyPrefix}0 tokens • 0% cache │ 0 turns │ TTFT -- │ -- tok/s`,
            `${emptyPrefix}0 tok • 0% cache │ 0 turns │ TTFT -- │ -- t/s`,
            `${emptyPrefix}0 tok • 0% │ 0t │ TTFT -- │ -- t/s`
          ]
        : [
            `${emptyPrefix}0 tokens • 0% 缓存 │ 0 回合 │ TTFT -- │ -- tok/s`,
            `${emptyPrefix}0 tok • 0% 缓存 │ 0 回合 │ TTFT -- │ -- t/s`,
            `${emptyPrefix}0 tok • 0% │ 0轮 │ TTFT -- │ -- t/s`
          ]
    for (const c of fullCandidates) {
      if (c.length <= STATUS_BAR_TEXT_MAX_LEN) return c
    }
    return clampStatusBarText(fullCandidates[fullCandidates.length - 1])
  }
  const { tokens, cachePct, reasoning, reasoningPct } = pickScopeNumbers(session, scope)
  const latest = session.latestTurn
  const tok = fmtTokens(tokens)
  const turns = session.turnCount
  const ttftRaw = latest ? latest.ttftMs : session.avgTtftMs
  const ttftStr = fmtTtft(ttftRaw)
  const ttftShort = ttftStr.replace(/^TTFT /, 'T ')
  const tpsRaw = latest ? latest.tps : session.avgTps
  const hasTps = tpsRaw != null && Number.isFinite(tpsRaw) && tpsRaw > 0
  const tpsStr = fmtTps(tpsRaw, Boolean(latest?.live))
  const tpsShort = tpsStr.replace(/ tok\/s$/, ' t/s')
  const tpsTight = tpsShort.replace(/ t\/s$/, 't/s')
  const prefix = showAgentPrefix ? `[${SOURCE_LABELS[session.source].tag}] ` : ''
  const isCold = cacheHealth?.status === 'cold'

  // Orca enforces a 64-character max length on statusBar.update `text`.
  // Step through progressively tighter formats so neither English nor Chinese
  // (with or without agent prefix, reasoning share, or cold alert) is ever rejected by the host.
  let candidates: string[]
  if (effectivePreset === 'minimal') {
    if (isCold) {
      candidates =
        lang === 'en'
          ? hasTps
            ? [`${prefix}⚠Cold │ ${tpsStr}`, `${prefix}⚠Cold │ ${tpsShort}`, `${prefix}⚠Cold│${tpsTight}`]
            : [`${prefix}${tok} tok • ⚠Cold`, `${prefix}${tok}·⚠Cold`]
          : hasTps
            ? [`${prefix}⚠已过期 │ ${tpsStr}`, `${prefix}⚠已过期 │ ${tpsShort}`, `${prefix}⚠已过期│${tpsTight}`]
            : [`${prefix}${tok} tok • ⚠已过期`, `${prefix}${tok}·⚠已过期`]
    } else {
      candidates = hasTps
        ? [`${prefix}${tpsStr}`, `${prefix}${tpsShort}`, `${prefix}${tpsTight}`]
        : [`${prefix}${tok} tokens`, `${prefix}${tok} tok`, `${prefix}${tok}`]
    }
  } else if (effectivePreset === 'standard') {
    candidates = isCold
      ? lang === 'en'
        ? [
            `${prefix}${tok} • ⚠Cold │ ${ttftStr} │ ${tpsStr}`,
            `${prefix}${tok} • ⚠Cold │ ${ttftStr} │ ${tpsShort}`,
            `${prefix}${tok}·⚠Cold │ ${ttftStr} │ ${tpsShort}`,
            `${prefix}${tok}·⚠Cold│${ttftShort}│${tpsTight}`
          ]
        : [
            `${prefix}${tok} • ⚠缓存已过 │ ${ttftStr} │ ${tpsStr}`,
            `${prefix}${tok} • ⚠已过期 │ ${ttftStr} │ ${tpsStr}`,
            `${prefix}${tok} • ⚠已过期 │ ${ttftStr} │ ${tpsShort}`,
            `${prefix}${tok}·⚠已过期│${ttftShort}│${tpsTight}`
          ]
      : [
          `${prefix}${tok} • ${cachePct}% │ ${ttftStr} │ ${tpsStr}`,
          `${prefix}${tok} • ${cachePct}% │ ${ttftStr} │ ${tpsShort}`,
          `${prefix}${tok}·${cachePct}% │ ${ttftStr} │ ${tpsShort}`,
          `${prefix}${tok}·${cachePct}%│${ttftShort}│${tpsTight}`
        ]
  } else if (effectivePreset === 'custom') {
    candidates = composeSectionCandidates({
      sections: normalizeStatusBarSections(customSections),
      isCustom: true,
      lang,
      prefix,
      tok,
      cachePct,
      isCold,
      reasoning,
      reasoningPct,
      turns,
      ttftStr,
      ttftShort,
      tpsStr,
      tpsShort,
      tpsTight
    })
  } else if (reasoning > 0) {
    // Full preset with logged reasoning tokens -> include compact reasoning ratio segment
    candidates = composeSectionCandidates({
      sections: PRESET_STATUS_BAR_SECTIONS.full,
      isCustom: false,
      lang,
      prefix,
      tok,
      cachePct,
      isCold,
      reasoning,
      reasoningPct,
      turns,
      ttftStr,
      ttftShort,
      tpsStr,
      tpsShort,
      tpsTight
    })
  } else {
    // Full preset without logged reasoning tokens -> preserve exact compact v1.6.0 layout
    candidates = isCold
      ? lang === 'en'
        ? (() => {
            const turnUnit = turns === 1 ? 'turn' : 'turns'
            return [
              `${prefix}${tok} tokens • ⚠Cold │ ${turns} ${turnUnit} │ ${ttftStr} │ ${tpsStr}`,
              `${prefix}${tok} tok • ⚠Cold │ ${turns} ${turnUnit} │ ${ttftStr} │ ${tpsStr}`,
              `${prefix}${tok} tok • ⚠Cold │ ${turns} ${turnUnit} │ ${ttftStr} │ ${tpsShort}`,
              `${prefix}${tok} tok·⚠Cold │ ${turns} ${turnUnit} │ ${ttftStr} │ ${tpsShort}`,
              `${prefix}${tok} tok·⚠Cold │ ${turns}t │ ${ttftStr} │ ${tpsShort}`,
              `${prefix}${tok}·⚠Cold│${turns}t│${ttftShort}│${tpsTight}`
            ]
          })()
        : [
            `${prefix}${tok} tokens • ⚠缓存已过 │ ${turns} 回合 │ ${ttftStr} │ ${tpsStr}`,
            `${prefix}${tok} tok • ⚠缓存已过 │ ${turns} 回合 │ ${ttftStr} │ ${tpsStr}`,
            `${prefix}${tok} tok • ⚠已过期 │ ${turns} 回合 │ ${ttftStr} │ ${tpsShort}`,
            `${prefix}${tok} tok·⚠已过期 │ ${turns}回合 │ ${ttftStr} │ ${tpsShort}`,
            `${prefix}${tok}·⚠已过期│${turns}轮│${ttftShort}│${tpsTight}`
          ]
      : lang === 'en'
        ? (() => {
            const turnUnit = turns === 1 ? 'turn' : 'turns'
            return [
              `${prefix}${tok} tokens • ${cachePct}% cache │ ${turns} ${turnUnit} │ ${ttftStr} │ ${tpsStr}`,
              `${prefix}${tok} tok • ${cachePct}% cache │ ${turns} ${turnUnit} │ ${ttftStr} │ ${tpsStr}`,
              `${prefix}${tok} tok • ${cachePct}% cache │ ${turns} ${turnUnit} │ ${ttftStr} │ ${tpsShort}`,
              `${prefix}${tok} tok·${cachePct}% cache │ ${turns} ${turnUnit} │ ${ttftStr} │ ${tpsShort}`,
              `${prefix}${tok} tok·${cachePct}% cache │ ${turns}t │ ${ttftStr} │ ${tpsShort}`,
              `${prefix}${tok} tok·${cachePct}% │ ${turns}t │ ${ttftStr} │ ${tpsShort}`,
              `${prefix}${tok}·${cachePct}%│${turns}t│${ttftShort}│${tpsTight}`
            ]
          })()
        : [
            `${prefix}${tok} tokens • ${cachePct}% 缓存 │ ${turns} 回合 │ ${ttftStr} │ ${tpsStr}`,
            `${prefix}${tok} tok • ${cachePct}% 缓存 │ ${turns} 回合 │ ${ttftStr} │ ${tpsStr}`,
            `${prefix}${tok} tok • ${cachePct}% 缓存 │ ${turns} 回合 │ ${ttftStr} │ ${tpsShort}`,
            `${prefix}${tok} tok·${cachePct}%缓存 │ ${turns}回合 │ ${ttftStr} │ ${tpsShort}`,
            `${prefix}${tok}·${cachePct}%│${turns}轮│${ttftShort}│${tpsTight}`
          ]
  }

  for (const candidate of candidates) {
    if (candidate.length <= STATUS_BAR_TEXT_MAX_LEN) return candidate
  }
  return clampStatusBarText(candidates[candidates.length - 1])
}
