import assert from 'node:assert/strict'
import fs from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import test, { after } from 'node:test'
import type { MetricsStatePayload, RemoteServerDiagnostics } from '../src/protocol.ts'
import activate, { deactivate } from '../src/worker.ts'

const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'tm-remote-server-'))
const originalHome = process.env.HOME
const originalXdgCache = process.env.XDG_CACHE_HOME
process.env.HOME = tmpHome
process.env.XDG_CACHE_HOME = path.join(tmpHome, '.cache')

after(() => {
  deactivate()
  process.env.HOME = originalHome
  if (originalXdgCache === undefined) delete process.env.XDG_CACHE_HOME
  else process.env.XDG_CACHE_HOME = originalXdgCache
  fs.rmSync(tmpHome, { recursive: true, force: true })
})

interface FakeOrca {
  orca: any
  logs: string[]
  settings: Record<string, unknown>
  getState: () => Promise<MetricsStatePayload>
  updateSettings: (patch: Record<string, unknown>, notify?: boolean) => void
}

function makeOrca(initialSettings: Record<string, unknown> = {}): FakeOrca {
  const settings: Record<string, unknown> = { ...initialSettings }
  const settingsHandlers: Array<() => void> = []
  const rpc = new Map<string, (input?: unknown) => Promise<unknown>>()
  const logs: string[] = []
  const disposable = () => ({ dispose() {} })
  const orca: any = {
    settings: {
      get: async () => ({ ...settings }),
      set: async (key: string, value: unknown) => {
        settings[key] = value
      },
      onDidChange: (fn: () => void) => {
        settingsHandlers.push(fn)
        return disposable()
      }
    },
    storage: {
      get: async () => null,
      set: async () => {},
      onDidChange: () => disposable()
    },
    host: {
      has: () => false,
      call: async () => null
    },
    panels: {
      handle: (name: string, fn: (input?: unknown) => Promise<unknown>) => {
        rpc.set(name, fn)
        return disposable()
      },
      post: () => {}
    },
    commands: { register: () => disposable() },
    events: { on: () => disposable() },
    log: (line: unknown) => {
      logs.push(String(line))
    }
  }
  return {
    orca,
    logs,
    settings,
    getState: async () => (await rpc.get('getState')!({})) as MetricsStatePayload,
    updateSettings: (patch, notify = true) => {
      Object.assign(settings, patch)
      if (notify) for (const fn of settingsHandlers) fn()
    }
  }
}

async function waitFor<T>(
  check: () => Promise<T | undefined | false> | T | undefined | false,
  timeoutMs = 5000
): Promise<T> {
  const start = Date.now()
  let lastError: unknown
  while (Date.now() - start < timeoutMs) {
    try {
      const value = await check()
      if (value) return value as T
    } catch (error) {
      lastError = error
    }
    await new Promise((resolve) => setTimeout(resolve, 25))
  }
  throw new Error(
    `timed out waiting for condition${lastError instanceof Error ? `: ${lastError.message}` : ''}`
  )
}

async function freePort(): Promise<number> {
  const server = net.createServer()
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => resolve())
  })
  const port = (server.address() as net.AddressInfo).port
  await new Promise<void>((resolve) => server.close(() => resolve()))
  return port
}

async function canBind(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const server = net.createServer()
    server.once('error', () => resolve(false))
    server.listen(port, '127.0.0.1', () => {
      server.close(() => resolve(true))
    })
  })
}

async function portAccepts(port: number): Promise<boolean> {
  try {
    const res = await fetch(`http://127.0.0.1:${port}/v1/snapshot`, {
      signal: AbortSignal.timeout(400)
    })
    await res.arrayBuffer()
    return true
  } catch {
    return false
  }
}

async function portIsFree(port: number): Promise<boolean> {
  if (await portAccepts(port)) return false
  return canBind(port)
}

function requestSnapshot(
  baseUrl: string,
  token?: string,
  init: { method?: string; query?: string } = {}
): Promise<Response> {
  const headers: Record<string, string> = {}
  if (token) headers.Authorization = `Bearer ${token}`
  return fetch(`${baseUrl}/v1/snapshot${init.query ?? ''}`, {
    method: init.method ?? 'GET',
    headers
  })
}

