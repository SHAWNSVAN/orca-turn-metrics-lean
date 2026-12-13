import { isPathInside } from './adapters/common.ts'
import { normalizeNativeIdVariants } from './orca-domain.ts'
import type { AgentSource, FollowMode, SessionMetrics } from './protocol.ts'

export interface FocusedSessionHint {
  surface?: 'chat' | 'terminal' | null
  orcaSessionId?: string | null
  providerSessionId?: string | null
  terminalId?: string | null
  agent?: string | null
}

export interface PickSessionOptions {
  pinnedKey: string | null
  focusedPath?: string
  /** True when Orca currently has a focused workspace (prevents falling back to unrelated workspaces). */
  hasFocusedWorkspace?: boolean
  workspaceSessionPrefixes: Set<string>
  /** Currently active open Orca structured chat tab's session ID in the focused workspace (null if terminal/file tab or none). */
  activeTabOrcaSessionId?: string | null
  /** Native session IDs belonging strictly to the active chat tab (empty array when the active tab is a brand-new empty chat). */
  activeTabNativeIds?: string[]
  /** Ordered native session IDs belonging strictly to the focused workspaceId (active tab / newest first). */
  exactWorkspaceNativeIds?: string[]
  /** Native session IDs known to belong to OTHER workspaces (never match these via cwd fallback). */
  otherWorkspaceNativeIds?: Set<string>
  /**
   * When true, never borrow a session from sibling workspaces sharing the same folder path
   * or fall back to global sessions when the focused workspace itself is empty.
   */
  strictWorkspaceIsolation?: boolean
  focusedHint?: FocusedSessionHint | null
  terminalSessionMap?: Map<string, string>
  lastEventSessionId?: string | null
}

export interface PickSessionResult {
  session: SessionMetrics | null
  followMode: FollowMode
}

function asNonEmptyString(v: unknown): string | null {
  return typeof v === 'string' && v.trim() ? v.trim() : null
}

