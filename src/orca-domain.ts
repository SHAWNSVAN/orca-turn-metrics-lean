import fs from 'node:fs'
import { createRequire } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import { defaultHomeDir, orcaAppDataRoots, statSafe } from './adapters/common.ts'

const req = createRequire(import.meta.url)

export interface OrcaDomainSessionRecord {
  orcaSessionId: string
  workspaceId: string
  provider: string
  adoptedNativeId: string | null
  nativeIds: string[]
  lastActivityAt: number
  isOpenTab?: boolean
  /** Explicit Orca conversation name (record_json.conversationName), e.g. after `orca chat rename`. */
  conversationName?: string
  /** Who set the name ('user' = manual rename); absent when Orca did not record it. */
  conversationNameSource?: string
}

export interface HostSessionName {
  name: string
  source?: string
}

export interface OrcaDomainIndex {
  recordsByWorkspaceKey: Map<string, OrcaDomainSessionRecord[]>
  activeOrcaSessionByWorkspaceKey: Map<string, string>
  workspaceKeyByNativeId: Map<string, string>
  openTabSessionIds?: Set<string>
  /** Explicit conversation names keyed by normalized native/orca session id variant. */
  nameByIdVariant?: Map<string, HostSessionName>
}

export interface WorkspaceDomainMatch {
  /** Whether this workspaceId exists in Orca's session/tab metadata. */
  hasWorkspaceRecord: boolean
  /** Ordered native session IDs belonging strictly to this workspace (newest / active tab first). */
  nativeIds: string[]
  /** Orca native chat session IDs belonging strictly to this workspace. */
  orcaSessionIds: string[]
  /** Normalized native IDs known to belong to OTHER workspaces (never borrow these via cwd). */
  otherWorkspaceNativeIds: Set<string>
  /** Currently active open Orca structured chat tab's session ID in this workspace (null if none or on a terminal/file tab). */
  activeTabOrcaSessionId: string | null
  /** Normalized native session IDs belonging strictly to the active chat tab (empty array when the active tab is a brand-new empty chat). */
  activeTabNativeIds: string[]
  /** Provider name recorded on the active chat tab's domain record (e.g. 'codex', 'claude'), if known. */
  activeTabProvider?: string | null
  /** Native session IDs paired with their recorded domain provider for source-scoped discovery. */
  nativeIdEntries?: Array<{ id: string; provider?: string }>
}

export function normalizeNativeIdVariants(raw?: string | null): string[] {
  if (!raw || typeof raw !== 'string') return []
  const trimmed = raw.trim()
  if (!trimmed) return []
  const out = new Set<string>()
  out.add(trimmed.toLowerCase())
  // pi stores full .jsonl file paths in adopted_native_id while pi adapter uses basename without .jsonl
  if (/\.jsonl$/i.test(trimmed)) {
    const base = path.basename(trimmed).replace(/\.jsonl$/i, '').toLowerCase()
    if (base) out.add(base)
  }
  return [...out]
}

/**
 * Like `normalizeNativeIdVariants`, but preserves original letter casing (critical for
 * case-sensitive indexed SQLite lookups like OpenCode `ses_AbCdEf...`) while deduplicating
 * case-insensitively.
 */
export function preserveNativeIdVariants(raw?: string | null): string[] {
  if (!raw || typeof raw !== 'string') return []
  const trimmed = raw.trim()
  if (!trimmed) return []
  const out: string[] = []
  const seenLower = new Set<string>()
  const push = (val: string) => {
    const low = val.toLowerCase()
    if (!low || seenLower.has(low)) return
    seenLower.add(low)
    out.push(val)
  }
  push(trimmed)
  if (/\.jsonl$/i.test(trimmed)) {
    const base = path.basename(trimmed).replace(/\.jsonl$/i, '').trim()
    if (base) push(base)
  }
  return out
}

/**
 * Generates canonical lookup keys for an Orca workspaceId so that
 * `repoId::path::workspace:<uuid>`, `wt2:local:<uuid>`, and `folder:<uuid>`
 * all resolve to the same workspace cleanly.
 */
export function workspaceLookupKeys(workspaceId?: string | null): string[] {
  if (!workspaceId || typeof workspaceId !== 'string') return []
  const trimmed = workspaceId.trim()
  if (!trimmed) return []
  const keys = new Set<string>()
  const low = trimmed.toLowerCase()
  keys.add(low)

  const stripped = low.startsWith('id:') ? low.slice(3) : low
  if (stripped && stripped !== low) keys.add(stripped)

  // Match `...::workspace:<uuid>` <-> `wt2:local:<uuid>`
  const wsTail = stripped.match(/::workspace:([0-9a-f-]{8,})$/i)
  if (wsTail?.[1]) keys.add(`wsuuid:${wsTail[1]}`)

  const wt2 = stripped.match(/^wt2:[^:]+:([0-9a-f-]{8,})$/i)
  if (wt2?.[1]) keys.add(`wsuuid:${wt2[1]}`)

  const folder = stripped.match(/^folder:([0-9a-f-]{8,})$/i)
  if (folder?.[1]) keys.add(`folder:${folder[1]}`)

  return [...keys]
}

