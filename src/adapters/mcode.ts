import fs from 'node:fs'
import { createRequire } from 'node:module'
import path from 'node:path'
import type { SessionMetrics } from '../protocol.ts'
import {
  LruCache,
  buildSessionMetrics,
  cloneSessionMetrics,
  defaultHomeDir,
  extractCleanTitleFromParts,
  normalizeModelName,
  parseIsoMs,
  resolveSessionTitle,
  statSafe,
  type AdapterPriorityInput,
  type RawStep
} from './common.ts'

const req = createRequire(import.meta.url)

/**
 * MiniMax Code (mcode) adapter — not in upstream Turn Metrics.
 *
 * Store layout (public reverse-engineering, e.g. atuinsh/atuin#4902,
 * vibe-cafe/vibe-usage):
 *   <data-dir>/v2/sessions/<YYYY>/<MM>/<DD>/<ts>-session_<base64url(id)>/
 *     manifest.json   { schemaVersion, sessionId, createdAtMs, updatedAtMs,
 *                       source, layout, paths } — no workspace/cwd field
 *     messages.jsonl  { message_id, turn_id, message: { role, content,
 *                       model, usage, timestamp } }
 *   <data-dir>/v2/sqlite/runtime-state.sqlite
 *     local_runtime_sessions — session registry; the workspace lives here
 *     (workspace_dir / project_workspace_dir columns and/or
 *      record_json.$.workspaceDir, depending on version)
 * Default data dir is ~/.minimax (MINIMAX_DATA_DIR / MAVIS_DATA_DIR
 * override; pre-rename homes ~/.mavis and ~/.minimax-code also scanned).
 *
 * Usage口径: mcode's runtime is pi-agent based and reports pi-style
 * additive usage — `input` is uncached input only, `cacheRead` is separate
 * (verified sample: input 20540 + output 3 + cacheRead 3200 + cacheWrite 0
 * = totalTokens 23743, atuinsh/atuin#4902). So input feeds RawStep.input
 * directly, exactly like the pi/opencode adapters; do NOT subtract
 * cacheRead (that is the OpenAI/Codex shape, handled in codex.ts).
 *
 * No TTFT/gen timing is recorded, so ttftMs stays null. Known limit:
 * messages.jsonl may hold only the post-compaction tail of a long session,
 * so totals can undercount after compaction (the authoritative ledger is
 * in runtime-state.sqlite; not read here beyond the workspace lookup).
 */

function num(v: unknown): number {
  return typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : 0
}

/** First positive alias wins — aliases must never be summed (double count). */
function firstNum(rec: Record<string, unknown>, keys: string[]): number {
  for (const k of keys) {
    const v = num(rec[k])
    if (v > 0) return v
  }
  return 0
}

function str(v: unknown): string {
  return typeof v === 'string' ? v.trim() : ''
}

function tsOf(rec: Record<string, unknown>): number {
  for (const k of ['timestamp', 'createdAt', 'created_at', 'ts', 'time', 'at']) {
    const v = rec[k]
    if (typeof v === 'number' && v > 0) return v < 1e12 ? v * 1000 : v
    if (typeof v === 'string' && v) {
      const ms = parseIsoMs(v)
      if (ms) return ms
    }
  }
  return 0
}

function textOf(content: unknown): string {
  if (typeof content === 'string') return content.trim()
  if (!Array.isArray(content)) return ''
  return extractCleanTitleFromParts(content) || ''
}

export function mcodeSessionRoots(homeDir = defaultHomeDir()): string[] {
  const roots: string[] = []
  const envDir = process.env.MINIMAX_DATA_DIR || process.env.MAVIS_DATA_DIR
  if (envDir && envDir.trim()) roots.push(path.join(envDir.trim(), 'v2', 'sessions'))
  for (const home of ['.minimax', '.mavis', '.minimax-code']) {
    roots.push(path.join(homeDir, home, 'v2', 'sessions'))
  }
  return [...new Set(roots)]
}

