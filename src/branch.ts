// Current-workspace branch lookup (v14).
//
// Sato's need: WSL workspaces don't show their branch intuitively in
// Orca, unlike local PC/Mac workspaces. This is a glanceable branch
// label only — no git client, no git spawn, no new polling.
//
// Source priority:
//   1. Host API branch (workspace.readContext / workspace.list), already
//      collected into focusedWorkspace.branch by the worker.
//   2. Fallback: read .git/HEAD directly. The plugin runs on Windows
//      while the workspace path may be a Linux path (/home/<user>/...),
//      so map it through the extraHomeRoots UNC roots
//      (\\wsl.localhost\<distro>\home\<user> ↔ /home/<user>).
//      UNC / Windows-drive paths are used as-is.
// Bounded small-file reads only; every failure is silent (branch stays
// unknown and the status-bar segment is omitted, with a brief reason
// for the panel diagnostics line).
import fs from 'node:fs'
import path from 'node:path'

export type BranchSource = 'host' | 'head'

export interface BranchLookup {
  branch: string | null
  source: BranchSource | null
  /** Brief Chinese reason for the diagnostics line; only when unknown. */
  note?: string
}

/**
 * HEAD-fallback cache TTL. Aligns with the extra-root scan cadence:
 * touching \\wsl.localhost can wake the distro, so the HEAD read must
 * not ride the 3s poll. The worker also invalidates on
 * workspace.changed, so switching workspaces re-reads immediately;
 * a checkout inside the same workspace shows within one TTL.
 */
export const BRANCH_HEAD_CACHE_TTL_MS = 15_000

const HEAD_READ_MAX_BYTES = 1024
const WALK_UP_MAX_LEVELS = 64
export const STATUS_BAR_BRANCH_MAX_CHARS = 24

/** Parse .git/HEAD content: symref → branch, raw SHA → detached label. */
export function parseGitHead(content: string): string | null {
  const line = String(content || '').trim().split(/\r?\n/)[0]?.trim() || ''
  const headRef = /^ref:\s*refs\/heads\/(.+)$/.exec(line)
  if (headRef) return headRef[1].trim() || null
  const otherRef = /^ref:\s*(\S+)$/.exec(line)
  if (otherRef && !otherRef[1].startsWith('refs/heads/')) return otherRef[1]
  if (/^[0-9a-f]{40,64}$/i.test(line)) return `detached@${line.slice(0, 7).toLowerCase()}`
  return null
}

/** Truncate for the status bar; the ellipsis counts toward the budget. */
export function truncateBranch(branch: string, maxChars = STATUS_BAR_BRANCH_MAX_CHARS): string {
  const b = String(branch || '').trim()
  if (b.length <= maxChars) return b
  return b.slice(0, Math.max(1, maxChars - 1)) + '…'
}

function isUncPath(p: string): boolean {
  return /^\\\\[^\\]+\\[^\\]+/.test(p)
}

function isWindowsDrivePath(p: string): boolean {
  return /^[a-zA-Z]:[\\/]/.test(p)
}

/**
 * Map a Linux absolute path to a Windows-accessible path via an
 * extraHomeRoots UNC root, or null when no root covers it.
 *
 * WSL UNC roots (\\wsl.localhost\<distro>\... or \\wsl$\<distro>\...)
 * name the whole distro filesystem, so any Linux path maps under
 * \\host\<distro>. Other UNC roots only map the home tail they name:
 * \\server\share\home\<user> ↔ /home/<user> (and ...\root ↔ /root).
 */
export function mapLinuxPathViaRoots(linuxPath: string, extraRoots: string[]): string | null {
  const lp = String(linuxPath || '').trim()
  if (!lp.startsWith('/') || lp.startsWith('//')) return null
  const linuxSegs = lp.split('/').filter(Boolean)
  for (const root of extraRoots) {
    const r = String(root || '').trim().replace(/[\\/]+$/, '')
    if (!isUncPath(r)) continue
    const rootSegs = r.replace(/^\\\\/, '').split(/[\\/]+/).filter(Boolean)
    if (rootSegs.length < 2) continue
    const [host, share, ...restSegs] = rootSegs
    if (/^wsl(\.localhost|\$)$/i.test(host)) {
      return '\\\\' + [host, share, ...linuxSegs].join('\\')
    }
    // Non-WSL UNC: only the home directory the root itself names.
    let linuxHomeSegs: string[] | null = null
    const homeIdx = restSegs.lastIndexOf('home')
    if (homeIdx >= 0 && restSegs[homeIdx + 1]) {
      linuxHomeSegs = ['home', restSegs[homeIdx + 1]]
    } else if (restSegs[restSegs.length - 1] === 'root') {
      linuxHomeSegs = ['root']
    }
    if (!linuxHomeSegs) continue
    if (linuxSegs.length < linuxHomeSegs.length) continue
    if (!linuxHomeSegs.every((seg, i) => seg === linuxSegs[i])) continue
    const tail = linuxSegs.slice(linuxHomeSegs.length)
    return tail.length ? r + '\\' + tail.join('\\') : r
  }
  return null
}

/**
 * Turn a focused-workspace path into a path this process can read.
 * UNC / Windows-drive / backslash paths pass through; forward-slash
 * UNC (//wsl.localhost/...) is normalised; Linux paths map via the
 * extra roots. Relative paths are refused (cwd-dependent, would lie).
 */