/**
 * Extract the filesystem path embedded in an Orca workspace id when present:
 * `repoUuid::/home/user/proj`, `repoUuid::/home/user/proj::workspace:<uuid>`,
 * or `repoUuid::C:\\path`. Returns undefined for opaque ids (`folder:<uuid>`,
 * `wt2:local:<uuid>`, plain uuids). Used as focused-path fallback when the
 * host's workspace.readContext/list omits a WSL workspace's path.
 */
export function workspacePathFromId(workspaceId?: string | null): string | undefined {
  const trimmed = typeof workspaceId === 'string' ? workspaceId.trim() : ''
  if (!trimmed) return undefined
  const parts = trimmed.split('::')
  for (let i = parts.length - 1; i >= 1; i--) {
    const seg = parts[i].trim()
    if (!seg) continue
    if (seg.startsWith('/')) return seg
    if (/^[a-zA-Z]:[\\/]/.test(seg)) return seg
    if (seg.startsWith('\\\\')) return seg
  }
  return undefined
}

function dbSig(dbPath: string): string {
  const mainSt = statSafe(dbPath)
  if (!mainSt) return ''
  const walSt = statSafe(`${dbPath}-wal`)
  return `${mainSt.size}:${Math.round(mainSt.mtimeMs)}:${walSt?.size || 0}:${Math.round(walSt?.mtimeMs || 0)}`
}

function discoverProfileStateDbPaths(appRoot: string): string[] {
  const out: string[] = []
  const seen = new Set<string>()
  const add = (p: string) => {
    const key = p.replace(/\\/g, '/').toLowerCase()
    if (seen.has(key)) return
    if (fs.existsSync(p)) {
      seen.add(key)
      out.push(p)
    }
  }
  add(path.join(appRoot, 'profiles', 'local-default', 'profile-state.db'))
  const profilesDir = path.join(appRoot, 'profiles')
  if (fs.existsSync(profilesDir)) {
    try {
      for (const ent of fs.readdirSync(profilesDir, { withFileTypes: true })) {
        if (!ent.isDirectory()) continue
        add(path.join(profilesDir, ent.name, 'profile-state.db'))
      }
    } catch {
      /* ignore */
    }
  }
  return out
}

function extractOrcaSessionIdFromTabId(tabId: unknown): string | null {
  if (typeof tabId !== 'string') return null
  const m = tabId.trim().match(/^structured-agent-session-([0-9a-f-]{8,})$/i)
  return m?.[1] ? m[1].toLowerCase() : null
}

function sortWorkspaceRecords(
  records: OrcaDomainSessionRecord[],
  activeOrcaId: string | undefined,
  openTabSessionIds?: Set<string>
): void {
  const hasOpenTab =
    Boolean(openTabSessionIds?.size) &&
    records.some((r) => openTabSessionIds!.has(r.orcaSessionId.toLowerCase()))
  records.sort((a, b) => {
    const aOpen = hasOpenTab ? (openTabSessionIds!.has(a.orcaSessionId.toLowerCase()) ? 1 : 0) : 0
    const bOpen = hasOpenTab ? (openTabSessionIds!.has(b.orcaSessionId.toLowerCase()) ? 1 : 0) : 0
    const aAct =
      activeOrcaId && a.orcaSessionId.toLowerCase() === activeOrcaId && (!hasOpenTab || aOpen === 1)
        ? 1
        : 0
    const bAct =
      activeOrcaId && b.orcaSessionId.toLowerCase() === activeOrcaId && (!hasOpenTab || bOpen === 1)
        ? 1
        : 0
    if (aAct !== bAct) return bAct - aAct
    if (aOpen !== bOpen) return bOpen - aOpen
    return b.lastActivityAt - a.lastActivityAt
  })
}

/** Ordered native IDs for a domain record (adopted id first, then provider handle chain newest-first). */
function orderedNativeIdsOf(adoptedNativeId: unknown, parsed: Record<string, any>): string[] {
  const ordered: string[] = []
  const seen = new Set<string>()
  const push = (raw: unknown) => {
    if (typeof raw !== 'string' || !raw.trim()) return
    const val = raw.trim()
    const low = val.toLowerCase()
    if (seen.has(low)) return
    seen.add(low)
    ordered.push(val)
  }
  push(adoptedNativeId)
  if (Array.isArray(parsed.providerHandleChain)) {
    for (let i = parsed.providerHandleChain.length - 1; i >= 0; i--) {
      const h = parsed.providerHandleChain[i]?.handle
      if (!h || typeof h !== 'object') continue
      push(h.nativeId)
      push(h.sessionId)
      push(h.threadId)
    }
  }
  return ordered
}

/**
 * Explicit Orca conversation name from record_json (`orca chat rename`
 * writes conversationName + conversationNameSource='user' and never
 * touches the agent's own session log, so adapters deriving titles from
 * the first user message cannot see it).
 */
function conversationNameOf(parsed: Record<string, any>): HostSessionName | undefined {
  const name =
    typeof parsed.conversationName === 'string' && parsed.conversationName.trim()
      ? parsed.conversationName.trim()
      : undefined
  if (!name) return undefined
  const source =
    typeof parsed.conversationNameSource === 'string' && parsed.conversationNameSource.trim()
      ? parsed.conversationNameSource.trim()
      : undefined
  return { name, ...(source ? { source } : {}) }
}

/** Index a name by every id variant; a manual ('user') name beats an auto one, else first wins. */
function indexConversationName(
  into: Map<string, HostSessionName>,
  ids: string[],
  entry: HostSessionName
): void {
  for (const id of ids) {
    for (const variant of normalizeNativeIdVariants(id)) {
      const prev = into.get(variant)
      if (!prev || (prev.source !== 'user' && entry.source === 'user')) {
        into.set(variant, entry)
      }
    }
  }
}

