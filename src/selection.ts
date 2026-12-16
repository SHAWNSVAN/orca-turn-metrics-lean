import { normFsPath } from './adapters/common.ts'
import { normalizeNativeIdVariants } from './orca-domain.ts'
import {
  resolveOrcaAgentDisplayName,
  type AgentSource,
  type FocusedAgentInfo,
  type FollowMode,
  type SessionMetrics
} from './protocol.ts'

export interface FocusedSessionHint {
  surface?: 'chat' | 'terminal' | null
  orcaSessionId?: string | null
  providerSessionId?: string | null
  terminalId?: string | null
  agent?: string | null
}

export interface ScopedPrefixBucket {
  any: Set<string>
  bySource: Partial<Record<AgentSource, Set<string>>>
}

export interface PickSessionOptions {
  pinnedKey: string | null
  focusedPath?: string
  /** True when Orca currently has a focused workspace (prevents falling back to unrelated workspaces). */
  hasFocusedWorkspace?: boolean
  workspaceSessionPrefixes: Set<string>
  /** Optional source-scoped workspace session prefixes (prevents cross-agent matching when provider is known). */
  workspaceSessionPrefixesBySource?: Partial<Record<AgentSource, Set<string>>>
  /** Currently active open Orca structured chat tab's session ID in the focused workspace (null if terminal/file tab or none). */
  activeTabOrcaSessionId?: string | null
  /** Native session IDs belonging strictly to the active chat tab (empty array when the active tab is a brand-new empty chat). */
  activeTabNativeIds?: string[]
  /** Provider name recorded on the active chat tab's domain record, when known. */
  activeTabProvider?: string | null
  /** Ordered native session IDs belonging strictly to the focused workspaceId (active tab / newest first). */
  exactWorkspaceNativeIds?: string[]
  /** Optional provider-tagged workspace native entries for source-scoped matching. */
  exactWorkspaceEntries?: Array<{ id: string; provider?: string }>
  /** Native session IDs known to belong to OTHER workspaces (never match these via cwd fallback). */
  otherWorkspaceNativeIds?: Set<string>
  /**
   * When true, never borrow a session from sibling workspaces sharing the same folder path
   * or fall back to global sessions when the focused workspace itself is empty.
   */
  strictWorkspaceIsolation?: boolean
  focusedHint?: FocusedSessionHint | null
  /**
   * Lower-precedence agent terminal hint inferred from `workspace.readContext().terminals`
   * + `agents.list` when Orca omits `activeTerminalId`/`activeAgent` and no structured chat
   * tab is active. Enforces strict per-agent isolation without overriding explicit focus/tabs.
   */
  inferredTerminalHint?: FocusedSessionHint | null
  terminalSessionMap?: Map<string, string>
  /** Optional provider recorded per terminalId from `agents.list`. */
  terminalProviderMap?: Map<string, AgentSource>
  /** Optional raw agent/provider string recorded per terminalId from `agents.list` (including CLIs without local token logs). */
  terminalRawProviderMap?: Map<string, string>
  /** Optional reconciled provider map keyed by lowercased native ID variant (or 'ambiguous' when multiple providers conflict in scope). */
  knownProviderByVariant?: Map<string, AgentSource | 'ambiguous'>
  lastEventSessionId?: string | null
  /** Optional provider recorded on `agent.status.changed` for `lastEventSessionId`. */
  lastEventSource?: AgentSource | null
}

export interface PickSessionResult {
  session: SessionMetrics | null
  followMode: FollowMode
  focusedAgent?: FocusedAgentInfo | null
  /** Why extra-root sessions exist but were not shown (diagnostics). */
  fallbackBlockedReason?: string
}

function asNonEmptyString(v: unknown): string | null {
  return typeof v === 'string' && v.trim() ? v.trim() : null
}

/**
 * Canonical workspace path for focused-vs-cwd comparison. Windows plugin
 * sees WSL workspaces as UNC paths (`\\wsl.localhost\Ubuntu\home\user\proj`)
 * while WSL session logs carry POSIX cwds (`/home/user/proj`); map the WSL
 * UNC form (and //wsl$/Distro/...) back to its POSIX path so the focused
 * workspace's own session matches instead of falling into cross-project
 * extra-root fallback.
 */
