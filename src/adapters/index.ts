import type { AgentSource, PluginConfig, SessionMetrics } from '../protocol.ts'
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

function scanRoot(
  config: PluginConfig,
  root: string,
  perSourceLimit: number,
  priorityIds: PriorityLookupInput,
  maxAgeMs: number
): SessionMetrics[] {
  const results: SessionMetrics[] = []
  const enabled: Partial<Record<AgentSource, () => SessionMetrics[]>> = {
    codex: () =>
      scanCodexSessions(root, perSourceLimit, maxAgeMs, priorityForSource(priorityIds, 'codex')),
    pi: () =>
      scanPiSessions(root, config.piSessionsPath, perSourceLimit, maxAgeMs, priorityForSource(priorityIds, 'pi')),
    hermes: () =>
      scanHermesSessions(root, config.hermesStatePath, perSourceLimit, maxAgeMs, priorityForSource(priorityIds, 'hermes')),
    opencode: () =>
      scanOpenCodeSessions(root, config.opencodeDbPath, perSourceLimit, maxAgeMs, priorityForSource(priorityIds, 'opencode')),
    mcode: () =>
      scanMcodeSessions(root, perSourceLimit, maxAgeMs, priorityForSource(priorityIds, 'mcode'))
  }
  for (const [source, fn] of Object.entries(enabled) as Array<[AgentSource, () => SessionMetrics[]]>) {
    if (config.enabledSources[source] === false) continue
    try {
      results.push(...fn())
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
  const results = scanRoot(config, homeDir, perSourceLimit, priorityIds, maxAgeMs)
  results.sort((a, b) => {
    if (a.running !== b.running) return a.running ? -1 : 1
    return b.updatedAt - a.updatedAt
  })
  return results
}
