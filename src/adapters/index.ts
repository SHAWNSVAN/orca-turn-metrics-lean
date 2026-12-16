import fs from 'node:fs'
import type { AgentSource, PluginConfig, RootScanDiagnostic, SessionMetrics } from '../protocol.ts'
import { scanCodexSessions } from './codex.ts'
import {
  defaultHomeDir,
  type AdapterPriorityInput,
  type PriorityLookupInput
} from './common.ts'
import { scanHermesSessions } from './hermes.ts'
import { scanMcodeSessions } from './mcode.ts'
import { scanOpenCodeSessions } from './opencode.ts'
import { scanPiSessions } from './pi.ts'

function priorityForSource(
  priorityInput: PriorityLookupInput,
  source: AgentSource
): AdapterPriorityInput {
  if (Array.isArray(priorityInput)) return priorityInput
  const ids = [...(priorityInput.bySource?.[source] || []), ...(priorityInput.any || [])]
  const exactIds = priorityInput.exactOnlyBySource?.[source] || []
  if (!ids.length && !exactIds.length) return []
  return { ids, exactIds }
}

/**
 * Lean build: only pi, codex, hermes, opencode and mcode local logs are read. Other agents are still
 * recognised by the focus/selection layer (orca-domain) so the panel
 * shows an honest "no local log" state instead of another agent's numbers.
 */
