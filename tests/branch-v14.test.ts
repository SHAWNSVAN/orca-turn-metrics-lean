// v14: current-workspace branch display. Status bar gets a
// `⎇ <branch> │` prefix, panel session area shows the full name.
// Host-reported branch first; .git/HEAD read (via extraHomeRoots UNC
// mapping) as fallback. No git spawn, no new polling. Branch is
// always the focused workspace's own, never a fallback session's.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import vm from 'node:vm'
import { readFileSync } from 'node:fs'
import {
  mapLinuxPathViaRoots,
  parseGitHead,
  readBranchFromGitHead,
  resolveFocusedBranch,
  resolveGitDirTarget,
  resolveWorkspaceFsPath,
  truncateBranch
} from '../src/branch.ts'
import { formatStatusBarText, type SessionMetrics } from '../src/protocol.ts'

const WSL_ROOT = '\\\\wsl.localhost\\Ubuntu\\home\\shawn'

function tmpRepo(headContent: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tm-branch-'))
  fs.mkdirSync(path.join(dir, '.git'))
  fs.writeFileSync(path.join(dir, '.git', 'HEAD'), headContent)
  return dir
}

function session(over: Partial<SessionMetrics> = {}): SessionMetrics {
  return {
    key: 'k', source: 'pi', sessionId: 's', title: 't', updatedAt: 0, lastTurnAt: 0,
    running: false, turnCount: 1,
    totals: { input: 1000, cached: 9000, cacheWrite: 0, output: 500, reasoning: 0, totalTokens: 10500, cachePct: 90 },
    latestTurn: null, latestContext: null, avgTps: null, avgTtftMs: null, turns: [],
    ...over
  } as SessionMetrics
}

test('parseGitHead: symref branch, detached SHA, garbage', () => {
  assert.equal(parseGitHead('ref: refs/heads/main\n'), 'main')
  assert.equal(parseGitHead('ref: refs/heads/orca-dispatch-governance\n'), 'orca-dispatch-governance')
  assert.equal(parseGitHead('ref: refs/heads/feat/x-y_z\n'), 'feat/x-y_z')
  assert.equal(
    parseGitHead('74319b9abcdef0123456789abcdef0123456789a\n'),
    'detached@74319b9'
  )
  assert.equal(parseGitHead(''), null)
  assert.equal(parseGitHead('not a head\n'), null)
  assert.equal(parseGitHead('ref: refs/heads/\n'), null)
})

test('truncateBranch: 24-char budget including ellipsis', () => {
  assert.equal(truncateBranch('main'), 'main')
  assert.equal(truncateBranch('x'.repeat(24)), 'x'.repeat(24))
  assert.equal(truncateBranch('orca-dispatch-governance'), 'orca-dispatch-governance') // exactly 24
  const t = truncateBranch('orca-dispatch-governance-v2')
  assert.equal(t, 'orca-dispatch-governanc…')
  assert.equal(t.length, 24)
  assert.equal(truncateBranch('  main  '), 'main')
})

test('mapLinuxPathViaRoots: WSL UNC root maps home and whole distro', () => {
  assert.equal(
    mapLinuxPathViaRoots('/home/shawn/repo', [WSL_ROOT]),
    '\\\\wsl.localhost\\Ubuntu\\home\\shawn\\repo'
  )
  assert.equal(mapLinuxPathViaRoots('/home/shawn', [WSL_ROOT]), WSL_ROOT)
  // Outside home still maps: the UNC root names the whole distro fs.
  assert.equal(
    mapLinuxPathViaRoots('/srv/repo', [WSL_ROOT]),
    '\\\\wsl.localhost\\Ubuntu\\srv\\repo'
  )
  assert.equal(
    mapLinuxPathViaRoots('/home/shawn/repo', ['\\\\wsl$\\Ubuntu\\home\\shawn\\']),
    '\\\\wsl$\\Ubuntu\\home\\shawn\\repo'
  )
  assert.equal(mapLinuxPathViaRoots('/home/shawn/repo', []), null)
  assert.equal(mapLinuxPathViaRoots('relative/path', [WSL_ROOT]), null)
})

