// Cross-device session beacons over Orca plugin logs.
//
// A worker on every machine writes compact `TURNMETRICS1 ` lines to its own
// plugin log with `orca.log()`. A paired desktop reads those logs back with
// `orca plugin logs <pluginKey> --environment <host-id> --json`; no extra
// port, token or SSH setup is needed.
import { execFile } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type {
  ContextSnapshot,
  DiagnosticsInfo,
  RemoteHostDiagnostics,
  SessionMetrics,
  TurnMetric
} from './protocol.ts'

export const BEACON_PREFIX = 'TURNMETRICS1 '
export const BEACON_VERSION = 1
/** Orca truncates worker log lines around 8 KiB; stay well under that. */
export const BEACON_MAX_CHARS = 4000
export const BEACON_INTERVAL_MS = 5000
export const REMOTE_POLL_INTERVAL_MS = 5000
export const REMOTE_CLI_TIMEOUT_MS = 10000
export const REMOTE_PLUGIN_KEY = 'shawnsvan.turn-metrics-lean'

const MAX_BEACON_PARTS = 512
const MAX_ERROR_CHARS = 160

export interface BeaconMeta {
  host?: string
  run: string
  seq: number
  at: number
}

export interface CliRunResult {
  stdout: string
  stderr?: string
}

export type CliRunner = (
  args: readonly string[],
  options: { timeoutMs: number }
) => Promise<CliRunResult | string>

export interface RemoteHost {
  id: string
  name: string
  runtimeId?: string
}

export interface RemoteBeaconSnapshot {
  host: string
  run: string
  seq: number
  at: number
  sessions: SessionMetrics[]
}

interface BeaconPart {
  host: string
  run: string
  seq: number
  at: number
  part: number
  parts: number
  sessions: SessionMetrics[]
}