let cachedIndex: { sig: string; index: OrcaDomainIndex } | null = null

function readProfileTabHints(appRoot: string): {
  aliasKeysByCanonical: Map<string, string[]>
  activeOrcaSessionByWsKey: Map<string, string>
} {
  const aliasKeysByCanonical = new Map<string, string[]>()
  const activeOrcaSessionByWsKey = new Map<string, string>()

  const psPaths = discoverProfileStateDbPaths(appRoot)
  if (!psPaths.length) return { aliasKeysByCanonical, activeOrcaSessionByWsKey }

  const recordActiveSession = (wsId: string, orcaSid: string, overwrite = true) => {
    const sid = orcaSid.trim().toLowerCase()
    if (!sid) return
    const keys = new Set<string>(workspaceLookupKeys(wsId))
    const aliases = aliasKeysByCanonical.get(wsId.toLowerCase()) || []
    for (const a of aliases) {
      for (const k of workspaceLookupKeys(a)) keys.add(k)
    }
    for (const k of keys) {
      if (overwrite || !activeOrcaSessionByWsKey.has(k)) {
        activeOrcaSessionByWsKey.set(k, sid)
      }
    }
  }

  for (const psPath of psPaths) {
    try {
      const { DatabaseSync } = req('node:sqlite') as { DatabaseSync: new (p: string, o: object) => any }
      const db = new DatabaseSync(psPath, { open: true, readOnly: true })
      try {
        const tableRows = db
          .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
          .all() as Array<{ name: string }>
        const tables = new Set(tableRows.map((t) => t.name))
        const hasPartsTable = tables.has('profile_state_document_parts')
        const hasDocsTable = tables.has('profile_state_documents')

        // 1. Worktree identity aliases: prefer live partitioned rows over frozen legacy document snapshot.
        let loadedPartitionedAliases = false
        if (hasPartsTable) {
          const partRows = db
            .prepare(
              "SELECT part_key, payload FROM profile_state_document_parts WHERE domain = 'worktreeIdentityAliases'"
            )
            .all() as Array<{ part_key?: string; payload?: string }>
          if (partRows.length > 0) {
            loadedPartitionedAliases = true
            for (const row of partRows) {
              if (!row.part_key || !row.payload) continue
              try {
                const keyParts = JSON.parse(row.part_key) as unknown
                const rawKey = Array.isArray(keyParts) && typeof keyParts[0] === 'string' ? keyParts[0] : ''
                const canonical = rawKey.replace(/^[^|]+\|/, '').trim()
                const rawAliases = JSON.parse(row.payload) as unknown
                const list: string[] = []
                if (Array.isArray(rawAliases)) {
                  for (const a of rawAliases) {
                    if (typeof a === 'string' && a.trim()) list.push(a.trim())
                  }
                }
                if (canonical && list.length) {
                  aliasKeysByCanonical.set(canonical.toLowerCase(), list)
                }
              } catch {
                /* skip malformed part */
              }
            }
          }
        }
        if (!loadedPartitionedAliases && hasDocsTable) {
          const aliasRow = db
            .prepare("SELECT payload FROM profile_state_documents WHERE domain = 'worktreeIdentityAliases'")
            .get() as { payload?: string } | undefined
          if (aliasRow?.payload) {
            const parsed = JSON.parse(aliasRow.payload) as Record<string, unknown>
            for (const [rawKey, rawAliases] of Object.entries(parsed)) {
              const canonical = rawKey.replace(/^[^|]+\|/, '').trim()
              const list: string[] = []
              if (Array.isArray(rawAliases)) {
                for (const a of rawAliases) {
                  if (typeof a === 'string' && a.trim()) list.push(a.trim())
                }
              }
              if (canonical && list.length) {
                aliasKeysByCanonical.set(canonical.toLowerCase(), list)
              }
            }
          }
        }

        // 2. Active tab per workspace: prefer live partitioned `workspaceSession` rows over legacy snapshot.
        const tabGroupsByWs = new Map<string, Array<{ id?: string; activeTabId?: string | null }>>()
        const activeGroupByWs = new Map<string, string>()
        const activeTabIdByWs = new Map<string, string>()
        const activeTabTypeByWs = new Map<string, string>()
        const unifiedTabsByWs = new Map<
          string,
          Array<{ id?: string; entityId?: string; lastFocusedAt?: number }>
        >()
        const nonChatActiveWsKeys = new Set<string>()

        let loadedPartitionedWorkspaceSession = false
        if (hasPartsTable) {
          const wsParts = db
            .prepare(
              "SELECT part_key, payload FROM profile_state_document_parts WHERE domain = 'workspaceSession'"
            )
            .all() as Array<{ part_key?: string; payload?: string }>
          if (wsParts.length > 0) {
            loadedPartitionedWorkspaceSession = true
            for (const row of wsParts) {
              if (!row.part_key || !row.payload) continue
              try {
                const keyParts = JSON.parse(row.part_key) as unknown
                if (!Array.isArray(keyParts) || keyParts.length < 2) continue
                const kind = keyParts[0]
                const wsId = typeof keyParts[1] === 'string' ? keyParts[1].trim() : ''
                if (!wsId) continue
                if (kind === 'tabGroups') {
                  const groups = JSON.parse(row.payload) as unknown
                  if (Array.isArray(groups)) {
                    tabGroupsByWs.set(wsId, groups as Array<{ id?: string; activeTabId?: string | null }>)
                  }
                } else if (kind === 'activeGroupIdByWorktree') {
                  const gid = JSON.parse(row.payload) as unknown
                  if (typeof gid === 'string' && gid.trim()) activeGroupByWs.set(wsId, gid.trim())
                } else if (kind === 'activeTabIdByWorktree') {
                  const tid = JSON.parse(row.payload) as unknown
                  if (typeof tid === 'string' && tid.trim()) activeTabIdByWs.set(wsId, tid.trim())
                } else if (kind === 'activeTabTypeByWorktree') {
                  const ttype = JSON.parse(row.payload) as unknown
                  if (typeof ttype === 'string' && ttype.trim()) activeTabTypeByWs.set(wsId, ttype.trim())
                } else if (kind === 'unifiedTabs') {
                  const tabs = JSON.parse(row.payload) as unknown
                  if (Array.isArray(tabs)) {
                    unifiedTabsByWs.set(
                      wsId,
                      tabs as Array<{ id?: string; entityId?: string; lastFocusedAt?: number }>
                    )
                  }
                }
              } catch {
                /* skip malformed part */
              }
            }
          }
        }

        if (!loadedPartitionedWorkspaceSession && hasDocsTable) {
          const wsRow = db
            .prepare("SELECT payload FROM profile_state_documents WHERE domain = 'workspaceSession'")
            .get() as { payload?: string } | undefined
          if (wsRow?.payload) {
            const ws = JSON.parse(wsRow.payload) as {
              tabGroups?: Record<string, Array<{ id?: string; activeTabId?: string | null }>>
              activeGroupIdByWorktree?: Record<string, string | null>
              activeTabIdByWorktree?: Record<string, string | null>
              activeTabTypeByWorktree?: Record<string, string | null>
              unifiedTabs?: Record<
                string,
                Array<{ id?: string; entityId?: string; lastFocusedAt?: number }>
              >
            }
            for (const [wsId, groups] of Object.entries(ws.tabGroups || {})) {
              if (Array.isArray(groups)) tabGroupsByWs.set(wsId, groups)
            }
            for (const [wsId, gid] of Object.entries(ws.activeGroupIdByWorktree || {})) {
              if (typeof gid === 'string' && gid.trim()) activeGroupByWs.set(wsId, gid.trim())
            }
            for (const [wsId, tid] of Object.entries(ws.activeTabIdByWorktree || {})) {
              if (typeof tid === 'string' && tid.trim()) activeTabIdByWs.set(wsId, tid.trim())
            }
            for (const [wsId, ttype] of Object.entries(ws.activeTabTypeByWorktree || {})) {
              if (typeof ttype === 'string' && ttype.trim()) activeTabTypeByWs.set(wsId, ttype.trim())
            }
            for (const [wsId, tabs] of Object.entries(ws.unifiedTabs || {})) {
              if (Array.isArray(tabs)) unifiedTabsByWs.set(wsId, tabs)
            }
          }
        }

        const allWsIds = new Set<string>([
          ...tabGroupsByWs.keys(),
          ...activeTabIdByWs.keys(),
          ...activeTabTypeByWs.keys(),
          ...unifiedTabsByWs.keys()
        ])
        for (const wsId of allWsIds) {
          let orcaSid: string | null = null
          const groups = tabGroupsByWs.get(wsId)
          const activeGroupId = activeGroupByWs.get(wsId)
          const grp = groups?.length
            ? (activeGroupId ? groups.find((g) => g?.id === activeGroupId) : null) || groups[0]
            : null
          const explicitTabId =
            (typeof grp?.activeTabId === 'string' && grp.activeTabId.trim()) ||
            activeTabIdByWs.get(wsId) ||
            ''
          const tabType = (activeTabTypeByWs.get(wsId) || '').toLowerCase()

          if (explicitTabId) {
            orcaSid = extractOrcaSessionIdFromTabId(explicitTabId)
            // If the active tab is explicitly a non-chat tab (e.g. terminal/file), do NOT treat a chat tab as active.
            if (!orcaSid) {
              for (const k of workspaceLookupKeys(wsId)) nonChatActiveWsKeys.add(k)
              for (const a of aliasKeysByCanonical.get(wsId.toLowerCase()) || []) {
                for (const k of workspaceLookupKeys(a)) nonChatActiveWsKeys.add(k)
              }
              continue
            }
          } else if (tabType && tabType !== 'agent-session') {
            for (const k of workspaceLookupKeys(wsId)) nonChatActiveWsKeys.add(k)
            continue
          }

          if (!orcaSid) {
            const utabs = unifiedTabsByWs.get(wsId)
            if (utabs?.length) {
              const sortedTabs = [...utabs].sort(
                (a, b) => Number(b?.lastFocusedAt || 0) - Number(a?.lastFocusedAt || 0)
              )
              for (const tab of sortedTabs) {
                const sid =
                  extractOrcaSessionIdFromTabId(tab?.id) ||
                  (typeof tab?.id === 'string' &&
                  tab.id.startsWith('structured-agent-session-') &&
                  typeof tab.entityId === 'string' &&
                  tab.entityId.trim()
                    ? tab.entityId.trim().toLowerCase()
                    : null)
                if (sid) {
                  orcaSid = sid
                  break
                }
              }
            }
          }
          if (orcaSid) recordActiveSession(wsId, orcaSid, true)
        }

        // 3. Bots primary chat fallback (for bot folder workspaces without an explicit active tab group).
        if (hasDocsTable) {
          const botsRow = db
            .prepare("SELECT payload FROM profile_state_documents WHERE domain = 'bots'")
            .get() as { payload?: string } | undefined
          if (botsRow?.payload) {
            const bots = JSON.parse(botsRow.payload) as unknown
            if (Array.isArray(bots)) {
              for (const b of bots) {
                if (!b || typeof b !== 'object') continue
                const rec = b as Record<string, unknown>
                const folderWsId =
                  typeof rec.folderWorkspaceId === 'string' ? rec.folderWorkspaceId.trim() : ''
                const chatSid =
                  typeof rec.chatSessionId === 'string' ? rec.chatSessionId.trim() : ''
                if (!folderWsId || !chatSid) continue
                const wsId = folderWsId.toLowerCase().startsWith('folder:')
                  ? folderWsId
                  : `folder:${folderWsId}`
                if (workspaceLookupKeys(wsId).some((k) => nonChatActiveWsKeys.has(k))) continue
                recordActiveSession(wsId, chatSid, false)
              }
            }
          }
        }
      } finally {
        db.close()
      }
    } catch {
      /* best-effort profile-state read */
    }
  }

  return { aliasKeysByCanonical, activeOrcaSessionByWsKey }
}