export function parseExtraHomeRoots(raw: unknown): string[] {
  // Accept the settings-UI string form and a hand-written JSON array form.
  // UNC roots (\\wsl.localhost\Ubuntu\home\<user>) contain backslashes but
  // never the , ; or newline separators, so splitting cannot break them;
  // surrounding quotes from hand-edited settings.json are stripped.
  const parts = Array.isArray(raw)
    ? raw.filter((x): x is string => typeof x === 'string')
    : typeof raw === 'string'
      ? raw.split(/[,;\n]+/)
      : []
  const out: string[] = []
  const seen = new Set<string>()
  for (const part of parts) {
    let x = part.trim().replace(/^["']|["']$/g, '').trim()
    // A double-escaped UNC root (\\\\wsl.localhost\... — the JSON form
    // pasted into the settings UI, or over-escaped in settings.json) must
    // collapse to the real \\server\share form: path.win32.join would
    // otherwise normalise 4 leading backslashes to a drive-rooted
    // \wsl.localhost\... path that silently scans nothing.
    x = x.replace(/^\\{3,}/, '\\\\')
    // Trailing separators make the same root look different (dedupe /
    // home comparison / originRoot tag); strip them except a drive root.
    if (x.length > 1 && !/^[a-zA-Z]:[\\/]+$/.test(x)) x = x.replace(/[\\/]+$/, '')
    if (!x || seen.has(x)) continue
    seen.add(x)
    out.push(x)
  }
  return out
}

// Extra roots (typically WSL homes over UNC) are scanned at most every
// 15s: touching \\wsl.localhost can wake the distro and UNC stat calls
// are slow, so they must not ride the 3s poll. Local home scans every time.
const EXTRA_ROOT_SCAN_TTL_MS = 15_000
let extraCache: { sig: string; at: number; sessions: SessionMetrics[] } | null = null
let extraScanStats: RootScanDiagnostic[] = []

/** Per-extra-root scan diagnostics from the most recent actual scan. */
export function getExtraRootScanStats(): RootScanDiagnostic[] {
  return extraScanStats.map((r) => ({ ...r }))
}

/** Focus changed: drop the extra-root scan cache so the next refresh
 * re-reads WSL logs immediately instead of serving up to 15s-old data
 * (panel lag / stuck on the previously selected conversation). */
export function invalidateExtraRootCache(): void {
  extraCache = null
}

// Adapter `running` is a recency window (pi/codex/mcode 8s, hermes 15s,
// opencode busy 120s), shorter than the 15s extra-root cache for most
// sources. Serving the cached flag verbatim keeps a finished WSL session
// "running" (live badge, 1s poll) for up to ~15s
// after it went idle; recompute it from updatedAt on every cache serve.
// opencode latestTurn.live has its own 15s window and goes stale the same way.
const RUNNING_WINDOW_MS: Partial<Record<AgentSource, number>> = {
  pi: 8_000,
  codex: 8_000,
  mcode: 8_000,
  hermes: 15_000,
  opencode: 120_000
}
function refreshCachedExtraSessions(
  sessions: SessionMetrics[],
  now: number
): SessionMetrics[] {
  return sessions.map((s) => {
    const ageMs = now - (s.updatedAt || 0)
    const running = s.running && ageMs < (RUNNING_WINDOW_MS[s.source] ?? 8_000)
    const liveStale = Boolean(s.latestTurn?.live) && ageMs >= 15_000
    if (running === s.running && !liveStale) return { ...s }
    return {
      ...s,
      running,
      ...(liveStale && s.latestTurn
        ? { latestTurn: { ...s.latestTurn, live: false } }
        : {})
    }
  })
}

function rootCompareKey(r: string): string {
  const t = r.length > 1 ? r.replace(/[\\/]+$/, '') : r
  // Windows drive/UNC paths are case-insensitive; POSIX paths are not.
  return /^[a-zA-Z]:/.test(t) || t.startsWith('\\\\') ? t.toLowerCase() : t
}

function scanRoot(
  config: PluginConfig,
  root: string,
  isPrimary: boolean,
  perSourceLimit: number,
  priorityIds: PriorityLookupInput,
  maxAgeMs: number
): SessionMetrics[] {
  const results: SessionMetrics[] = []
  const enabled: Partial<Record<AgentSource, () => SessionMetrics[]>> = {
    codex: () =>
      scanCodexSessions(root, perSourceLimit, maxAgeMs, priorityForSource(priorityIds, 'codex')),
    pi: () =>
      scanPiSessions(root, isPrimary ? config.piSessionsPath : '', perSourceLimit, maxAgeMs, priorityForSource(priorityIds, 'pi')),
    hermes: () =>
      scanHermesSessions(root, isPrimary ? config.hermesStatePath : '', perSourceLimit, maxAgeMs, priorityForSource(priorityIds, 'hermes')),
    opencode: () =>
      scanOpenCodeSessions(root, isPrimary ? config.opencodeDbPath : '', perSourceLimit, maxAgeMs, priorityForSource(priorityIds, 'opencode')),
    mcode: () =>
      scanMcodeSessions(root, perSourceLimit, maxAgeMs, priorityForSource(priorityIds, 'mcode'))
  }
  for (const [source, fn] of Object.entries(enabled) as Array<[AgentSource, () => SessionMetrics[]]>) {
    if (config.enabledSources[source] === false) continue
    try {
      const found = fn()
      // Tag extra-root sessions so identical keys from two homes never
      // collide and the panel can show where the numbers came from.
      results.push(...(isPrimary ? found : found.map((x) => ({ ...x, key: `${x.key}@${root}`, originRoot: root }))))
    } catch {
      /* missing/unreadable root: skip silently, keep other adapters working */
    }
  }
  return results
}

export function collectAllSessions(
  config: PluginConfig,
  homeDir = defaultHomeDir(),
  perSourceLimit = 24,
  priorityIds: PriorityLookupInput = [],
  maxAgeMs = 30 * 86_400_000
): SessionMetrics[] {
  const results = scanRoot(config, homeDir, true, perSourceLimit, priorityIds, maxAgeMs)

  const extraRoots = parseExtraHomeRoots(config.extraHomeRoots).filter(
    (r) => rootCompareKey(r) !== rootCompareKey(homeDir)
  )
  if (extraRoots.length) {
    // Enabled-source toggles must invalidate the cache immediately, not
    // after the 15s TTL (a disabled pi kept showing extra-root pi numbers).
    const sig =
      extraRoots.join('\n') +
      `|pi=${config.enabledSources.pi !== false}|codex=${config.enabledSources.codex !== false}`
    const now = Date.now()
    if (!extraCache || extraCache.sig !== sig || now - extraCache.at >= EXTRA_ROOT_SCAN_TTL_MS) {
      const scanned: SessionMetrics[] = []
      const stats: RootScanDiagnostic[] = []
      for (const root of extraRoots) {
        let readable = false
        try { readable = fs.existsSync(root) } catch { readable = false }
        const found = readable ? scanRoot(config, root, false, perSourceLimit, priorityIds, maxAgeMs) : []
        stats.push({ root, sessionCount: found.length, lastScanAt: now, readable })
        scanned.push(...found)
      }
      extraCache = { sig, at: now, sessions: scanned }
      extraScanStats = stats
    }
    results.push(...refreshCachedExtraSessions(extraCache.sessions, now))
  }

  results.sort((a, b) => {
    if (a.running !== b.running) return a.running ? -1 : 1
    return b.updatedAt - a.updatedAt
  })
  return results
}
