import { execFile } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { Disposable, OrcaWorkerApi } from 'orca/worker'
import { listAgentSessions, getWorkspaceBranch } from './wsl-bridge-client.ts'
import { collectAllSessions } from './adapters/index.ts'
import {
  BEACON_INTERVAL_MS,
  REMOTE_POLL_INTERVAL_MS,
  RemoteBeaconReader,
  encodeBeaconLines,
  mergeRemoteSessions
} from './remote-beacons.ts'
import { enrichSessionsWithMagpie, magpieRoutingDirs } from './magpie.ts'
import {
  defaultHomeDir,
  normFsPath,
  type PriorityLookupSpec
} from './adapters/common.ts'
import {
  applyHostSessionTitles,
  loadOrcaDomainIndex,
  mergeSessionNames,
  normalizeNativeIdVariants,
  resolveWorkspaceDomainMatch,
  workspaceLookupKeys,
  workspacePathFromId
} from './orca-domain.ts'
import {
  normalizeLanguage,
  resolveEffectiveHostLocale,
  resolveLanguage
} from './i18n.ts'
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
  BRANCH_HEAD_CACHE_TTL_MS,
  resolveFocusedBranch,
  type BranchLookup
} from './branch.ts'
import {
  ALL_COLLAPSIBLE_SECTIONS,
  normalizeCollapsedSections,
  type AgentSource,
  type ClickOpenMode,
  type CollapsibleSectionId,
  type MetricsStatePayload,
  type PanelTab,
  type PanelTheme,
  type PluginConfig,
  type ResolvedLanguage,
  type DiagnosticsInfo,
  type SessionMetrics,
  formatStatusBarText,
  statusBarTone
} from './protocol.ts'

const PANEL_ID = 'turn-metrics-lean'
const STATUS_BAR_ITEM_ID = 'metrics'
const COLLAPSED_SECTIONS_STORAGE_KEY = 'ui.collapsedSections'
const ACTIVE_LIVE_POLL_MS = 1000
const HOST_WORKING_MAX_STALE_MS = 120_000
const HOST_RUNTIME_MAX_STALE_MS = 30_000
const AGENTS_LIST_BACKOFF_MS = 60_000
const SETTINGS_RESYNC_MS = 30_000

/**
 * agents.list failure backoff: when the host rejects the selector
 * (selector_not_found, e.g. the focused workspace id belongs to another
 * runtime such as WSL), retrying every 3s poll spams the host log.
 * Remember failures per workspace and skip each for 60s. v9 kept a single
 * slot and reset on workspace change, so alternating between two failing
 * workspaces (or failing -> local success -> back) retried on every
 * switch and spammed a log line each time; per-workspace entries fix
 * that. Trade-off: if a runtime recovers, returning to its workspace may
 * wait out the remainder of its 60s before agents.list is retried.
 */
export class AgentsListBackoff {
  private retryAtByWorkspace = new Map<string, number>()
  shouldCall(workspaceId: string, now = Date.now()): boolean {
    const retryAt = this.retryAtByWorkspace.get(workspaceId)
    return retryAt === undefined || now >= retryAt
  }
  recordFailure(workspaceId: string, now = Date.now()): void {
    this.retryAtByWorkspace.set(workspaceId, now + AGENTS_LIST_BACKOFF_MS)
    for (const [id, retryAt] of this.retryAtByWorkspace) {
      if (id !== workspaceId && now >= retryAt) this.retryAtByWorkspace.delete(id)
    }
  }
  recordSuccess(workspaceId?: string): void {
    if (workspaceId) this.retryAtByWorkspace.delete(workspaceId)
    else this.retryAtByWorkspace.clear()
  }
}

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

function toBridgePosixPath(input: string): string | null {
  const raw = String(input || '').trim()
  if (!raw) return null
  if (raw.startsWith('/')) return raw
  const unc = /^[\\/]{2,}(?:wsl\.localhost|wsl\$)[\\/][^\\/]+[\\/](.*)$/i.exec(raw)
  if (unc) return '/' + unc[1].replace(/\\/g, '/').replace(/^\/+/, '')
  return null
}