function comparableWorkspacePath(p?: string | null): string {
  const norm = normFsPath(p)
  if (!norm) return ''
  const wslUnc = /^\/\/(?:wsl\.localhost|wsl\$)\/[^/]+(\/.*)?$/.exec(norm)
  if (wslUnc) return (wslUnc[1] || '/').replace(/\/+$/, '') || '/'
  return norm
}

function isComparablePathInside(target?: string | null, root?: string | null): boolean {
  const t = comparableWorkspacePath(target)
  const r = comparableWorkspacePath(root)
  if (!t || !r) return false
  if (r === '/') return t.startsWith('/')
  return t === r || t.startsWith(`${r}/`)
}

export function normalizeAgentHint(agent?: string | null): AgentSource | null {
  if (!agent) return null
  const low = agent.toLowerCase().trim()
  if (low === 'antigravity' || low === 'agy') return 'antigravity'
  if (low === 'claude' || low === 'claude-code' || low === 'claude-agent-teams') return 'claude'
  if (low === 'codex') return 'codex'
  if (low === 'opencode' || low === 'opencode2') return 'opencode'
  if (low === 'gemini' || low === 'gemini-cli') return 'gemini'
  if (low === 'pi') return 'pi'
  if (low === 'hermes' || low === 'hermes-agent') return 'hermes'
  if (low === 'dsh' || low === 'deepseek-harness') return 'dsh'
  if (low === 'zcode') return 'zcode'
  if (low === 'copilot' || low === 'github-copilot') return 'copilot'
  if (low === 'omp') return 'omp'
  if (low === 'prime-agent' || low === 'prime') return 'prime-agent'
  if (low === 'openclaw' || low === 'clawdbot') return 'openclaw'
  if (low === 'qoder' || low === 'qoder-cn') return 'qoder'
  if (low === 'kimi' || low === 'kimi-code') return 'kimi'
  if (low === 'muse') return 'muse'
  if (low === 'devin') return 'devin'
  if (low === 'jcode') return 'jcode'
  if (low === 'droid' || low === 'factory') return 'droid'
  if (low === 'qwen-code' || low === 'qwen') return 'qwen-code'
  if (low === 'mcode' || low === 'minimax-code' || low === 'minimax') return 'mcode'
  return null
}

export function resolveFocusedAgentInfo(rawAgent?: string | null): FocusedAgentInfo | null {
  const clean = asNonEmptyString(rawAgent)
  if (!clean) return null
  const low = clean.toLowerCase()
  const source = normalizeAgentHint(low)
  return {
    id: low,
    name: resolveOrcaAgentDisplayName(low),
    source,
    // Lean build reads only pi/codex/hermes/opencode/mcode logs; every other recognised agent
    // must report no local metrics so it never borrows another agent's numbers.
    hasLocalMetrics:
      source === 'pi' || source === 'codex' || source === 'hermes' || source === 'opencode' || source === 'mcode'
  }
}

/**
 * Extracts forward-compatible focused-tab / focused-session hints from
 * `workspace.readContext()` or `workspace.changed` payloads (e.g. PR #56974 `activeAgent`,
 * PR #44955 `activeSessionId`, PR #32012/#57773 `activeTerminalId`).
 */