export function resolveWorkspaceFsPath(
  workspacePath: string | null | undefined,
  extraRoots: string[],
  platform: string = process.platform
): { fsPath: string | null; note?: string } {
  const p = String(workspacePath || '').trim()
  if (!p) return { fsPath: null, note: 'branch 未知：聚焦工作区无路径' }
  if (isUncPath(p) || isWindowsDrivePath(p)) return { fsPath: p }
  if (/^\/\/[^/]+\/[^/]+/.test(p)) {
    return { fsPath: '\\\\' + p.replace(/^\/+/, '').replace(/\//g, '\\') }
  }
  if (p.includes('\\')) return { fsPath: p }
  if (p.startsWith('/')) {
    // On macOS/Linux the plugin runs beside the repo: a POSIX path is
    // a local path, read it directly. Only on Windows does a Linux
    // workspace path need the extra-root UNC mapping.
    if (platform !== 'win32') return { fsPath: p }
    const mapped = mapLinuxPathViaRoots(p, extraRoots)
    if (mapped) return { fsPath: mapped }
    return {
      fsPath: null,
      note: 'branch 未知：Linux 工作区路径无法经 extraHomeRoots 映射到 UNC（确认已填 WSL home 的 UNC 路径）'
    }
  }
  return { fsPath: null, note: 'branch 未知：工作区路径不是绝对路径' }
}

function readSmallFile(filePath: string): string | null {
  let fd: number | null = null
  try {
    fd = fs.openSync(filePath, 'r')
    const buf = Buffer.alloc(HEAD_READ_MAX_BYTES)
    const n = fs.readSync(fd, buf, 0, HEAD_READ_MAX_BYTES, 0)
    return buf.subarray(0, n).toString('utf8')
  } catch {
    return null
  } finally {
    if (fd != null) {
      try { fs.closeSync(fd) } catch { /* ignore */ }
    }
  }
}

function statKind(p: string): 'dir' | 'file' | null {
  try {
    const st = fs.statSync(p)
    return st.isDirectory() ? 'dir' : st.isFile() ? 'file' : null
  } catch {
    return null
  }
}

/** Resolve a `gitdir:` target from a .git file against its directory. */
export function resolveGitDirTarget(
  gitdirValue: string,
  containingDir: string,
  extraRoots: string[],
  platform: string = process.platform
): string | null {
  const v = String(gitdirValue || '').trim()
  if (!v) return null
  if (isUncPath(v) || isWindowsDrivePath(v)) return v
  if (/^\/\/[^/]+\/[^/]+/.test(v)) return '\\\\' + v.replace(/^\/+/, '').replace(/\//g, '\\')
  if (v.startsWith('/')) {
    return platform !== 'win32' ? v : mapLinuxPathViaRoots(v, extraRoots)
  }
  // Relative gitdir (typical worktree: ../.git/worktrees/<name>).
  const pathImpl = containingDir.includes('\\') ? path.win32 : path.posix
  return pathImpl.resolve(containingDir, v)
}

/**
 * Walk up from a readable workspace directory to the nearest .git and
 * parse its HEAD. A .git file (linked worktree) is followed via its
 * gitdir: line, remapping Linux-absolute targets the same way as the
 * workspace path. Stops at the first .git found, readable or not —
 * a broken .git shadows any parent repo, same as git itself.
 */
export function readBranchFromGitHead(
  startFsPath: string,
  extraRoots: string[]
): { branch: string | null; note?: string } {
  const pathImpl = startFsPath.includes('\\') ? path.win32 : path.posix
  let dir = startFsPath.replace(/[\\/]+$/, '') || startFsPath
  const seen = new Set<string>()
  for (let level = 0; level < WALK_UP_MAX_LEVELS; level++) {
    if (seen.has(dir)) break
    seen.add(dir)
    const gitPath = pathImpl.join(dir, '.git')
    const kind = statKind(gitPath)
    if (kind === 'dir') {
      const head = readSmallFile(pathImpl.join(gitPath, 'HEAD'))
      const branch = head != null ? parseGitHead(head) : null
      return branch
        ? { branch }
        : { branch: null, note: 'branch 未知：.git/HEAD 不可读或无法解析' }
    }
    if (kind === 'file') {
      const content = readSmallFile(gitPath)
      const m = content != null ? /^gitdir:\s*(.+)$/m.exec(content) : null
      const gitDir = m ? resolveGitDirTarget(m[1], dir, extraRoots) : null
      if (!gitDir) {
        return { branch: null, note: 'branch 未知：.git 文件的 gitdir 无法解析/映射' }
      }
      const headImpl = gitDir.includes('\\') ? path.win32 : path.posix
      const head = readSmallFile(headImpl.join(gitDir, 'HEAD'))
      const branch = head != null ? parseGitHead(head) : null
      return branch
        ? { branch }
        : { branch: null, note: 'branch 未知：worktree gitdir 下的 HEAD 不可读或无法解析' }
    }
    const parent = pathImpl.dirname(dir)
    if (!parent || parent === dir) break
    dir = parent
  }
  return { branch: null, note: 'branch 未知：工作区路径向上未找到 .git' }
}

/**
 * Resolve the focused workspace's branch: host-reported branch first,
 * .git/HEAD fallback second. Always the focused workspace's own
 * branch — never borrowed from a selected/fallback session.
 */
export function resolveFocusedBranch(
  focused: { path?: string | null; branch?: string | null } | null | undefined,
  extraRoots: string[],
  platform: string = process.platform
): BranchLookup {
  const hostBranch = typeof focused?.branch === 'string' ? focused.branch.trim() : ''
  if (hostBranch) return { branch: hostBranch, source: 'host' }
  if (!focused) return { branch: null, source: null }
  const { fsPath, note } = resolveWorkspaceFsPath(focused.path, extraRoots, platform)
  if (!fsPath) return { branch: null, source: null, note }
  const { branch, note: headNote } = readBranchFromGitHead(fsPath, extraRoots)
  return branch
    ? { branch, source: 'head' }
    : { branch: null, source: null, note: headNote }
}