interface HostSnapshot {
  id: string
  name: string
  run: string
  seq: number
  at: number
  sessions: SessionMetrics[]
  lastSuccessAt: number
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function clip(value: unknown, max: number): string {
  const text = typeof value === 'string' ? value : value == null ? '' : String(value)
  return text.length > max ? text.slice(0, max) : text
}

function clipOptional(value: unknown, max: number): string | undefined {
  if (typeof value !== 'string') return undefined
  return value.length > max ? value.slice(0, max) : value
}

function finiteNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

function safeError(error: unknown): string {
  const raw =
    error instanceof Error
      ? error.message
      : typeof error === 'string'
        ? error
        : isRecord(error) && typeof error.message === 'string'
          ? error.message
          : '未知错误'
  return clip(raw.trim() || '未知错误', MAX_ERROR_CHARS)
}

// ---------------------------------------------------------------------------
// Beacon encoding

function cloneContext(raw: unknown): ContextSnapshot {
  const src = isRecord(raw) ? raw : {}
  const input = finiteNumber(src.input) ?? 0
  const cached = finiteNumber(src.cached) ?? 0
  const cacheWrite = finiteNumber(src.cacheWrite) ?? 0
  const output = finiteNumber(src.output) ?? 0
  const reasoning = finiteNumber(src.reasoning) ?? 0
  const totalTokens =
    finiteNumber(src.totalTokens) ?? input + cached + cacheWrite + output + reasoning
  const cachePct = finiteNumber(src.cachePct) ?? 0
  return { input, cached, cacheWrite, output, reasoning, totalTokens, cachePct }
}

function cloneTurn(raw: unknown, textLimit: number): TurnMetric | null {
  if (!isRecord(raw)) return null
  const out: TurnMetric = {
    turnIndex: finiteNumber(raw.turnIndex) ?? 0,
    startedAt: finiteNumber(raw.startedAt) ?? 0,
    endedAt: finiteNumber(raw.endedAt) ?? 0,
    input: finiteNumber(raw.input) ?? 0,
    cached: finiteNumber(raw.cached) ?? 0,
    cacheWrite: finiteNumber(raw.cacheWrite) ?? 0,
    output: finiteNumber(raw.output) ?? 0,
    reasoning: finiteNumber(raw.reasoning) ?? 0,
    ttftMs: finiteNumber(raw.ttftMs) ?? null,
    genMs: finiteNumber(raw.genMs) ?? null,
    durMs: finiteNumber(raw.durMs) ?? null,
    tps: finiteNumber(raw.tps) ?? null,
    live: raw.live === true
  }
  const model = clipOptional(raw.model, textLimit)
  if (model !== undefined) out.model = model
  const endModel = clipOptional(raw.endModel, textLimit)
  if (endModel !== undefined) out.endModel = endModel
  const endContextTokens = finiteNumber(raw.endContextTokens)
  if (endContextTokens !== undefined) out.endContextTokens = endContextTokens
  if (typeof raw.endContextMeasured === 'boolean') out.endContextMeasured = raw.endContextMeasured
  const delta = finiteNumber(raw.contextDeltaTokens)
  if (delta !== undefined) out.contextDeltaTokens = delta
  return out
}

function cloneMagpie(raw: unknown, textLimit: number): Record<string, unknown> | undefined {
  if (!isRecord(raw)) return undefined
  const out: Record<string, unknown> = {
    tries: finiteNumber(raw.tries) ?? 0,
    backendChanged: raw.backendChanged === true,
    at: finiteNumber(raw.at) ?? 0
  }
  for (const key of ['aliasModel', 'provider', 'served', 'affinityWhy', 'note'] as const) {
    const value = clipOptional(raw[key], textLimit)
    if (value !== undefined) out[key] = value
  }
  if (typeof raw.affinityKept === 'boolean') out.affinityKept = raw.affinityKept
  return out
}

function cloneUsageBuckets(raw: unknown): unknown[] | undefined {
  if (!Array.isArray(raw)) return undefined
  return raw.filter(isRecord).map((bucket) => ({
    date: clip(bucket.date, 16),
    ...(typeof bucket.model === 'string' ? { model: clip(bucket.model, 80) } : {}),
    input: finiteNumber(bucket.input) ?? 0,
    cached: finiteNumber(bucket.cached) ?? 0,
    cacheWrite: finiteNumber(bucket.cacheWrite) ?? 0,
    output: finiteNumber(bucket.output) ?? 0,
    reasoning: finiteNumber(bucket.reasoning) ?? 0,
    totalTokens: finiteNumber(bucket.totalTokens) ?? 0,
    turns: finiteNumber(bucket.turns) ?? 0,
    calls: finiteNumber(bucket.calls) ?? 0,
    ...(finiteNumber(bucket.ttftSumMs) !== undefined ? { ttftSumMs: finiteNumber(bucket.ttftSumMs) } : {}),
    ...(finiteNumber(bucket.ttftCount) !== undefined ? { ttftCount: finiteNumber(bucket.ttftCount) } : {}),
    ...(finiteNumber(bucket.timedOut) !== undefined ? { timedOut: finiteNumber(bucket.timedOut) } : {}),
    ...(finiteNumber(bucket.timedGenMs) !== undefined
      ? { timedGenMs: finiteNumber(bucket.timedGenMs) }
      : {})
  }))
}

function cloneUnattributed(raw: unknown): Record<string, unknown> | undefined {
  if (!isRecord(raw)) return undefined
  const out: Record<string, unknown> = {
    input: finiteNumber(raw.input) ?? 0,
    cached: finiteNumber(raw.cached) ?? 0,
    cacheWrite: finiteNumber(raw.cacheWrite) ?? 0,
    output: finiteNumber(raw.output) ?? 0,
    reasoning: finiteNumber(raw.reasoning) ?? 0,
    totalTokens: finiteNumber(raw.totalTokens) ?? 0,
    turns: finiteNumber(raw.turns) ?? 0
  }
  if (Array.isArray(raw.byModel)) {
    out.byModel = raw.byModel.filter(isRecord).map((entry) => ({
      ...(typeof entry.model === 'string' ? { model: clip(entry.model, 80) } : {}),
      input: finiteNumber(entry.input) ?? 0,
      cached: finiteNumber(entry.cached) ?? 0,
      cacheWrite: finiteNumber(entry.cacheWrite) ?? 0,
      output: finiteNumber(entry.output) ?? 0,
      reasoning: finiteNumber(entry.reasoning) ?? 0,
      totalTokens: finiteNumber(entry.totalTokens) ?? 0
    }))
  }
  return out
}

/** Progressive trimming levels for one session that does not fit in a line. */
function compactSession(session: SessionMetrics, level: number): Record<string, unknown> {
  const textLimit = [200, 120, 64, 32, 24, 16, 12, 8][Math.min(level, 7)] ?? 8
  const turnLimit = [30, 10, 3, 1, 0, 0, 0, 0][Math.min(level, 7)] ?? 0
  const includeHeavy = level === 0
  const includeMagpie = level <= 4
  const includeOptional = level <= 2
  const out: Record<string, unknown> = {
    key: clip(session.key, 160),
    source: clip(session.source, 32),
    sessionId: clip(session.sessionId, 160),
    title: clip(session.title || session.sessionId, textLimit),
    updatedAt: finiteNumber(session.updatedAt) ?? 0,
    lastTurnAt: finiteNumber(session.lastTurnAt) ?? finiteNumber(session.updatedAt) ?? 0,
    running: session.running === true,
    turnCount: finiteNumber(session.turnCount) ?? 0,
    totals: cloneContext(session.totals),
    latestTurn: cloneTurn(session.latestTurn, textLimit),
    latestContext: session.latestContext ? cloneContext(session.latestContext) : null,
    avgTps: finiteNumber(session.avgTps) ?? null,
    avgTtftMs: finiteNumber(session.avgTtftMs) ?? null,
    turns: Array.isArray(session.turns)
      ? session.turns
          .slice(0, turnLimit)
          .map((turn) => cloneTurn(turn, textLimit))
          .filter((turn): turn is TurnMetric => turn !== null)
      : []
  }
  // Keep the short project/worktree labels at every trim level so remote
  // cards still have their three-line title after beacon truncation.
  const projectName = clip(session.projectName || '', 80).trim()
  if (projectName) out.projectName = projectName
  const worktreeName = clip(session.worktreeName || '', 120).trim()
  if (worktreeName) out.worktreeName = worktreeName
  if (includeOptional) {
    const cwd = clipOptional(session.cwd, textLimit)
    if (cwd !== undefined) out.cwd = cwd
    const branch = clipOptional(session.branch, textLimit)
    if (branch !== undefined) out.branch = branch
    const model = clipOptional(session.model, textLimit)
    if (model !== undefined) out.model = model
    const originRoot = clipOptional(session.originRoot, Math.max(textLimit, 80))
    if (originRoot !== undefined) out.originRoot = originRoot
  } else {
    // Keep the key fields that identify and group the session, only shortened.
    const cwd = clipOptional(session.cwd, textLimit)
    if (cwd !== undefined) out.cwd = cwd
    const branch = clipOptional(session.branch, textLimit)
    if (branch !== undefined) out.branch = branch
    const model = clipOptional(session.model, textLimit)
    if (model !== undefined) out.model = model
    const originRoot = clipOptional(session.originRoot, Math.max(textLimit, 48))
    if (originRoot !== undefined) out.originRoot = originRoot
  }
  const contextWindowTokens = finiteNumber(session.contextWindowTokens)
  if (contextWindowTokens !== undefined) out.contextWindowTokens = contextWindowTokens
  if (typeof session.hasMeasuredContext === 'boolean') out.hasMeasuredContext = session.hasMeasuredContext
  if (typeof session.inFocusedWorkspace === 'boolean') out.inFocusedWorkspace = session.inFocusedWorkspace
  if (includeHeavy) {
    const usageBuckets = cloneUsageBuckets(session.usageBuckets)
    if (usageBuckets !== undefined) out.usageBuckets = usageBuckets
    const unattributed = cloneUnattributed(session.unattributedUsage)
    if (unattributed !== undefined) out.unattributedUsage = unattributed
    if (Array.isArray(session.sessionIdAliases)) {
      out.sessionIdAliases = session.sessionIdAliases
        .filter((id): id is string => typeof id === 'string')
        .slice(0, 8)
        .map((id) => clip(id, 160))
    }
  }
  if (includeMagpie) {
    const magpie = cloneMagpie(session.magpie, textLimit)
    if (magpie !== undefined) out.magpie = magpie
  }
  return out
}

const MAX_TRIM_LEVEL = 7

function encodeEnvelope(
  base: { v: number; host: string; run: string; seq: number; at: number },
  part: number,
  parts: number,
  sessions: unknown[]
): string {
  return BEACON_PREFIX + JSON.stringify({ ...base, part, parts, sessions })
}

/**
 * Encode sessions as one or more `TURNMETRICS1 ` log lines, each at most
 * `maxChars` characters. Oversized individual sessions are trimmed
 * progressively rather than dropped.
 */
export function encodeBeaconLines(
  sessions: readonly SessionMetrics[],
  meta: BeaconMeta,
  maxChars = BEACON_MAX_CHARS
): string[] {
  const base = {
    v: BEACON_VERSION,
    host: clip(meta.host || 'local', 64),
    run: clip(meta.run, 32),
    seq: Number.isSafeInteger(meta.seq) ? meta.seq : 0,
    at: finiteNumber(meta.at) ?? Date.now()
  }
  // Placeholder with the widest possible part/parts digit count keeps the
  // real lines within the same budget.
  const overhead = encodeEnvelope(base, 999998, 999999, []).length
  const budget = Math.max(64, maxChars - overhead)

  const items: unknown[] = []
  for (const session of sessions) {
    let chosen: Record<string, unknown> | null = null
    let chosenLen = 0
    for (let level = 0; level <= MAX_TRIM_LEVEL; level++) {
      const candidate = compactSession(session, level)
      const length = JSON.stringify(candidate).length
      if (length <= budget) {
        chosen = candidate
        chosenLen = length
        break
      }
    }
    if (chosen) {
      items.push(chosen)
      void chosenLen
    }
  }

  const chunks: unknown[][] = []
  let current: unknown[] = []
  let currentLen = 0
  for (const item of items) {
    const itemLen = JSON.stringify(item).length
    const separator = current.length > 0 ? 1 : 0
    if (current.length > 0 && currentLen + separator + itemLen > budget) {
      chunks.push(current)
      current = []
      currentLen = 0
    }
    if (current.length > 0) currentLen += 1
    current.push(item)
    currentLen += itemLen
  }
  if (current.length > 0 || chunks.length === 0) chunks.push(current)

  const parts = chunks.length
  return chunks.map((chunk, index) => encodeEnvelope(base, index, parts, chunk))
}

// ---------------------------------------------------------------------------
// Host discovery / CLI

/** Resolve every candidate for the Orca CLI launcher, best first. */
export function orcaCliCandidates(
  env: NodeJS.ProcessEnv = process.env,
  platform: string = process.platform,
  options: { execPath?: string; resourcesPath?: string; exists?: (file: string) => boolean } = {}
): string[] {
  const p = platform === 'win32' ? path.win32 : path.posix
  const exists = options.exists ?? ((file: string) => {
    try {
      return fs.existsSync(file)
    } catch {
      return false
    }
  })
  const out: string[] = []
  const add = (file: string | null | undefined): void => {
    const value = typeof file === 'string' ? file.trim().replace(/^"(.*)"$/, '$1') : ''
    if (value && !out.includes(value)) out.push(value)
  }
  const override = env.ORCA_CLI_COMMAND
  let overrideResolved = ''
  if (override && override.trim()) {
    let resolved = override.trim().replace(/^"(.*)"$/, '$1')
    if (platform === 'win32' && /^(.*[\\/])orca\.cmd$/i.test(resolved)) {
      resolved = resolved.replace(/orca\.cmd$/i, 'orca.exe')
    }
    overrideResolved = resolved
    add(resolved)
  }
  const bundledName =
    platform === 'win32' ? 'orca.exe' : platform === 'linux' ? 'orca-ide' : 'orca'
  const bundledNames = platform === 'linux' ? ['orca-ide', 'orca'] : [bundledName]
  const resourcesPath =
    options.resourcesPath ?? (process as unknown as { resourcesPath?: string }).resourcesPath
  if (resourcesPath) {
    for (const name of bundledNames) add(p.join(resourcesPath, 'bin', name))
  }
  const execPath = options.execPath ?? process.execPath
  if (execPath) {
    const execDir = p.dirname(execPath)
    for (const name of bundledNames) {
      add(p.join(execDir, 'resources', 'bin', name))
      add(p.join(execDir, '..', 'Resources', 'bin', name))
    }
  }
  if (platform === 'darwin') {
    add('/Applications/Orca.app/Contents/Resources/bin/orca')
    add('/opt/homebrew/bin/orca')
    add('/usr/local/bin/orca')
  } else if (platform === 'win32') {
    const localApp =
      env.LOCALAPPDATA || p.join(os.homedir(), 'AppData', 'Local')
    add(p.join(localApp, 'Programs', 'orca', 'resources', 'bin', 'orca.exe'))
  } else {
    add('/usr/local/bin/orca-ide')
    add('/usr/bin/orca-ide')
    add('/usr/local/bin/orca')
  }
  const home = env.HOME || env.USERPROFILE || os.homedir()
  if (home && platform !== 'win32') {
    add(p.join(home, '.orca', 'cli', 'bin', 'orca'))
    add(p.join(home, '.local', 'bin', 'orca-ide'))
  }
  // PATH lookup is done here so the returned value is normally runnable
  // without a shell (Windows .cmd shims are avoided).
  const pathEnv = env.PATH ?? env.Path ?? ''
  const delimiter = platform === 'win32' ? ';' : ':'
  const pathNames = platform === 'win32' ? ['orca.exe'] : platform === 'linux' ? ['orca-ide', 'orca'] : ['orca']
  for (const dir of pathEnv.split(delimiter)) {
    if (!dir || !p.isAbsolute(dir)) continue
    for (const name of pathNames) {
      const full = p.join(dir, name)
      if (exists(full)) add(full)
    }
  }
  for (const candidate of [...out]) {
    if (candidate === overrideResolved) continue
    if (candidate.startsWith('/') || /^[A-Za-z]:[\\/]/.test(candidate)) {
      // Keep absolute packaged candidates only when present so execFile does
      // not try stale paths; the bare fallback below still works via PATH.
      if (!exists(candidate)) {
        const index = out.indexOf(candidate)
        if (index >= 0) out.splice(index, 1)
      }
    }
  }
  add(platform === 'win32' ? 'orca.exe' : 'orca')
  return out
}

export function resolveOrcaCliCommand(
  env: NodeJS.ProcessEnv = process.env,
  platform: string = process.platform,
  options: { execPath?: string; resourcesPath?: string; exists?: (file: string) => boolean } = {}
): string {
  const override = env.ORCA_CLI_COMMAND
  if (override && override.trim()) {
    let value = override.trim().replace(/^"(.*)"$/, '$1')
    if (platform === 'win32' && /^(.*[\\/])orca\.cmd$/i.test(value)) {
      value = value.replace(/orca\.cmd$/i, 'orca.exe')
    }
    return value
  }
  return orcaCliCandidates(env, platform, options)[0] || 'orca'
}

export function createExecFileCliRunner(
  commandOrOptions:
    | string
    | {
        env?: NodeJS.ProcessEnv
        platform?: string
        execPath?: string
        resourcesPath?: string
        exists?: (file: string) => boolean
      } = {}
): CliRunner {
  return async (args, options) => {
    const command =
      typeof commandOrOptions === 'string'
        ? commandOrOptions
        : resolveOrcaCliCommand(
            commandOrOptions.env ?? process.env,
            commandOrOptions.platform ?? process.platform,
            {
              execPath: commandOrOptions.execPath,
              resourcesPath: commandOrOptions.resourcesPath,
              exists: commandOrOptions.exists
            }
          )
    return await new Promise<CliRunResult>((resolve, reject) => {
      try {
        execFile(
          command,
          [...args],
          {
            timeout: options.timeoutMs,
            maxBuffer: 8 * 1024 * 1024,
            windowsHide: true,
            encoding: 'utf8'
          },
          (error, stdout, stderr) => {
            if (error) {
              const err = error as NodeJS.ErrnoException & { killed?: boolean }
              if (err.killed || err.code === 'ETIMEDOUT') {
                reject(new Error(`Orca CLI 超时（${options.timeoutMs}ms）`))
                return
              }
              const detail = String(stderr || '').trim() || err.message || String(error)
              reject(new Error(detail))
              return
            }
            resolve({ stdout: String(stdout || ''), stderr: String(stderr || '') })
          }
        )
      } catch (error) {
        reject(error instanceof Error ? error : new Error(String(error)))
      }
    })
  }
}

interface Envelope {
  ok?: unknown
  result?: unknown
  error?: unknown
  message?: unknown
}

function parseJsonResponse(raw: string): unknown {
  const trimmed = raw.trim()
  if (!trimmed) throw new Error('Orca CLI 返回为空')
  try {
    return JSON.parse(trimmed)
  } catch {
    throw new Error('Orca CLI 返回的不是合法 JSON')
  }
}

function unwrapEnvelope(raw: unknown): unknown {
  let value = raw
  if (typeof value === 'string') value = parseJsonResponse(value)
  if (!isRecord(value)) throw new Error('Orca CLI 响应格式无效')
  const envelope = value as Envelope
  if (envelope.ok === false) {
    const error = envelope.error
    if (isRecord(error) && typeof error.message === 'string' && error.message.trim()) {
      throw new Error(error.message.trim())
    }
    if (typeof envelope.message === 'string' && envelope.message.trim()) {
      throw new Error(envelope.message.trim())
    }
    throw new Error('Orca CLI 返回失败')
  }
  if ('result' in envelope) return envelope.result
  return value
}

function hostDisconnected(raw: Record<string, unknown>): boolean {
  if (raw.connected === false || raw.online === false) return true
  if (raw.available === false) return true
  const states = ['status', 'state', 'connectionState', 'connectionStatus']
  for (const key of states) {
    const value = raw[key]
    if (typeof value === 'string') {
      const normalized = value.trim().toLowerCase()
      if (
        normalized === 'offline' ||
        normalized === 'disconnected' ||
        normalized === 'unavailable' ||
        normalized === 'error' ||
        normalized === 'failed' ||
        normalized === 'stopped'
      ) {
        return true
      }
    }
  }
  const connection = raw.connection
  if (isRecord(connection)) {
    if (connection.connected === false || connection.online === false) return true
    if (typeof connection.status === 'string') {
      const normalized = connection.status.trim().toLowerCase()
      if (normalized === 'offline' || normalized === 'disconnected' || normalized === 'failed') {
        return true
      }
    }
  }
  return false
}

/**
 * Parse `orca host list --include-wsl --json` into paired remote servers.
 * Only kind==='environment' hosts other than local are eligible; SSH rows,
 * disconnected rows and duplicate runtimes/names are skipped.
 */
export function parseHostList(raw: unknown): RemoteHost[] {
  const result = unwrapEnvelope(raw)
  const record = isRecord(result) ? result : {}
  const list = Array.isArray(record.hosts) ? record.hosts : Array.isArray(result) ? result : []
  const out: RemoteHost[] = []
  const seenIds = new Set<string>()
  const seenRuntimeIds = new Set<string>()
  const seenNames = new Set<string>()
  for (const entry of list) {
    if (!isRecord(entry)) continue
    if (entry.kind !== 'environment') continue
    const id = typeof entry.id === 'string' ? entry.id.trim() : ''
    if (!id || id === 'local' || id.startsWith('ssh:')) continue
    if (hostDisconnected(entry)) continue
    const runtimeId =
      (typeof entry.runtimeId === 'string' && entry.runtimeId.trim()) ||
      (isRecord(entry.runtime) && typeof entry.runtime.id === 'string' && entry.runtime.id.trim()) ||
      ''
    if (seenIds.has(id)) continue
    if (runtimeId && seenRuntimeIds.has(runtimeId)) continue
    const name = clip(
      entry.name || entry.machineName || entry.label || entry.hostName || id,
      80
    ).trim() || id
    const nameKey = name.toLowerCase()
    if (seenNames.has(nameKey)) continue
    seenIds.add(id)
    if (runtimeId) seenRuntimeIds.add(runtimeId)
    seenNames.add(nameKey)
    out.push({ id, name, ...(runtimeId ? { runtimeId } : {}) })
  }
  return out
}

function sanitizeSession(raw: unknown): SessionMetrics | null {
  if (!isRecord(raw)) return null
  const key = typeof raw.key === 'string' ? raw.key : ''
  const source = typeof raw.source === 'string' ? raw.source : ''
  const sessionId = typeof raw.sessionId === 'string' ? raw.sessionId : ''
  const updatedAt = finiteNumber(raw.updatedAt)
  if (!key || !source || !sessionId || updatedAt === undefined) return null
  const out: SessionMetrics = {
    key,
    source: source as SessionMetrics['source'],
    sessionId,
    title: typeof raw.title === 'string' ? raw.title : sessionId,
    updatedAt,
    lastTurnAt: finiteNumber(raw.lastTurnAt) ?? updatedAt,
    running: raw.running === true,
    turnCount: finiteNumber(raw.turnCount) ?? 0,
    totals: cloneContext(raw.totals),
    latestTurn: cloneTurn(raw.latestTurn, 1024),
    latestContext: isRecord(raw.latestContext) ? cloneContext(raw.latestContext) : null,
    avgTps: finiteNumber(raw.avgTps) ?? null,
    avgTtftMs: finiteNumber(raw.avgTtftMs) ?? null,
    turns: Array.isArray(raw.turns)
      ? raw.turns
          .map((turn) => cloneTurn(turn, 1024))
          .filter((turn): turn is TurnMetric => turn !== null)
      : []
  }
  for (const keyName of ['cwd', 'branch', 'model', 'originRoot', 'projectName', 'worktreeName'] as const) {
    if (typeof raw[keyName] === 'string') out[keyName] = clip(raw[keyName], 1024)
  }
  const usageBuckets = cloneUsageBuckets(raw.usageBuckets)
  if (usageBuckets !== undefined) out.usageBuckets = usageBuckets as SessionMetrics['usageBuckets']
  const unattributed = cloneUnattributed(raw.unattributedUsage)
  if (unattributed !== undefined) {
    out.unattributedUsage = unattributed as unknown as SessionMetrics['unattributedUsage']
  }
  if (Array.isArray(raw.sessionIdAliases)) {
    out.sessionIdAliases = raw.sessionIdAliases
      .filter((id): id is string => typeof id === 'string')
      .slice(0, 16)
  }
  const contextWindowTokens = finiteNumber(raw.contextWindowTokens)
  if (contextWindowTokens !== undefined) out.contextWindowTokens = contextWindowTokens
  if (typeof raw.hasMeasuredContext === 'boolean') out.hasMeasuredContext = raw.hasMeasuredContext
  if (typeof raw.inFocusedWorkspace === 'boolean') {
    out.inFocusedWorkspace = raw.inFocusedWorkspace
  }
  const magpie = cloneMagpie(raw.magpie, 1024)
  if (magpie !== undefined) out.magpie = magpie as unknown as SessionMetrics['magpie']
  return out
}

/** Decode one `TURNMETRICS1 ` log line; malformed/wrong-version lines return null. */
export function decodeBeaconLine(line: unknown): BeaconPart | null {
  if (typeof line !== 'string' || !line.startsWith(BEACON_PREFIX)) return null
  let parsed: unknown
  try {
    parsed = JSON.parse(line.slice(BEACON_PREFIX.length))
  } catch {
    return null
  }
  if (!isRecord(parsed) || parsed.v !== BEACON_VERSION) return null
  const run = typeof parsed.run === 'string' ? parsed.run : ''
  const seq = finiteNumber(parsed.seq)
  const at = finiteNumber(parsed.at)
  const part = finiteNumber(parsed.part)
  const parts = finiteNumber(parsed.parts)
  if (
    !run ||
    run.length > 128 ||
    seq === undefined ||
    !Number.isSafeInteger(seq) ||
    seq < 0 ||
    at === undefined ||
    at <= 0 ||
    part === undefined ||
    parts === undefined ||
    !Number.isSafeInteger(part) ||
    !Number.isSafeInteger(parts) ||
    parts < 1 ||
    parts > MAX_BEACON_PARTS ||
    part < 0 ||
    part >= parts ||
    !Array.isArray(parsed.sessions)
  ) {
    return null
  }
  const sessions: SessionMetrics[] = []
  for (const entry of parsed.sessions) {
    const session = sanitizeSession(entry)
    if (session) sessions.push(session)
  }
  return {
    host: typeof parsed.host === 'string' ? clip(parsed.host, 128) : '',
    run,
    seq,
    at,
    part,
    parts,
    sessions
  }
}

function entryLine(entry: unknown): unknown {
  if (typeof entry === 'string') return entry
  if (isRecord(entry)) return entry.line
  return null
}

/** Reassemble the newest complete multi-part beacon from plugin log lines. */
export function parseBeaconLines(lines: readonly unknown[]): RemoteBeaconSnapshot | null {
  interface Group {
    host: string
    run: string
    seq: number
    at: number
    parts: number
    byPart: Map<number, SessionMetrics[]>
    lastIndex: number
    order: number
  }
  const groups = new Map<string, Group>()
  for (let index = 0; index < lines.length; index++) {
    const part = decodeBeaconLine(entryLine(lines[index]))
    if (!part) continue
    const key = `${part.run}\u0000${part.seq}\u0000${part.at}`
    let group = groups.get(key)
    if (!group) {
      group = {
        host: part.host,
        run: part.run,
        seq: part.seq,
        at: part.at,
        parts: part.parts,
        byPart: new Map(),
        lastIndex: index,
        order: index
      }
      groups.set(key, group)
    }
    if (group.parts !== part.parts) continue
    group.lastIndex = Math.max(group.lastIndex, index)
    group.order = index
    group.byPart.set(part.part, part.sessions)
  }
  const complete: Group[] = []
  for (const group of groups.values()) {
    if (group.byPart.size !== group.parts) continue
    let allPresent = true
    for (let i = 0; i < group.parts; i++) {
      if (!group.byPart.has(i)) {
        allPresent = false
        break
      }
    }
    if (allPresent) complete.push(group)
  }
  if (complete.length === 0) return null
  complete.sort(
    (a, b) =>
      b.lastIndex - a.lastIndex ||
      b.at - a.at ||
      b.seq - a.seq ||
      b.order - a.order
  )
  const latest = complete[0]
  const sessions: SessionMetrics[] = []
  for (let i = 0; i < latest.parts; i++) {
    sessions.push(...(latest.byPart.get(i) ?? []))
  }
  return {
    host: latest.host,
    run: latest.run,
    seq: latest.seq,
    at: latest.at,
    sessions
  }
}

/** Prefix that keeps remote keys distinct from every local/other-host key. */
export function remoteSessionPrefix(hostId: string): string {
  return `remote:${encodeURIComponent(hostId)}:`
}

function tagRemoteSession(host: RemoteHost, session: SessionMetrics): SessionMetrics {
  const tagged: SessionMetrics = {
    ...session,
    key: `${remoteSessionPrefix(host.id)}${session.key}`,
    remoteName: host.name,
    remoteHost: host.id
  }
  delete tagged.inFocusedWorkspace
  return tagged
}

/** Merge remote sessions without replacing/removing any local session. */
export function mergeRemoteSessions(
  localSessions: readonly SessionMetrics[],
  remoteSessions: readonly SessionMetrics[]
): SessionMetrics[] {
  const localKeys = new Set(localSessions.map((session) => session.key))
  const seen = new Set<string>()
  const merged = [...localSessions]
  for (const session of remoteSessions) {
    if (localKeys.has(session.key) || seen.has(session.key)) continue
    seen.add(session.key)
    merged.push(session)
  }
  return merged
}

export interface RemoteBeaconReaderOptions {
  runner?: CliRunner
  timeoutMs?: number
  now?: () => number
  pluginKey?: string
}

export class RemoteBeaconReader {
  private readonly runner: CliRunner
  private readonly timeoutMs: number
  private readonly now: () => number
  private readonly pluginKey: string
  private snapshots = new Map<string, HostSnapshot>()
  private diagnostics: RemoteHostDiagnostics[] = []
  private signature = JSON.stringify({ snapshotSig: [], errorSig: [] })
  private version = 0
  private inFlight: Promise<void> | null = null

