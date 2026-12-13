import { execFile } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import type { Disposable, OrcaWorkerApi } from 'orca/worker'
import { collectAllSessions } from './adapters/index.ts'
import { defaultHomeDir, normFsPath } from './adapters/common.ts'
import {
  DEFAULT_CACHE_TTL_MINUTES,
  DEFAULT_COMPACT_RECOMMEND_K,
  computeCacheHealth
} from './cache-health.ts'
import {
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
import {
  extractFocusedSessionHint,
  matchesSessionIdSet,
  orderSessionsForDisplay,
  pickActiveSession,
  type FocusedSessionHint
} from './selection.ts'
import {
  DEFAULT_STATUS_BAR_SECTIONS,
  clampStatusBarText,
  formatStatusBarText,
  normalizeStatusBarPreset,
  normalizeStatusBarSections,
  serializeStatusBarSections,
  type CacheHealthInfo,
  type ClickOpenMode,
  type HistoryRange,
  type MetricsStatePayload,
  type PanelTab,
  type PanelTheme,
  type PluginConfig,
  type ResolvedLanguage,
  type SessionMetrics,
  type StatusBarPreset,
  type TokenScope,
  type UsageHistoryPayload
} from './protocol.ts'

const ITEM_ID = 'metrics'
const PANEL_ID = 'turn-metrics'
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
    enabledSources: {
      antigravity: true,
      claude: true,
      codex: true,
      opencode: true,
      gemini: true,
      pi: true,
      hermes: true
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
  let pinnedKey: string | null = null
  let lastState: MetricsStatePayload | null = null
  let historyCache: { fetchedAt: number; sessions: SessionMetrics[] } | null = null
  let cachedOpenTarget: { bin: string; key: string } | null = null
  let lastBarSig = ''
  let lastBarErrorLog = ''
  let lastEventWorkspaceId: string | null = null
  let lastEventFocusedHint: FocusedSessionHint | null = null
  const lastEventSessionByWorkspace = new Map<string, string>()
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
        enabledSources: {
          antigravity: s.enableAntigravity !== false,
          claude: s.enableClaude !== false,
          codex: s.enableCodex !== false,
          opencode: s.enableOpenCode !== false,
          gemini: s.enableGemini !== false,
          pi: s.enablePi !== false,
          hermes: s.enableHermes !== false
        }
      }
      return true
    } catch {
      /* keep current config */
      return false
    }
  }
  const initialSettingsReady = syncSettings()

  const resolveHostContext = async (): Promise<{
    focusedWorkspace: MetricsStatePayload['focusedWorkspace']
    focusedHint: FocusedSessionHint | null
    workingPrefixes: Set<string>
    runtimeSessionPrefixes: Set<string>
    workspaceSessionPrefixes: Set<string>
    terminalSessionMap: Map<string, string>
    isSharedPathWorkspace: boolean
  }> => {
    let focusedWorkspace: MetricsStatePayload['focusedWorkspace'] = null
    let focusedHint: FocusedSessionHint | null = null
    const workingPrefixes = new Set<string>()
    const runtimeSessionPrefixes = new Set<string>()
    const workspaceSessionPrefixes = new Set<string>()
    const terminalSessionMap = new Map<string, string>()
    let isSharedPathWorkspace = false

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
          if (a.terminalId && a.sessionId) {
            terminalSessionMap.set(a.terminalId, a.sessionId)
          }
          if (a.sessionId) {
            for (const v of normalizeNativeIdVariants(a.sessionId)) {
              workspaceSessionPrefixes.add(v)
              // Only 'working' means actively generating a turn; 'waiting' and 'blocked' are idle/paused tabs.
              if (a.state === 'working') {
                workingPrefixes.add(v)
              }
            }
          }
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
          for (const v of normalizeNativeIdVariants(s.sessionId)) {
            if (focusedWorkspace?.id && s.workspaceId && sameOrcaWorkspace(s.workspaceId, focusedWorkspace.id)) {
              workspaceSessionPrefixes.add(v)
            }
            if (s.running && inFocused) runtimeSessionPrefixes.add(v)
          }
        }
      }
    } catch {
      /* host queries are best-effort */
    }

    return {
      focusedWorkspace,
      focusedHint,
      workingPrefixes,
      runtimeSessionPrefixes,
      workspaceSessionPrefixes,
      terminalSessionMap,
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
      state.cacheHealth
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
      config.statusBarSections
    )
    const statusBarTone = computeTone(lastState.active, cacheHealth)
    const nextState: MetricsStatePayload = {
      ...lastState,
      updatedAt: nowMs,
      stateSeq: ++stateSeq,
      config: cloneConfig(config),
      resolvedLanguage,
      pinnedKey,
      cacheHealth,
      statusBarText,
      statusBarTone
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
        await initialSettingsReady
        const {
          focusedWorkspace,
          focusedHint,
          workingPrefixes,
          runtimeSessionPrefixes,
          workspaceSessionPrefixes,
          terminalSessionMap,
          isSharedPathWorkspace
        } = await resolveHostContext()

        const domainIndex = loadOrcaDomainIndex(homeDir)
        const domainMatch = resolveWorkspaceDomainMatch(focusedWorkspace?.id, domainIndex)
        const strictWorkspaceIsolation =
          Boolean(focusedWorkspace?.id) && (domainMatch.hasWorkspaceRecord || isSharedPathWorkspace)

        const scanNowMs = Date.now()
        const sessions = collectAllSessions(config, homeDir, 24, domainMatch.nativeIds).map((s) => {
          const lastAct = Math.max(
            s.updatedAt || 0,
            s.latestTurn?.endedAt || 0,
            s.latestTurn?.startedAt || 0
          )
          const ageMs = lastAct > 0 ? Math.max(0, scanNowMs - lastAct) : Number.POSITIVE_INFINITY
          const hostWorking =
            ageMs < HOST_WORKING_MAX_STALE_MS && matchesSessionIdSet(s, workingPrefixes)
          const hostRuntimeActive =
            ageMs < HOST_RUNTIME_MAX_STALE_MS && matchesSessionIdSet(s, runtimeSessionPrefixes)
          return {
            ...s,
            running: s.running || hostWorking || hostRuntimeActive
          }
        })
        sessions.sort((a, b) => {
          if (a.running !== b.running) return a.running ? -1 : 1
          return b.updatedAt - a.updatedAt
        })

        const lastEventSessionId = focusedWorkspace?.id
          ? lastEventSessionByWorkspace.get(focusedWorkspace.id) || null
          : null
        const focusScopeOpts = {
          focusedPath: focusedWorkspace?.path,
          workspaceSessionPrefixes,
          exactWorkspaceNativeIds: domainMatch.nativeIds,
          otherWorkspaceNativeIds: domainMatch.otherWorkspaceNativeIds,
          strictWorkspaceIsolation
        }
        const { session: active, followMode } = pickActiveSession(sessions, {
          pinnedKey,
          ...focusScopeOpts,
          hasFocusedWorkspace: Boolean(focusedWorkspace?.id || focusedWorkspace?.path),
          activeTabOrcaSessionId: domainMatch.activeTabOrcaSessionId,
          activeTabNativeIds: domainMatch.activeTabNativeIds,
          focusedHint,
          terminalSessionMap,
          lastEventSessionId
        })
        const orderedSessions = orderSessionsForDisplay(sessions, focusScopeOpts)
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
          liveConfig.statusBarSections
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
          active,
          cacheHealth,
          sessions: orderedSessions.slice(0, 24),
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
      const scanned = collectAllSessions(config, homeDir, 400, [], 366 * 86_400_000)
      historyCache = { fetchedAt: now, sessions: scanned }
    }
    const merged = lastState?.sessions?.length
      ? [...historyCache.sessions, ...lastState.sessions]
      : historyCache.sessions
    const catalog = await loadProjectCatalog()
    return buildUsageHistory(merged, range, now, catalog)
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
      state.config.statusBarSections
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
        lastEventSessionByWorkspace.set(wsKey, payload.sessionId)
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

  void initialSettingsReady.then(() => {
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
