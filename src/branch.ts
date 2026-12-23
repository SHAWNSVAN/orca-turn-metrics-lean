// Current-workspace branch lookup.
// Host-reported branch first; .git/HEAD read as fallback for local paths.
// WSL workspace paths are resolved by the wsl-bridge plugin instead.
import fs from 'node:fs'
import path from 'node:path'

export type BranchSource = 'host' | 'head'

export interface BranchLookup {
  branch: string | null
  source: BranchSource | null
  note?: string
}

export const BRANCH_HEAD_CACHE_TTL_MS = 15_000
const HEAD_READ_MAX_BYTES = 1024
const WALK_UP_MAX_LEVELS = 64
export const STATUS_BAR_BRANCH_MAX_CHARS = 24

export function parseGitHead(content: string): string | null {
  const line = String(content || '').trim().split(/\r?\n/)[0]?.trim() || ''
  const headRef = /^ref:\s*refs\/heads\/(.+)$/.exec(line)
  if (headRef) return headRef[1].trim() || null
  const otherRef = /^ref:\s*(\S+)$/.exec(line)
  if (otherRef && !otherRef[1].startsWith('refs/heads/')) return otherRef[1]
  if (/^[0-9a-f]{40,64}$/i.test(line)) return `detached@${line.slice(0, 7).toLowerCase()}`
  return null
}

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

function resolveGitDirTarget(gitdirValue: string, containingDir: string): string | null {
  const v = String(gitdirValue || '').trim()
  if (!v) return null
  if (isUncPath(v) || isWindowsDrivePath(v)) return v
  if (/^\/\/[^/]+\/[^/]+/.test(v)) return '\\\\' + v.replace(/^\/+/, '').replace(/\//g, '\\')
  if (v.startsWith('/')) return process.platform !== 'win32' ? v : null
  const pathImpl = containingDir.includes('\\') ? path.win32 : path.posix
  return pathImpl.resolve(containingDir, v)
}

export function readBranchFromGitHead(
  startFsPath: string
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
      const gitDir = m ? resolveGitDirTarget(m[1], dir) : null
      if (!gitDir) {
        return { branch: null, note: 'branch 未知：.git 文件的 gitdir 无法解析' }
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

export function resolveFocusedBranch(
  focused: { path?: string | null; branch?: string | null } | null | undefined
): BranchLookup {
  const hostBranch = typeof focused?.branch === 'string' ? focused.branch.trim() : ''
  if (hostBranch) return { branch: hostBranch, source: 'host' }
  if (!focused) return { branch: null, source: null }
  const fsPath = typeof focused.path === 'string' ? focused.path.trim() : ''
  if (!fsPath) return { branch: null, source: null, note: 'branch 未知：缺少工作区路径' }
  if (process.platform === 'win32' && fsPath.startsWith('/')) {
    return { branch: null, source: null, note: 'branch 未知：WSL 路径由 WSL bridge 查询' }
  }
  const { branch, note } = readBranchFromGitHead(fsPath)
  return branch ? { branch, source: 'head' } : { branch: null, source: null, note }
}