  constructor(options: RemoteBeaconReaderOptions = {}) {
    this.runner = options.runner ?? createExecFileCliRunner()
    this.timeoutMs = options.timeoutMs ?? REMOTE_CLI_TIMEOUT_MS
    this.now = options.now ?? Date.now
    this.pluginKey = options.pluginKey ?? REMOTE_PLUGIN_KEY
  }

  getVersion(): number {
    return this.version
  }

  getDiagnostics(): RemoteHostDiagnostics[] {
    return this.diagnostics.map((entry) => ({ ...entry }))
  }

  getSessions(): SessionMetrics[] {
    const out: SessionMetrics[] = []
    for (const snapshot of this.snapshots.values()) {
      const host: RemoteHost = { id: snapshot.id, name: snapshot.name }
      for (const session of snapshot.sessions) {
        out.push(tagRemoteSession(host, session))
      }
    }
    return out
  }

  poll(): Promise<void> {
    if (this.inFlight) return this.inFlight
    const run = this.pollOnce().finally(() => {
      if (this.inFlight === run) this.inFlight = null
    })
    this.inFlight = run
    return run
  }

  private bumpIfChanged(): void {
    const snapshotSig = [...this.snapshots.values()].map((snapshot) => ({
      id: snapshot.id,
      name: snapshot.name,
      run: snapshot.run,
      seq: snapshot.seq,
      at: snapshot.at,
      sessions: snapshot.sessions
    }))
    const errorSig = this.diagnostics.map((entry) => ({
      id: entry.id,
      name: entry.name,
      sessionCount: entry.sessionCount,
      error: entry.error ?? ''
    }))
    const next = JSON.stringify({ snapshotSig, errorSig })
    if (next !== this.signature) {
      this.signature = next
      this.version++
    }
  }