test('mapLinuxPathViaRoots: non-WSL UNC root only maps its home tail', () => {
  const root = '\\\\fileserver\\share\\home\\shawn'
  assert.equal(mapLinuxPathViaRoots('/home/shawn/repo', [root]), root + '\\repo')
  assert.equal(mapLinuxPathViaRoots('/home/other/repo', [root]), null)
  assert.equal(mapLinuxPathViaRoots('/srv/repo', [root]), null)
  assert.equal(
    mapLinuxPathViaRoots('/root/repo', ['\\\\fileserver\\share\\root']),
    '\\\\fileserver\\share\\root\\repo'
  )
})

test('resolveWorkspaceFsPath: UNC/drive passthrough, Linux mapping, refusals', () => {
  assert.equal(resolveWorkspaceFsPath(WSL_ROOT + '\\repo', []).fsPath, WSL_ROOT + '\\repo')
  assert.equal(resolveWorkspaceFsPath('C:\\Users\\shawn\\repo', []).fsPath, 'C:\\Users\\shawn\\repo')
  assert.equal(
    resolveWorkspaceFsPath('//wsl.localhost/Ubuntu/home/shawn/repo', []).fsPath,
    '\\\\wsl.localhost\\Ubuntu\\home\\shawn\\repo'
  )
  assert.equal(
    resolveWorkspaceFsPath('/home/shawn/repo', [WSL_ROOT], 'win32').fsPath,
    '\\\\wsl.localhost\\Ubuntu\\home\\shawn\\repo'
  )
  // macOS/Linux: POSIX workspace path is local, read directly.
  assert.equal(resolveWorkspaceFsPath('/Users/shawn/repo', [], 'darwin').fsPath, '/Users/shawn/repo')
  const unmapped = resolveWorkspaceFsPath('/home/shawn/repo', [], 'win32')
  assert.equal(unmapped.fsPath, null)
  assert.match(unmapped.note || '', /extraHomeRoots/)
  assert.equal(resolveWorkspaceFsPath('', []).fsPath, null)
  assert.equal(resolveWorkspaceFsPath(undefined, []).fsPath, null)
  assert.equal(resolveWorkspaceFsPath('relative/repo', [WSL_ROOT], 'win32').fsPath, null)
})

test('readBranchFromGitHead: repo root, walk-up from subdir, detached', () => {
  const repo = tmpRepo('ref: refs/heads/unit-branch\n')
  assert.equal(readBranchFromGitHead(repo, []).branch, 'unit-branch')
  const sub = path.join(repo, 'a', 'b', 'c')
  fs.mkdirSync(sub, { recursive: true })
  assert.equal(readBranchFromGitHead(sub, []).branch, 'unit-branch')

  const detached = tmpRepo('94ca8e9abcdef0123456789abcdef0123456789a\n')
  assert.equal(readBranchFromGitHead(detached, []).branch, 'detached@94ca8e9')

  const bare = fs.mkdtempSync(path.join(os.tmpdir(), 'tm-nogit-'))
  const miss = readBranchFromGitHead(bare, [])
  // tmpdir ancestors have no .git in the test environment; if they ever
  // do, this asserts the note shape instead of a false branch.
  if (miss.branch === null) assert.match(miss.note || '', /未找到 \.git/)
})

test('readBranchFromGitHead: .git file with relative gitdir (worktree)', () => {
  const main = tmpRepo('ref: refs/heads/main\n')
  const wtGitDir = path.join(main, '.git', 'worktrees', 'task-x')
  fs.mkdirSync(wtGitDir, { recursive: true })
  fs.writeFileSync(path.join(wtGitDir, 'HEAD'), 'ref: refs/heads/task-x\n')
  const wt = fs.mkdtempSync(path.join(os.tmpdir(), 'tm-wt-'))
  const rel = path.relative(wt, wtGitDir)
  fs.writeFileSync(path.join(wt, '.git'), `gitdir: ${rel}\n`)
  assert.equal(readBranchFromGitHead(wt, []).branch, 'task-x')
})

