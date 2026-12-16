import { execFile } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import type { Disposable, OrcaWorkerApi } from 'orca/worker'
import { collectAllSessions } from './adapters/index.ts'
import {
  defaultHomeDir,
  normFsPath,
  type PriorityLookupSpec
} from './adapters/common.ts'
import {
  DEFAULT_CACHE_TTL_MINUTES,
  DEFAULT_COMPACT_RECOMMEND_K,
  computeCacheHealth
} from './cache-health.ts'
import {
  HISTORY_PER_SOURCE_SESSION_CAP,
  HISTORY_SCAN_WINDOW_DAYS,
  buildUsageHistory,
  normalizeHistoryRange,
  type KnownProjectInfo,
  type KnownWorkspaceInfo,
  type ProjectCatalog
} from './history.ts'
import {
  loadOrcaDomainIndex,
  normalizeNativeIdVariants,
  resolveWorkspaceDomainMatch,
  workspaceLookupKeys
} from './orca-domain.ts'
import {
  buildStatusBarTooltip,
  normalizeLanguage,
  resolveEffectiveHostLocale,
  resolveLanguage
} from './i18n.ts'
import { createPopoverController } from './popover.ts'
import { computeSessionCostSummary } from './pricing.ts'
import {
  extractFocusedSessionHint,
  matchesScopedSessionIdSet,
  normalizeAgentHint,
  orderSessionsForDisplay,
  pickActiveSession,
  type FocusedSessionHint,
  type ScopedPrefixBucket
} from './selection.ts'
import {
  ALL_COLLAPSIBLE_SECTIONS,
  DEFAULT_STATUS_BAR_SECTIONS,
  clampStatusBarText,
  formatStatusBarText,
  normalizeCollapsedSections,
  normalizeStatusBarPreset,
  normalizeStatusBarSections,
  normalizeValueDisplayMode,
  serializeStatusBarSections,
  type AgentSource,
  type CacheHealthInfo,
  type ClickOpenMode,
  type CollapsibleSectionId,
  type HistoryRange,
  type MetricsStatePayload,
  type PanelTab,
  type PanelTheme,
  type PluginConfig,
  type ResolvedLanguage,
  type SessionMetrics,
  type StatusBarPreset,
  type TokenScope,
  type UsageHistoryPayload,
  type ValueDisplayMode
} from './protocol.ts'

const ITEM_ID = 'metrics'
const PANEL_ID = 'turn-metrics'
const COLLAPSED_SECTIONS_STORAGE_KEY = 'ui.collapsedSections'
const VALUE_DISPLAY_MODE_STORAGE_KEY = 'ui.valueDisplayMode'
const PANEL_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'panel')
const ACTIVE_LIVE_POLL_MS = 1000
const HOST_WORKING_MAX_STALE_MS = 120_000
const HOST_RUNTIME_MAX_STALE_MS = 30_000

function sameOrcaWorkspace(a?: string | null, b?: string | null): boolean {
  if (!a || !b) return false
  const keysA = workspaceLookupKeys(a)
  const keysB = new Set(workspaceLookupKeys(b))
  return keysA.some((k) => keysB.has(k))
}

export function computePollDelayMs(
  pollIntervalSec: number,
  active: SessionMetrics | null | undefined
): number {
  const baseMs = Math.max(2, pollIntervalSec) * 1000
  if (active && (active.running || active.latestTurn?.live)) {
    return Math.min(baseMs, ACTIVE_LIVE_POLL_MS)
  }
  return baseMs
}

function defaultConfig(): PluginConfig {
  return {
    clickOpenMode: 'sidebar',
    defaultPanelTab: 'history',
    popoverAutoClose: true,
    tokenScope: 'session',
    statusBarPreset: 'full',
    statusBarSections: [...DEFAULT_STATUS_BAR_SECTIONS],
    panelTheme: 'auto',
    language: 'auto',
    showAgentPrefix: false,
    pollIntervalSec: 3,
    enableCacheExpiryWarning: true,
    cacheTtlMinutes: DEFAULT_CACHE_TTL_MINUTES,
    compactRecommendK: DEFAULT_COMPACT_RECOMMEND_K,
    opencodeDbPath: '',
    piSessionsPath: '',
    hermesStatePath: '',
    dshSessionsPath: '',
    zcodeDbPath: '',
    enabledSources: {
      antigravity: true,
      claude: true,
      codex: true,
      opencode: true,
      gemini: true,
      pi: true,
      hermes: true,
      dsh: true,
      zcode: true,
      copilot: true,
      omp: true,
      'prime-agent': true,
      openclaw: true,
      qoder: true,
      kimi: true,
      muse: true,
      devin: true,
      jcode: true,
      droid: true,
      'qwen-code': true
    }
  }
}

function cloneConfig(cfg: PluginConfig): PluginConfig {
  return {
    ...cfg,
    statusBarSections: [...cfg.statusBarSections],
    enabledSources: { ...cfg.enabledSources }
  }
}

function getConfigSettingValue(cfg: PluginConfig, key: string): unknown {
  switch (key) {
    case 'clickOpenMode':
      return cfg.clickOpenMode
    case 'defaultPanelTab':
      return cfg.defaultPanelTab
    case 'popoverAutoClose':
      return cfg.popoverAutoClose
    case 'tokenScope':
      return cfg.tokenScope
    case 'statusBarPreset':
      return cfg.statusBarPreset
    case 'statusBarSections':
      return serializeStatusBarSections(cfg.statusBarSections)
    case 'panelTheme':
      return cfg.panelTheme
    case 'language':
      return cfg.language
    case 'showAgentPrefix':
      return cfg.showAgentPrefix
    case 'pollIntervalSec':
      return cfg.pollIntervalSec
    case 'enableCacheExpiryWarning':
      return cfg.enableCacheExpiryWarning
    case 'cacheTtlMinutes':
      return cfg.cacheTtlMinutes
    case 'compactRecommendK':
      return cfg.compactRecommendK
    default:
      return undefined
  }
}

function applySettingKeyToConfig(cfg: PluginConfig, key: string, value: unknown): void {
  switch (key) {
    case 'clickOpenMode':
      cfg.clickOpenMode = normalizeClickOpenMode(value)
      break
    case 'defaultPanelTab':
      cfg.defaultPanelTab = normalizePanelTab(value)
      break
    case 'popoverAutoClose':
      cfg.popoverAutoClose = value !== false
      break
    case 'tokenScope':
      cfg.tokenScope = normalizeScope(value)
      break
    case 'statusBarPreset':
      cfg.statusBarPreset = normalizeStatusBarPreset(value)
      break
    case 'statusBarSections':
      cfg.statusBarSections = normalizeStatusBarSections(value)
      break
    case 'panelTheme':
      cfg.panelTheme = normalizeTheme(value)
      break
    case 'language':
      cfg.language = normalizeLanguage(value)
      break
    case 'showAgentPrefix':
      cfg.showAgentPrefix = Boolean(value)
      break
    case 'pollIntervalSec':
      cfg.pollIntervalSec = normalizePollSec(value)
      break
    case 'enableCacheExpiryWarning':
      cfg.enableCacheExpiryWarning = value !== false
      break
    case 'cacheTtlMinutes':
      cfg.cacheTtlMinutes = normalizeCacheTtlMinutes(value)
      break
    case 'compactRecommendK':
      cfg.compactRecommendK = normalizeCompactRecommendK(value)
      break
  }
}

function cleanJson<T>(val: T): T {
  return JSON.parse(JSON.stringify(val)) as T
}

function normalizeScope(v: unknown): TokenScope {
  if (v === 'turn' || v === 'context' || v === 'session') return v
  return 'session'
}

function normalizeTheme(v: unknown): PanelTheme {
  if (v === 'light' || v === 'dark' || v === 'auto') return v
  return 'auto'
}

function normalizeClickOpenMode(v: unknown): ClickOpenMode {
  return v === 'popover' ? 'popover' : 'sidebar'
}

function normalizePanelTab(v: unknown): PanelTab {
  return v === 'live' ? 'live' : 'history'
}

function normalizePollSec(v: unknown): number {
  const n = Number(v)
  if (!Number.isFinite(n)) return 3
  return Math.min(60, Math.max(2, Math.round(n)))
}

export function normalizeCacheTtlMinutes(v: unknown): number {
  if (v == null || (typeof v === 'string' && v.trim() === '')) return DEFAULT_CACHE_TTL_MINUTES
  const n = Number(v)
  if (!Number.isFinite(n)) return DEFAULT_CACHE_TTL_MINUTES
  return Math.min(1440, Math.max(0, Math.round(n)))
}

export function normalizeCompactRecommendK(v: unknown): number {
  if (v == null || (typeof v === 'string' && v.trim() === '')) return DEFAULT_COMPACT_RECOMMEND_K
  const n = Number(v)
  if (!Number.isFinite(n)) return DEFAULT_COMPACT_RECOMMEND_K
  return Math.min(2000, Math.max(0, Math.round(n)))
}

function computeTone(
  session: SessionMetrics | null,
  cacheHealth?: CacheHealthInfo | null
): MetricsStatePayload['statusBarTone'] {
  if (!session) return 'neutral'
  if (session.running || session.latestTurn?.live) return 'success'
  if (cacheHealth?.status === 'cold') return 'warning'
  const tps = session.latestTurn?.tps
  if (tps != null && tps >= 100) return 'success'
  if (Date.now() - session.updatedAt < 120_000) return 'accent'
  return 'neutral'
}

