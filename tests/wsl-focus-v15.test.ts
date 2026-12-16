// v15 follow-up: focused WSL workspace sessions must match their POSIX cwd
// even when the Windows host reports the workspace as a WSL UNC path or
// omits its path (composite workspace id still carries /home/...). Otherwise
// selection falls back to the most recent extra-root session from ANY project.
import assert from 'node:assert/strict'
import test from 'node:test'
import { workspacePathFromId } from '../src/orca-domain.ts'
import type { SessionMetrics } from '../src/protocol.ts'
import { pickActiveSession } from '../src/selection.ts'

function fakeSession(o: Partial<SessionMetrics>): SessionMetrics {
  return {
    key: 'pi:current@root', source: 'pi', sessionId: 'current', title: '改名后的当前会话',
    cwd: '/home/shawn/orca/workspaces/orca-turn-metrics-lean/对话名识别修复',
    updatedAt: 1000, running: false, turnCount: 1,
    totals: { input: 1, cached: 9, cacheWrite: 0, output: 1, reasoning: 0, totalTokens: 11, cachePct: 90 },
    latestTurn: null,
    latestContext: { input: 1, cached: 9, cacheWrite: 0, output: 0, reasoning: 0, totalTokens: 1000, cachePct: 90 },
    avgTps: null, avgTtftMs: null, turns: [], originRoot: '\\\\wsl.localhost\\Ubuntu\\home\\shawn',
    ...o
  } as SessionMetrics
}

const current = fakeSession({ updatedAt: 1000 })
const otherProject = fakeSession({
  key: 'pi:other@root',
  sessionId: 'other',
  title: '按 docs/roles/executor.md ...',
  cwd: '/home/shawn/orca/workspaces/CyberHomoProto/orca-dispatch-script-plan-main',
  updatedAt: 9000
})
const baseOpts = {
  pinnedKey: null,
  hasFocusedWorkspace: true,
  workspaceSessionPrefixes: new Set<string>()
}

test('focused Linux path picks own WSL session, not newer other-project fallback', () => {
  const r = pickActiveSession([otherProject, current], {
    ...baseOpts,
    focusedPath: '/home/shawn/orca/workspaces/orca-turn-metrics-lean/对话名识别修复'
  })
  assert.equal(r.session?.key, current.key)
  assert.equal(r.followMode, 'workspace-recent')
})

test('focused WSL UNC path matches POSIX session cwd', () => {
  const r = pickActiveSession([otherProject, current], {
    ...baseOpts,
    focusedPath: '\\\\wsl.localhost\\Ubuntu\\home\\shawn\\orca\\workspaces\\orca-turn-metrics-lean\\对话名识别修复'
  })
  assert.equal(r.session?.key, current.key)
  assert.equal(r.followMode, 'workspace-recent')
})

test('workspacePathFromId extracts embedded Linux/Windows paths only', () => {
  assert.equal(
    workspacePathFromId('8b27bac8-0485-4fc8-8061-6c5d5b023321::/home/shawn/orca/workspaces/orca-turn-metrics-lean/对话名识别修复'),
    '/home/shawn/orca/workspaces/orca-turn-metrics-lean/对话名识别修复'
  )
  assert.equal(
    workspacePathFromId('repo::/home/shawn/proj::workspace:abcdef12-3456-7890-abcd-ef1234567890'),
    '/home/shawn/proj'
  )
  assert.equal(workspacePathFromId('repo::C:\\Users\\shawn\\proj'), 'C:\\Users\\shawn\\proj')
  assert.equal(workspacePathFromId('folder:dd3727f8-c457-4d07-9687-eb8acf64e68b'), undefined)
  assert.equal(workspacePathFromId('wt2:local:abcdef12-3456-7890-abcd-ef1234567890'), undefined)
})