test('resolveGitDirTarget: Linux-absolute gitdir remaps via extra roots', () => {
  assert.equal(
    resolveGitDirTarget(
      '/home/shawn/repo/.git/worktrees/task-x',
      '\\\\wsl.localhost\\Ubuntu\\home\\shawn\\repo-wt',
      [WSL_ROOT],
      'win32'
    ),
    '\\\\wsl.localhost\\Ubuntu\\home\\shawn\\repo\\.git\\worktrees\\task-x'
  )
  assert.equal(
    resolveGitDirTarget('/home/shawn/repo/.git/worktrees/task-x', '/home/shawn/repo-wt', [], 'win32'),
    null
  )
  // macOS/Linux: Linux-absolute gitdir is a local path as-is.
  assert.equal(
    resolveGitDirTarget('/home/shawn/repo/.git/worktrees/task-x', '/home/shawn/repo-wt', [], 'linux'),
    '/home/shawn/repo/.git/worktrees/task-x'
  )
  assert.equal(
    resolveGitDirTarget('C:\\repo\\.git\\worktrees\\task-x', 'C:\\repo-wt', []),
    'C:\\repo\\.git\\worktrees\\task-x'
  )
  assert.equal(resolveGitDirTarget('', '/x', []), null)
})

test('resolveFocusedBranch: host wins, HEAD fallback, unknown note', () => {
  // Host branch wins even when the path is unreadable.
  assert.deepEqual(
    resolveFocusedBranch({ path: '/nonexistent', branch: ' host-branch ' }, []),
    { branch: 'host-branch', source: 'host' }
  )
  const repo = tmpRepo('ref: refs/heads/from-head\n')
  assert.deepEqual(
    resolveFocusedBranch({ path: repo, branch: '' }, []),
    { branch: 'from-head', source: 'head' }
  )
  const unknown = resolveFocusedBranch({ path: '/home/shawn/repo', branch: null }, [], 'win32')
  assert.equal(unknown.branch, null)
  assert.match(unknown.note || '', /branch 未知/)
  // No focused workspace: silent, no diagnostics noise.
  assert.deepEqual(resolveFocusedBranch(null, []), { branch: null, source: null })
})

test('status bar: branch prefix, truncation, omission, anti-串台', () => {
  const s = session({
    latestContext: { input: 19316, cached: 156284, cacheWrite: 0, output: 0, reasoning: 0, totalTokens: 175600, cachePct: 89 },
    latestTurn: { tps: 100.2 } as SessionMetrics['latestTurn']
  })
  assert.equal(
    formatStatusBarText(s, 'workspace-recent', 'main'),
    '⎇ main │ 175.6k • 89% 缓存 │ 100 tok/s'
  )
  // Long branch truncates; the three metric fields stay intact.
  assert.equal(
    formatStatusBarText(s, 'workspace-recent', 'orca-dispatch-governance-v2'),
    '⎇ orca-dispatch-governanc… │ 175.6k • 89% 缓存 │ 100 tok/s'
  )
  // Unknown branch: segment omitted entirely, no placeholder.
  assert.equal(formatStatusBarText(s, 'workspace-recent', null), '175.6k • 89% 缓存 │ 100 tok/s')
  assert.equal(formatStatusBarText(s, 'workspace-recent', '  '), '175.6k • 89% 缓存 │ 100 tok/s')
  assert.equal(formatStatusBarText(s), '175.6k • 89% 缓存 │ 100 tok/s')
  // Branch stays glanceable with no session (e.g. CodeBuddy focused).
  assert.equal(formatStatusBarText(null, null, 'main'), '⎇ main │ —')
  assert.equal(formatStatusBarText(null), '—')
  // Fallback metrics are 非当前; the branch is the focused workspace's
  // and the prefix must not attach to it.
  assert.equal(
    formatStatusBarText(s, 'extra-root-fallback', 'unit-branch'),
    '⎇ unit-branch │ 非当前·175.6k • 89% 缓存 │ 100 tok/s'
  )
})