export function loadOrcaDomainIndex(homeDir = defaultHomeDir()): OrcaDomainIndex {
  const roots = orcaAppDataRoots(homeDir)
  const sigParts: string[] = []
  for (const r of roots) {
    const domPath = path.join(r, 'agent-session-domain.db')
    sigParts.push(`${domPath}:${dbSig(domPath)}`)
    const psPaths = discoverProfileStateDbPaths(r)
    if (psPaths.length) {
      for (const ps of psPaths) sigParts.push(`${ps}:${dbSig(ps)}`)
    } else {
      const defPs = path.join(r, 'profiles', 'local-default', 'profile-state.db')
      sigParts.push(`${defPs}:${dbSig(defPs)}`)
    }
  }
  const sig = sigParts.join('|')
  if (cachedIndex && cachedIndex.sig === sig) return cachedIndex.index

  const recordsByWorkspaceKey = new Map<string, OrcaDomainSessionRecord[]>()
  const activeOrcaSessionByWorkspaceKey = new Map<string, string>()
  const workspaceKeyByNativeId = new Map<string, string>()
  const openTabSessionIds = new Set<string>()
  const nameByIdVariant = new Map<string, HostSessionName>()

  const { DatabaseSync } = req('node:sqlite') as { DatabaseSync: new (p: string, o: object) => any }

  for (const appRoot of roots) {
    const { aliasKeysByCanonical, activeOrcaSessionByWsKey } = readProfileTabHints(appRoot)
    for (const [k, v] of activeOrcaSessionByWsKey) {
      activeOrcaSessionByWorkspaceKey.set(k, v)
    }

    const domPath = path.join(appRoot, 'agent-session-domain.db')
    if (!fs.existsSync(domPath)) continue

    try {
      const db = new DatabaseSync(domPath, { open: true, readOnly: true })
      try {
        const hasOpenTabsTable = Boolean(
          db
            .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'agent_session_tabs'")
            .get()
        )
        if (hasOpenTabsTable) {
          const openRows = db
            .prepare('SELECT session_id FROM agent_session_tabs')
            .all() as Array<{ session_id?: string | null }>
          for (const orow of openRows) {
            if (typeof orow.session_id === 'string' && orow.session_id.trim()) {
              openTabSessionIds.add(orow.session_id.trim().toLowerCase())
            }
          }
        }

        const rows = db
          .prepare(
            `SELECT
              r.session_id AS session_id,
              r.adopted_native_id AS adopted_native_id,
              r.record_json AS record_json,
              j.workspace_id AS journal_ws_id,
              j.last_activity_at AS journal_last_activity
            FROM agent_session_records r
            LEFT JOIN journal_chat_state j ON j.session_id = r.session_id`
          )
          .all() as Array<{
          session_id: string
          adopted_native_id: string | null
          record_json: string
          journal_ws_id: string | null
          journal_last_activity: number | null
        }>

        for (const row of rows) {
          let parsed: Record<string, any> = {}
          try {
            parsed = JSON.parse(row.record_json)
          } catch {
            continue
          }
          const wsId =
            (typeof row.journal_ws_id === 'string' && row.journal_ws_id.trim()) ||
            (typeof parsed?.location?.workspaceId === 'string' && parsed.location.workspaceId.trim()) ||
            ''

          const provider = typeof parsed.provider === 'string' ? parsed.provider.toLowerCase() : ''
          const lastActivityAt = Math.max(
            Number(row.journal_last_activity || 0),
            Number(parsed.updatedAt || 0),
            Number(parsed.createdAt || 0)
          )

          const orderedNativeIds = orderedNativeIdsOf(row.adopted_native_id, parsed)

          // Index the explicit name by every id variant even when the
          // workspace is unknown — the name is still the conversation's.
          const nameEntry = conversationNameOf(parsed)
          const conversationName = nameEntry?.name
          const conversationNameSource = nameEntry?.source
          if (nameEntry) {
            indexConversationName(nameByIdVariant, [row.session_id, ...orderedNativeIds], nameEntry)
          }
          if (!wsId) continue

          const rec: OrcaDomainSessionRecord = {
            orcaSessionId: row.session_id,
            workspaceId: wsId,
            provider,
            adoptedNativeId: row.adopted_native_id,
            nativeIds: orderedNativeIds,
            lastActivityAt,
            isOpenTab: openTabSessionIds.size > 0 ? openTabSessionIds.has(row.session_id.toLowerCase()) : undefined,
            ...(conversationName ? { conversationName } : {}),
            ...(conversationNameSource ? { conversationNameSource } : {})
          }

          const allKeys = new Set<string>(workspaceLookupKeys(wsId))
          const aliases = aliasKeysByCanonical.get(wsId.toLowerCase()) || []
          for (const a of aliases) {
            for (const k of workspaceLookupKeys(a)) allKeys.add(k)
          }
          const primaryWsKey = wsId.toLowerCase()

          for (const k of allKeys) {
            const list = recordsByWorkspaceKey.get(k)
            if (list) list.push(rec)
            else recordsByWorkspaceKey.set(k, [rec])
          }

          for (const nid of orderedNativeIds) {
            for (const variant of normalizeNativeIdVariants(nid)) {
              workspaceKeyByNativeId.set(variant, primaryWsKey)
            }
          }
        }
      } finally {
        db.close()
      }
    } catch {
      /* keep working even if agent-session-domain.db is absent or locked */
    }
  }

  // Sort records in each workspace by active open tab, open tab, then lastActivityAt DESC
  for (const [k, list] of recordsByWorkspaceKey) {
    const activeOrcaId = activeOrcaSessionByWorkspaceKey.get(k)
    sortWorkspaceRecords(list, activeOrcaId, openTabSessionIds)
  }

  const index: OrcaDomainIndex = {
    recordsByWorkspaceKey,
    activeOrcaSessionByWorkspaceKey,
    workspaceKeyByNativeId,
    openTabSessionIds,
    nameByIdVariant
  }
  cachedIndex = { sig, index }
  return index
}

