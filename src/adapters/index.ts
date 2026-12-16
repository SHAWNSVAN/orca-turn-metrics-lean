import type { AgentSource, PluginConfig, SessionMetrics } from '../protocol.ts'
import { scanAntigravitySessions } from './antigravity.ts'
import { scanClaudeSessions, scanQoderSessions } from './claude.ts'
import { scanCodexSessions } from './codex.ts'
import {
  defaultHomeDir,
  type AdapterPriorityInput,
  type PriorityLookupInput
} from './common.ts'
import { scanCopilotSessions } from './copilot.ts'
import { scanDshSessions } from './dsh.ts'
import {
  scanDevinSessions,
  scanDroidSessions,
  scanJcodeSessions,
  scanKimiSessions,
  scanMuseSessions
} from './extra-agents.ts'
import { scanGeminiSessions, scanQwenCodeSessions } from './gemini.ts'
import { scanHermesSessions } from './hermes.ts'
import { scanOpenCodeSessions } from './opencode.ts'
import {
  scanOmpSessions,
  scanOpenClawSessions,
  scanPiSessions,
  scanPrimeAgentSessions
} from './pi.ts'
import { scanZcodeSessions } from './zcode.ts'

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

export function collectAllSessions(
  config: PluginConfig,
  homeDir = defaultHomeDir(),
  perSourceLimit = 24,
  priorityIds: PriorityLookupInput = [],
  maxAgeMs = 30 * 86_400_000
): SessionMetrics[] {
  const results: SessionMetrics[] = []
  const enabled: Record<AgentSource, () => SessionMetrics[]> = {
    antigravity: () =>
      scanAntigravitySessions(homeDir, perSourceLimit, priorityForSource(priorityIds, 'antigravity'), maxAgeMs),
    claude: () =>
      scanClaudeSessions(homeDir, perSourceLimit, maxAgeMs, priorityForSource(priorityIds, 'claude')),
    codex: () =>
      scanCodexSessions(homeDir, perSourceLimit, maxAgeMs, priorityForSource(priorityIds, 'codex')),
    opencode: () =>
      scanOpenCodeSessions(
        homeDir,
        config.opencodeDbPath,
        perSourceLimit,
        maxAgeMs,
        priorityForSource(priorityIds, 'opencode')
      ),
    gemini: () =>
      scanGeminiSessions(homeDir, perSourceLimit, maxAgeMs, priorityForSource(priorityIds, 'gemini')),
    pi: () =>
      scanPiSessions(homeDir, config.piSessionsPath, perSourceLimit, maxAgeMs, priorityForSource(priorityIds, 'pi')),
    hermes: () =>
      scanHermesSessions(
        homeDir,
        config.hermesStatePath,
        perSourceLimit,
        maxAgeMs,
        priorityForSource(priorityIds, 'hermes')
      ),
    dsh: () =>
      scanDshSessions(homeDir, config.dshSessionsPath, perSourceLimit, maxAgeMs, priorityForSource(priorityIds, 'dsh')),
    zcode: () =>
      scanZcodeSessions(homeDir, config.zcodeDbPath, perSourceLimit, maxAgeMs, priorityForSource(priorityIds, 'zcode')),
    copilot: () =>
      scanCopilotSessions(homeDir, perSourceLimit, maxAgeMs, priorityForSource(priorityIds, 'copilot')),
    omp: () =>
      scanOmpSessions(homeDir, perSourceLimit, maxAgeMs, priorityForSource(priorityIds, 'omp')),
    'prime-agent': () =>
      scanPrimeAgentSessions(homeDir, perSourceLimit, maxAgeMs, priorityForSource(priorityIds, 'prime-agent')),
    openclaw: () =>
      scanOpenClawSessions(homeDir, perSourceLimit, maxAgeMs, priorityForSource(priorityIds, 'openclaw')),
    qoder: () =>
      scanQoderSessions(homeDir, perSourceLimit, maxAgeMs, priorityForSource(priorityIds, 'qoder')),
    kimi: () =>
      scanKimiSessions(homeDir, perSourceLimit, maxAgeMs, priorityForSource(priorityIds, 'kimi')),
    muse: () =>
      scanMuseSessions(homeDir, perSourceLimit, maxAgeMs, priorityForSource(priorityIds, 'muse')),
    devin: () =>
      scanDevinSessions(homeDir, perSourceLimit, maxAgeMs, priorityForSource(priorityIds, 'devin')),
    jcode: () =>
      scanJcodeSessions(homeDir, perSourceLimit, maxAgeMs, priorityForSource(priorityIds, 'jcode')),
    droid: () =>
      scanDroidSessions(homeDir, perSourceLimit, maxAgeMs, priorityForSource(priorityIds, 'droid')),
    'qwen-code': () =>
      scanQwenCodeSessions(homeDir, perSourceLimit, maxAgeMs, priorityForSource(priorityIds, 'qwen-code'))
  }

  for (const [source, fn] of Object.entries(enabled) as Array<[AgentSource, () => SessionMetrics[]]>) {
    if (config.enabledSources[source] === false) continue
    try {
      results.push(...fn())
    } catch {
      /* keep other adapters working */
    }
  }

  results.sort((a, b) => {
    if (a.running !== b.running) return a.running ? -1 : 1
    return b.updatedAt - a.updatedAt
  })
  return results
}