test('manifest declares remote server + collector settings with safe defaults', () => {
  const manifest = JSON.parse(
    fs.readFileSync(new URL('../orca-plugin.json', import.meta.url), 'utf8')
  )
  const settings = new Map<string, any>(
    manifest.contributes.settings.map((setting: any) => [setting.key, setting])
  )
  assert.equal(settings.get('remoteServerEnabled')?.type, 'boolean')
  assert.equal(settings.get('remoteServerEnabled')?.default, false)
  assert.equal(settings.get('remoteServerName')?.type, 'string')
  assert.equal(settings.get('remoteServerName')?.default, '')
  assert.equal(settings.get('remoteServerBind')?.type, 'string')
  assert.equal(settings.get('remoteServerBind')?.default, '127.0.0.1')
  assert.equal(settings.get('remoteServerPort')?.type, 'number')
  assert.equal(settings.get('remoteServerPort')?.default, 4318)
  assert.equal(settings.get('remoteServerToken')?.type, 'string')
  assert.equal(settings.get('remoteServerToken')?.default, '')
  assert.equal(settings.get('remoteCollectors')?.type, 'string')
  assert.equal(settings.get('remoteCollectors')?.default, '')
})

test('default disabled: no listener and existing state still renders', async (t) => {
  const port = await freePort()
  const fake = makeOrca({ remoteServerPort: port })
  activate(fake.orca)
  t.after(async () => {
    deactivate()
    await waitFor(async () => (await portIsFree(port)) || undefined)
  })

  const state = await fake.getState()
  assert.equal(state.config.remoteServerEnabled, false)
  assert.equal(state.config.remoteServerName, '')
  assert.equal(state.config.remoteServerBind, '127.0.0.1')
  assert.equal(state.config.remoteServerPort, port)
  assert.equal(state.config.remoteServerToken, '')
  assert.deepEqual(state.diagnostics?.remoteServer, { enabled: false, running: false })
  assert.ok(Array.isArray(state.sessions))
  assert.equal(state.statusBarText, '—')
  assert.equal(await portIsFree(port), true)
})

test('enabled server serves snapshot, restarts on settings change, and releases port on disable', async (t) => {
  const port = await freePort()
  const tokenOne = ['remote', 'token', 'one'].join('-')
  const tokenTwo = ['remote', 'token', 'two'].join('-')
  const fake = makeOrca({
    remoteServerEnabled: true,
    remoteServerName: 'metrics-pc',
    remoteServerBind: '127.0.0.1',
    remoteServerPort: port,
    remoteServerToken: tokenOne
  })
  const originalConsole = {
    log: console.log,
    info: console.info,
    warn: console.warn,
    error: console.error
  }
  const captured: string[] = []
  const capture = (...args: unknown[]) => {
    captured.push(args.map(String).join(' '))
  }
  console.log = capture
  console.info = capture
  console.warn = capture
  console.error = capture
  t.after(async () => {
    deactivate()
    await waitFor(async () => (await portIsFree(port)) || undefined)
    Object.assign(console, originalConsole)
  })

  activate(fake.orca)
  const running = await waitFor(async () => {
    const state = await fake.getState()
    const remote = state.diagnostics?.remoteServer
    return remote?.running && remote.url ? remote : undefined
  })
  assert.equal(running.host, '127.0.0.1')
  assert.equal(running.port, port)
  const baseUrl = running.url!

  assert.equal((await requestSnapshot(baseUrl)).status, 401)
  assert.equal((await requestSnapshot(baseUrl, 'wrong-token')).status, 401)
  assert.equal((await requestSnapshot(baseUrl, undefined, { query: `?token=${tokenOne}` })).status, 401)

  const ok = await requestSnapshot(baseUrl, tokenOne)
  assert.equal(ok.status, 200)
  const payload = (await ok.json()) as any
  assert.equal(payload.version, 1)
  assert.equal(payload.name, 'metrics-pc')
  assert.ok(Array.isArray(payload.sessions))

  const post = await requestSnapshot(baseUrl, tokenOne, { method: 'POST' })
  assert.equal(post.status, 405)

  fake.updateSettings({ remoteServerToken: tokenTwo, remoteServerName: 'metrics-pc-2' })
  const restarted = await waitFor(async () => {
    const res = await requestSnapshot(baseUrl, tokenTwo)
    if (res.status !== 200) {
      await res.arrayBuffer()
      return undefined
    }
    const body = (await res.json()) as any
    return body.name === 'metrics-pc-2' ? body : undefined
  })
  assert.equal(restarted.name, 'metrics-pc-2')
  assert.equal((await requestSnapshot(baseUrl, tokenOne)).status, 401)

  fake.updateSettings({ remoteServerEnabled: false })
  await waitFor(async () => {
    const state = await fake.getState()
    const remote: RemoteServerDiagnostics | undefined = state.diagnostics?.remoteServer
    if (!remote || remote.enabled || remote.running || remote.error) return undefined
    return (await portIsFree(port)) || undefined
  })

  const logged = [...fake.logs, ...captured].join('\n')
  assert.ok(!logged.includes(tokenOne))
  assert.ok(!logged.includes(tokenTwo))
})

