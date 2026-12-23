import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

export interface BridgeEndpoint {
  version: 1
  host: string
  port: number
  token: string
  pid: number
  distro: string
  startedAt: number
}

export interface MetaStatusResult {
  name: string
  version: string
  protocolVersion: number
  pid: number
  distro: string
  startedAt: number
  rpc: { host: string; port: number }
  helper: {
    state: 'stopped' | 'starting' | 'running' | 'error'
    pid?: number
    distro?: string
    since?: number
    lastError?: string
  }
}

export interface MetaPingResult {
  pong: true
  distro: string
  home: string
  node: string
  pid: number
  platform: string
}

export interface WorkspaceBranchResult {
  path: string
  branch: string | null
  source: 'head' | 'none'
  note?: string
}

export interface SystemProcess {
  pid: number
  ppid: number
  name: string
  args: string
  cpuPercent: number
  cpuTimeMs: number
  memoryBytes: number
  ageMs: number
}

export interface SystemProcessesResult {
  at: number
  cores: number
  memory: { totalBytes: number; availableBytes: number; usedBytes: number }
  processes: SystemProcess[]
  count: number
}

export interface ProcessTerminateResult {
  pid: number
  terminated: boolean
}

export interface BridgeEndpointInput {
  endpointPath?: string
}

export class BridgeError extends Error {
  code: string
  constructor(code: string, message: string) {
    super(message)
    this.name = 'BridgeError'
    this.code = code
  }
}

export function bridgeEndpointDir(): string {
  if (process.platform === 'win32') {
    const base = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local')
    return path.join(base, 'orca-wsl-bridge')
  }
  const base = process.env.XDG_CACHE_HOME || path.join(os.homedir(), '.cache')
  return path.join(base, 'orca-wsl-bridge')
}

export function bridgeEndpointPath(endpointPath?: string): string {
  return endpointPath || path.join(bridgeEndpointDir(), 'endpoint.json')
}

export function discoverBridgeEndpoint(endpointPath?: string): BridgeEndpoint {
  const file = bridgeEndpointPath(endpointPath)
  try {
    const raw = JSON.parse(fs.readFileSync(file, 'utf8')) as Partial<BridgeEndpoint>
    if (!raw || raw.version !== 1 || typeof raw.port !== 'number' || typeof raw.token !== 'string') {
      throw new Error('invalid endpoint file')
    }
    return {
      version: 1,
      host: typeof raw.host === 'string' ? raw.host : '127.0.0.1',
      port: raw.port,
      token: raw.token,
      pid: typeof raw.pid === 'number' ? raw.pid : 0,
      distro: typeof raw.distro === 'string' ? raw.distro : '',
      startedAt: typeof raw.startedAt === 'number' ? raw.startedAt : 0
    }
  } catch (error) {
    throw new BridgeError(
      'E_BRIDGE_UNAVAILABLE',
      `cannot read wsl-bridge endpoint at ${file}: ${error instanceof Error ? error.message : String(error)}`
    )
  }
}

interface HttpAttempt {
  statusCode: number
  body: string
}

async function postJson(endpoint: BridgeEndpoint, method: string, params: unknown, timeoutMs: number): Promise<HttpAttempt> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    const response = await fetch(`http://${endpoint.host}:${endpoint.port}/rpc`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${endpoint.token}`
      },
      body: JSON.stringify({ method, params }),
      signal: controller.signal
    })
    return { statusCode: response.status, body: await response.text() }
  } catch (error) {
    if (controller.signal.aborted) {
      throw new BridgeError('E_BRIDGE_TIMEOUT', `wsl-bridge request timed out after ${timeoutMs}ms`)
    }
    throw error
  } finally {
    clearTimeout(timer)
  }
}

export interface CallBridgeOptions extends BridgeEndpointInput {
  timeoutMs?: number
}

export async function callBridge<T = unknown>(
  method: string,
  params?: unknown,
  options: CallBridgeOptions = {}
): Promise<T> {
  const timeoutMs = options.timeoutMs ?? 65_000
  let lastError: unknown
  for (let attempt = 0; attempt < 2; attempt++) {
    const endpoint = discoverBridgeEndpoint(options.endpointPath)
    try {
      const response = await postJson(endpoint, method, params ?? {}, timeoutMs)
      if (response.statusCode === 401 || response.statusCode === 409) {
        lastError = new BridgeError('E_BRIDGE_UNAUTHORIZED', 'wsl-bridge rejected the endpoint token')
        continue
      }
      let parsed: any
      try {
        parsed = JSON.parse(response.body)
      } catch {
        lastError = new BridgeError('E_BRIDGE_BAD_RESPONSE', `invalid response from wsl-bridge (HTTP ${response.statusCode})`)
        continue
      }
      if (response.statusCode !== 200 || parsed?.ok !== true) {
        const code = typeof parsed?.error?.code === 'string' ? parsed.error.code : 'E_BRIDGE_ERROR'
        const message = typeof parsed?.error?.message === 'string' ? parsed.error.message : `wsl-bridge HTTP ${response.statusCode}`
        const error = new BridgeError(code, message)
        if (response.statusCode === 401) {
          lastError = error
          continue
        }
        throw error
      }
      return parsed.result as T
    } catch (error) {
      lastError = error
      if (attempt === 0 && !(error instanceof BridgeError && error.code !== 'E_BRIDGE_UNAVAILABLE')) {
        continue
      }
      break
    }
  }
  if (lastError instanceof BridgeError) throw lastError
  throw new BridgeError('E_BRIDGE_UNAVAILABLE', lastError instanceof Error ? lastError.message : String(lastError))
}

export function bridgeStatus(options?: BridgeEndpointInput): Promise<MetaStatusResult> {
  return callBridge<MetaStatusResult>('meta.status', {}, options)
}

export function bridgePing(options?: BridgeEndpointInput): Promise<MetaPingResult> {
  return callBridge<MetaPingResult>('meta.ping', {}, options)
}

export function listAgentSessions<T = unknown>(params: unknown = {}, options?: CallBridgeOptions): Promise<T> {
  return callBridge<T>('agents.sessions.list', params, options)
}

export function getWorkspaceBranch(path: string, options?: CallBridgeOptions): Promise<WorkspaceBranchResult> {
  return callBridge<WorkspaceBranchResult>('workspace.branch', { path }, options)
}

export function listSystemProcesses(params: { limit?: number } = {}, options?: CallBridgeOptions): Promise<SystemProcessesResult> {
  return callBridge<SystemProcessesResult>('system.processes.list', params, options)
}

export function terminateProcess(pid: number, options?: CallBridgeOptions): Promise<ProcessTerminateResult> {
  return callBridge<ProcessTerminateResult>('system.processes.terminate', { pid }, options)
}