/**
 * Extra-root (WSL) session names.
 *
 * Smart Chat Namer renames WSL chats via `orca chat rename`, which writes
 * conversationName into the WSL Orca DB (<wsl home>/.orca/
 * agent-session-domain.db) — the PC-local DB this plugin indexes has zero
 * WSL records, so renamed WSL titles never reached the panel and it kept
 * showing first-message titles. For each extraHomeRoots root, read that
 * root's name DB read-only over the same UNC path already used for logs.
 *
 * Names ONLY: records/workspace/active-tab data from extra DBs is never
 * merged, so selection (防串台) cannot change. Reads are throttled to the
 * 15s extra-root cadence — stat/open over \\wsl.localhost wakes the distro
 * and must not ride the 3s poll. Missing/unreadable/locked DB keeps the
 * last good names for that root and fails silent.
 */
export const EXTRA_NAME_DB_TTL_MS = 15_000

export interface ExtraNameDbStatus {
  root: string
  /** Names currently held for this root (last good read when unreadable). */
  nameCount: number
  /** Epoch ms of the last actual read attempt; null = never attempted. */
  lastReadAt: number | null
  /** Whether the last attempt read the DB; null = never attempted. */
  readable: boolean | null
  /** Failure reason from the last attempt (direct + snapshot), when unreadable. */
  error?: string
}

