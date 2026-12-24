// v16 regression: session cards show project / worktree / session name as
// three lines, labels come from Orca workspace/project lists with a cwd
// fallback, and remote beacons carry the labels across.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import vm from 'node:vm'
import type { ContextSnapshot, SessionMetrics } from '../src/protocol.ts'
import {
  applySessionLabels,
  buildWorkspaceLabelIndex,
  fallbackSessionLabels,
  resolveSessionLabels
} from '../src/worker.ts'
import { decodeBeaconLine, encodeBeaconLines } from '../src/remote-beacons.ts'

const appJs = readFileSync(new URL('../panel/app.js', import.meta.url), 'utf8')

function ctx(): ContextSnapshot {
  return { input: 100, cached: 50, cacheWrite: 0, output: 20, reasoning: 5, totalTokens: 175, cachePct: 33 }
}

function session(overrides: Partial<SessionMetrics> = {}): SessionMetrics {
  return {
    key: 'pi:1',
    source: 'pi',
    sessionId: '1',
    title: '会话标题',
    cwd: '/home/shawn/orca/workspaces/orca-extensions/svan-pi-extensions',
    updatedAt: 1_700_000_000_000,
    lastTurnAt: 1_700_000_000_500,
    running: false,
    turnCount: 1,
    totals: ctx(),
    latestTurn: null,
    latestContext: null,
    avgTps: null,
    avgTtftMs: null,
    turns: [],
    ...overrides
  }
}

test('workspace/project lists map cwd with longest path prefix', () => {
  const index = buildWorkspaceLabelIndex(
    [
      {
        id: 'ws-root',
        name: 'root-tree',
        projectId: 'p1',
        path: '/home/shawn/orca/workspaces/orca-extensions/'
      },
      {
        id: 'ws-child',
        name: 'svan-pi-extensions',
        projectId: 'p1',
        path: '/home/shawn/orca/workspaces/orca-extensions/svan-pi-extensions'
      },
      {
        id: 'ws-child2',
        name: 'nested',
        project: 'inline-project',
        path: '/home/shawn/orca/workspaces/orca-extensions/svan-pi-extensions/packages/app'
      },
      {
        id: 'ws-win',
        name: 'win-tree',
        project: 'win-project',
        path: 'C:\\Users\\Shawn\\orca\\workspaces\\win-project\\win-tree\\'
      }
    ],
    [{ id: 'p1', name: 'orca-extensions' }]
  )

  assert.deepEqual(
    resolveSessionLabels('/home/shawn/orca/workspaces/orca-extensions/svan-pi-extensions/src', index),
    { projectName: 'orca-extensions', worktreeName: 'svan-pi-extensions' }
  )
  assert.deepEqual(
    resolveSessionLabels('/home/shawn/orca/workspaces/orca-extensions/svan-pi-extensions/packages/app/x', index),
    { projectName: 'inline-project', worktreeName: 'nested' }
  )
  // Windows separators, slash direction, case and trailing slash normalize.
  assert.deepEqual(resolveSessionLabels('c:/users/shawn/orca/workspaces/win-project/win-tree/sub', index), {
    projectName: 'win-project',
    worktreeName: 'win-tree'
  })
})

test('cwd fallback rules cover orca workspaces, projects and generic paths', () => {
  assert.deepEqual(fallbackSessionLabels('/home/shawn/orca/workspaces/orca-extensions/svan-pi-extensions/src'), {
    projectName: 'orca-extensions',
    worktreeName: 'svan-pi-extensions'
  })
  assert.deepEqual(fallbackSessionLabels('/home/shawn/orca/projects/orca-extensions/kb'), {
    projectName: 'orca-extensions',
    worktreeName: 'orca-extensions'
  })
  assert.deepEqual(fallbackSessionLabels('/tmp/random-repo/'), {
    projectName: 'random-repo',
    worktreeName: 'random-repo'
  })
  assert.deepEqual(fallbackSessionLabels(''), {})
})