interface BridgeSessionsResult {
  distro: string
  readable: boolean
  scannedAt: number
  sessions: SessionMetrics[]
  names?: Record<string, { name: string; source?: string }>
  diagnostics: {
    nameDb: { readable: boolean; nameCount: number; error?: string }
  }
}

export interface SessionLabelEntry {
  pathKey: string
  projectName?: string
  worktreeName?: string
}

export interface SessionLabels {
  projectName?: string
  worktreeName?: string
}

function normalizeLabelPath(p?: string | null): string {
  let s = String(p || '').trim()
  if (!s) return ''
  s = s.replace(/^file:\/\//i, '')
  s = s.replace(/\\/g, '/').replace(/\/+/g, '/')
  if (s.length > 1) s = s.replace(/\/+$/, '')
  return s
}

function labelPathKey(p?: string | null): string {
  const s = normalizeLabelPath(p)
  if (!s) return ''
  const windowsStyle = /^[A-Za-z]:\//.test(s) || s.startsWith('//')
  return windowsStyle ? s.toLowerCase() : s
}

function trimLabel(v: unknown): string {
  return typeof v === 'string' ? v.trim() : ''
}

function pathBasename(p?: string | null): string {
  const s = normalizeLabelPath(p)
  if (!s || s === '/') return ''
  const idx = s.lastIndexOf('/')
  return idx >= 0 ? s.slice(idx + 1) : s
}

/** Build a longest-prefix cwd -> label index from workspace.list / project.list rows. */
export function buildWorkspaceLabelIndex(workspaces: unknown, projects: unknown): SessionLabelEntry[] {
  const projectNameById = new Map<string, string>()
  for (const p of Array.isArray(projects) ? projects : []) {
    if (!p || typeof p !== 'object') continue
    const row = p as Record<string, unknown>
    const id = trimLabel(row.id)
    const name = trimLabel(row.name)
    if (id && name) projectNameById.set(id, name)
  }
  const index: SessionLabelEntry[] = []
  for (const w of Array.isArray(workspaces) ? workspaces : []) {
    if (!w || typeof w !== 'object') continue
    const row = w as Record<string, unknown>
    const pathKey = labelPathKey(typeof row.path === 'string' ? row.path : '')
    if (!pathKey) continue
    const projectId = trimLabel(row.projectId)
    const projectName =
      trimLabel(row.project) || (projectId ? projectNameById.get(projectId) || '' : '') || undefined
    const worktreeName = trimLabel(row.name) || pathBasename(String(row.path || '')) || undefined
    if (!projectName && !worktreeName) continue
    index.push({
      pathKey,
      ...(projectName ? { projectName } : {}),
      ...(worktreeName ? { worktreeName } : {})
    })
  }
  return index
}

/** Path-only fallback when host workspace/project lists are unavailable or miss the cwd. */
export function fallbackSessionLabels(cwd?: string | null): SessionLabels {
  const s = normalizeLabelPath(cwd)
  if (!s) return {}
  const workspaceMatch = s.match(/(?:^|\/)orca\/workspaces\/([^/]+)\/([^/]+)(?:\/|$)/i)
  if (workspaceMatch) {
    return { projectName: workspaceMatch[1], worktreeName: workspaceMatch[2] }
  }
  const projectMatch = s.match(/(?:^|\/)orca\/projects\/([^/]+)(?:\/|$)/i)
  if (projectMatch) {
    return { projectName: projectMatch[1], worktreeName: projectMatch[1] }
  }
  const base = pathBasename(s)
  return base ? { projectName: base, worktreeName: base } : {}
}

export function resolveSessionLabels(
  cwd: string | null | undefined,
  index: readonly SessionLabelEntry[]
): SessionLabels {
  const cwdKey = labelPathKey(cwd)
  let best: SessionLabelEntry | null = null
  if (cwdKey) {
    for (const entry of index) {
      if (!entry.pathKey) continue
      const isPrefix =
        cwdKey === entry.pathKey ||
        cwdKey.startsWith(entry.pathKey === '/' ? '/' : entry.pathKey + '/')
      if (!isPrefix) continue
      if (!best || entry.pathKey.length > best.pathKey.length) best = entry
    }
  }
  const fallback = fallbackSessionLabels(cwd)
  const projectName = (best?.projectName || '') || fallback.projectName
  const worktreeName = (best?.worktreeName || '') || fallback.worktreeName
  return {
    ...(projectName ? { projectName } : {}),
    ...(worktreeName ? { worktreeName } : {})
  }
}

/** Fill labels from cwd while preserving non-empty labels already present (e.g. remote beacons). */
export function applySessionLabels(session: SessionMetrics, index: readonly SessionLabelEntry[]): SessionMetrics {
  const existingProject = trimLabel(session.projectName)
  const existingWorktree = trimLabel(session.worktreeName)
  const resolved = resolveSessionLabels(session.cwd, index)
  const projectName = existingProject || resolved.projectName
  const worktreeName = existingWorktree || resolved.worktreeName
  if (!projectName && !worktreeName) return session
  return {
    ...session,
    ...(projectName ? { projectName } : {}),
    ...(worktreeName ? { worktreeName } : {})
  }
}

function defaultConfig(): PluginConfig {
  return {
    clickOpenMode: 'sidebar',
    defaultPanelTab: 'live',
    popoverAutoClose: true,
    panelTheme: 'auto',
    language: 'zh',
    pollIntervalSec: 3,
    enableMagpieAttribution: true,
    magpieRoutingDir: '',
    opencodeDbPath: '',
    piSessionsPath: '',
    hermesStatePath: '',
    dshSessionsPath: '',
    zcodeDbPath: '',
    enabledSources: { codex: true, pi: true }
  }
}

function cloneConfig(cfg: PluginConfig): PluginConfig {
  return {
    ...cfg,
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
    case 'panelTheme':
      return cfg.panelTheme
    case 'language':
      return cfg.language
    case 'pollIntervalSec':
      return cfg.pollIntervalSec
    case 'enableMagpieAttribution':
      return cfg.enableMagpieAttribution
    case 'magpieRoutingDir':
      return cfg.magpieRoutingDir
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
    case 'panelTheme':
      cfg.panelTheme = normalizeTheme(value)
      break
    case 'language':
      cfg.language = normalizeLanguage(value)
      break
    case 'pollIntervalSec':
      cfg.pollIntervalSec = normalizePollSec(value)
      break
    case 'enableMagpieAttribution':
      cfg.enableMagpieAttribution = value !== false
      break
    case 'magpieRoutingDir':
      cfg.magpieRoutingDir = typeof value === 'string' ? value : ''
      break
  }
}

function cleanJson<T>(val: T): T {
  return JSON.parse(JSON.stringify(val)) as T
}

function normalizeTheme(v: unknown): PanelTheme {
  if (v === 'light' || v === 'dark' || v === 'auto') return v
  return 'auto'
}

function normalizeClickOpenMode(v: unknown): ClickOpenMode {
  return 'sidebar'
}

function normalizePanelTab(v: unknown): PanelTab {
  return 'live'
}

function normalizePollSec(v: unknown): number {
  const n = Number(v)
  if (!Number.isFinite(n)) return 3
  return Math.min(60, Math.max(2, Math.round(n)))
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
  let pinnedKey: string | null = null
  let lastState: MetricsStatePayload | null = null
  const agentsListBackoff = new AgentsListBackoff()
  // .git/HEAD branch fallback cache, keyed by workspace id+path+roots.
  // Host-reported branch bypasses it (fresh every refresh). Invalidated
  // on workspace.changed; TTL aligns with the extra-root scan cadence
  // so UNC HEAD reads don't ride the 3s poll / wake the WSL distro.
  let branchHeadCache: { key: string; at: number; lookup: BranchLookup } | null = null
  let lastSettingsSyncAt = 0
  let cachedOpenTarget: { bin: string; key: string } | null = null
  let lastEventWorkspaceId: string | null = null
  let lastEventFocusedHint: FocusedSessionHint | null = null
  let lastEventFocusedHintAt = 0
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
  let remotePollTimer: ReturnType<typeof setInterval> | null = null
  let remotePolling = false
  let beaconTimer: ReturnType<typeof setInterval> | null = null
  const remoteReader = new RemoteBeaconReader()
  let lastRemoteVersion = remoteReader.getVersion()
  const beaconRunId = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`
  let beaconSeq = 0
  let lastBeaconEmitAt = 0
  const emitBeacon = (state: MetricsStatePayload | null): void => {
    if (stopped || !state) return
    if (typeof orca.log !== 'function') return
    const nowMs = Date.now()
    if (nowMs - lastBeaconEmitAt < BEACON_INTERVAL_MS) return
    const beaconSessions = state.sessions.filter((session) => !session.remoteName)
    try {
      const lines = encodeBeaconLines(beaconSessions, {
        host: os.hostname() || 'local',
        run: beaconRunId,
        seq: ++beaconSeq,
        at: nowMs
      })
      for (const line of lines) {
        try {
          orca.log(line)
        } catch {
          /* logging must never break local refresh */
        }
      }
      lastBeaconEmitAt = nowMs
    } catch {
      /* beacon encoding failure must never break local refresh */
    }
  }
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
        panelTheme: normalizeTheme(s.panelTheme),
        language: normalizeLanguage(s.language),
        pollIntervalSec: normalizePollSec(s.pollIntervalSec),
        enableMagpieAttribution: s.enableMagpieAttribution !== false,
        magpieRoutingDir: typeof s.magpieRoutingDir === 'string' ? s.magpieRoutingDir : '',
        piSessionsPath: typeof s.piSessionsPath === 'string' ? s.piSessionsPath : '',
        enabledSources: {
          codex: s.enableCodex !== false,
          pi: s.enablePi !== false
        }
      }
      lastSettingsSyncAt = Date.now()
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
  const initialStorageReady = syncCollapsedSections()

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
    hostTitles: Map<string, string>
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
    // Host API titles (agents.list / agent.listSessions `title` fields,
    // plugin-host-api.md) keyed by session id variant. Lower priority than
    // the domain DB conversationName; listSessions beats agents.list
    // (terminal title) when both name the same session.
    const hostTitles = new Map<string, string>()
    const recordHostTitle = (sessionId: unknown, title: unknown, overwrite: boolean) => {
      if (typeof sessionId !== 'string' || !sessionId.trim()) return
      if (typeof title !== 'string' || !title.trim()) return
      for (const v of normalizeNativeIdVariants(sessionId)) {
        if (overwrite || !hostTitles.has(v)) hostTitles.set(v, title.trim())
      }
    }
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
          branch: ctx.branch,
          // Defensive: readContext may carry the workspace path directly.
          // workspace.list below overrides it when the id matches, but
          // for WSL-runtime workspaces that match can miss, and the
          // branch HEAD fallback needs a path.
          path:
            typeof (ctx as any).path === 'string'
              ? (ctx as any).path
              : typeof (ctx as any).cwd === 'string'
                ? (ctx as any).cwd
                : typeof (ctx as any).workspacePath === 'string'
                  ? (ctx as any).workspacePath
                  : workspacePathFromId(ctx.workspaceId)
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
        for (const t of ctxTerminals) recordHostTitle(t.sessionId, t.title, false)
        focusedHint = extractFocusedSessionHint(ctx)
        // Event hint is only a short bridge while readContext catches up.
        // Without expiry it sticks forever when the user switches tabs
        // inside one workspace (no workspace.changed fires), pinning the
        // panel to the first conversation.
        if (
          !focusedHint &&
          ctx.workspaceId &&
          ctx.workspaceId === lastEventWorkspaceId &&
          Date.now() - lastEventFocusedHintAt < 10_000
        ) {
          focusedHint = lastEventFocusedHint
        }
      }

      // Fetch workspace/project lists every refresh even without a focused
      // workspace: they feed session project/worktree labels. Failures are
      // silent and never block the local refresh path.
      let workspaceLabels: SessionLabelEntry[] = []
      let workspaceRows: unknown[] = []
      if (orca.host.has('workspace.list')) {
        const wsList = await orca.host.call('workspace.list', { includeStatus: false }).catch(() => null)
        if (Array.isArray(wsList?.workspaces)) workspaceRows = wsList.workspaces
        if (wsList?.workspaces && focusedWorkspace?.id) {
          const match = wsList.workspaces.find((w) => w.id === focusedWorkspace?.id)
          if (match) {
            if (match.path) focusedWorkspace.path = match.path
            else if (!focusedWorkspace.path) {
              focusedWorkspace.path = workspacePathFromId(match.id) ?? workspacePathFromId(focusedWorkspace.id)
            }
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
      let projectRows: unknown[] = []
      if (orca.host.has('project.list')) {
        const projectList = await orca.host.call('project.list').catch(() => null)
        if (Array.isArray(projectList?.projects)) projectRows = projectList.projects
      }
      workspaceLabels = buildWorkspaceLabelIndex(workspaceRows, projectRows)

      // Without a focused workspace there is no selector to list agents by;
      // calling with undefined makes the host log selector_not_found every poll.
      if (
        focusedWorkspace?.id &&
        orca.host.has('agents.list') &&
        agentsListBackoff.shouldCall(focusedWorkspace.id)
      ) {
        const wsId = focusedWorkspace.id
        const ag = await orca.host
          .call('agents.list', { workspaceId: wsId })
          .then((r) => {
            agentsListBackoff.recordSuccess(wsId)
            return r
          })
          .catch(() => {
            agentsListBackoff.recordFailure(wsId)
            return null
          })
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
          recordHostTitle(a.sessionId, (a as any).title, false)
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
          recordHostTitle(s.sessionId, (s as any).title, true)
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
      isSharedPathWorkspace,
      hostTitles,
      workspaceLabels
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

  let lastBarSig = ''
  let lastBarErrorLog = ''
  const pushStatusBar = (state: MetricsStatePayload): void => {
    if (stopped || !orca.host.has('statusBar.update')) return
    const sig = `${state.statusBarText}\n${state.statusBarTone}`
    if (sig === lastBarSig) return
    lastBarSig = sig
    void orca.host
      .call('statusBar.update', {
        id: STATUS_BAR_ITEM_ID,
        text: state.statusBarText,
        icon: 'bar-chart-3',
        tone: state.statusBarTone,
        tooltip: '对话用量 Lean（点击展开面板）',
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

  let broadcastState = (state: MetricsStatePayload): void => {
    if (stopped) return
    state.statusBarText = formatStatusBarText(state.active, state.followMode, state.focusedWorkspace?.branch)
    state.statusBarTone = statusBarTone(state.active)
    pushStatusBar(state)
    const payload = cleanJson(state)
    orca.panels.post('metrics.updated', payload as any)
  }

  const applyConfigToLastState = (): MetricsStatePayload | null => {
    if (stopped || !lastState) return null
    const nowMs = Date.now()
    const resolvedLanguage = getResolvedLanguage()
    const nextState: MetricsStatePayload = {
      ...lastState,
      updatedAt: nowMs,
      stateSeq: ++stateSeq,
      config: cloneConfig(config),
      resolvedLanguage,
      pinnedKey,
      statusBarText: formatStatusBarText(lastState.active, lastState.followMode, lastState.focusedWorkspace?.branch),
      statusBarTone: statusBarTone(lastState.active)
    }
    if (collapsedSectionsLoaded) {
      nextState.collapsedSections = [...collapsedSections]
    } else {
      delete nextState.collapsedSections
    }
    lastState = nextState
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
        // Hand-edited settings.json may not fire onDidChange; re-read settings
        // at most every 30s so edits apply without a plugin restart. Skipped
        // during own writes.
        if (pendingSettingWrites === 0 && Date.now() - lastSettingsSyncAt >= SETTINGS_RESYNC_MS) {
          await syncSettings()
        }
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
          isSharedPathWorkspace,
          hostTitles,
          workspaceLabels
        } = await resolveHostContext(domainIndex)

        // Focused workspace's branch, for the status-bar segment and the
        // panel session area. Host-reported branch first; when the host
        // reports none (WSL runtime may not), fall back to reading
        // .git/HEAD via the extra-root UNC mapping. Always the focused
        // workspace's own branch — never the selected/fallback
        // session's (防串台). No git spawn, no new polling interval.
        let branchNote: string | undefined
        if (focusedWorkspace) {
          const hostBranch =
            typeof focusedWorkspace.branch === 'string' ? focusedWorkspace.branch.trim() : ''
          const focusedPath = String(focusedWorkspace.path || '')
          const bridgePath = toBridgePosixPath(focusedPath)
          let lookup: BranchLookup
          if (hostBranch) {
            lookup = { branch: hostBranch, source: 'host' }
          } else if (bridgePath) {
            try {
              const result = await getWorkspaceBranch(bridgePath)
              lookup = {
                branch: result.branch,
                source: result.branch ? 'head' : null,
                ...(result.note ? { note: result.note } : {})
              }
            } catch (error) {
              lookup = {
                branch: null,
                source: null,
                note: `WSL bridge 不可用：${error instanceof Error ? error.message : String(error)}`
              }
            }
          } else {
            const cacheKey = `${focusedWorkspace.id || ''}|${focusedPath}`
            if (
              branchHeadCache &&
              branchHeadCache.key === cacheKey &&
              Date.now() - branchHeadCache.at < BRANCH_HEAD_CACHE_TTL_MS
            ) {
              lookup = branchHeadCache.lookup
            } else {
              lookup = resolveFocusedBranch(focusedWorkspace)
              branchHeadCache = { key: cacheKey, at: Date.now(), lookup }
            }
          }
          if (lookup.branch) {
            focusedWorkspace.branch = lookup.branch
            focusedWorkspace.branchSource = lookup.source ?? undefined
          } else {
            delete focusedWorkspace.branch
            delete focusedWorkspace.branchSource
            branchNote = lookup.note
          }
        }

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

        let bridgeResult: BridgeSessionsResult | null = null
        let bridgeError: string | null = null
        try {
          bridgeResult = await listAgentSessions<BridgeSessionsResult>(
            {
              enabledSources: config.enabledSources,
              perSourceLimit: 24,
              priority: priorityLookup,
              includeMagpie: config.enableMagpieAttribution,
              magpieRoutingDir: config.magpieRoutingDir || undefined
            },
            { timeoutMs: 60_000 }
          )
        } catch (error) {
          bridgeError = error instanceof Error ? error.message : String(error)
        }
        const bridgeNames = new Map<string, { name: string; source?: string }>(
          Object.entries(bridgeResult?.names || {})
        )
        const mergedNames = mergeSessionNames(domainIndex.nameByIdVariant, bridgeNames)
        const scanNowMs = Date.now()
        const localSessions = collectAllSessions(config, homeDir, 24, priorityLookup)
        const sessions = [...localSessions, ...(bridgeResult?.sessions || [])].map((s) => {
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
        // Explicit Orca conversation name (manual rename) beats the
        // adapter's first-message title; re-applied every refresh so a
        // rename shows up next poll even though the session log (and its
        // mtime cache) never changed.
        const titledSessions = applyHostSessionTitles(sessions, mergedNames, hostTitles)
        if (titledSessions !== sessions) {
          sessions.length = 0
          sessions.push(...titledSessions)
        }
        if (config.enableMagpieAttribution) {
          const localOnly = sessions.filter((s) => !s.originRoot)
          enrichSessionsWithMagpie(
            localOnly,
            magpieRoutingDirs(homeDir, config.magpieRoutingDir)
          )
        }

        const mergedSessions = mergeRemoteSessions(sessions, remoteReader.getSessions()).map((session) =>
          applySessionLabels(session, workspaceLabels)
        )
        const focusScopeOpts = {
          focusedPath: focusedWorkspace?.path,
          workspaceSessionPrefixes: workspaceSessionPrefixes.any,
          workspaceSessionPrefixesBySource: workspaceSessionPrefixes.bySource,
          exactWorkspaceNativeIds: domainMatch.nativeIds,
          exactWorkspaceEntries: domainMatch.nativeIdEntries,
          otherWorkspaceNativeIds: domainMatch.otherWorkspaceNativeIds,
          strictWorkspaceIsolation
        }
        const { session: active, followMode, focusedAgent, fallbackBlockedReason } = pickActiveSession(mergedSessions, {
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
        const orderedSessions = orderSessionsForDisplay(mergedSessions, focusScopeOpts)
        let displaySessions = orderedSessions.slice(0, 24)
        for (const session of orderedSessions) {
          if (!session.remoteName || displaySessions.some((x) => x.key === session.key)) continue
          if (displaySessions.length >= 48) break
          displaySessions.push(session)
        }
        if (active && !displaySessions.some((s) => s.key === active.key)) {
          const activeTagged = orderedSessions.find((s) => s.key === active.key) || active
          displaySessions = [activeTagged, ...displaySessions.slice(0, 23)]
        }
        const liveConfig: PluginConfig = cloneConfig(config)
        const nowMs = Date.now()
        const resolvedLanguage = getResolvedLanguage()

        const bridgeSessionCount = sessions.filter((x) => x.originRoot).length
        const diagnostics: DiagnosticsInfo = {
          ...(bridgeResult || bridgeError
            ? {
                wsl: {
                  distro: bridgeResult?.distro || '',
                  readable: bridgeResult?.readable ?? false,
                  sessionCount: bridgeSessionCount,
                  nameCount: bridgeResult?.diagnostics.nameDb.nameCount ?? 0,
                  nameDbReadable: bridgeResult?.diagnostics.nameDb.readable ?? false,
                  ...(bridgeResult?.diagnostics.nameDb.error
                    ? { nameDbError: bridgeResult.diagnostics.nameDb.error }
                    : {}),
                  lastScanAt: bridgeResult?.scannedAt ?? null,
                  ...(bridgeError ? { error: bridgeError } : {})
                }
              }
            : {}),
          ...(remoteReader.getDiagnostics().length > 0
            ? { remoteHosts: remoteReader.getDiagnostics() }
            : {}),
          localSessionCount: sessions.length - bridgeSessionCount,
          ...(branchNote ? { branchNote } : {}),
          ...(fallbackBlockedReason
            ? { fallbackNote: fallbackBlockedReason }
            : active && !active.originRoot && bridgeSessionCount > 0
              ? { fallbackNote: '当前显示聚焦/本机匹配会话，WSL 会话未回退显示' }
              : {})
        }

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
          statusBarText: formatStatusBarText(active, followMode, focusedWorkspace?.branch),
          statusBarTone: statusBarTone(active),
          sessions: displaySessions,
          diagnostics,
          ...(collapsedSectionsLoaded ? { collapsedSections: [...collapsedSections] } : {}),
        }
        if (stopped) return state
        lastState = state
        broadcastState(state)
        emitBeacon(state)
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

  const startBeaconTimer = (): void => {
    if (beaconTimer) clearInterval(beaconTimer)
    beaconTimer = setInterval(() => {
      if (!stopped) emitBeacon(lastState)
    }, BEACON_INTERVAL_MS)
    beaconTimer.unref?.()
  }

  const runRemotePoll = async (): Promise<void> => {
    if (stopped || remotePolling) return
    remotePolling = true
    try {
      await remoteReader.poll()
      if (stopped) return
      const version = remoteReader.getVersion()
      if (version !== lastRemoteVersion) {
        lastRemoteVersion = version
        scheduleDebouncedRefresh(50)
      }
    } catch {
      /* remote errors are isolated in diagnostics and never block local polls */
    } finally {
      remotePolling = false
    }
  }

  const refreshStateFreshness = (state: MetricsStatePayload): MetricsStatePayload => {
    const nowMs = Date.now()
    return {
      ...state,
      updatedAt: nowMs,
      stateSeq: ++stateSeq,
      statusBarText: formatStatusBarText(state.active, state.followMode, state.focusedWorkspace?.branch),
      statusBarTone: statusBarTone(state.active)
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
        return cleanJson(fresh)
      }
      case 'refresh':
        return cleanJson(await refresh())
      case 'pinSession': {
        pinnedKey = typeof rec.key === 'string' && rec.key ? rec.key : null
        if (lastState) {
          const pinned = pinnedKey
            ? lastState.sessions.find((s) => s.key === pinnedKey) || null
            : null
          if (pinned) {
            const nowMs = Date.now()
            const resolvedLanguage = getResolvedLanguage()
            lastState = {
              ...lastState,
              updatedAt: nowMs,
              stateSeq: ++stateSeq,
              resolvedLanguage,
              pinnedKey,
              selectedKey: pinned.key,
              followMode: 'pinned',
              active: pinned,
              statusBarText: formatStatusBarText(pinned, 'pinned', lastState.focusedWorkspace?.branch),
              statusBarTone: statusBarTone(pinned)
            }
            broadcastState(lastState)
          } else {
            lastState = { ...lastState, pinnedKey }
          }
        }
        return cleanJson(await refresh())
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
          }
        }
        return { ok: true }
      }
      case 'reportHostLocale': {
        const locale = typeof rec.locale === 'string' ? rec.locale.trim() : ''
        if (locale && locale !== lastHostLocale) {
          const prevLang = getResolvedLanguage()
          lastHostLocale = locale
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

  const rpcNames = [
    'getState',
    'refresh',
    'pinSession',
    'setCollapsedSections',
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
    orca.commands.register('turn-metrics-lean.refresh', async () => {
      const s = await refresh()
      return s.active ? `${s.active.turnCount} 回合` : '无会话'
    }),
    orca.commands.register('turn-metrics-lean.openPanel', async () => {
      await initialSettingsReady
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
      lastEventFocusedHintAt = Date.now()
      branchHeadCache = null
      scheduleDebouncedRefresh(50)
    }),
    orca.settings.onDidChange(() => {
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
      })
    )
  }

  void Promise.all([initialSettingsReady, initialStorageReady]).then(() => {
    if (stopped) return
    restartPollTimer()
    void refresh()
    startBeaconTimer()
    void runRemotePoll()
    remotePollTimer = setInterval(() => {
      if (!stopped) void runRemotePoll()
    }, REMOTE_POLL_INTERVAL_MS)
    remotePollTimer.unref?.()
  })

  activeDispose = () => {
    stopped = true
    if (pollTimer) clearTimeout(pollTimer)
    if (debounceTimer) clearTimeout(debounceTimer)
    if (pendingTimer) clearTimeout(pendingTimer)
    if (remotePollTimer) clearInterval(remotePollTimer)
    if (beaconTimer) clearInterval(beaconTimer)
    pollTimer = null
    debounceTimer = null
    pendingTimer = null
    remotePollTimer = null
    beaconTimer = null
    pendingPings.clear()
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