export function normalizeAgentHint(agent?: string | null): AgentSource | null {
  if (!agent) return null
  const low = agent.toLowerCase().trim()
  if (low === 'antigravity' || low === 'agy') return 'antigravity'
  if (low === 'claude' || low === 'claude-code') return 'claude'
  if (low === 'codex') return 'codex'
  if (low === 'opencode' || low === 'opencode2') return 'opencode'
  if (low === 'gemini' || low === 'gemini-cli') return 'gemini'
  if (low === 'pi') return 'pi'
  if (low === 'hermes' || low === 'hermes-agent') return 'hermes'
  return null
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

export function matchesSessionId(session: SessionMetrics, candidateId: string): boolean {
  const sVariants = normalizeNativeIdVariants(session.sessionId)
  const cVariants = normalizeNativeIdVariants(candidateId)
  if (!sVariants.length || !cVariants.length) return false

  for (const a of sVariants) {
    for (const b of cVariants) {
      if (a === b) return true
      // Only allow prefix matching when one ID is strictly a truncated prefix of the other
      if (a.length >= 8 && b.length > a.length && b.startsWith(a)) return true
      if (b.length >= 8 && a.length > b.length && a.startsWith(b)) return true
    }
  }
  return false
}

export function matchesSessionIdSet(session: SessionMetrics, idSet?: Set<string>): boolean {
  if (!idSet || idSet.size === 0) return false
  for (const v of normalizeNativeIdVariants(session.sessionId)) {
    if (idSet.has(v)) return true
  }
  for (const candidate of idSet) {
    if (matchesSessionId(session, candidate)) return true
  }
  return false
}

function isOwnedByOtherWorkspace(
  session: SessionMetrics,
  otherWorkspaceNativeIds?: Set<string>
): boolean {
  if (!otherWorkspaceNativeIds || otherWorkspaceNativeIds.size === 0) return false
  for (const v of normalizeNativeIdVariants(session.sessionId)) {
    if (otherWorkspaceNativeIds.has(v)) return true
  }
  return false
}

export function isSessionInFocusedWorkspace(
  session: SessionMetrics,
  opts: {
    focusedPath?: string
    workspaceSessionPrefixes: Set<string>
    exactWorkspaceNativeIds?: string[]
    otherWorkspaceNativeIds?: Set<string>
    strictWorkspaceIsolation?: boolean
  }
): boolean {
  if (opts.exactWorkspaceNativeIds?.length) {
    if (opts.exactWorkspaceNativeIds.some((id) => matchesSessionId(session, id))) return true
  }
  if (matchesSessionIdSet(session, opts.workspaceSessionPrefixes)) return true
  if (opts.strictWorkspaceIsolation) return false
  if (isOwnedByOtherWorkspace(session, opts.otherWorkspaceNativeIds)) return false
  if (opts.focusedPath && session.cwd) {
    return isPathInside(session.cwd, opts.focusedPath) || isPathInside(opts.focusedPath, session.cwd)
  }
  return false
}

function findByCandidateIds(
  sessions: SessionMetrics[],
  candidateIds: string[],
  preferredSource: AgentSource | null
): SessionMetrics | null {
  for (const id of candidateIds) {
    if (preferredSource) {
      const exactSource = sessions.find((s) => s.source === preferredSource && matchesSessionId(s, id))
      if (exactSource) return exactSource
    }
    const anySource = sessions.find((s) => matchesSessionId(s, id))
    if (anySource) return anySource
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
  if (opts.pinnedKey) {
    const pinned = sessions.find((s) => s.key === opts.pinnedKey)
    if (pinned) return { session: pinned, followMode: 'pinned' }
  }

  // 1. Official focused-session hint (PR #56974 / #44955 / #32012)
  if (opts.focusedHint) {
    const candidateIds: string[] = []
    if (opts.focusedHint.providerSessionId) candidateIds.push(opts.focusedHint.providerSessionId)
    if (opts.focusedHint.terminalId && opts.terminalSessionMap) {
      const mapped = opts.terminalSessionMap.get(opts.focusedHint.terminalId)
      if (mapped) candidateIds.push(mapped)
    }
    if (opts.focusedHint.orcaSessionId) candidateIds.push(opts.focusedHint.orcaSessionId)

    const matched = findByCandidateIds(
      sessions,
      candidateIds,
      normalizeAgentHint(opts.focusedHint.agent)
    )
    if (matched) return { session: matched, followMode: 'focused-session' }

    // If the user is explicitly focused on an Orca chat tab that has no recorded turns yet,
    // show Empty/New Chat instead of borrowing a sibling tab or another workspace.
    if (
      opts.focusedHint.surface === 'chat' &&
      (opts.focusedHint.orcaSessionId || opts.focusedHint.providerSessionId)
    ) {
      return { session: null, followMode: 'empty-chat' }
    }
  }

  // 2. Active structured chat tab in the focused workspace (strict per-tab tracking):
  // If the active open chat tab has no recorded native session/turns yet (brand-new empty chat),
  // stay on 0-token 'empty-chat' instead of leaking a sibling tab or another workspace.
  if (opts.activeTabOrcaSessionId) {
    const tabCandidates = [
      ...(opts.activeTabNativeIds || []),
      opts.activeTabOrcaSessionId
    ]
    for (const id of tabCandidates) {
      const matched = sessions.find((s) => matchesSessionId(s, id))
      if (matched) {
        return {
          session: matched,
          followMode: matched.running ? 'workspace-active' : 'focused-session'
        }
      }
    }
    return { session: null, followMode: 'empty-chat' }
  }

  // 3. Exact session mapped to this workspaceId in Orca's agent-session-domain.db (e.g. terminal tab or legacy Orca)
  if (opts.exactWorkspaceNativeIds?.length) {
    for (const id of opts.exactWorkspaceNativeIds) {
      const matched = sessions.find((s) => matchesSessionId(s, id))
      if (matched) {
        return {
          session: matched,
          followMode: matched.running ? 'workspace-active' : 'focused-session'
        }
      }
    }
  }

  const matchesFocus = (s: SessionMetrics): boolean => isSessionInFocusedWorkspace(s, opts)

  // 4. Most recent agent.status.changed event inside the focused workspace
  if (opts.lastEventSessionId) {
    const eventMatch = sessions.find(
      (s) => matchesSessionId(s, opts.lastEventSessionId!) && matchesFocus(s)
    )
    if (eventMatch) return { session: eventMatch, followMode: 'workspace-active' }
  }

  // 5. Running session in the focused workspace
  const focusedRunning = pickMostRecent(sessions.filter((s) => s.running && matchesFocus(s)))
  if (focusedRunning) return { session: focusedRunning, followMode: 'workspace-active' }

  // 6. Most recent session in the focused workspace (beats background running in other workspaces)
  const focusedRecent = pickMostRecent(sessions.filter((s) => matchesFocus(s)))
  if (focusedRecent) return { session: focusedRecent, followMode: 'workspace-recent' }

  // 7. Focused workspace has no matching sessions yet: never leak another workspace's metrics.
  if (opts.hasFocusedWorkspace) {
    return { session: null, followMode: 'empty-chat' }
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
    exactWorkspaceNativeIds?: string[]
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