export function extractFocusedSessionHint(ctx: unknown): FocusedSessionHint | null {
  if (!ctx || typeof ctx !== 'object') return null
  const rec = ctx as Record<string, unknown>

  const rawActiveAgent = rec.activeAgent
  if (rawActiveAgent && typeof rawActiveAgent === 'object') {
    const aa = rawActiveAgent as Record<string, unknown>
    const surface = aa.surface === 'chat' || aa.surface === 'terminal' ? aa.surface : null
    const orcaSessionId = asNonEmptyString(aa.orcaSessionId)
    const providerSessionId = asNonEmptyString(aa.providerSessionId) ?? asNonEmptyString(aa.sessionId)
    const terminalId = asNonEmptyString(aa.terminalId)
    const agent = asNonEmptyString(aa.agent)
    if (surface || orcaSessionId || providerSessionId || terminalId || agent) {
      return { surface, orcaSessionId, providerSessionId, terminalId, agent }
    }
  }

  const activeSessionId = asNonEmptyString(rec.activeSessionId)
  const activeTerminalId =
    asNonEmptyString(rec.activeTerminalId) ??
    (rec.activeTerminal && typeof rec.activeTerminal === 'object'
      ? asNonEmptyString((rec.activeTerminal as Record<string, unknown>).id)
      : null)
  const activeTerminalSessionId =
    rec.activeTerminal && typeof rec.activeTerminal === 'object'
      ? asNonEmptyString((rec.activeTerminal as Record<string, unknown>).sessionId)
      : null
  const activeTerminalAgent =
    rec.activeTerminal && typeof rec.activeTerminal === 'object'
      ? asNonEmptyString((rec.activeTerminal as Record<string, unknown>).agent)
      : null

  if (activeSessionId || activeTerminalId || activeTerminalSessionId) {
    return {
      surface: activeTerminalId ? 'terminal' : 'chat',
      orcaSessionId: activeSessionId,
      providerSessionId: activeTerminalSessionId,
      terminalId: activeTerminalId,
      agent: activeTerminalAgent
    }
  }

  return null
}

function sessionIdVariants(session: SessionMetrics): string[] {
  const out = new Set<string>(normalizeNativeIdVariants(session.sessionId))
  if (Array.isArray(session.sessionIdAliases)) {
    for (const alias of session.sessionIdAliases) {
      for (const v of normalizeNativeIdVariants(alias)) out.add(v)
    }
  }
  return [...out]
}

export function matchesExactSessionId(session: SessionMetrics, candidateId: string): boolean {
  const sVariants = sessionIdVariants(session)
  const cVariants = normalizeNativeIdVariants(candidateId)
  if (!sVariants.length || !cVariants.length) return false
  for (const a of sVariants) {
    for (const b of cVariants) {
      if (a === b) return true
    }
  }
  return false
}

export function matchesPrefixSessionId(session: SessionMetrics, candidateId: string): boolean {
  const sVariants = sessionIdVariants(session)
  const cVariants = normalizeNativeIdVariants(candidateId)
  if (!sVariants.length || !cVariants.length) return false
  for (const a of sVariants) {
    for (const b of cVariants) {
      if (a === b) return false
      if (a.length >= 8 && b.length > a.length && b.startsWith(a)) return true
      if (b.length >= 8 && a.length > b.length && a.startsWith(b)) return true
    }
  }
  return false
}

export function matchesSessionId(session: SessionMetrics, candidateId: string): boolean {
  return matchesExactSessionId(session, candidateId) || matchesPrefixSessionId(session, candidateId)
}

export function matchesSessionIdSet(session: SessionMetrics, idSet?: Set<string>): boolean {
  if (!idSet || idSet.size === 0) return false
  for (const v of sessionIdVariants(session)) {
    if (idSet.has(v)) return true
  }
  for (const candidate of idSet) {
    if (matchesSessionId(session, candidate)) return true
  }
  return false
}

export function matchesScopedSessionIdSet(
  session: SessionMetrics,
  bucket?: ScopedPrefixBucket | null
): boolean {
  if (!bucket) return false
  if (matchesSessionIdSet(session, bucket.any)) return true
  const scoped = bucket.bySource[session.source]
  if (scoped && matchesSessionIdSet(session, scoped)) return true
  return false
}

function isOwnedByOtherWorkspace(
  session: SessionMetrics,
  otherWorkspaceNativeIds?: Set<string>
): boolean {
  if (!otherWorkspaceNativeIds || otherWorkspaceNativeIds.size === 0) return false
  for (const v of sessionIdVariants(session)) {
    if (otherWorkspaceNativeIds.has(v)) return true
  }
  return false
}