export function extraNameDbPath(root: string): string {
  // win32 join preserves the \\wsl.localhost UNC prefix for backslash roots.
  const impl = root.includes('\\') ? path.win32 : path
  return impl.join(root, '.orca', 'agent-session-domain.db')
}

function errorReason(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err)
  return raw.replace(/\s+/g, ' ').trim().slice(0, 200) || 'unknown error'
}

/**
 * SQLite WAL databases cannot reliably be opened read-only directly over a
 * Windows UNC path (WSL): shared-memory/WAL access fails and node:sqlite
 * throws. Copy the DB + WAL/SHM to a local temp dir, open that copy
 * read-write (so SQLite can rebuild the wal-index if needed), then delete it.
 */
function readDomainSessionNamesFromSnapshot(dbPath: string): Map<string, HostSessionName> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'turn-metrics-name-db-'))
  const copyPath = path.join(dir, path.basename(dbPath))
  try {
    fs.copyFileSync(dbPath, copyPath)
    for (const suffix of ['-wal', '-shm']) {
      const src = dbPath + suffix
      if (fs.existsSync(src)) fs.copyFileSync(src, copyPath + suffix)
    }
    return readDomainSessionNamesAt(copyPath, false)
  } finally {
    try {
      fs.rmSync(dir, { recursive: true, force: true })
    } catch {
      /* best-effort temp cleanup */
    }
  }
}