function parseMcodeFile(filePath: string): SessionMetrics | null {
  let raw: string
  try {
    raw = fs.readFileSync(filePath, 'utf8')
  } catch {
    return null
  }
  const dir = path.dirname(filePath)
  const dirName = path.basename(dir)
  const idMatch = dirName.match(/session_([A-Za-z0-9_-]+)$/)
  let sessionId = dirName
  if (idMatch) {
    try {
      sessionId = Buffer.from(idMatch[1], 'base64url').toString('utf8') || dirName
    } catch {
      sessionId = dirName
    }
  }

  let cwd = ''
  try {
    const manifest = JSON.parse(fs.readFileSync(path.join(dir, 'manifest.json'), 'utf8'))
    // Real manifests carry sessionId but no workspace; cwd probing is only a
    // fallback for other versions — the registry DB lookup fills the rest.
    sessionId = str(manifest?.sessionId) || sessionId
    cwd = str(manifest?.workspaceDir) || str(manifest?.cwd) || str(manifest?.workspace)
  } catch {
    /* manifest optional */
  }

  const steps: RawStep[] = []
  const seenMessageIds = new Set<string>()
  let title = ''
  let model = ''
  let turnCount = 0
  let lastTs = 0
  let prevTriggerTs = 0

  for (const line of raw.split('\n')) {
    if (!line.trim()) continue
    let rec: Record<string, unknown>
    try {
      rec = JSON.parse(line)
    } catch {
      continue
    }
    if (!rec || typeof rec !== 'object') continue
    const msg = (rec.message && typeof rec.message === 'object'
      ? (rec.message as Record<string, unknown>)
      : rec)
    const role = str(msg.role) || str(rec.role) || str(rec.type)
    const ts = tsOf(msg) || tsOf(rec)
    if (ts) lastTs = Math.max(lastTs, ts)
    if (role === 'user') {
      turnCount += 1
      if (ts) prevTriggerTs = ts
      if (!title) title = textOf(msg.content)
      continue
    }
    if (role === 'toolResult' || role === 'tool') {
      // Next assistant call's generation starts after the tool result,
      // not after the original user message (else durMs overlaps per step
      // and tok/s collapses on multi-call turns).
      if (ts) prevTriggerTs = ts
      continue
    }
    if (role !== 'assistant') continue
    const messageId = str(rec.message_id) || str(rec.messageId) || str(msg.message_id)
    if (messageId) {
      if (seenMessageIds.has(messageId)) continue
      seenMessageIds.add(messageId)
    }
    const usage = (msg.usage && typeof msg.usage === 'object'
      ? (msg.usage as Record<string, unknown>)
      : null)
    if (!usage) continue
    const input = firstNum(usage, ['input', 'inputTokens', 'promptTokens'])
    const output = firstNum(usage, ['output', 'outputTokens', 'completionTokens'])
    const cached = firstNum(usage, ['cacheRead', 'cache_read', 'cachedTokens'])
    const cacheWrite = firstNum(usage, ['cacheWrite', 'cache_write'])
    const reasoning = firstNum(usage, ['reasoning', 'reasoningTokens'])
    if (!input && !output && !cached) continue
    const msgModel = normalizeModelName(str(msg.model) || str(rec.model)) || ''
    if (msgModel) model = msgModel
    steps.push({
      // All assistant calls in one user turn share the turn index, like
      // pi/codex/hermes/opencode. (v2 used max(turnCount, steps+1), which
      // split every tool-call step into its own fake turn.)
      turnIndex: Math.max(1, turnCount),
      startedAt: prevTriggerTs || ts,
      endedAt: ts,
      model: msgModel || undefined,
      input,
      cached,
      cacheWrite,
      output,
      reasoning,
      ttftMs: null,
      durMs: prevTriggerTs && ts > prevTriggerTs ? ts - prevTriggerTs : null,
      genMs: null
    })
    if (ts) prevTriggerTs = ts
  }

  if (!steps.length) return null
  const st = statSafe(filePath)
  // Recorded timestamps are authoritative; file mtime only as fallback, so a
  // background touch cannot hijack updatedAt/running (same rule as
  // resolveEffectiveUpdatedAt for the other adapters).
  const updatedAt = lastTs > 0 ? lastTs : st ? st.mtimeMs : 0
  return buildSessionMetrics({
    source: 'mcode',
    sessionId,
    title: resolveSessionTitle(title, cwd || undefined, `MiniMax Code ${sessionId.slice(0, 8)}`),
    cwd: cwd || undefined,
    model: model || undefined,
    updatedAt,
    running: updatedAt > 0 && Date.now() - updatedAt < 8000,
    turnCount: Math.max(turnCount, 1),
    steps
  })
}

/**
 * Bounded discovery: <root>/<Y>/<M>/<D>/<session>/messages.jsonl.
 * Never descends into session subdirs (reports/tool-outputs, snapshots),
 * which an unbounded walk re-scanned on every poll.
 */
function discoverMcodeFiles(root: string): string[] {
  const out: string[] = []
  const walk = (dir: string, depth: number): void => {
    let entries: fs.Dirent[]
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const ent of entries) {
      if (ent.isFile()) {
        if (ent.name === 'messages.jsonl' && depth === 4) out.push(path.join(dir, ent.name))
      } else if (ent.isDirectory() && depth < 4) {
        walk(path.join(dir, ent.name), depth + 1)
      }
    }
  }
  if (statSafe(root)?.isDirectory()) walk(root, 0)
  return out
}

// Per-file parse cache keyed by size+mtime, like the other adapters'
// sig caches. Without it every 1–3s poll re-read and re-parsed up to
// 2×limit transcripts synchronously (measured ~300ms/scan at 60×1MB).
const mcodeParseCache = new LruCache<string, { sig: string; session: SessionMetrics | null }>(150)

export function clearMcodeCache(): void {
  mcodeParseCache.clear()
}