export function isSessionInFocusedWorkspace(
  session: SessionMetrics,
  opts: {
    focusedPath?: string
    workspaceSessionPrefixes: Set<string>
    workspaceSessionPrefixesBySource?: Partial<Record<AgentSource, Set<string>>>
    exactWorkspaceNativeIds?: string[]
    exactWorkspaceEntries?: Array<{ id: string; provider?: string }>
    otherWorkspaceNativeIds?: Set<string>
    strictWorkspaceIsolation?: boolean
  }
): boolean {
  if (opts.exactWorkspaceEntries?.length) {
    if (
      opts.exactWorkspaceEntries.some((entry) => {
        const rawProv = asNonEmptyString(entry.provider)
        if (rawProv) {
          const prov = normalizeAgentHint(rawProv)
          if (!prov || prov !== session.source) return false
        }
        return matchesSessionId(session, entry.id)
      })
    ) {
      return true
    }
  } else if (opts.exactWorkspaceNativeIds?.length) {
    if (opts.exactWorkspaceNativeIds.some((id) => matchesSessionId(session, id))) return true
  }
  if (matchesSessionIdSet(session, opts.workspaceSessionPrefixes)) return true
  const scopedWs = opts.workspaceSessionPrefixesBySource?.[session.source]
  if (scopedWs && matchesSessionIdSet(session, scopedWs)) return true
  if (opts.strictWorkspaceIsolation) return false
  if (isOwnedByOtherWorkspace(session, opts.otherWorkspaceNativeIds)) return false
  if (opts.focusedPath && session.cwd) {
    return (
      isComparablePathInside(session.cwd, opts.focusedPath) ||
      isComparablePathInside(opts.focusedPath, session.cwd)
    )
  }
  return false
}

function findByScopedEntries(
  sessions: SessionMetrics[],
  entries: Array<{ id: string; provider?: string }>
): SessionMetrics | null {
  if (!entries.length || !sessions.length) return null
  const poolForEntry = (entry: { id: string; provider?: string }): SessionMetrics[] => {
    const rawProv = asNonEmptyString(entry.provider)
    if (!rawProv) return sessions
    const prov = normalizeAgentHint(rawProv)
    return prov ? sessions.filter((s) => s.source === prov) : []
  }
  // Pass 1: Global exact equality across provider-scoped entries
  for (const entry of entries) {
    const pool = poolForEntry(entry)
    if (!pool.length) continue
    const exact = pool.filter((s) => matchesExactSessionId(s, entry.id))
    if (exact.length === 1) return exact[0]
    if (exact.length > 1) return null
  }
  // Pass 2: Unique abbreviated prefix match within entry's provider scope
  for (const entry of entries) {
    const pool = poolForEntry(entry)
    if (!pool.length) continue
    const pref = pool.filter((s) => matchesPrefixSessionId(s, entry.id))
    if (pref.length === 1) return pref[0]
  }
  return null
}

function findByCandidateIds(
  sessions: SessionMetrics[],
  candidateIds: string[],
  preferredSource: AgentSource | null
): SessionMetrics | null {
  if (!candidateIds.length || !sessions.length) return null
  // When the provider/source is explicitly known, strictly constrain matches to that source
  // so an unresolved or ambiguous session never bleeds into another agent's metrics.
  const pool = preferredSource ? sessions.filter((s) => s.source === preferredSource) : sessions
  if (!pool.length) return null

  // Pass 1: Global exact-equality match across all candidate IDs (beats any prefix hit).
  for (const id of candidateIds) {
    const exactMatches = pool.filter((s) => matchesExactSessionId(s, id))
    if (exactMatches.length === 1) return exactMatches[0]
    if (exactMatches.length > 1) return null
  }

  // Pass 2: Unique abbreviated prefix match only (reject ambiguous multi-hit prefixes).
  for (const id of candidateIds) {
    const prefixMatches = pool.filter((s) => matchesPrefixSessionId(s, id))
    if (prefixMatches.length === 1) return prefixMatches[0]
  }

  return null
}

function sessionActivityTs(s: SessionMetrics): number {
  const turnTs = Math.max(s.latestTurn?.endedAt || 0, s.latestTurn?.startedAt || 0)
  return Math.max(s.updatedAt || 0, turnTs)
}

function pickMostRecent(list: SessionMetrics[]): SessionMetrics | null {
  if (!list.length) return null
  let best = list[0]
  let bestTs = sessionActivityTs(best)
  for (let i = 1; i < list.length; i++) {
    const ts = sessionActivityTs(list[i])
    if (ts > bestTs) {
      best = list[i]
      bestTs = ts
    }
  }
  return best
}

