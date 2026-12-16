import { truncateBranch, type BranchSource } from './branch.ts'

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
  | 'mcode'

export interface FocusedAgentInfo {
  id: string
  name: string
  source: AgentSource | null
  hasLocalMetrics: boolean
}

export type CollapsibleSectionId = 'controls' | 'turns' | 'sessions'

export const ALL_COLLAPSIBLE_SECTIONS: readonly CollapsibleSectionId[] = [
  'controls',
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

export type PanelTheme = 'auto' | 'light' | 'dark'

export type LanguagePreference = 'auto' | 'zh' | 'en'

export type ResolvedLanguage = 'zh' | 'en'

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
  | 'extra-root-fallback'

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
  'qwen-code',
  'mcode'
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
  'qwen-code': { name: 'Qwen Code', tag: 'QWN', color: '#c4b5fd' },
  mcode: { name: 'MiniMax Code', tag: 'MCD', color: '#f87171' }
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
  /** Model reported on the final call of this turn. */
  endModel?: string
  /** Final model call context footprint at the end of this turn (omitted when final call lacks prompt usage). */
  endContextTokens?: number
  /** False when the turn's final call had no measured prompt tokens (output-only), suppressing fallback heuristics. */
  endContextMeasured?: boolean
  /** Net change in endContextTokens compared to the immediately preceding turn (omitted/null on first turn, synthetic turns, or cross-model transitions). */
  contextDeltaTokens?: number | null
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





export interface MagpieAttribution {
  /** Routing alias from the gateway log (e.g. group/executor). */
  aliasModel?: string
  provider?: string
  /** Real backend model that served the latest request. */
  served?: string
  tries: number
  backendChanged: boolean
  affinityKept?: boolean
  affinityWhy?: string
  /** Miss-attribution note, e.g. backend switch / fallback retry. */
  note?: string
  at: number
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
  /** Epoch ms of the last turn's activity (last step end/start; falls back to updatedAt). 0 = unknown. */
  lastTurnAt: number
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
  /** Extra home root this session was scanned from (e.g. a WSL home via UNC); unset for the local home. */
  originRoot?: string
  /** magpie gateway attribution for the latest request, when routing logs exist. */
  magpie?: MagpieAttribution
}

export interface PluginConfig {
  clickOpenMode: ClickOpenMode
  defaultPanelTab: PanelTab
  popoverAutoClose: boolean
  panelTheme: PanelTheme
  language: LanguagePreference
  pollIntervalSec: number
  /** Comma/semicolon-separated extra home roots to scan for agent logs (e.g. WSL homes via \\wsl.localhost\<distro>\home\<user>). */
  extraHomeRoots: string
  enableMagpieAttribution: boolean
  /** Override magpie routing log dir; empty = auto (~/.config/magpie/routing + extra roots). */
  magpieRoutingDir: string
  opencodeDbPath: string
  piSessionsPath: string
  hermesStatePath: string
  dshSessionsPath?: string
  zcodeDbPath?: string
  enabledSources: Partial<Record<AgentSource, boolean>>
}

export type StatusBarTone = 'neutral' | 'accent' | 'success' | 'warning'

export interface RootScanDiagnostic {
  root: string
  sessionCount: number
  /** Epoch ms of the last actual scan of this root (extra roots scan at most every 15s). */
  lastScanAt: number | null
  /** Whether the root directory existed/readable at last scan; null = not scanned yet. */
  readable: boolean | null
  /** Conversation names held from this root's .orca name DB (last good read). */
  nameCount?: number
  /** Whether the last name-DB read succeeded; null = never attempted. */
  nameDbReadable?: boolean | null
  /** Why the last name-DB read failed (direct + snapshot attempts), when applicable. */
  nameDbError?: string
}

export interface DiagnosticsInfo {
  /** Effective parsed extraHomeRoots (after unescaping/dedupe), empty = not configured. */
  extraHomeRoots: string[]
  roots: RootScanDiagnostic[]
  localSessionCount: number
  /** Why extra-root (WSL) sessions are not being shown, when applicable. */
  fallbackNote?: string
  /** Why the focused workspace's branch is unknown, when applicable. */
  branchNote?: string
}

export interface MetricsStatePayload {
  updatedAt: number
  /** Monotonic state revision assigned by worker so out-of-order replies/broadcasts never overwrite newer UI state. */
  stateSeq?: number
  focusedWorkspace: {
    id?: string
    name?: string
    path?: string
    /** Focused workspace's branch (host-reported, or .git/HEAD fallback). */
    branch?: string
    branchSource?: BranchSource
  } | null
  config: PluginConfig
  resolvedLanguage: ResolvedLanguage
  selectedKey: string | null
  pinnedKey: string | null
  followMode: FollowMode
  /** Focused Orca agent identity when known (used for honest empty/unsupported-metrics display). */
  focusedAgent?: FocusedAgentInfo | null
  active: SessionMetrics | null
  /** Compact status-bar line (tokens • cache% │ tok/s); '—' when no session. */
  statusBarText: string
  statusBarTone: StatusBarTone
  sessions: SessionMetrics[]
  diagnostics?: DiagnosticsInfo
  /** Persisted collapsed section IDs in Live Session view (stored via plugin storage:own). */
  collapsedSections?: CollapsibleSectionId[]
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

/**
 * Compact status-bar line: focused workspace's branch (when known),
 * then context tokens, cache hit %, latest tok/s. The branch segment
 * is the focused workspace's own — when metrics fall back to a
 * non-current session the 非当前· prefix still attaches to the metrics
 * fields only, never to the branch. Unknown branch omits the segment
 * entirely (no placeholder). No session renders a bare dash after the
 * branch segment, so the branch stays glanceable even for agents
 * without local metrics.
 */
export function formatStatusBarText(
  session: SessionMetrics | null,
  followMode?: FollowMode | null,
  branch?: string | null
): string {
  const branchSeg = branch && branch.trim() ? `⎇ ${truncateBranch(branch)} │ ` : ''
  if (!session) return `${branchSeg}—`
  const ctx = session.latestContext
  const tokens = ctx?.totalTokens ?? session.totals.totalTokens
  const cachePct = ctx?.cachePct ?? session.totals.cachePct ??
    calcCachePct(session.totals.input, session.totals.cached, session.totals.cacheWrite)
  const tps = session.latestTurn?.tps
  const speed = tps != null && Number.isFinite(tps) && tps > 0
    ? ` │ ${Math.round(tps)} tok/s`
    : ''
  const line = `${fmtTokens(tokens)} • ${cachePct}% 缓存${speed}`
  // Extra-root fallback numbers are NOT the focused workspace's; the panel
  // labels them 非当前工作区 and the status bar must not silently present
  // them as current-workspace usage.
  return branchSeg + (followMode === 'extra-root-fallback' ? `非当前·${line}` : line)
}

export function statusBarTone(session: SessionMetrics | null): StatusBarTone {
  if (!session) return 'neutral'
  if (session.running || session.latestTurn?.live) return 'success'
  return 'neutral'
}

/**
 * Last-turn timestamp for display: the session's recorded lastTurnAt,
 * falling back to the latest turn's end/start, then updatedAt.
 * 0 when nothing is known.
 */
export function resolveLastTurnAt(session: SessionMetrics | null | undefined): number {
  if (!session) return 0
  const candidates = [
    session.lastTurnAt,
    session.latestTurn?.endedAt,
    session.latestTurn?.startedAt,
    session.turns?.[0]?.endedAt,
    session.turns?.[0]?.startedAt,
    session.updatedAt
  ]
  for (const c of candidates) {
    if (typeof c === 'number' && Number.isFinite(c) && c > 0) return c
  }
  return 0
}

/**
 * "21:43 · 12 分钟前" — absolute local time plus relative age.
 * Cross-day adds the date ("12月15日 21:43 · 1 天前"); cross-year adds
 * the year. Replaces the cache-expiry countdown: automatic prefix caches
 * have no hard TTL, so idle time is a fact, the window was a guess.
 */
export function formatLastTurnTime(ts: number, nowMs: number = Date.now()): string {
  if (!Number.isFinite(ts) || ts <= 0) return '—'
  const d = new Date(ts)
  const now = new Date(nowMs)
  const hh = String(d.getHours()).padStart(2, '0')
  const mm = String(d.getMinutes()).padStart(2, '0')
  const sameDay =
    d.getFullYear() === now.getFullYear() && d.getMonth() === now.getMonth() && d.getDate() === now.getDate()
  const abs = sameDay
    ? `${hh}:${mm}`
    : d.getFullYear() === now.getFullYear()
      ? `${d.getMonth() + 1}月${d.getDate()}日 ${hh}:${mm}`
      : `${d.getFullYear()}年${d.getMonth() + 1}月${d.getDate()}日 ${hh}:${mm}`
  const diffMs = Math.max(0, nowMs - ts)
  const diffMin = Math.floor(diffMs / 60_000)
  let rel: string
  if (diffMin < 1) rel = '刚刚'
  else if (diffMin < 60) rel = `${diffMin} 分钟前`
  else if (diffMin < 60 * 24) {
    const h = Math.floor(diffMin / 60)
    const m = diffMin % 60
    rel = m ? `${h} 小时 ${m} 分钟前` : `${h} 小时前`
  } else {
    rel = `${Math.floor(diffMin / (60 * 24))} 天前`
  }
  return rel === '刚刚' ? `${abs} · 刚刚` : `${abs} · ${rel}`
}