  private async pollOnce(): Promise<void> {
    let hosts: RemoteHost[]
    try {
      const result = await this.runner(['host', 'list', '--include-wsl', '--json'], {
        timeoutMs: this.timeoutMs
      })
      const stdout = typeof result === 'string' ? result : result?.stdout ?? ''
      hosts = parseHostList(stdout)
    } catch (error) {
      this.diagnostics = [
        {
          id: '__hosts__',
          name: '远端主机',
          sessionCount: 0,
          error: safeError(error)
        }
      ]
      this.bumpIfChanged()
      return
    }

    const nextSnapshots = new Map<string, HostSnapshot>()
    const diagnostics: RemoteHostDiagnostics[] = []
    const outcomes = await Promise.all(
      hosts.map(async (host) => {
        try {
          const result = await this.runner(
            ['plugin', 'logs', this.pluginKey, '--environment', host.id, '--json'],
            { timeoutMs: this.timeoutMs }
          )
          const stdout = typeof result === 'string' ? result : result?.stdout ?? ''
          const parsed = parseJsonResponse(stdout)
          const unwrapped = unwrapEnvelope(parsed)
          const resultRecord = isRecord(unwrapped) ? unwrapped : {}
          const lines = Array.isArray(resultRecord.lines) ? resultRecord.lines : []
          const snapshot = parseBeaconLines(lines)
          if (!snapshot) {
            throw new Error('未找到完整 beacon')
          }
          return { host, snapshot, error: null as string | null }
        } catch (error) {
          return { host, snapshot: null as RemoteBeaconSnapshot | null, error: safeError(error) }
        }
      })
    )

    for (const outcome of outcomes) {
      const { host, snapshot, error } = outcome
      if (snapshot && !error) {
        const previous = this.snapshots.get(host.id)
        const successAt = this.now()
        nextSnapshots.set(host.id, {
          id: host.id,
          name: host.name,
          run: snapshot.run,
          seq: snapshot.seq,
          at: snapshot.at,
          sessions: snapshot.sessions,
          lastSuccessAt: successAt
        })
        diagnostics.push({
          id: host.id,
          name: host.name,
          sessionCount: snapshot.sessions.length,
          lastSuccessAt: successAt
        })
        void previous
      } else {
        const previous = this.snapshots.get(host.id)
        if (previous) {
          // Keep the last complete snapshot instead of dropping sessions on a
          // transient CLI/plugin timeout.
          nextSnapshots.set(host.id, previous)
        }
        diagnostics.push({
          id: host.id,
          name: host.name,
          sessionCount: previous?.sessions.length ?? 0,
          ...(previous ? { lastSuccessAt: previous.lastSuccessAt } : {}),
          error: error || '读取失败'
        })
      }
    }

    this.snapshots = nextSnapshots
    this.diagnostics = diagnostics
    this.bumpIfChanged()
  }
}

export function remoteHostsDiagnostics(reader: RemoteBeaconReader): RemoteHostDiagnostics[] {
  return reader.getDiagnostics()
}

export function mergeDiagnosticsRemoteHosts(
  diagnostics: DiagnosticsInfo,
  reader: RemoteBeaconReader
): DiagnosticsInfo {
  const remoteHosts = remoteHostsDiagnostics(reader)
  if (remoteHosts.length === 0) return diagnostics
  return { ...diagnostics, remoteHosts }
}