test('panel: full branch labeled 当前工作区, diag branchNote, no-session branch', async () => {
  const appJs = readFileSync(new URL('../panel/app.js', import.meta.url), 'utf8')
  const mkEls = () => {
    const els: Record<string, any> = {}
    for (const id of ['liveBadge', 'groups', 'turns', 'refreshBtn', 'diag']) {
      els[id] = {
        textContent: '', innerHTML: '', hidden: false,
        classList: { toggle() {} },
        setAttribute() {}, getAttribute: () => null, addEventListener() {}
      }
    }
    return els
  }
  const runPanel = async (payload: any) => {
    const els = mkEls()
    const sandbox: any = {
      document: { getElementById: (id: string) => els[id] },
      window: { orca: { plugin: { request: async () => payload, on: () => {} } } },
      console
    }
    sandbox.window.document = sandbox.document
    vm.createContext(sandbox)
    vm.runInContext(appJs, sandbox)
    await new Promise((r) => setImmediate(r))
    return els
  }
  const baseActive = {
    title: 'pi 会话', source: 'pi', model: 'group/executor', running: false,
    turnCount: 3, avgTps: 50, updatedAt: Date.now(), lastTurnAt: Date.now(),
    latestTurn: { tps: 50, ttftMs: null, endedAt: Date.now() },
    latestContext: { totalTokens: 1000 },
    totals: { totalTokens: 2000, input: 100, cached: 900, cacheWrite: 0, output: 10, reasoning: 0, cachePct: 90 },
    turns: []
  }
  // Fallback session shown, branch still labeled as focused workspace's,
  // full (untruncated) name.
  const els1 = await runPanel({
    stateSeq: 1, config: {}, focusedAgent: null, followMode: 'extra-root-fallback',
    focusedWorkspace: { name: 'ws', branch: 'orca-dispatch-governance' },
    active: baseActive,
    diagnostics: { extraHomeRoots: [WSL_ROOT], roots: [], localSessionCount: 0 }
  })
  assert.match(els1.groups.innerHTML, /当前工作区 branch/)
  assert.ok(els1.groups.innerHTML.includes('⎇ orca-dispatch-governance'), els1.groups.innerHTML)
  assert.match(els1.groups.innerHTML, /非当前工作区/)

  // Unknown branch: no branch row, reason lands on the diagnostics line.
  const els2 = await runPanel({
    stateSeq: 1, config: {}, focusedAgent: null, followMode: 'workspace-recent',
    focusedWorkspace: { name: 'ws' },
    active: baseActive,
    diagnostics: {
      extraHomeRoots: [], roots: [], localSessionCount: 1,
      branchNote: 'branch 未知：Linux 工作区路径无法经 extraHomeRoots 映射到 UNC'
    }
  })
  assert.doesNotMatch(els2.groups.innerHTML, /当前工作区 branch/)
  assert.match(els2.diag.textContent, /branch 未知/)

  // No session: branch still shown.
  const els3 = await runPanel({
    stateSeq: 1, config: {}, focusedAgent: null, followMode: 'none',
    focusedWorkspace: { name: 'ws', branch: 'main' },
    active: null
  })
  assert.ok(els3.groups.innerHTML.includes('⎇ main'), els3.groups.innerHTML)
})

test('manifest/package version bumped to 0.15.0 in sync', () => {
  const manifest = JSON.parse(readFileSync(new URL('../orca-plugin.json', import.meta.url), 'utf8'))
  const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
  assert.equal(manifest.version, '0.15.0')
  assert.equal(pkg.version, '0.15.0')
})