test('applySessionLabels keeps existing remote labels and never mutates key/title/cwd', () => {
  const original = session({
    key: 'remote:win:pi:1',
    title: '远端标题',
    cwd: '/remote/path/proj',
    projectName: 'remote-project',
    worktreeName: ''
  })
  const labeled = applySessionLabels(original, [])
  assert.equal(labeled.projectName, 'remote-project')
  assert.equal(labeled.worktreeName, 'proj')
  assert.equal(labeled.key, original.key)
  assert.equal(labeled.title, original.title)
  assert.equal(labeled.cwd, original.cwd)
  assert.equal(original.worktreeName, '')
})

test('remote beacon round-trips projectName/worktreeName even when trimmed', () => {
  const labels = { projectName: 'orca-extensions', worktreeName: 'svan-pi-extensions' }
  const lines = encodeBeaconLines([session({ ...labels })], {
    host: 'win',
    run: 'r1',
    seq: 1,
    at: 1_700_000_000_000
  })
  const decoded = decodeBeaconLine(lines[0])
  assert.ok(decoded)
  assert.equal(decoded.sessions[0].projectName, 'orca-extensions')
  assert.equal(decoded.sessions[0].worktreeName, 'svan-pi-extensions')

  // Force progressive trimming with an oversized title; labels stay present.
  const huge = session({
    ...labels,
    title: '长标题'.repeat(5000),
    cwd: '/very/long/path/'.repeat(2000)
  })
  const trimmedLines = encodeBeaconLines([huge], {
    host: 'win',
    run: 'r2',
    seq: 2,
    at: 1_700_000_000_000
  })
  const trimmed = decodeBeaconLine(trimmedLines[0])
  assert.ok(trimmed)
  assert.equal(trimmed.sessions[0].projectName, 'orca-extensions')
  assert.equal(trimmed.sessions[0].worktreeName, 'svan-pi-extensions')
  assert.ok(trimmed.sessions[0].title.length < huge.title.length)
})

function loadPanel(payload: unknown) {
  const els: Record<string, any> = {}
  for (const id of ['liveBadge', 'groups', 'turns', 'refreshBtn', 'diag']) {
    els[id] = {
      textContent: '',
      innerHTML: '',
      hidden: false,
      setAttribute() {},
      getAttribute() {
        return null
      },
      addEventListener() {}
    }
  }
  const sandbox: any = {
    document: { getElementById: (id: string) => els[id] },
    window: {
      orca: {
        plugin: {
          request: async (name: string) => (name === 'getState' ? payload : null),
          on: () => {}
        }
      }
    },
    console
  }
  sandbox.window.document = sandbox.document
  vm.createContext(sandbox)
  vm.runInContext(appJs, sandbox)
  return els
}

test('panel renders project/worktree/session as three lines without 会话 card-title', async () => {
  const els = loadPanel({
    stateSeq: 1,
    config: { source: 'pi' },
    focusedWorkspace: { branch: 'main' },
    focusedAgent: null,
    active: {
      key: 'pi:1',
      source: 'pi',
      sessionId: '1',
      title: '真正的会话名',
      projectName: 'orca-extensions',
      worktreeName: 'svan-pi-extensions',
      remoteName: 'win',
      remoteHost: 'win',
      updatedAt: 1_700_000_000_000,
      lastTurnAt: 1_700_000_000_500,
      totals: ctx(),
      latestTurn: null,
      latestContext: null,
      turns: []
    },
    sessions: []
  })
  await new Promise((resolve) => setImmediate(resolve))
  const html = els.groups.innerHTML
  const p = html.indexOf('class="session-project">orca-extensions<')
  const w = html.indexOf('class="session-worktree">svan-pi-extensions<')
  const n = html.indexOf('class="session-name">真正的会话名<')
  assert.ok(p >= 0 && w > p && n > w, `expected three ordered lines, got: ${html.slice(0, 400)}`)
  assert.match(html, /远端 win@win/)
  assert.match(html, /当前工作区 branch/)
  assert.doesNotMatch(html, /<h2 class="card-title">会话<\/h2>/)
  assert.doesNotMatch(html, /会话列表|data-key=/)
})

test('resolveHostContext keeps workspaceLabels in function scope', () => {
  const worker = readFileSync(new URL('../src/worker.ts', import.meta.url), 'utf8')
  assert.match(worker, /let workspaceLabels: SessionLabelEntry\[\] = \[\]/)
  assert.doesNotMatch(worker, /const workspaceLabels = buildWorkspaceLabelIndex/)
})