function parseMcodeFileCached(filePath: string, size: number, mtimeMs: number): SessionMetrics | null {
  const sig = `${size}:${Math.round(mtimeMs)}`
  const hit = mcodeParseCache.get(filePath)
  if (hit && hit.sig === sig) {
    if (!hit.session) return null
    return cloneSessionMetrics(
      hit.session,
      hit.session.updatedAt > 0 && Date.now() - hit.session.updatedAt < 8000
    )
  }
  const session = parseMcodeFile(filePath)
  mcodeParseCache.set(filePath, { sig, session })
  return session ? cloneSessionMetrics(session) : null
}

/**
 * Workspace lookup from the runtime registry DB next to the sessions root:
 * <data>/v2/sessions/... -> <data>/v2/sqlite/runtime-state.sqlite.
 * Read-only, PK lookup for just the sessions being returned; any schema
 * surprise yields no cwd rather than an error. Without this, mcode
 * sessions have no cwd and can never match the focused workspace.
 */
function lookupMcodeWorkspaces(
  entries: Array<{ filePath: string; session: SessionMetrics }>
): void {
  const byDb = new Map<string, Array<{ filePath: string; session: SessionMetrics }>>()
  for (const e of entries) {
    if (e.session.cwd) continue
    // messages.jsonl -> <session>/<DD>/<MM>/<YYYY>/sessions/v2/<data>
    const v2Dir = path.resolve(path.dirname(e.filePath), '..', '..', '..', '..', '..')
    const dbPath = path.join(v2Dir, 'sqlite', 'runtime-state.sqlite')
    const list = byDb.get(dbPath) || []
    list.push(e)
    byDb.set(dbPath, list)
  }
  for (const [dbPath, list] of byDb) {
    if (!statSafe(dbPath)?.isFile()) continue
    let db: any
    try {
      const { DatabaseSync } = req('node:sqlite') as {
        DatabaseSync: new (p: string, o: object) => any
      }
      db = new DatabaseSync(dbPath, { readOnly: true, timeout: 1000 })
    } catch {
      continue
    }
    try {
      const cols = new Set(
        (db.prepare('PRAGMA table_info(local_runtime_sessions)').all() as Array<{ name: string }>).map(
          (c) => c.name
        )
      )
      if (!cols.has('session_id')) continue
      const wanted = ['session_id', 'workspace_dir', 'project_workspace_dir', 'record_json'].filter(
        (c) => cols.has(c)
      )
      if (wanted.length < 2) continue
      const ids = [...new Set(list.map((e) => e.session.sessionId))]
      const rows = db
        .prepare(
          `SELECT ${wanted.join(', ')} FROM local_runtime_sessions WHERE session_id IN (${ids
            .map(() => '?')
            .join(', ')})`
        )
        .all(...ids) as Array<Record<string, unknown>>
      const cwdById = new Map<string, string>()
      for (const row of rows) {
        let cwd = str(row.project_workspace_dir) || str(row.workspace_dir)
        if (!cwd && typeof row.record_json === 'string') {
          try {
            const rec = JSON.parse(row.record_json)
            cwd = str(rec?.workspaceDir) || str(rec?.workspace_dir) || str(rec?.cwd)
          } catch {
            /* ignore */
          }
        }
        if (cwd) cwdById.set(str(row.session_id), cwd)
      }
      for (const e of list) {
        const cwd = cwdById.get(e.session.sessionId)
        if (cwd) e.session.cwd = cwd
      }
    } catch {
      /* registry is best-effort */
    } finally {
      try {
        db.close()
      } catch {
        /* ignore */
      }
    }
  }
}

export function scanMcodeSessions(
  homeDir = defaultHomeDir(),
  limit = 24,
  maxAgeMs = 30 * 86_400_000,
  _priorityIds: AdapterPriorityInput = []
): SessionMetrics[] {
  const now = Date.now()
  const files: Array<{ path: string; size: number; mtimeMs: number }> = []
  for (const root of mcodeSessionRoots(homeDir)) {
    for (const f of discoverMcodeFiles(root)) {
      const st = statSafe(f)
      if (!st || now - st.mtimeMs > maxAgeMs) continue
      files.push({ path: f, size: st.size, mtimeMs: st.mtimeMs })
    }
  }
  files.sort((a, b) => b.mtimeMs - a.mtimeMs)
  const entries: Array<{ filePath: string; session: SessionMetrics }> = []
  const seen = new Set<string>()
  for (const f of files.slice(0, Math.max(limit * 2, limit))) {
    try {
      const s = parseMcodeFileCached(f.path, f.size, f.mtimeMs)
      if (s && !seen.has(s.key)) {
        seen.add(s.key)
        entries.push({ filePath: f.path, session: s })
        if (entries.length >= limit) break
      }
    } catch {
      /* skip unreadable session */
    }
  }
  lookupMcodeWorkspaces(entries)
  return entries.map((e) => e.session)
}