function readDomainSessionNamesAt(dbPath: string, readOnly: boolean): Map<string, HostSessionName> {
  const names = new Map<string, HostSessionName>()
  const { DatabaseSync } = req('node:sqlite') as { DatabaseSync: new (p: string, o: object) => any }
  const db = new DatabaseSync(dbPath, readOnly ? { open: true, readOnly: true } : { open: true })
  try {
    const rows = db
      .prepare(
        `SELECT session_id, adopted_native_id, record_json FROM agent_session_records`
      )
      .all() as Array<{
      session_id: string
      adopted_native_id: string | null
      record_json: string
    }>
    for (const row of rows) {
      let parsed: Record<string, any> = {}
      try {
        parsed = JSON.parse(row.record_json)
      } catch {
        continue
      }
      const entry = conversationNameOf(parsed)
      if (!entry) continue
      const ids = [row.session_id, ...orderedNativeIdsOf(row.adopted_native_id, parsed)]
      indexConversationName(names, ids, entry)
    }
  } finally {
    db.close()
  }
  return names
}

/** Read conversation names from one domain DB, falling back to a local snapshot. Throws on any failure; caller isolates per root. */
export function readDomainSessionNames(
  dbPath: string,
  opts: { forceSnapshot?: boolean } = {}
): Map<string, HostSessionName> {
  if (opts.forceSnapshot) return readDomainSessionNamesFromSnapshot(dbPath)
  try {
    return readDomainSessionNamesAt(dbPath, true)
  } catch (directErr) {
    try {
      return readDomainSessionNamesFromSnapshot(dbPath)
    } catch (snapshotErr) {
      throw new Error(
        `direct: ${errorReason(directErr)}; snapshot: ${errorReason(snapshotErr)}`
      )
    }
  }
}

interface ExtraNameRootCache {
  names: Map<string, HostSessionName>
  status: ExtraNameDbStatus
}

let extraNameCache: {
  key: string
  at: number
  byRoot: Map<string, ExtraNameRootCache>
  names: Map<string, HostSessionName>
  statuses: ExtraNameDbStatus[]
} | null = null

/** Force the next load to re-read (settings/workspace change), keeping last-good names. */
export function invalidateExtraRootNameCache(): void {
  if (extraNameCache) extraNameCache.at = 0
}

export function loadExtraRootSessionNames(
  extraRoots: string[],
  nowMs = Date.now()
): { names: Map<string, HostSessionName>; statuses: ExtraNameDbStatus[] } {
  const roots = [...new Set(extraRoots.filter((r) => typeof r === 'string' && r.trim()))]
  const key = roots.join('\n')
  if (extraNameCache && extraNameCache.key === key && nowMs - extraNameCache.at < EXTRA_NAME_DB_TTL_MS) {
    return { names: extraNameCache.names, statuses: extraNameCache.statuses }
  }
  const prevByRoot = extraNameCache?.byRoot
  const byRoot = new Map<string, ExtraNameRootCache>()
  const names = new Map<string, HostSessionName>()
  const statuses: ExtraNameDbStatus[] = []
  for (const root of roots) {
    const prev = prevByRoot?.get(root)
    let rootNames: Map<string, HostSessionName>
    let readable: boolean
    let error: string | undefined
    try {
      rootNames = readDomainSessionNames(extraNameDbPath(root))
      readable = true
    } catch (err) {
      // Missing/unreadable/locked (incl. WAL-over-UNC surprises): keep the
      // last good names for this root, never break local titles/refresh.
      rootNames = prev?.names ?? new Map()
      readable = false
      error = errorReason(err)
    }
    const status: ExtraNameDbStatus = {
      root,
      nameCount: rootNames.size,
      lastReadAt: nowMs,
      readable,
      ...(error ? { error } : {})
    }
    byRoot.set(root, { names: rootNames, status })
    statuses.push(status)
    for (const [variant, entry] of rootNames) {
      const existing = names.get(variant)
      if (!existing || (existing.source !== 'user' && entry.source === 'user')) {
        names.set(variant, entry)
      }
    }
  }
  extraNameCache = { key, at: nowMs, byRoot, names, statuses }
  return { names, statuses }
}

/**
 * Merge extra-root names under local names: PC-local wins every collision,
 * extra DBs only fill gaps. Returns a new map; the cached local index map
 * is never mutated (extra names must not become "local" for later merges).
 */
export function mergeSessionNames(
  local: Map<string, HostSessionName> | undefined | null,
  extra: Map<string, HostSessionName> | undefined | null
): Map<string, HostSessionName> {
  const merged = new Map(local ?? [])
  if (extra) {
    for (const [variant, entry] of extra) {
      if (!merged.has(variant)) merged.set(variant, entry)
    }
  }
  return merged
}