function orcaCliCandidates(): string[] {
  const out: string[] = ['orca']
  if (process.platform === 'win32') {
    const localApp = process.env.LOCALAPPDATA || path.join(defaultHomeDir(), 'AppData', 'Local')
    out.unshift(path.join(localApp, 'Programs', 'orca', 'resources', 'bin', 'orca.exe'))
    out.unshift(path.join(path.dirname(process.execPath), 'resources', 'bin', 'orca.exe'))
  } else if (process.platform === 'darwin') {
    out.unshift('/Applications/Orca.app/Contents/Resources/bin/orca')
    out.unshift('/opt/homebrew/bin/orca')
  } else {
    out.unshift('/usr/local/bin/orca')
  }
  return [...new Set(out)]
}

let activeDispose: (() => void) | null = null

export default function activate(orca: OrcaWorkerApi): void {
  if (activeDispose) activeDispose()

  const homeDir = defaultHomeDir()
  let config = defaultConfig()
  let collapsedSections: CollapsibleSectionId[] = []
  let collapsedSectionsLoaded = false
  let collapsedWriteChain: Promise<void> = Promise.resolve()
  let pendingCollapsedWrites = 0
  let collapsedEpoch = 0
  let valueDisplayMode: ValueDisplayMode = 'api-value'
  let valueDisplayModeLoaded = false
  let valueDisplayWriteChain: Promise<void> = Promise.resolve()
  let pendingValueDisplayWrites = 0
  let valueDisplayEpoch = 0
  let pinnedKey: string | null = null
  let lastState: MetricsStatePayload | null = null
  let historyCache: { fetchedAt: number; sessions: SessionMetrics[] } | null = null
  let cachedOpenTarget: { bin: string; key: string } | null = null
  let lastBarSig = ''
  let lastBarErrorLog = ''
  let lastEventWorkspaceId: string | null = null
  let lastEventFocusedHint: FocusedSessionHint | null = null
  const lastEventSessionByWorkspace = new Map<string, { sessionId: string; source: AgentSource | null }>()
  const pendingPings = new Map<string, () => void>()
  let settingsWriteChain: Promise<void> = Promise.resolve()
  let pendingSettingWrites = 0
  let settingsEpoch = 0
  let stateSeq = 0
  let pingSeq = 0
  let lastHostTheme: 'light' | 'dark' | null = null
  let lastHostLocale: string | null = null
  let stopped = false
  let refreshing = false
  let pendingRefresh = false
  let inFlightRefresh: Promise<MetricsStatePayload> | null = null
  let pollTimer: ReturnType<typeof setTimeout> | null = null
  let debounceTimer: ReturnType<typeof setTimeout> | null = null
  let pendingTimer: ReturnType<typeof setTimeout> | null = null

  const subs: Disposable[] = []

  const getResolvedLanguage = (): ResolvedLanguage =>
    resolveLanguage(config.language, lastHostLocale)

  const syncSettings = async (): Promise<boolean> => {
    if (stopped) return false
    const myEpoch = ++settingsEpoch
    try {
      const s = await orca.settings.get()
      if (stopped || myEpoch !== settingsEpoch) return false
      config = {
        clickOpenMode: normalizeClickOpenMode(s.clickOpenMode),
        defaultPanelTab: normalizePanelTab(s.defaultPanelTab),
        popoverAutoClose: s.popoverAutoClose !== false,
        tokenScope: normalizeScope(s.tokenScope),
        statusBarPreset: normalizeStatusBarPreset(s.statusBarPreset),
        statusBarSections: normalizeStatusBarSections(s.statusBarSections),
        panelTheme: normalizeTheme(s.panelTheme),
        language: normalizeLanguage(s.language),
        showAgentPrefix: Boolean(s.showAgentPrefix),
        pollIntervalSec: normalizePollSec(s.pollIntervalSec),
        enableCacheExpiryWarning: s.enableCacheExpiryWarning !== false,
        cacheTtlMinutes: normalizeCacheTtlMinutes(s.cacheTtlMinutes),
        compactRecommendK: normalizeCompactRecommendK(s.compactRecommendK),
        opencodeDbPath: typeof s.opencodeDbPath === 'string' ? s.opencodeDbPath : '',
        piSessionsPath: typeof s.piSessionsPath === 'string' ? s.piSessionsPath : '',
        hermesStatePath: typeof s.hermesStatePath === 'string' ? s.hermesStatePath : '',
        dshSessionsPath: typeof s.dshSessionsPath === 'string' ? s.dshSessionsPath : '',
        zcodeDbPath: typeof s.zcodeDbPath === 'string' ? s.zcodeDbPath : '',
        enabledSources: {
          antigravity: s.enableAntigravity !== false,
          claude: s.enableClaude !== false,
          codex: s.enableCodex !== false,
          opencode: s.enableOpenCode !== false,
          gemini: s.enableGemini !== false,
          pi: s.enablePi !== false,
          hermes: s.enableHermes !== false,
          dsh: s.enableDsh !== false,
          zcode: s.enableZcode !== false,
          copilot: s.enableCopilot !== false,
          omp: s.enableOmp !== false,
          'prime-agent': s.enablePrimeAgent !== false,
          openclaw: s.enableOpenClaw !== false,
          qoder: s.enableQoder !== false,
          kimi: s.enableKimi !== false,
          muse: s.enableMuse !== false,
          devin: s.enableDevin !== false,
          jcode: s.enableJcode !== false,
          droid: s.enableDroid !== false,
          'qwen-code': s.enableQwenCode !== false
        }
      }
      return true
    } catch {
      /* keep current config */
      return false
    }
  }
  const initialSettingsReady = syncSettings()

  const syncCollapsedSections = async (): Promise<boolean> => {
    if (stopped) return false
    if (!orca.storage || typeof orca.storage.get !== 'function') {
      collapsedSectionsLoaded = true
      return false
    }
    const myEpoch = ++collapsedEpoch
    try {
      const stored = await orca.storage.get(COLLAPSED_SECTIONS_STORAGE_KEY)
      if (stopped || myEpoch !== collapsedEpoch) return false
      collapsedSections = normalizeCollapsedSections(stored)
      collapsedSectionsLoaded = true
      return true
    } catch {
      return false
    }
  }
  const syncValueDisplayMode = async (): Promise<boolean> => {
    if (stopped) return false
    if (!orca.storage || typeof orca.storage.get !== 'function') {
      valueDisplayModeLoaded = true
      return false
    }
    const myEpoch = ++valueDisplayEpoch
    try {
      const stored = await orca.storage.get(VALUE_DISPLAY_MODE_STORAGE_KEY)
      if (stopped || myEpoch !== valueDisplayEpoch) return false
      valueDisplayMode = normalizeValueDisplayMode(stored)
      valueDisplayModeLoaded = true
      return true
    } catch {
      return false
    }
  }
  const initialStorageReady = Promise.all([syncCollapsedSections(), syncValueDisplayMode()])

  const buildPriorityLookupSpec = (params: {
    pinnedKey: string | null
    focusedHint: FocusedSessionHint | null
    terminalSessionMap: Map<string, string>
    terminalProviderMap: Map<string, AgentSource>
    knownProviderByVariant?: Map<string, AgentSource | 'ambiguous'>
    activeTabNativeIds: string[]
    activeTabOrcaSessionId: string | null
    activeTabProvider?: string | null
    lastEventSession: { sessionId: string; source: AgentSource | null } | null
    workspaceNativeEntries: Array<{ id: string; provider?: string }>
    workingEntries: Array<{ id: string; source: AgentSource | null }>
  }): PriorityLookupSpec => {
    const any: string[] = []
    const bySource: Partial<Record<AgentSource, string[]>> = {}
    const exactOnlyBySource: Partial<Record<AgentSource, string[]>> = {}
    const seenAny = new Set<string>()
    const seenBySource = new Map<string, Set<string>>()
    const seenExactBySource = new Map<string, Set<string>>()

    const lookupKnownProvider = (id?: string | null): AgentSource | 'ambiguous' | null => {
      if (!id || !params.knownProviderByVariant) return null
      let found: AgentSource | null = null
      for (const v of normalizeNativeIdVariants(id)) {
        const prov = params.knownProviderByVariant.get(v)
        if (prov === 'ambiguous') return 'ambiguous'
        if (prov) {
          if (found && found !== prov) return 'ambiguous'
          found = prov
        }
      }
      return found
    }

    const addBucket = (
      bucketMap: Partial<Record<AgentSource, string[]>>,
      seenMap: Map<string, Set<string>>,
      source: AgentSource,
      id: string
    ) => {
      let set = seenMap.get(source)
      if (!set) {
        set = new Set<string>()
        seenMap.set(source, set)
      }
      if (set.has(id)) return
      set.add(id)
      if (!bucketMap[source]) bucketMap[source] = []
      bucketMap[source]!.push(id)
    }

    const addScoped = (
      raw?: string | null,
      explicitSource?: AgentSource | 'ambiguous' | null,
      exactOnly = false
    ) => {
      if (!raw || typeof raw !== 'string') return
      const trimmed = raw.trim()
      if (!trimmed) return
      let source: AgentSource | 'ambiguous' | null = explicitSource ?? null
      let id = trimmed
      const colonIdx = trimmed.indexOf(':')
      if (colonIdx > 0) {
        const parsedPrefix = normalizeAgentHint(trimmed.slice(0, colonIdx))
        if (parsedPrefix) {
          source = parsedPrefix
          id = trimmed.slice(colonIdx + 1).trim()
        }
      }
      if (!id) return
      if (!source) {
        source = lookupKnownProvider(id)
      }
      // Keep genuinely ambiguous IDs out of unscoped `any` broadcasts
      if (source === 'ambiguous') return
      if (source) {
        if (exactOnly) {
          addBucket(exactOnlyBySource, seenExactBySource, source, id)
        } else {
          addBucket(bySource, seenBySource, source, id)
        }
        return
      }
      if (!seenAny.has(id)) {
        seenAny.add(id)
        any.push(id)
      }
    }

    // 1. Pinned session: strict exact match scoped to its recorded agent source.
    if (params.pinnedKey) {
      addScoped(params.pinnedKey, null, true)
    }

    const resolveIdsProvider = (ids: Array<string | null | undefined>): AgentSource | 'ambiguous' | null => {
      let found: AgentSource | null = null
      for (const id of ids) {
        const prov = lookupKnownProvider(id)
        if (prov === 'ambiguous') return 'ambiguous'
        if (prov) {
          if (found && found !== prov) return 'ambiguous'
          found = prov
        }
      }
      return found
    }

    const hasUnsupportedRawProvider = (raw?: string | null): boolean => {
      const clean = typeof raw === 'string' ? raw.trim() : ''
      return Boolean(clean && !normalizeAgentHint(clean))
    }

    const activeTabUnsupported = hasUnsupportedRawProvider(params.activeTabProvider)
    const activeTabSource: AgentSource | 'ambiguous' | null = activeTabUnsupported
      ? null
      : normalizeAgentHint(params.activeTabProvider) ??
        resolveIdsProvider([...params.activeTabNativeIds, params.activeTabOrcaSessionId])

    // 2. Focused session hint (provider-scoped when known across focusedHint, terminal, tab, or host feeds).
    if (params.focusedHint) {
      const termId = params.focusedHint.terminalId
      const termSessId = termId ? params.terminalSessionMap.get(termId) : undefined
      const sameActiveTab = Boolean(
        params.focusedHint.orcaSessionId &&
          params.activeTabOrcaSessionId &&
          params.focusedHint.orcaSessionId.trim().toLowerCase() ===
            params.activeTabOrcaSessionId.trim().toLowerCase()
      )
      const focusedUnsupported =
        hasUnsupportedRawProvider(params.focusedHint.agent) || (sameActiveTab && activeTabUnsupported)
      if (!focusedUnsupported) {
        const hintSource: AgentSource | 'ambiguous' | null =
          normalizeAgentHint(params.focusedHint.agent) ??
          (termId ? params.terminalProviderMap.get(termId) ?? null : null) ??
          (sameActiveTab ? activeTabSource : null) ??
          resolveIdsProvider([
            params.focusedHint.providerSessionId,
            termSessId,
            params.focusedHint.orcaSessionId
          ])
        addScoped(params.focusedHint.providerSessionId, hintSource)
        if (termSessId) {
          addScoped(termSessId, hintSource)
        }
        if (sameActiveTab) {
          for (const id of params.activeTabNativeIds) {
            addScoped(id, hintSource ?? activeTabSource)
          }
        }
        addScoped(params.focusedHint.orcaSessionId, hintSource)
      }
    }

    // 3. Active chat tab native IDs (provider-scoped when domain record knows provider).
    if (!activeTabUnsupported) {
      for (const id of params.activeTabNativeIds) addScoped(id, activeTabSource)
      addScoped(params.activeTabOrcaSessionId, activeTabSource)
    }

    // 4. Last agent.status.changed event for this workspace.
    if (params.lastEventSession) {
      addScoped(params.lastEventSession.sessionId, params.lastEventSession.source)
    }

    // 5. Focused workspace domain entries (bounded); skip entries explicitly tagged with a non-metrics provider.
    for (const entry of params.workspaceNativeEntries.slice(0, 16)) {
      if (hasUnsupportedRawProvider(entry.provider)) continue
      addScoped(entry.id, normalizeAgentHint(entry.provider))
    }

    // 6. Bounded working/running terminal IDs when no stronger explicit focus exists
    //    (keeps explicit empty chat tabs isolated).
    const hasExplicitFocus = Boolean(
      params.pinnedKey ||
        params.focusedHint?.providerSessionId ||
        params.focusedHint?.orcaSessionId ||
        params.activeTabOrcaSessionId
    )
    if (!hasExplicitFocus) {
      for (const entry of params.workingEntries.slice(0, 8)) {
        addScoped(entry.id, entry.source)
      }
    }

    return { any, bySource, exactOnlyBySource }
  }

  const addToScopedBucket = (
    bucket: ScopedPrefixBucket,
    variant: string,
    source: AgentSource | null
  ) => {
    if (source) {
      let set = bucket.bySource[source]
      if (!set) {
        set = new Set<string>()
        bucket.bySource[source] = set
      }
      set.add(variant)
    } else {
      bucket.any.add(variant)
    }
  }

  const resolveHostContext = async (
    domainIndex?: ReturnType<typeof loadOrcaDomainIndex>
  ): Promise<{
    focusedWorkspace: MetricsStatePayload['focusedWorkspace']
    focusedHint: FocusedSessionHint | null
    inferredTerminalHint: FocusedSessionHint | null
    workingPrefixes: ScopedPrefixBucket
    runtimeSessionPrefixes: ScopedPrefixBucket
    workspaceSessionPrefixes: ScopedPrefixBucket
    terminalSessionMap: Map<string, string>
    terminalProviderMap: Map<string, AgentSource>
    terminalRawProviderMap: Map<string, string>
    knownProviderByVariant: Map<string, AgentSource | 'ambiguous'>
    workingEntries: Array<{ id: string; source: AgentSource | null }>
    isSharedPathWorkspace: boolean
  }> => {
    let focusedWorkspace: MetricsStatePayload['focusedWorkspace'] = null
    let focusedHint: FocusedSessionHint | null = null
    let ctxTerminals: Array<{
      id: string
      title?: string
      agent?: string
      sessionId?: string
      active?: boolean
    }> = []
    const workingPrefixes: ScopedPrefixBucket = { any: new Set<string>(), bySource: {} }
    const runtimeSessionPrefixes: ScopedPrefixBucket = { any: new Set<string>(), bySource: {} }
    const workspaceSessionPrefixes: ScopedPrefixBucket = { any: new Set<string>(), bySource: {} }
    const terminalSessionMap = new Map<string, string>()
    const terminalProviderMap = new Map<string, AgentSource>()
    const terminalRawProviderMap = new Map<string, string>()
    const workingEntries: Array<{ id: string; source: AgentSource | null }> = []
    const seenWorkingEntry = new Set<string>()
    const addWorkingEntry = (id?: string | null, source?: AgentSource | null) => {
      if (!id || typeof id !== 'string') return
      const trimmed = id.trim()
      if (!trimmed) return
      const dedupeKey = `${source || ''}:${trimmed}`
      if (seenWorkingEntry.has(dedupeKey)) return
      seenWorkingEntry.add(dedupeKey)
      workingEntries.push({ id: trimmed, source: source ?? null })
    }
    let isSharedPathWorkspace = false

    const rawAgents: Array<{
      terminalId?: string
      sessionId?: string
      state?: string
      rawAgent?: string
      source: AgentSource | null
    }> = []
    const rawRuntimeSessions: Array<{
      sessionId?: string
      inFocused: boolean
      inExplicitFocusedWs: boolean
      running: boolean
      rawAgent?: string
      source: AgentSource | null
    }> = []

    try {
      const ctx = orca.host.has('workspace.readContext')
        ? await orca.host.call('workspace.readContext').catch(() => null)
        : null
      if (ctx) {
        focusedWorkspace = {
          id: ctx.workspaceId,
          name: ctx.displayName,
          branch: ctx.branch
        }
        if (Array.isArray((ctx as any).terminals)) {
          ctxTerminals = ((ctx as any).terminals as unknown[])
            .filter((t): t is Record<string, unknown> => Boolean(t && typeof t === 'object'))
            .map((t) => ({
              id: typeof t.id === 'string' ? t.id.trim() : '',
              title: typeof t.title === 'string' ? t.title.trim() : undefined,
              agent:
                typeof t.agent === 'string'
                  ? t.agent.trim()
                  : typeof t.provider === 'string'
                    ? t.provider.trim()
                    : undefined,
              sessionId: typeof t.sessionId === 'string' ? t.sessionId.trim() : undefined,
              active: Boolean(t.active || t.focused || t.isActive || t.isFocused)
            }))
            .filter((t) => Boolean(t.id))
        }
        focusedHint = extractFocusedSessionHint(ctx)
        if (!focusedHint && ctx.workspaceId && ctx.workspaceId === lastEventWorkspaceId) {
          focusedHint = lastEventFocusedHint
        }
      }

      if (orca.host.has('workspace.list')) {
        const wsList = await orca.host.call('workspace.list', { includeStatus: false }).catch(() => null)
        if (wsList?.workspaces && focusedWorkspace?.id) {
          const match = wsList.workspaces.find((w) => w.id === focusedWorkspace?.id)
          if (match) {
            focusedWorkspace.path = match.path
            if (!focusedWorkspace.name) focusedWorkspace.name = match.project || match.name
            if (!focusedWorkspace.branch && match.branch) focusedWorkspace.branch = match.branch
            const normMatchPath = normFsPath(match.path)
            if (normMatchPath) {
              const siblings = wsList.workspaces.filter((w) => normFsPath(w.path) === normMatchPath)
              if (siblings.length > 1) isSharedPathWorkspace = true
            }
          }
        }
      }

      if (orca.host.has('agents.list')) {
        const ag = await orca.host
          .call('agents.list', focusedWorkspace?.id ? { workspaceId: focusedWorkspace.id } : undefined)
          .catch(() => null)
        for (const a of ag?.agents || []) {
          const agentWsId = typeof (a as any).workspaceId === 'string' ? (a as any).workspaceId : undefined
          if (focusedWorkspace?.id && agentWsId && !sameOrcaWorkspace(agentWsId, focusedWorkspace.id)) {
            continue
          }
          const agentRaw =
            typeof (a as any).agent === 'string'
              ? (a as any).agent
              : typeof (a as any).provider === 'string'
                ? (a as any).provider
                : undefined
          rawAgents.push({
            terminalId: a.terminalId,
            sessionId: a.sessionId,
            state: a.state,
            rawAgent: agentRaw?.trim() || undefined,
            source: normalizeAgentHint(agentRaw)
          })
        }
      }

      if (orca.host.has('agent.listSessions')) {
        const sl = await orca.host
          .call(
            'agent.listSessions',
            focusedWorkspace?.id ? { workspaceId: focusedWorkspace.id, limit: 30 } : { limit: 30 }
          )
          .catch(() => null)
        for (const s of sl?.sessions || []) {
          const inFocused =
            !focusedWorkspace?.id ||
            !s.workspaceId ||
            sameOrcaWorkspace(s.workspaceId, focusedWorkspace.id)
          const inExplicitFocusedWs = Boolean(
            focusedWorkspace?.id && s.workspaceId && sameOrcaWorkspace(s.workspaceId, focusedWorkspace.id)
          )
          const sessAgentRaw =
            typeof (s as any).agent === 'string'
              ? (s as any).agent
              : typeof (s as any).provider === 'string'
                ? (s as any).provider
                : undefined
          rawRuntimeSessions.push({
            sessionId: s.sessionId,
            inFocused,
            inExplicitFocusedWs,
            running: Boolean(s.running),
            rawAgent: sessAgentRaw?.trim() || undefined,
            source: normalizeAgentHint(sessAgentRaw)
          })
        }
      }
    } catch {
      /* host queries are best-effort */
    }

    // Reconcile known providers across agents.list, agent.listSessions, focusedHint, and domain records
    // BEFORE populating unscoped buckets so an untagged feed entry never leaks into another agent.
    const knownProviderByVariant = new Map<string, AgentSource | 'ambiguous'>()
    const recordKnownProvider = (id?: string | null, source?: AgentSource | null) => {
      if (!id || !source) return
      for (const v of normalizeNativeIdVariants(id)) {
        const prev = knownProviderByVariant.get(v)
        if (!prev) knownProviderByVariant.set(v, source)
        else if (prev !== source) knownProviderByVariant.set(v, 'ambiguous')
      }
    }

    if (focusedHint) {
      const fhSource = normalizeAgentHint(focusedHint.agent)
      if (fhSource) {
        recordKnownProvider(focusedHint.providerSessionId, fhSource)
        recordKnownProvider(focusedHint.orcaSessionId, fhSource)
        if (focusedHint.terminalId) {
          for (const a of rawAgents) {
            if (a.terminalId === focusedHint.terminalId && a.sessionId) {
              recordKnownProvider(a.sessionId, fhSource)
            }
          }
        }
      }
    }
    for (const a of rawAgents) recordKnownProvider(a.sessionId, a.source)
    // Filter out foreign-workspace runtime rows so another workspace's provider cannot pollute or create false conflicts here.
    for (const s of rawRuntimeSessions) {
      if (s.inFocused) recordKnownProvider(s.sessionId, s.source)
    }
    if (domainIndex && focusedWorkspace?.id) {
      const dm = resolveWorkspaceDomainMatch(focusedWorkspace.id, domainIndex)
      for (const e of dm.nativeIdEntries || []) {
        recordKnownProvider(e.id, normalizeAgentHint(e.provider))
      }
    }

    const resolveReconciledSource = (
      explicit: AgentSource | null,
      id?: string | null
    ): AgentSource | 'ambiguous' | null => {
      if (explicit) return explicit
      if (!id) return null
      let found: AgentSource | null = null
      for (const v of normalizeNativeIdVariants(id)) {
        const prov = knownProviderByVariant.get(v)
        if (prov === 'ambiguous') return 'ambiguous'
        if (prov) {
          if (found && found !== prov) return 'ambiguous'
          found = prov
        }
      }
      return found
    }

    for (const a of rawAgents) {
      if (a.terminalId && a.rawAgent) {
        terminalRawProviderMap.set(a.terminalId, a.rawAgent)
      }
      // If Orca explicitly tagged this terminal with an agent that has no local token-log adapter,
      // never put its ID into unscoped `any` buckets where another agent could hijack it.
      if (a.rawAgent && !a.source) {
        if (a.terminalId && a.sessionId) {
          terminalSessionMap.set(a.terminalId, a.sessionId)
        }
        continue
      }
      const resolvedSource = resolveReconciledSource(a.source, a.sessionId)
      if (a.terminalId && a.sessionId) {
        terminalSessionMap.set(a.terminalId, a.sessionId)
        if (resolvedSource && resolvedSource !== 'ambiguous') {
          terminalProviderMap.set(a.terminalId, resolvedSource)
        }
      }
      // Keep genuinely ambiguous untagged entries out of unrestricted fallback buckets.
      if (resolvedSource === 'ambiguous') continue
      if (a.sessionId) {
        for (const v of normalizeNativeIdVariants(a.sessionId)) {
          addToScopedBucket(workspaceSessionPrefixes, v, resolvedSource)
          // Only 'working' means actively generating a turn; 'waiting' and 'blocked' are idle/paused tabs.
          if (a.state === 'working') {
            addToScopedBucket(workingPrefixes, v, resolvedSource)
          }
        }
        if (a.state === 'working') {
          addWorkingEntry(a.sessionId, resolvedSource)
        }
      }
    }

    for (const s of rawRuntimeSessions) {
      if (s.rawAgent && !s.source) continue
      const resolvedSource = resolveReconciledSource(s.source, s.sessionId)
      if (resolvedSource === 'ambiguous') continue
      if (s.sessionId) {
        for (const v of normalizeNativeIdVariants(s.sessionId)) {
          if (s.inExplicitFocusedWs) {
            addToScopedBucket(workspaceSessionPrefixes, v, resolvedSource)
          }
          if (s.running && s.inFocused) {
            addToScopedBucket(runtimeSessionPrefixes, v, resolvedSource)
          }
        }
        if (s.running && s.inFocused) {
          addWorkingEntry(s.sessionId, resolvedSource)
        }
      }
    }

    // When Orca omits `activeTerminalId` / `activeAgent` in `workspace.readContext` (e.g. Orca 1.4.311
    // supplies `terminals` without `activeTerminalId`), infer the active/sole agent terminal cleanly
    // from `ctx.terminals` + `agents.list` so a focused `dsh` or `cursor` terminal never falls back
    // by `cwd` to an unrelated agent's session.
    let inferredTerminalHint: FocusedSessionHint | null = null
    if (!focusedHint) {
      const ctxTermById = new Map(ctxTerminals.map((t) => [t.id, t]))
      const rawAgentByTermId = new Map<string, (typeof rawAgents)[number]>()
      for (const a of rawAgents) {
        if (a.terminalId) rawAgentByTermId.set(a.terminalId, a)
      }

      const explicitActiveTerm = ctxTerminals.find((t) => t.active)
      if (explicitActiveTerm) {
        const matchedAgent = rawAgentByTermId.get(explicitActiveTerm.id)
        const agStr = explicitActiveTerm.agent || matchedAgent?.rawAgent || matchedAgent?.source || null
        const sid = explicitActiveTerm.sessionId || matchedAgent?.sessionId || null
        if (agStr || sid) {
          inferredTerminalHint = {
            surface: 'terminal',
            terminalId: explicitActiveTerm.id,
            providerSessionId: sid,
            agent: agStr
          }
        }
      }

      if (!inferredTerminalHint) {
        // Scope to terminals present in `ctx.terminals` when both feeds overlap, else use workspace `rawAgents`.
        const scopedAgents =
          ctxTermById.size > 0 && rawAgents.some((a) => a.terminalId && ctxTermById.has(a.terminalId))
            ? rawAgents.filter((a) => a.terminalId && ctxTermById.has(a.terminalId))
            : rawAgents

        const workingAgents = scopedAgents.filter((a) => a.state === 'working')
        const pickConsistentAgent = (
          list: typeof rawAgents
        ): (typeof rawAgents)[number] | null => {
          if (!list.length) return null
          if (list.length === 1 && (list[0].rawAgent || list[0].source || list[0].terminalId)) {
            return list[0]
          }
          const tagged = list.filter((a) => Boolean(a.rawAgent || a.source))
          if (tagged.length === list.length) {
            const keys = new Set(tagged.map((a) => (a.source || a.rawAgent || '').toLowerCase()))
            if (keys.size === 1) {
              return {
                rawAgent: tagged[0].rawAgent,
                source: tagged[0].source,
                state: tagged[0].state
              }
            }
          }
          return null
        }

        const chosen =
          pickConsistentAgent(workingAgents) ??
          (scopedAgents.length === 1 && (scopedAgents[0].rawAgent || scopedAgents[0].source)
            ? scopedAgents[0]
            : null)

        if (chosen && (chosen.rawAgent || chosen.source)) {
          inferredTerminalHint = {
            surface: 'terminal',
            terminalId: chosen.terminalId ?? null,
            providerSessionId: chosen.sessionId ?? null,
            agent: chosen.rawAgent || chosen.source || null
          }
        } else if (ctxTerminals.length === 1 && (ctxTerminals[0].agent || ctxTerminals[0].sessionId)) {
          inferredTerminalHint = {
            surface: 'terminal',
            terminalId: ctxTerminals[0].id,
            providerSessionId: ctxTerminals[0].sessionId ?? null,
            agent: ctxTerminals[0].agent ?? null
          }
        }
      }
    }

    return {
      focusedWorkspace,
      focusedHint,
      inferredTerminalHint,
      workingPrefixes,
      runtimeSessionPrefixes,
      workspaceSessionPrefixes,
      terminalSessionMap,
      terminalProviderMap,
      terminalRawProviderMap,
      knownProviderByVariant,
      workingEntries,
      isSharedPathWorkspace
    }
  }

  const openSidebarPanel = async (): Promise<void> => {
    const runOrca = (bin: string, args: string[]) =>
      new Promise<{ ok: boolean; stdout: string }>((resolve) => {
        execFile(bin, args, { timeout: 5000 }, (err, stdout) => {
          resolve({ ok: !err, stdout: String(stdout || '') })
        })
      })

    if (cachedOpenTarget) {
      const fast = await runOrca(cachedOpenTarget.bin, [
        'plugin',
        'open',
        cachedOpenTarget.key,
        '--panel',
        PANEL_ID
      ])
      if (fast.ok) return
      cachedOpenTarget = null
    }

    const bins = orcaCliCandidates().filter((b) => b === 'orca' || fs.existsSync(b))
    for (const bin of bins) {
      const listed = await runOrca(bin, ['plugin', 'list'])
      const m = listed.stdout.match(/^([a-z0-9_-]+\.turn-metrics)\s+/m)
      const keyCandidates = [
        ...(m?.[1] ? [m[1]] : []),
        'lciop123.turn-metrics',
        'local.turn-metrics'
      ]
      for (const key of new Set(keyCandidates)) {
        const opened = await runOrca(bin, ['plugin', 'open', key, '--panel', PANEL_ID])
        if (opened.ok) {
          cachedOpenTarget = { bin, key }
          return
        }
      }
    }
    if (orca.host.has('commands.run')) {
      void orca.host.call('commands.run', { action: 'sidebar.right.toggle' }).catch(() => undefined)
    }
  }

  const isSidebarPanelVisible = (): Promise<boolean> => {
    return new Promise((resolve) => {
      const id = `p-${++pingSeq}`
      let done = false
      const timer = setTimeout(() => {
        if (done) return
        done = true
        pendingPings.delete(id)
        resolve(false)
      }, 140)
      pendingPings.set(id, () => {
        if (done) return
        done = true
        clearTimeout(timer)
        pendingPings.delete(id)
        resolve(true)
      })
      try {
        orca.panels.post('panel.ping', { id })
      } catch {
        clearTimeout(timer)
        pendingPings.delete(id)
        resolve(false)
      }
    })
  }

  const toggleSidebarPanel = async (): Promise<void> => {
    const visible = await isSidebarPanelVisible()
    if (visible && orca.host.has('commands.run')) {
      await orca.host
        .call('commands.run', { action: 'sidebar.right.toggle' })
        .catch(() => undefined)
      return
    }
    await openSidebarPanel()
  }

  const pushStatusBar = (state: MetricsStatePayload): void => {
    if (stopped || !orca.host.has('statusBar.update')) return
    const text = clampStatusBarText(state.statusBarText)
    const tooltip = buildStatusBarTooltip(
      state.active,
      state.config.tokenScope,
      state.followMode,
      state.config.clickOpenMode,
      state.focusedWorkspace?.name,
      state.resolvedLanguage,
      state.cacheHealth,
      state.valueDisplayMode === 'tokens-only',
      state.focusedAgent
    )
    const sig = `${text}\n${state.statusBarTone}\n${tooltip}`
    if (sig !== lastBarSig) {
      lastBarSig = sig
      void orca.host
        .call('statusBar.update', {
          id: ITEM_ID,
          text,
          icon: 'bar-chart-3',
          tone: state.statusBarTone,
          tooltip,
          visible: true
        })
        .then(() => {
          if (lastBarSig === sig) lastBarErrorLog = ''
        })
        .catch((err) => {
          if (lastBarSig === sig) lastBarSig = ''
          const msg = err instanceof Error ? err.message : String(err)
          if (msg && msg !== lastBarErrorLog) {
            lastBarErrorLog = msg
            orca.log(`[statusBar] update failed: ${msg}`)
          }
        })
    }
  }

  let broadcastState = (state: MetricsStatePayload): void => {
    if (stopped) return
    const payload = cleanJson(state)
    orca.panels.post('metrics.updated', payload as any)
  }

  const applyConfigToLastState = (): MetricsStatePayload | null => {
    if (stopped || !lastState) return null
    const nowMs = Date.now()
    const resolvedLanguage = getResolvedLanguage()
    const cacheHealth = computeCacheHealth(lastState.active, {
      nowMs,
      enableCacheExpiryWarning: config.enableCacheExpiryWarning,
      cacheTtlMinutes: config.cacheTtlMinutes,
      compactRecommendK: config.compactRecommendK
    })
    const statusBarText = formatStatusBarText(
      lastState.active,
      config.tokenScope,
      config.showAgentPrefix,
      resolvedLanguage,
      cacheHealth,
      config.statusBarPreset,
      config.statusBarSections,
      lastState.focusedAgent
    )
    const statusBarTone = computeTone(lastState.active, cacheHealth)
    const nextState: MetricsStatePayload = {
      ...lastState,
      updatedAt: nowMs,
      stateSeq: ++stateSeq,
      config: cloneConfig(config),
      resolvedLanguage,
      pinnedKey,
      activeCost: computeSessionCostSummary(lastState.active),
      cacheHealth,
      statusBarText,
      statusBarTone
    }
    if (collapsedSectionsLoaded) {
      nextState.collapsedSections = [...collapsedSections]
    } else {
      delete nextState.collapsedSections
    }
    if (valueDisplayModeLoaded) {
      nextState.valueDisplayMode = valueDisplayMode
    } else {
      delete nextState.valueDisplayMode
    }
    lastState = nextState
    pushStatusBar(nextState)
    broadcastState(nextState)
    return nextState
  }

  const refresh = async (): Promise<MetricsStatePayload> => {
    if (refreshing) {
      pendingRefresh = true
      if (lastState) return lastState
      if (inFlightRefresh) return inFlightRefresh
    }
    refreshing = true
    const run = (async (): Promise<MetricsStatePayload> => {
      try {
        await Promise.all([initialSettingsReady, initialStorageReady])
        const domainIndex = loadOrcaDomainIndex(homeDir)
        const {
          focusedWorkspace,
          focusedHint,
          inferredTerminalHint,
          workingPrefixes,
          runtimeSessionPrefixes,
          workspaceSessionPrefixes,
          terminalSessionMap,
          terminalProviderMap,
          terminalRawProviderMap,
          knownProviderByVariant,
          workingEntries,
          isSharedPathWorkspace
        } = await resolveHostContext(domainIndex)

        const domainMatch = resolveWorkspaceDomainMatch(focusedWorkspace?.id, domainIndex)
        const strictWorkspaceIsolation =
          Boolean(focusedWorkspace?.id) && (domainMatch.hasWorkspaceRecord || isSharedPathWorkspace)
        const lastEventEntry = focusedWorkspace?.id
          ? lastEventSessionByWorkspace.get(focusedWorkspace.id) || null
          : null
        const lastEventSessionId = lastEventEntry?.sessionId || null
        const effectivePriorityHint =
          focusedHint ?? (!domainMatch.activeTabOrcaSessionId ? inferredTerminalHint : null)
        const priorityLookup = buildPriorityLookupSpec({
          pinnedKey,
          focusedHint: effectivePriorityHint,
          terminalSessionMap,
          terminalProviderMap,
          knownProviderByVariant,
          activeTabNativeIds: domainMatch.activeTabNativeIds,
          activeTabOrcaSessionId: domainMatch.activeTabOrcaSessionId,
          activeTabProvider: domainMatch.activeTabProvider,
          lastEventSession: lastEventEntry,
          workspaceNativeEntries: domainMatch.nativeIdEntries,
          workingEntries
        })

        const scanNowMs = Date.now()
        const sessions = collectAllSessions(config, homeDir, 24, priorityLookup).map((s) => {
          const lastAct = Math.max(
            s.updatedAt || 0,
            s.latestTurn?.endedAt || 0,
            s.latestTurn?.startedAt || 0
          )
          const ageMs = lastAct > 0 ? Math.max(0, scanNowMs - lastAct) : Number.POSITIVE_INFINITY
          const hostWorking =
            ageMs < HOST_WORKING_MAX_STALE_MS && matchesScopedSessionIdSet(s, workingPrefixes)
          const hostRuntimeActive =
            ageMs < HOST_RUNTIME_MAX_STALE_MS && matchesScopedSessionIdSet(s, runtimeSessionPrefixes)
          return {
            ...s,
            running: s.running || hostWorking || hostRuntimeActive
          }
        })
        sessions.sort((a, b) => {
          if (a.running !== b.running) return a.running ? -1 : 1
          return b.updatedAt - a.updatedAt
        })

        const focusScopeOpts = {
          focusedPath: focusedWorkspace?.path,
          workspaceSessionPrefixes: workspaceSessionPrefixes.any,
          workspaceSessionPrefixesBySource: workspaceSessionPrefixes.bySource,
          exactWorkspaceNativeIds: domainMatch.nativeIds,
          exactWorkspaceEntries: domainMatch.nativeIdEntries,
          otherWorkspaceNativeIds: domainMatch.otherWorkspaceNativeIds,
          strictWorkspaceIsolation
        }
        const { session: active, followMode, focusedAgent } = pickActiveSession(sessions, {
          pinnedKey,
          ...focusScopeOpts,
          hasFocusedWorkspace: Boolean(focusedWorkspace?.id || focusedWorkspace?.path),
          activeTabOrcaSessionId: domainMatch.activeTabOrcaSessionId,
          activeTabNativeIds: domainMatch.activeTabNativeIds,
          activeTabProvider: domainMatch.activeTabProvider,
          focusedHint,
          inferredTerminalHint,
          terminalSessionMap,
          terminalProviderMap,
          terminalRawProviderMap,
          knownProviderByVariant,
          lastEventSessionId,
          lastEventSource: lastEventEntry?.source ?? null
        })
        const orderedSessions = orderSessionsForDisplay(sessions, focusScopeOpts)
        let displaySessions = orderedSessions.slice(0, 24)
        if (active && !displaySessions.some((s) => s.key === active.key)) {
          const activeTagged = orderedSessions.find((s) => s.key === active.key) || active
          displaySessions = [activeTagged, ...displaySessions.slice(0, 23)]
        }
        const liveConfig: PluginConfig = cloneConfig(config)
        const nowMs = Date.now()
        const resolvedLanguage = getResolvedLanguage()
        const cacheHealth = computeCacheHealth(active, {
          nowMs,
          enableCacheExpiryWarning: liveConfig.enableCacheExpiryWarning,
          cacheTtlMinutes: liveConfig.cacheTtlMinutes,
          compactRecommendK: liveConfig.compactRecommendK
        })
        const statusBarText = formatStatusBarText(
          active,
          liveConfig.tokenScope,
          liveConfig.showAgentPrefix,
          resolvedLanguage,
          cacheHealth,
          liveConfig.statusBarPreset,
          liveConfig.statusBarSections,
          focusedAgent
        )
        const statusBarTone = computeTone(active, cacheHealth)

        const state: MetricsStatePayload = {
          updatedAt: nowMs,
          stateSeq: ++stateSeq,
          focusedWorkspace,
          config: liveConfig,
          resolvedLanguage,
          selectedKey: active?.key || null,
          pinnedKey,
          followMode,
          ...(focusedAgent ? { focusedAgent } : {}),
          active,
          activeCost: computeSessionCostSummary(active),
          cacheHealth,
          sessions: displaySessions,
          ...(collapsedSectionsLoaded ? { collapsedSections: [...collapsedSections] } : {}),
          ...(valueDisplayModeLoaded ? { valueDisplayMode } : {}),
          statusBarText,
          statusBarTone
        }
        if (stopped) return state
        lastState = state
        pushStatusBar(state)
        broadcastState(state)
        return state
      } finally {
        refreshing = false
        inFlightRefresh = null
        if (pendingRefresh && !stopped) {
          pendingRefresh = false
          if (pendingTimer) clearTimeout(pendingTimer)
          pendingTimer = setTimeout(() => {
            pendingTimer = null
            if (!stopped) void refresh()
          }, 250)
          pendingTimer.unref?.()
        } else if (!stopped) {
          restartPollTimer()
        }
      }
    })()
    inFlightRefresh = run
    return run
  }

  const scheduleDebouncedRefresh = (delayMs = 250): void => {
    if (stopped) return
    if (debounceTimer) clearTimeout(debounceTimer)
    debounceTimer = setTimeout(() => {
      debounceTimer = null
      if (!stopped) void refresh()
    }, delayMs)
    debounceTimer.unref?.()
  }

  const restartPollTimer = (): void => {
    if (pollTimer) {
      clearTimeout(pollTimer)
      pollTimer = null
    }
    if (stopped) return
    const delayMs = computePollDelayMs(config.pollIntervalSec, lastState?.active)
    pollTimer = setTimeout(() => {
      pollTimer = null
      if (!stopped) void refresh()
    }, delayMs)
    pollTimer.unref?.()
  }

  const loadProjectCatalog = async (): Promise<ProjectCatalog> => {
    const projects: KnownProjectInfo[] = []
    const workspaces: KnownWorkspaceInfo[] = []
    try {
      if (orca.host.has('project.list')) {
        const res = await orca.host.call('project.list').catch(() => null)
        for (const p of res?.projects || []) {
          if (p?.id && p?.name) {
            projects.push({ id: p.id, name: p.name, path: p.path || undefined })
          }
        }
      }
      if (orca.host.has('workspace.list')) {
        const res = await orca.host.call('workspace.list', { includeStatus: false }).catch(() => null)
        for (const w of res?.workspaces || []) {
          if (w?.id) {
            workspaces.push({
              id: w.id,
              name: w.name || undefined,
              path: w.path || undefined,
              projectId: w.projectId ?? null,
              projectName: w.project ?? null
            })
          }
        }
      }
    } catch {
      /* best-effort host catalog */
    }
    const domainIndex = loadOrcaDomainIndex(homeDir)
    return {
      projects,
      workspaces,
      workspaceIdByNativeId: domainIndex.workspaceKeyByNativeId
    }
  }

  const getHistoryPayload = async (
    range: HistoryRange,
    force = false
  ): Promise<UsageHistoryPayload> => {
    const now = Date.now()
    if (force || !historyCache || now - historyCache.fetchedAt > 60_000) {
      const scanned = collectAllSessions(
        config,
        homeDir,
        HISTORY_PER_SOURCE_SESSION_CAP,
        [],
        (HISTORY_SCAN_WINDOW_DAYS + 1) * 86_400_000
      )
      historyCache = { fetchedAt: now, sessions: scanned }
    }
    const merged = lastState?.sessions?.length
      ? [...historyCache.sessions, ...lastState.sessions]
      : historyCache.sessions
    const catalog = await loadProjectCatalog()
    return buildUsageHistory(merged, range, now, catalog, {
      scanWindowDays: HISTORY_SCAN_WINDOW_DAYS,
      perSourceSessionCap: HISTORY_PER_SOURCE_SESSION_CAP
    })
  }

  const refreshStateFreshness = (state: MetricsStatePayload): MetricsStatePayload => {
    const nowMs = Date.now()
    const cacheHealth = computeCacheHealth(state.active, {
      nowMs,
      enableCacheExpiryWarning: state.config.enableCacheExpiryWarning,
      cacheTtlMinutes: state.config.cacheTtlMinutes,
      compactRecommendK: state.config.compactRecommendK
    })
    const statusBarText = formatStatusBarText(
      state.active,
      state.config.tokenScope,
      state.config.showAgentPrefix,
      state.resolvedLanguage,
      cacheHealth,
      state.config.statusBarPreset,
      state.config.statusBarSections,
      state.focusedAgent
    )
    const statusBarTone = computeTone(state.active, cacheHealth)
    return {
      ...state,
      updatedAt: nowMs,
      stateSeq: ++stateSeq,
      cacheHealth,
      statusBarText,
      statusBarTone
    }
  }

  type SettingWritePlan = {
    patch: Partial<PluginConfig>
    writes: Array<[string, unknown]>
  }

  const persistSettingChanges = (
    label: string,
    buildPlan: (current: PluginConfig) => SettingWritePlan
  ): Promise<MetricsStatePayload> => {
    pendingSettingWrites++
    const run = async (): Promise<MetricsStatePayload> => {
      try {
        if (stopped) throw new Error('Plugin deactivated')
        await initialSettingsReady
        if (stopped) throw new Error('Plugin deactivated')

        const prevConfig = cloneConfig(config)
        const { patch, writes } = buildPlan(prevConfig)
        settingsEpoch++
        config = cloneConfig({ ...prevConfig, ...patch })
        applyConfigToLastState()

        const applied: Array<{ key: string; value: unknown; prevValue: unknown }> = []
        try {
          for (const [k, v] of writes) {
            if (stopped) throw new Error('Plugin deactivated')
            const prevValue = getConfigSettingValue(prevConfig, k)
            await orca.settings.set(k, v)
            applied.push({ key: k, value: v, prevValue })
            if (stopped) throw new Error('Plugin deactivated')
          }
          if (stopped) throw new Error('Plugin deactivated')
          const latest = applyConfigToLastState() || (await refresh())
          if (stopped) throw new Error('Plugin deactivated')
          return cleanJson(latest)
        } catch (err) {
          if (stopped) throw err

          let rollbackFailed = false
          const persistedConfig = cloneConfig(prevConfig)
          for (const item of applied) {
            applySettingKeyToConfig(persistedConfig, item.key, item.value)
          }
          if (applied.length > 0) {
            for (let i = applied.length - 1; i >= 0; i--) {
              if (stopped) throw err
              const item = applied[i]
              try {
                await orca.settings.set(item.key, item.prevValue)
                applySettingKeyToConfig(persistedConfig, item.key, item.prevValue)
              } catch (rbErr) {
                rollbackFailed = true
                const rbMsg = rbErr instanceof Error ? rbErr.message : String(rbErr)
                orca.log(`[settings] rollback failed for ${item.key}: ${rbMsg}`)
              }
            }
          }
          if (stopped) throw err

          if (rollbackFailed) {
            settingsEpoch++
            config = persistedConfig
            applyConfigToLastState()
            const msg = err instanceof Error ? err.message : String(err)
            orca.log(`[settings] partial write failure for ${label} (rollback incomplete): ${msg}`)
            const partialErr = new Error(`PARTIAL_SETTINGS_WRITE: ${msg}`) as Error & {
              code?: string
              partialWrite?: boolean
            }
            partialErr.code = 'PARTIAL_SETTINGS_WRITE'
            partialErr.partialWrite = true
            throw partialErr
          }

          settingsEpoch++
          config = prevConfig
          await syncSettings()
          if (stopped) throw err
          applyConfigToLastState()
          const msg = err instanceof Error ? err.message : String(err)
          orca.log(`[settings] failed to persist ${label}: ${msg}`)
          throw err
        }
      } finally {
        pendingSettingWrites = Math.max(0, pendingSettingWrites - 1)
      }
    }
    const task = settingsWriteChain.then(run, run)
    settingsWriteChain = task.then(
      () => undefined,
      () => undefined
    )
    return task
  }

  const handleRpc = async (name: string, input?: unknown): Promise<unknown> => {
    const rec = (input && typeof input === 'object' ? input : {}) as Record<string, unknown>
    switch (name) {
      case 'getState': {
        if (!lastState) return cleanJson(await refresh())
        if (
          (lastState.active?.running || lastState.active?.latestTurn?.live) &&
          Date.now() - lastState.updatedAt > 2000
        ) {
          return cleanJson(await refresh())
        }
        const fresh = refreshStateFreshness(lastState)
        lastState = fresh
        pushStatusBar(fresh)
        return cleanJson(fresh)
      }
      case 'refresh':
        historyCache = null
        return cleanJson(await refresh())
      case 'getHistory': {
        const range = normalizeHistoryRange(rec.range)
        return cleanJson(await getHistoryPayload(range, Boolean(rec.force)))
      }
      case 'pinSession': {
        pinnedKey = typeof rec.key === 'string' && rec.key ? rec.key : null
        if (lastState) {
          const pinned = pinnedKey
            ? lastState.sessions.find((s) => s.key === pinnedKey) || null
            : null
          if (pinned) {
            const nowMs = Date.now()
            const resolvedLanguage = getResolvedLanguage()
            const cacheHealth = computeCacheHealth(pinned, {
              nowMs,
              enableCacheExpiryWarning: config.enableCacheExpiryWarning,
              cacheTtlMinutes: config.cacheTtlMinutes,
              compactRecommendK: config.compactRecommendK
            })
            const statusBarText = formatStatusBarText(
              pinned,
              config.tokenScope,
              config.showAgentPrefix,
              resolvedLanguage,
              cacheHealth,
              config.statusBarPreset,
              config.statusBarSections
            )
            lastState = {
              ...lastState,
              updatedAt: nowMs,
              stateSeq: ++stateSeq,
              resolvedLanguage,
              pinnedKey,
              selectedKey: pinned.key,
              followMode: 'pinned',
              active: pinned,
              activeCost: computeSessionCostSummary(pinned),
              cacheHealth,
              statusBarText,
              statusBarTone: computeTone(pinned, cacheHealth)
            }
            pushStatusBar(lastState)
            broadcastState(lastState)
          } else {
            lastState = { ...lastState, pinnedKey }
          }
        }
        return cleanJson(await refresh())
      }
      case 'setScope': {
        const next = normalizeScope(rec.scope)
        return persistSettingChanges('tokenScope', () => ({
          patch: { tokenScope: next },
          writes: [['tokenScope', next]]
        }))
      }
      case 'setStatusBarPreset': {
        const next: StatusBarPreset = normalizeStatusBarPreset(rec.preset)
        return persistSettingChanges('statusBarPreset', () => {
          const patch: Partial<PluginConfig> = { statusBarPreset: next }
          const writes: Array<[string, unknown]> = [['statusBarPreset', next]]
          if (rec.sections !== undefined) {
            const nextSections = normalizeStatusBarSections(rec.sections)
            patch.statusBarSections = nextSections
            writes.push(['statusBarSections', serializeStatusBarSections(nextSections)])
          }
          return { patch, writes }
        })
      }
      case 'setStatusBarSections': {
        const nextSections = normalizeStatusBarSections(rec.sections)
        const serialized = serializeStatusBarSections(nextSections)
        const nextPreset: StatusBarPreset =
          rec.preset !== undefined ? normalizeStatusBarPreset(rec.preset) : 'custom'
        return persistSettingChanges('statusBarSections', () => ({
          patch: {
            statusBarPreset: nextPreset,
            statusBarSections: nextSections
          },
          writes: [
            ['statusBarPreset', nextPreset],
            ['statusBarSections', serialized]
          ]
        }))
      }
      case 'setTheme': {
        const next = normalizeTheme(rec.theme)
        return persistSettingChanges('panelTheme', () => ({
          patch: { panelTheme: next },
          writes: [['panelTheme', next]]
        }))
      }
      case 'setLanguage': {
        const next = normalizeLanguage(rec.language)
        return persistSettingChanges('language', () => ({
          patch: { language: next },
          writes: [['language', next]]
        }))
      }
      case 'togglePrefix': {
        const next = Boolean(rec.show)
        return persistSettingChanges('showAgentPrefix', () => ({
          patch: { showAgentPrefix: next },
          writes: [['showAgentPrefix', next]]
        }))
      }
      case 'setClickOpenMode': {
        const next = normalizeClickOpenMode(rec.mode)
        return persistSettingChanges('clickOpenMode', () => ({
          patch: { clickOpenMode: next },
          writes: [['clickOpenMode', next]]
        }))
      }
      case 'setCacheExpiryWarningEnabled': {
        const next = Boolean(rec.enabled)
        return persistSettingChanges('enableCacheExpiryWarning', () => ({
          patch: { enableCacheExpiryWarning: next },
          writes: [['enableCacheExpiryWarning', next]]
        }))
      }
      case 'setCacheExpiryConfig': {
        return persistSettingChanges('cacheExpiryConfig', () => {
          const patch: Partial<PluginConfig> = {}
          const writes: Array<[string, unknown]> = []
          if (rec.cacheTtlMinutes !== undefined) {
            const nextTtl = normalizeCacheTtlMinutes(rec.cacheTtlMinutes)
            patch.cacheTtlMinutes = nextTtl
            writes.push(['cacheTtlMinutes', nextTtl])
          }
          if (rec.compactRecommendK !== undefined) {
            const nextCompact = normalizeCompactRecommendK(rec.compactRecommendK)
            patch.compactRecommendK = nextCompact
            writes.push(['compactRecommendK', nextCompact])
          }
          return { patch, writes }
        })
      }
      case 'setCollapsedSections': {
        const hasSingleSection = typeof rec.section === 'string' && typeof rec.collapsed === 'boolean'
        const singleSection = hasSingleSection ? (rec.section as string) : null
        const singleCollapsed = hasSingleSection ? Boolean(rec.collapsed) : false
        const rawList =
          rec.collapsedSections !== undefined ? rec.collapsedSections : rec.sections
        pendingCollapsedWrites++
        const run = async (): Promise<MetricsStatePayload> => {
          try {
            if (stopped) throw new Error('Plugin deactivated')
            await Promise.all([initialSettingsReady, initialStorageReady])
            if (stopped) throw new Error('Plugin deactivated')
            if (!collapsedSectionsLoaded) {
              await syncCollapsedSections()
              if (stopped) throw new Error('Plugin deactivated')
              if (!collapsedSectionsLoaded) {
                const readErr = new Error(
                  'Storage unavailable: could not load existing collapsed sections before update'
                )
                orca.log('[storage] aborted collapsedSections write: initial storage read still failing')
                throw readErr
              }
            }
            let next: CollapsibleSectionId[]
            if (singleSection !== null) {
              const valid = (ALL_COLLAPSIBLE_SECTIONS as readonly string[]).includes(singleSection)
              if (valid) {
                const set = new Set<CollapsibleSectionId>(collapsedSections)
                if (singleCollapsed) set.add(singleSection as CollapsibleSectionId)
                else set.delete(singleSection as CollapsibleSectionId)
                next = ALL_COLLAPSIBLE_SECTIONS.filter((s) => set.has(s))
              } else {
                next = [...collapsedSections]
              }
            } else {
              next = normalizeCollapsedSections(rawList)
            }
            if (orca.storage && typeof orca.storage.set === 'function') {
              try {
                await orca.storage.set(COLLAPSED_SECTIONS_STORAGE_KEY, next)
              } catch (err) {
                const msg = err instanceof Error ? err.message : String(err)
                orca.log(`[storage] failed to persist collapsedSections: ${msg}`)
                throw err
              }
            }
            if (stopped) throw new Error('Plugin deactivated')
            collapsedEpoch++
            collapsedSections = next
            collapsedSectionsLoaded = true
            const latest = applyConfigToLastState() || (await refresh())
            return cleanJson(latest)
          } finally {
            pendingCollapsedWrites = Math.max(0, pendingCollapsedWrites - 1)
          }
        }
        const task = collapsedWriteChain.then(run, run)
        collapsedWriteChain = task.then(
          () => undefined,
          () => undefined
        )
        return task
      }
      case 'setValueDisplayMode': {
        const nextMode = normalizeValueDisplayMode(rec.mode)
        pendingValueDisplayWrites++
        const run = async (): Promise<MetricsStatePayload> => {
          try {
            if (stopped) throw new Error('Plugin deactivated')
            await Promise.all([initialSettingsReady, initialStorageReady])
            if (stopped) throw new Error('Plugin deactivated')
            if (orca.storage && typeof orca.storage.set === 'function') {
              try {
                await orca.storage.set(VALUE_DISPLAY_MODE_STORAGE_KEY, nextMode)
              } catch (err) {
                const msg = err instanceof Error ? err.message : String(err)
                orca.log(`[storage] failed to persist valueDisplayMode: ${msg}`)
                throw err
              }
            }
            if (stopped) throw new Error('Plugin deactivated')
            valueDisplayEpoch++
            valueDisplayMode = nextMode
            valueDisplayModeLoaded = true
            const latest = applyConfigToLastState() || (await refresh())
            return cleanJson(latest)
          } finally {
            pendingValueDisplayWrites = Math.max(0, pendingValueDisplayWrites - 1)
          }
        }
        const task = valueDisplayWriteChain.then(run, run)
        valueDisplayWriteChain = task.then(
          () => undefined,
          () => undefined
        )
        return task
      }
      case 'togglePopover':
        return popover.toggle()
      case 'panelPong': {
        const id = typeof rec.id === 'string' ? rec.id : ''
        const fn = pendingPings.get(id)
        if (fn) fn()
        return { ok: true }
      }
      case 'reportHostTheme': {
        const scheme = rec.colorScheme
        if (scheme === 'light' || scheme === 'dark') {
          if (lastHostTheme !== scheme) {
            lastHostTheme = scheme
            popover.broadcast('theme.host', { colorScheme: scheme })
          }
        }
        return { ok: true }
      }
      case 'reportHostLocale': {
        const locale = typeof rec.locale === 'string' ? rec.locale.trim() : ''
        if (locale && locale !== lastHostLocale) {
          const prevLang = getResolvedLanguage()
          lastHostLocale = locale
          popover.broadcast('locale.host', { locale })
          if (config.language === 'auto' && getResolvedLanguage() !== prevLang) {
            applyConfigToLastState()
          }
        }
        return { ok: true, resolvedLanguage: getResolvedLanguage() }
      }
      default:
        throw new Error(`Unknown RPC method: ${name}`)
    }
  }

  const popover = createPopoverController({
    panelDir: PANEL_DIR,
    rpc: handleRpc,
    getTheme: () => ({
      panelTheme: config.panelTheme,
      hostTheme: lastHostTheme
    }),
    getLocale: () => ({
      language: config.language,
      hostLocale: resolveEffectiveHostLocale(lastHostLocale)
    }),
    log: (msg) => orca.log(msg),
    onFallbackToSidebar: openSidebarPanel
  })

  broadcastState = (state: MetricsStatePayload): void => {
    if (stopped) return
    const payload = cleanJson(state)
    orca.panels.post('metrics.updated', payload as any)
    popover.broadcast('metrics.updated', payload)
  }

  const rpcNames = [
    'getState',
    'refresh',
    'getHistory',
    'pinSession',
    'setScope',
    'setStatusBarPreset',
    'setStatusBarSections',
    'setTheme',
    'setLanguage',
    'togglePrefix',
    'setClickOpenMode',
    'setCacheExpiryWarningEnabled',
    'setCacheExpiryConfig',
    'setCollapsedSections',
    'setValueDisplayMode',
    'togglePopover',
    'panelPong',
    'reportHostTheme',
    'reportHostLocale'
  ]
  for (const name of rpcNames) {
    subs.push(
      orca.panels.handle(name, async (input) => (await handleRpc(name, input)) as any)
    )
  }

  subs.push(
    orca.commands.register('turn-metrics.refresh', async () => {
      historyCache = null
      const s = await refresh()
      return s.statusBarText
    }),
    orca.commands.register('turn-metrics.togglePopover', async () => {
      await popover.toggle()
    }),
    orca.commands.register('turn-metrics.openPanel', async () => {
      await initialSettingsReady
      if (config.clickOpenMode === 'popover') {
        await popover.toggle()
        return
      }
      await toggleSidebarPanel()
    })
  )

  subs.push(
    orca.events.on('agent.status.changed', (payload) => {
      const wsKey = payload?.workspaceListId || payload?.workspaceId || null
      if (wsKey && payload?.sessionId) {
        const rawEvAgent =
          typeof (payload as any)?.agent === 'string'
            ? (payload as any).agent.trim()
            : typeof (payload as any)?.provider === 'string'
              ? (payload as any).provider.trim()
              : ''
        const evSource = normalizeAgentHint(rawEvAgent || undefined)
        // Skip storing explicitly non-metrics providers as unscoped events
        if (!rawEvAgent || evSource) {
          lastEventSessionByWorkspace.set(wsKey, { sessionId: payload.sessionId, source: evSource })
        }
      }
      scheduleDebouncedRefresh(180)
    }),
    orca.events.on('workspace.changed', (payload) => {
      const ctx = payload?.context
      const nextWsId = ctx?.workspaceId || null
      if (nextWsId && lastEventWorkspaceId && nextWsId !== lastEventWorkspaceId) {
        pinnedKey = null
      }
      lastEventWorkspaceId = nextWsId
      lastEventFocusedHint = extractFocusedSessionHint(ctx)
      scheduleDebouncedRefresh(50)
    }),
    orca.settings.onDidChange(() => {
      historyCache = null
      const runSync = () =>
        syncSettings().then((applied) => {
          if (!applied || stopped) return
          restartPollTimer()
          applyConfigToLastState()
          void refresh()
        })
      if (pendingSettingWrites > 0) {
        const waitAndSync = (): void => {
          void settingsWriteChain
            .catch(() => undefined)
            .then(() => {
              if (stopped) return
              if (pendingSettingWrites > 0) {
                waitAndSync()
                return
              }
              return runSync()
            })
        }
        waitAndSync()
      } else {
        void runSync()
      }
    })
  )

  if (orca.storage && typeof orca.storage.onDidChange === 'function') {
    subs.push(
      orca.storage.onDidChange((change) => {
        if (change?.key === COLLAPSED_SECTIONS_STORAGE_KEY) {
          const runSync = () =>
            syncCollapsedSections().then((applied) => {
              if (!applied || stopped) return
              applyConfigToLastState()
            })
          if (pendingCollapsedWrites > 0) {
            const waitAndSync = (): void => {
              void collapsedWriteChain
                .catch(() => undefined)
                .then(() => {
                  if (stopped) return
                  if (pendingCollapsedWrites > 0) {
                    waitAndSync()
                    return
                  }
                  return runSync()
                })
            }
            waitAndSync()
          } else {
            void runSync()
          }
          return
        }
        if (change?.key === VALUE_DISPLAY_MODE_STORAGE_KEY) {
          const runSync = () =>
            syncValueDisplayMode().then((applied) => {
              if (!applied || stopped) return
              applyConfigToLastState()
            })
          if (pendingValueDisplayWrites > 0) {
            const waitAndSync = (): void => {
              void valueDisplayWriteChain
                .catch(() => undefined)
                .then(() => {
                  if (stopped) return
                  if (pendingValueDisplayWrites > 0) {
                    waitAndSync()
                    return
                  }
                  return runSync()
                })
            }
            waitAndSync()
          } else {
            void runSync()
          }
        }
      })
    )
  }

  void Promise.all([initialSettingsReady, initialStorageReady]).then(() => {
    if (stopped) return
    restartPollTimer()
    void refresh()
  })

  activeDispose = () => {
    stopped = true
    if (pollTimer) clearTimeout(pollTimer)
    if (debounceTimer) clearTimeout(debounceTimer)
    if (pendingTimer) clearTimeout(pendingTimer)
    pollTimer = null
    debounceTimer = null
    pendingTimer = null
    pendingPings.clear()
    void popover.dispose()
    for (const s of subs) {
      try {
        s.dispose()
      } catch {
        /* ignore */
      }
    }
  }
}

export function deactivate(): void {
  if (activeDispose) {
    activeDispose()
    activeDispose = null
  }
}