export function pickActiveSession(
  sessions: SessionMetrics[],
  opts: PickSessionOptions
): PickSessionResult {
  const result = pickActiveSessionInner(sessions, opts)
  if (result.session || !sessions.some((x) => x.originRoot)) return result
  // Extra-root (WSL) sessions were scanned but not shown: say why, so an
  // empty panel is diagnosable instead of looking like a scan failure.
  const entries = opts.exactWorkspaceEntries || []
  const providers = entries.map((e) => asNonEmptyString(e.provider)).filter(Boolean)
  const domainAllNonMetrics =
    entries.length > 0 &&
    providers.length === entries.length &&
    !providers.some((pr) => {
      const src = normalizeAgentHint(pr)
      return src === 'pi' || src === 'codex' || src === 'hermes' || src === 'opencode' || src === 'mcode'
    })
  const reason =
    result.followMode === 'unsupported-agent'
      ? '聚焦 agent 无本地用量日志，额外根回退被挡（不借其他会话数字）'
      : domainAllNonMetrics
        ? '聚焦工作区记录全为无本地日志 agent，额外根回退被挡'
        : result.followMode === 'workspace-empty'
          ? '严格工作区隔离，额外根回退被挡'
          : '聚焦为空/新对话或聚焦会话尚无日志，未借额外根会话'
  return { ...result, fallbackBlockedReason: reason }
}