export function resolveWorkspaceDomainMatch(
  workspaceId: string | undefined,
  index: OrcaDomainIndex
): WorkspaceDomainMatch {
  const nativeIds: string[] = []
  const orcaSessionIds: string[] = []
  const otherWorkspaceNativeIds = new Set<string>()

  if (!workspaceId) {
    return {
      hasWorkspaceRecord: false,
      nativeIds,
      orcaSessionIds,
      otherWorkspaceNativeIds,
      activeTabOrcaSessionId: null,
      activeTabNativeIds: [],
      activeTabProvider: null,
      nativeIdEntries: []
    }
  }

  const lookupKeys = workspaceLookupKeys(workspaceId)
  const matchedRecords: OrcaDomainSessionRecord[] = []
  const seenOrca = new Set<string>()
  const ownWsCanonicalKeys = new Set<string>(lookupKeys)

  for (const k of lookupKeys) {
    const recs = index.recordsByWorkspaceKey.get(k)
    if (!recs) continue
    for (const r of recs) {
      ownWsCanonicalKeys.add(r.workspaceId.toLowerCase())
      if (seenOrca.has(r.orcaSessionId)) continue
      seenOrca.add(r.orcaSessionId)
      matchedRecords.push(r)
    }
  }

  const rawActiveOrcaId =
    lookupKeys.map((k) => index.activeOrcaSessionByWorkspaceKey.get(k)).find(Boolean) || null
  sortWorkspaceRecords(matchedRecords, rawActiveOrcaId || undefined, index.openTabSessionIds)

  const openTabs = index.openTabSessionIds
  const hasOpenTabInWs =
    Boolean(openTabs?.size) &&
    matchedRecords.some((r) => openTabs!.has(r.orcaSessionId.toLowerCase()))
  const activeTabOrcaSessionId =
    rawActiveOrcaId && (!hasOpenTabInWs || openTabs!.has(rawActiveOrcaId))
      ? rawActiveOrcaId
      : null

  const activeTabNativeIds: string[] = []
  let activeTabProvider: string | null = null
  if (activeTabOrcaSessionId) {
    const activeRec = matchedRecords.find(
      (r) => r.orcaSessionId.toLowerCase() === activeTabOrcaSessionId
    )
    if (activeRec) {
      activeTabProvider = activeRec.provider || null
      const seenActive = new Set<string>()
      for (const nid of activeRec.nativeIds) {
        for (const variant of preserveNativeIdVariants(nid)) {
          const low = variant.toLowerCase()
          if (!seenActive.has(low)) {
            seenActive.add(low)
            activeTabNativeIds.push(variant)
          }
        }
      }
    }
  }

  const ownNativeSet = new Set<string>()
  const seenEntryKey = new Set<string>()
  const nativeIdEntries: Array<{ id: string; provider?: string }> = []
  for (const r of matchedRecords) {
    orcaSessionIds.push(r.orcaSessionId)
    const prov = r.provider || undefined
    const provKey = (prov || '').toLowerCase()
    for (const nid of r.nativeIds) {
      for (const variant of preserveNativeIdVariants(nid)) {
        const low = variant.toLowerCase()
        if (!ownNativeSet.has(low)) {
          ownNativeSet.add(low)
          nativeIds.push(low)
        }
        const entryKey = `${provKey}\0${low}`
        if (!seenEntryKey.has(entryKey)) {
          seenEntryKey.add(entryKey)
          nativeIdEntries.push({ id: variant, provider: prov })
        }
      }
    }
  }

  for (const [nidVariant, ownerWsKey] of index.workspaceKeyByNativeId) {
    if (ownNativeSet.has(nidVariant)) continue
    if (ownWsCanonicalKeys.has(ownerWsKey)) continue
    otherWorkspaceNativeIds.add(nidVariant)
  }

  return {
    hasWorkspaceRecord: matchedRecords.length > 0 || Boolean(activeTabOrcaSessionId),
    nativeIds,
    orcaSessionIds,
    otherWorkspaceNativeIds,
    activeTabOrcaSessionId,
    activeTabNativeIds,
    activeTabProvider,
    nativeIdEntries
  }
}

const GENERIC_HOST_TITLES = new Set([
  'pi', 'codex', 'claude', 'claude code', 'hermes', 'opencode', 'mcode',
  'minimax', 'antigravity', 'cursor', 'codebuddy', 'gemini', 'copilot',
  'new chat', 'untitled', '未命名', '未命名会话', '新对话', 'terminal', 'shell'
])

export function isGenericHostTitle(title?: string | null): boolean {
  if (!title || !title.trim()) return true
  return GENERIC_HOST_TITLES.has(title.trim().toLowerCase())
}

/**
 * Override adapter-derived titles (first user message) with Orca's explicit
 * conversation name. Priority: domain conversationName with source='user'
 * (manual rename) > other domain conversationName > host API title
 * (agent.listSessions / agents.list `title`, generic placeholders filtered)
 * > adapter title. Matching is by sessionId + aliases id variants, so it
 * applies to every adapter (pi/codex/hermes/opencode/mcode) alike. Pure:
 * returns new session objects only where the title changes, so a rename is
 * picked up on the next refresh regardless of session-log mtime caches.
 */
export function applyHostSessionTitles<T extends { sessionId: string; sessionIdAliases?: string[]; title: string }>(
  sessions: T[],
  domainNames?: Map<string, HostSessionName> | null,
  hostTitles?: Map<string, string> | null
): T[] {
  if (!domainNames?.size && !hostTitles?.size) return sessions
  return sessions.map((session) => {
    const variants = new Set<string>(normalizeNativeIdVariants(session.sessionId))
    for (const alias of session.sessionIdAliases || []) {
      for (const v of normalizeNativeIdVariants(alias)) variants.add(v)
    }
    let domainName: HostSessionName | undefined
    for (const v of variants) {
      const hit = domainNames?.get(v)
      if (!hit) continue
      if (!domainName || (domainName.source !== 'user' && hit.source === 'user')) domainName = hit
      if (domainName.source === 'user') break
    }
    if (domainName && !isGenericHostTitle(domainName.name)) {
      return domainName.name === session.title ? session : { ...session, title: domainName.name }
    }
    for (const v of variants) {
      const hostTitle = hostTitles?.get(v)
      if (hostTitle && !isGenericHostTitle(hostTitle)) {
        return hostTitle === session.title ? session : { ...session, title: hostTitle }
      }
    }
    return session
  })
}