test('empty token refuses to listen and surfaces error in diagnostics', async (t) => {
  const port = await freePort()
  const fake = makeOrca({
    remoteServerEnabled: true,
    remoteServerToken: '   ',
    remoteServerPort: port
  })
  activate(fake.orca)
  t.after(async () => {
    deactivate()
    await waitFor(async () => (await portIsFree(port)) || undefined)
  })

  const remote = await waitFor(async () => {
    const state = await fake.getState()
    const status = state.diagnostics?.remoteServer
    return status?.enabled && !status.running && status.error ? status : undefined
  })
  assert.match(remote.error!, /token/i)
  assert.equal(await portIsFree(port), true)
  assert.ok(Array.isArray((await fake.getState()).sessions))
})

test('bind conflict is reported in diagnostics without crashing worker', async (t) => {
  const blocker = net.createServer()
  await new Promise<void>((resolve, reject) => {
    blocker.once('error', reject)
    blocker.listen(0, '127.0.0.1', () => resolve())
  })
  const port = (blocker.address() as net.AddressInfo).port
  t.after(async () => {
    deactivate()
    await new Promise<void>((resolve) => blocker.close(() => resolve()))
  })

  const fake = makeOrca({
    remoteServerEnabled: true,
    remoteServerToken: 'conflict-token',
    remoteServerPort: port
  })
  activate(fake.orca)
  const remote = await waitFor(async () => {
    const state = await fake.getState()
    const status = state.diagnostics?.remoteServer
    return status?.enabled && !status.running && status.error ? status : undefined
  })
  assert.match(remote.error!, /EADDRINUSE|address already in use/i)
  const alive = await fake.getState()
  assert.ok(Array.isArray(alive.sessions))
  assert.equal(alive.diagnostics?.remoteServer?.running, false)
})

test('empty bind falls back to loopback instead of listening on all interfaces', async (t) => {
  const port = await freePort()
  const fake = makeOrca({
    remoteServerEnabled: true,
    remoteServerToken: 'bind-token',
    remoteServerBind: '',
    remoteServerPort: port
  })
  activate(fake.orca)
  t.after(async () => {
    deactivate()
    await waitFor(async () => (await portIsFree(port)) || undefined)
  })

  const running = await waitFor(async () => {
    const state = await fake.getState()
    const status = state.diagnostics?.remoteServer
    return status?.running && status.port ? status : undefined
  })
  assert.equal(running.host, '127.0.0.1')
  assert.equal(running.url, `http://127.0.0.1:${port}`)
})

test('port 0 picks a random port and repeated deactivate/activate cycles close listeners', async () => {
  const token = 'random-port-token'
  let lastPort: number | undefined
  try {
    for (let cycle = 0; cycle < 2; cycle++) {
      const fake = makeOrca({
        remoteServerEnabled: true,
        remoteServerToken: token,
        remoteServerPort: 0
      })
      activate(fake.orca)
      const running = await waitFor(async () => {
        const state = await fake.getState()
        const status = state.diagnostics?.remoteServer
        return status?.running && status.port ? status : undefined
      })
      assert.ok(running.port! > 0)
      assert.equal(
        (await requestSnapshot(`http://127.0.0.1:${running.port}`, token)).status,
        200
      )
      lastPort = running.port
      deactivate()
      await waitFor(async () => (await portIsFree(lastPort!)) || undefined)
    }
  } finally {
    deactivate()
    if (lastPort) await waitFor(async () => (await portIsFree(lastPort!)) || undefined)
  }
})