function pickActiveSessionInner(
  sessions: SessionMetrics[],
  opts: PickSessionOptions
): PickSessionResult {
  if (opts.pinnedKey) {
    const pinned = sessions.find((s) => s.key === opts.pinnedKey)
    if (pinned) {
      // A pin must not stick forever: when the focused hint explicitly
      // names a different session (user clicked another conversation),
      // focus wins over the pin. Without this the panel kept showing
      // the first pinned conversation after switching tabs.
      const hintIds = [
        opts.focusedHint?.providerSessionId,
        opts.focusedHint?.orcaSessionId
      ].filter((x): x is string => Boolean(x))
      const hinted = hintIds.length
        ? findByCandidateIds(sessions, hintIds, normalizeAgentHint(opts.focusedHint?.agent))
        : null
      if (!hinted || hinted.key === pinned.key) {
        return { session: pinned, followMode: 'pinned' }
      }
    }
  }

  const resolveKnownProviders = (
    ids: readonly string[]
  ): AgentSource | 'ambiguous' | null => {
    if (!opts.knownProviderByVariant || opts.knownProviderByVariant.size === 0) return null
    let found: AgentSource | null = null
    for (const id of ids) {
      for (const v of normalizeNativeIdVariants(id)) {
        const prov = opts.knownProviderByVariant.get(v)
        if (prov === 'ambiguous') return 'ambiguous'
        if (prov) {
          if (found && found !== prov) return 'ambiguous'
          found = prov
        }
      }
    }
    return found
  }

  const matchesFocus = (s: SessionMetrics): boolean => isSessionInFocusedWorkspace(s, opts)

  // Cross-boundary fallback: sessions from extra log roots (e.g. a WSL home
  // scanned over UNC from Windows) have POSIX cwds that can never match a
  // Windows focused-workspace path, and the focus hint may never sync to
  // the WSL workspace. When nothing in the focused workspace matches, show
  // the most recent extra-root session (panel labels it non-current +
  // origin root) instead of an empty panel. Local other-workspace sessions
  // are NOT eligible: anti-hijack isolation for them is unchanged.
  // Domain evidence about the focused workspace's own sessions: when every
  // recorded entry is tagged with a no-local-metrics agent (CodeBuddy /
  // Claude / Cursor ...), the focused workspace is known to belong to that
  // agent even if no focus hint/tab identified it (e.g. agents.list backed
  // off) — borrowing an extra-root session would cover its honest no-log
  // state. When entries are fully tagged and some are lean sources, scope
  // the borrow to those sources. Untagged/mixed entries keep v9 behaviour.
  const domainEntries = opts.exactWorkspaceEntries || []
  const domainProviders = domainEntries
    .map((e) => asNonEmptyString(e.provider))
    .filter((p): p is string => Boolean(p))
  const domainFullyTagged =
    domainEntries.length > 0 && domainProviders.length === domainEntries.length
  const leanSources = new Set<AgentSource>(['pi', 'codex', 'hermes', 'opencode', 'mcode'])
  const domainLeanSources = new Set(
    domainProviders
      .map((p) => normalizeAgentHint(p))
      .filter((s): s is AgentSource => Boolean(s && leanSources.has(s)))
  )
  const domainAllNonMetrics = domainFullyTagged && domainLeanSources.size === 0
  const domainUnsupported = (): PickSessionResult | null =>
    domainAllNonMetrics
      ? {
          session: null,
          followMode: 'unsupported-agent',
          focusedAgent: resolveFocusedAgentInfo(domainProviders[0])
        }
      : null

  const extraRootFallback = (
    source?: AgentSource | null,
    focusedAgent?: FocusedAgentInfo | null
  ): PickSessionResult | null => {
    // An explicit source (focus hint / tab provider) is stronger evidence
    // of the current agent than possibly-stale domain entries; only the
    // unscoped borrow is constrained by domain evidence.
    if (!source && domainAllNonMetrics) return null
    const allowed: Set<AgentSource> | null = source
      ? new Set([source])
      : domainFullyTagged && domainLeanSources.size
        ? domainLeanSources
        : null
    const pool = sessions.filter(
      (x) => x.originRoot && (!allowed || allowed.has(x.source))
    )
    if (!pool.length) return null
    const running = pickMostRecent(pool.filter((x) => x.running))
    const picked = running || pickMostRecent(pool)
    return picked
      ? {
          session: picked,
          followMode: 'extra-root-fallback',
          ...(focusedAgent ? { focusedAgent } : {})
        }
      : null
  }

  const evaluateHint = (
    hint: FocusedSessionHint,
    allowSameActiveTab: boolean,
    isInferred = false
  ): PickSessionResult | null => {
    const candidateIds: string[] = []
    const pushCand = (id?: string | null) => {
      if (id && !candidateIds.includes(id)) candidateIds.push(id)
    }
    pushCand(hint.providerSessionId)
    if (hint.terminalId && opts.terminalSessionMap) {
      pushCand(opts.terminalSessionMap.get(hint.terminalId))
    }
    const sameActiveTab = Boolean(
      allowSameActiveTab &&
        hint.orcaSessionId &&
        opts.activeTabOrcaSessionId &&
        hint.orcaSessionId.trim().toLowerCase() ===
          opts.activeTabOrcaSessionId.trim().toLowerCase()
    )
    if (sameActiveTab && opts.activeTabNativeIds?.length) {
      for (const nid of opts.activeTabNativeIds) pushCand(nid)
    }
    pushCand(hint.orcaSessionId)

    const rawFocusedAgent =
      asNonEmptyString(hint.agent) ??
      (hint.terminalId && opts.terminalRawProviderMap
        ? asNonEmptyString(opts.terminalRawProviderMap.get(hint.terminalId))
        : null) ??
      (sameActiveTab ? asNonEmptyString(opts.activeTabProvider) : null)
    const focusedAgent = resolveFocusedAgentInfo(rawFocusedAgent)

    // Never drop an unrecognized / no-local-metrics Orca agent to null and let cwd fallback hijack it
    // with another agent's session (e.g. showing Antigravity when Cursor or CodeBuddy is focused).
    if (focusedAgent && !focusedAgent.hasLocalMetrics) {
      return { session: null, followMode: 'unsupported-agent', focusedAgent }
    }

    const termProvider =
      hint.terminalId && opts.terminalProviderMap
        ? opts.terminalProviderMap.get(hint.terminalId) ?? null
        : null
    const reconciledHint = resolveKnownProviders(candidateIds)
    const explicitOrTermSource =
      focusedAgent?.source ??
      termProvider ??
      (sameActiveTab ? normalizeAgentHint(opts.activeTabProvider) : null)

    // Keep genuinely ambiguous untagged IDs out of unrestricted fallback matching.
    if (explicitOrTermSource === null && reconciledHint === 'ambiguous') {
      return { session: null, followMode: 'empty-chat', focusedAgent }
    }

    const hintSource: AgentSource | null =
      explicitOrTermSource ?? (reconciledHint !== 'ambiguous' ? reconciledHint : null)

    const matched = findByCandidateIds(sessions, candidateIds, hintSource)
    if (matched) {
      return {
        session: matched,
        followMode: isInferred && matched.running ? 'workspace-active' : 'focused-session',
        focusedAgent
      }
    }

    // If the user is explicitly focused on an Orca chat tab (or a known-provider session/terminal
    // with an explicit session ID) that has no recorded turns yet, show Empty/New Chat instead of
    // borrowing a sibling tab or another agent's session.
    if (
      (hint.surface === 'chat' &&
        (hint.orcaSessionId || hint.providerSessionId)) ||
      (hintSource !== null && candidateIds.length > 0)
    ) {
      return (
        extraRootFallback(hintSource, focusedAgent) ||
        (!hintSource ? domainUnsupported() : null) || {
          session: null,
          followMode: 'empty-chat',
          focusedAgent
        }
      )
    }

    // Focused terminal/agent with a known provider (e.g. `dsh` terminal before sessionId is reported):
    // strictly constrain workspace matching to that exact provider; never hijack with another agent!
    if (hintSource !== null) {
      const sameSourceInFocus = sessions.filter((s) => s.source === hintSource && matchesFocus(s))
      const runningSame = pickMostRecent(sameSourceInFocus.filter((s) => s.running))
      if (runningSame) {
        return { session: runningSame, followMode: 'workspace-active', focusedAgent }
      }
      const recentSame = pickMostRecent(sameSourceInFocus)
      if (recentSame) {
        return { session: recentSame, followMode: 'workspace-recent', focusedAgent }
      }
      return (
        extraRootFallback(hintSource, focusedAgent) || {
          session: null,
          followMode: 'empty-chat',
          focusedAgent
        }
      )
    }
    return null
  }

  // 1. Official focused-session hint (PR #56974 / #44955 / #32012)
  if (opts.focusedHint) {
    const res = evaluateHint(opts.focusedHint, true)
    if (res) return res
  }

  // 2. Active structured chat tab in the focused workspace (strict per-tab tracking):
  // If the active open chat tab has no recorded native session/turns yet (brand-new empty chat),
  // stay on 0-token 'empty-chat' instead of leaking a sibling tab or another workspace.
  if (opts.activeTabOrcaSessionId) {
    const tabAgent = resolveFocusedAgentInfo(opts.activeTabProvider)
    if (tabAgent && !tabAgent.hasLocalMetrics) {
      return { session: null, followMode: 'unsupported-agent', focusedAgent: tabAgent }
    }
    const tabCandidates = [
      ...(opts.activeTabNativeIds || []),
      opts.activeTabOrcaSessionId
    ]
    const explicitTabSource = tabAgent?.source ?? null
    const reconciledTabSource = explicitTabSource ? null : resolveKnownProviders(tabCandidates)
    if (explicitTabSource === null && reconciledTabSource === 'ambiguous') {
      return { session: null, followMode: 'empty-chat', focusedAgent: tabAgent }
    }
    const tabSource: AgentSource | null =
      explicitTabSource ?? (reconciledTabSource !== 'ambiguous' ? reconciledTabSource : null)
    const matched = findByCandidateIds(sessions, tabCandidates, tabSource)
    if (matched) {
      return {
        session: matched,
        followMode: matched.running ? 'workspace-active' : 'focused-session',
        focusedAgent: tabAgent
      }
    }
    // Known brand-new empty chat (provider recorded, no native session yet):
    // stay honestly empty instead of borrowing the previous extra-root
    // session. Provider-unknown tabs may be unsynced cross-runtime tabs,
    // so those keep the v9 fallback.
    if (opts.activeTabProvider && !(opts.activeTabNativeIds?.length)) {
      return { session: null, followMode: 'empty-chat', focusedAgent: tabAgent }
    }
    return (
      extraRootFallback(tabSource, tabAgent) ||
      (!tabSource ? domainUnsupported() : null) || {
        session: null,
        followMode: 'empty-chat',
        focusedAgent: tabAgent
      }
    )
  }

  // 2.5. Inferred active/sole agent terminal when Orca omits `activeTerminalId` and no chat tab is active.
  if (opts.inferredTerminalHint) {
    const res = evaluateHint(opts.inferredTerminalHint, false, true)
    if (res) return res
  }

  // 3. Exact session mapped to this workspaceId in Orca's agent-session-domain.db (e.g. terminal tab or legacy Orca)
  if (opts.exactWorkspaceEntries?.length) {
    const matched = findByScopedEntries(sessions, opts.exactWorkspaceEntries)
    if (matched) {
      return {
        session: matched,
        followMode: matched.running ? 'workspace-active' : 'focused-session'
      }
    }
  } else if (opts.exactWorkspaceNativeIds?.length) {
    const matched = findByCandidateIds(sessions, opts.exactWorkspaceNativeIds, null)
    if (matched) {
      return {
        session: matched,
        followMode: matched.running ? 'workspace-active' : 'focused-session'
      }
    }
  }

  // 4. Most recent agent.status.changed event inside the focused workspace
  if (opts.lastEventSessionId) {
    const explicitEvSource = normalizeAgentHint(opts.lastEventSource)
    const reconciledEvSource = explicitEvSource ? null : resolveKnownProviders([opts.lastEventSessionId])
    if (explicitEvSource !== null || reconciledEvSource !== 'ambiguous') {
      const evSource: AgentSource | null =
        explicitEvSource ?? (reconciledEvSource !== 'ambiguous' ? reconciledEvSource : null)
      const eventMatch = findByCandidateIds(
        sessions.filter(matchesFocus),
        [opts.lastEventSessionId],
        evSource
      )
      if (eventMatch) return { session: eventMatch, followMode: 'workspace-active' }
    }
  }

  // 5. Running session in the focused workspace
  const focusedRunning = pickMostRecent(sessions.filter((s) => s.running && matchesFocus(s)))
  if (focusedRunning) return { session: focusedRunning, followMode: 'workspace-active' }

  // 6. Most recent session in the focused workspace (beats background running in other workspaces)
  const focusedRecent = pickMostRecent(sessions.filter((s) => matchesFocus(s)))
  if (focusedRecent) return { session: focusedRecent, followMode: 'workspace-recent' }

  // 7. Focused workspace has no matching sessions: extra-root (WSL) sessions
  // fall back with a non-current label; local other-workspace metrics never leak.
  if (opts.hasFocusedWorkspace) {
    return (
      extraRootFallback() ||
      domainUnsupported() || { session: null, followMode: 'empty-chat' }
    )
  }

  // 8. Strict per-workspace isolation (shared-path sibling worktrees without explicit focus flag)
  if (opts.strictWorkspaceIsolation) {
    return { session: null, followMode: 'workspace-empty' }
  }

  // 9. Fallback ONLY when no workspace is focused (e.g. Orca dashboard / settings)
  const anyRunning = sessions.find((s) => s.running)
  if (anyRunning) return { session: anyRunning, followMode: 'global-fallback' }

  return { session: sessions[0] || null, followMode: 'global-fallback' }
}

export function orderSessionsForDisplay(
  sessions: SessionMetrics[],
  opts: {
    focusedPath?: string
    workspaceSessionPrefixes: Set<string>
    workspaceSessionPrefixesBySource?: Partial<Record<AgentSource, Set<string>>>
    exactWorkspaceNativeIds?: string[]
    exactWorkspaceEntries?: Array<{ id: string; provider?: string }>
    otherWorkspaceNativeIds?: Set<string>
    strictWorkspaceIsolation?: boolean
  }
): SessionMetrics[] {
  const inFocus: SessionMetrics[] = []
  const others: SessionMetrics[] = []
  for (const s of sessions) {
    const inWs = isSessionInFocusedWorkspace(s, opts)
    const tagged = { ...s, inFocusedWorkspace: inWs }
    if (inWs) inFocus.push(tagged)
    else others.push(tagged)
  }
  return [...inFocus, ...others]
}
