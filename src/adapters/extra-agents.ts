import fs from 'node:fs'
import path from 'node:path'
import { toLocalDateKey, type SessionMetrics } from '../protocol.ts'
import {
  DirectoryDiscoveryCache,
  InternalFileIdIndex,
  LruCache,
  buildSessionMetrics,
  cloneSessionMetrics,
  defaultHomeDir,
  extractCleanSessionTitle,
  extractCleanTitleFromParts,
  normalizeModelName,
  parseAdapterPriorityQuery,
  parseIsoMs,
  resolveEffectiveUpdatedAt,
  resolveSessionTitle,
  rootsCacheKey,
  selectPriorityFiles,
  statSafe,
  type AdapterPriorityInput,
  type RawStep
} from './common.ts'

function parseTimestampAny(v: unknown): number {
  if (typeof v === 'number' && Number.isFinite(v)) {
    if (v >= 1e14) return Math.floor(v / 1000) // microseconds
    return parseIsoMs(v)
  }
  return parseIsoMs(v)
}

/* ============================================================================
 * 1. Kimi Code (`kimi`)
 *    ~/.kimi-code/sessions/<hash>/<session_id>/state.json
 *    + agents/<main>/wire.jsonl + session_index.jsonl
 * ========================================================================== */

const kimiCache = new LruCache<string, { sig: string; session: SessionMetrics | null }>(150)
const kimiDiscovery = new DirectoryDiscoveryCache(16, 10_000)
const kimiInternalIdIndex = new InternalFileIdIndex(2048)

function readKimiSessionIndex(indexPath: string): Map<string, string> {
  const map = new Map<string, string>()
  if (!fs.existsSync(indexPath)) return map
  try {
    const raw = fs.readFileSync(indexPath, 'utf8')
    for (const line of raw.split(/\r?\n/)) {
      const t = line.trim()
      if (!t) continue
      try {
        const obj = JSON.parse(t) as Record<string, unknown>
        const sid = typeof obj.sessionId === 'string' ? obj.sessionId : typeof obj.id === 'string' ? obj.id : ''
        const wd = typeof obj.workDir === 'string' ? obj.workDir : typeof obj.cwd === 'string' ? obj.cwd : ''
        if (sid && wd) map.set(sid, wd)
      } catch {
        continue
      }
    }
  } catch {
    /* ignore */
  }
  return map
}

export function parseKimiStateFile(statePath: string, mtimeMs: number): SessionMetrics | null {
  const st = statSafe(statePath)
  if (!st || !st.isFile()) return null

  let stateDoc: Record<string, unknown>
  try {
    const parsed: unknown = JSON.parse(fs.readFileSync(statePath, 'utf8'))
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null
    stateDoc = parsed as Record<string, unknown>
  } catch {
    return null
  }

  let mainAgent = 'main'
  const agents = stateDoc.agents as Record<string, unknown> | undefined
  if (agents && typeof agents === 'object') {
    for (const [k, v] of Object.entries(agents)) {
      if (v && typeof v === 'object') {
        const rec = v as Record<string, unknown>
        if (rec.type === 'main' && rec.parentAgentId == null) {
          mainAgent = k
          break
        }
      }
    }
  }
  const wirePath = path.join(path.dirname(statePath), 'agents', mainAgent, 'wire.jsonl')
  const wireSt = statSafe(wirePath)
  const sig = `${st.size}:${Math.round(st.mtimeMs)}:${wireSt?.size || 0}:${Math.round(wireSt?.mtimeMs || 0)}`
  const hit = kimiCache.get(statePath)
  if (hit && hit.sig === sig) {
    return cloneSessionMetrics(
      hit.session,
      hit.session ? Date.now() - hit.session.updatedAt < 8000 : undefined
    )
  }

  const sessionId = path.basename(path.dirname(statePath))
  const sessionsRoot = path.dirname(path.dirname(path.dirname(statePath)))
  const indexMap = readKimiSessionIndex(path.join(sessionsRoot, 'session_index.jsonl'))
  const cwd =
    (typeof stateDoc.workDir === 'string' && stateDoc.workDir.trim()) ||
    (typeof stateDoc.cwd === 'string' && stateDoc.cwd.trim()) ||
    indexMap.get(sessionId) ||
    undefined

  const titleRaw =
    (typeof stateDoc.title === 'string' && stateDoc.title.trim()) ||
    (typeof stateDoc.lastPrompt === 'string' && stateDoc.lastPrompt.trim()) ||
    ''
  let title = extractCleanSessionTitle(titleRaw) || ''
  let model = normalizeModelName(typeof stateDoc.model === 'string' ? stateDoc.model : '')
  let turnCount = 0
  let sawTurnPrompt = false
  const seenPromptIds = new Set<string>()
  let lastEventTs = Math.max(
    parseTimestampAny(stateDoc.updatedAt),
    parseTimestampAny(stateDoc.createdAt)
  )
  let prevTs = parseTimestampAny(stateDoc.createdAt)
  const steps: RawStep[] = []

  const isInjectedSystemReminderContent = (content: unknown): boolean => {
    if (typeof content === 'string') {
      const s = content.trim()
      return !s || /^<system-reminder\b/i.test(s)
    }
    if (!Array.isArray(content)) return false
    const texts: string[] = []
    for (const part of content) {
      if (typeof part === 'string' && part.trim()) texts.push(part.trim())
      else if (part && typeof part === 'object') {
        const rec = part as Record<string, unknown>
        if (typeof rec.text === 'string' && rec.text.trim()) texts.push(rec.text.trim())
      }
    }
    if (!texts.length) return false
    return texts.every((t) => /^<system-reminder\b/i.test(t))
  }

  if (wireSt && wireSt.isFile() && wireSt.size > 0) {
    try {
      const raw = fs.readFileSync(wirePath, 'utf8')
      for (const line of raw.split(/\r?\n/)) {
        const t = line.trim()
        if (!t) continue
        let row: Record<string, unknown>
        try {
          const parsed: unknown = JSON.parse(t)
          if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) continue
          row = parsed as Record<string, unknown>
        } catch {
          continue
        }
        const ts = parseTimestampAny(row.timestamp ?? row.time) || lastEventTs
        if (ts > lastEventTs) lastEventTs = ts
        if (row.type === 'config.update') {
          const m = normalizeModelName(typeof row.modelAlias === 'string' ? row.modelAlias : '')
          if (m) model = m
          continue
        }
        if (row.type === 'turn.prompt') {
          const origin =
            row.origin && typeof row.origin === 'object'
              ? (row.origin as Record<string, unknown>)
              : undefined
          const originKind = typeof origin?.kind === 'string' ? origin.kind.toLowerCase() : ''
          if (originKind === 'injection' || originKind === 'system') continue
          if (isInjectedSystemReminderContent(row.input)) continue
          sawTurnPrompt = true
          if (typeof row.promptId === 'string' && row.promptId.trim()) {
            seenPromptIds.add(row.promptId.trim())
          }
          turnCount++
          if (!title) {
            const cleaned = extractCleanTitleFromParts(row.input)
            if (cleaned) title = cleaned
          }
          if (ts > 0) prevTs = ts
          continue
        }
        if (row.type === 'context.append_message') {
          const msg = row.message as Record<string, unknown> | undefined
          if (msg?.role === 'user') {
            const origin =
              msg.origin && typeof msg.origin === 'object'
                ? (msg.origin as Record<string, unknown>)
                : undefined
            const originKind = typeof origin?.kind === 'string' ? origin.kind.toLowerCase() : ''
            if (originKind === 'injection' || originKind === 'system') continue
            if (isInjectedSystemReminderContent(msg.content)) continue
            const msgId = typeof msg.id === 'string' ? msg.id.trim() : ''
            if (sawTurnPrompt || (msgId && seenPromptIds.has(msgId))) continue
            turnCount++
            if (!title) {
              const cleaned = extractCleanTitleFromParts(msg.content)
              if (cleaned) title = cleaned
            }
            if (ts > 0) prevTs = ts
          }
          continue
        }
        if (row.type === 'usage.record') {
          if (row.usageScope === 'session') continue
          const m = normalizeModelName(typeof row.model === 'string' ? row.model : '') || model
          if (m) model = m
          const u = (row.usage && typeof row.usage === 'object' ? row.usage : {}) as Record<
            string,
            unknown
          >
          const input = Math.max(0, Number(u.inputOther ?? u.input_tokens ?? u.input ?? 0))
          const cached = Math.max(0, Number(u.inputCacheRead ?? u.cache_read_input_tokens ?? 0))
          const cacheWrite = Math.max(0, Number(u.inputCacheCreation ?? u.cache_creation_input_tokens ?? 0))
          const reasoning = Math.max(0, Number(u.reasoning ?? u.reasoningTokens ?? 0))
          const output = Math.max(Math.max(0, Number(u.output ?? u.output_tokens ?? 0)), reasoning)
          if (input + cached + cacheWrite + output > 0) {
            const durMs = prevTs > 0 && ts > prevTs && ts - prevTs < 600_000 ? ts - prevTs : null
            steps.push({
              turnIndex: Math.max(1, turnCount),
              startedAt: prevTs || ts,
              endedAt: ts,
              model: m,
              input,
              cached,
              cacheWrite,
              output,
              reasoning,
              ttftMs: null,
              durMs
            })
            if (ts > 0) prevTs = ts
          }
        }
      }
    } catch {
      /* ignore */
    }
  }

  const updatedAt = resolveEffectiveUpdatedAt(
    steps,
    Math.max(mtimeMs, st.mtimeMs, wireSt?.mtimeMs || 0),
    lastEventTs
  )
  const session = buildSessionMetrics({
    source: 'kimi',
    sessionId,
    title: resolveSessionTitle(title, cwd, `Kimi ${sessionId.slice(0, 8)}`),
    cwd,
    model,
    updatedAt,
    running: Date.now() - updatedAt < 8000,
    turnCount,
    steps
  })

  kimiCache.set(statePath, { sig, session })
  if (session) kimiInternalIdIndex.set(session.sessionId.toLowerCase(), statePath)
  return cloneSessionMetrics(session)
}

export function scanKimiSessions(
  homeDir = defaultHomeDir(),
  limit = 12,
  maxAgeMs = 30 * 86_400_000,
  priorityIds: AdapterPriorityInput = []
): SessionMetrics[] {
  const kimiHome = (process.env.KIMI_CODE_HOME ?? '').trim() || path.join(homeDir, '.kimi-code')
  const root = path.join(kimiHome, 'sessions')
  if (!fs.existsSync(root)) return []
  const cacheKey = rootsCacheKey('kimi', [root])
  const { allFiles, recent, dirSig } = kimiDiscovery.scan(
    cacheKey,
    [root],
    (p) =>
      path.basename(p) === 'state.json' &&
      path.basename(path.dirname(p)).startsWith('session_'),
    limit,
    maxAgeMs
  )
  const seenFiles = new Set(recent.map((r) => r.file))
  const query = parseAdapterPriorityQuery(priorityIds)
  if (query.allLower.length) {
    const extra = selectPriorityFiles({
      allFiles,
      seenFiles,
      query,
      discoveryCache: kimiDiscovery,
      missScope: cacheKey,
      dirSig,
      internalIdIndex: kimiInternalIdIndex,
      fileIdExtractor: (f) => [path.basename(path.dirname(f)).toLowerCase()]
    })
    recent.push(...extra)
  }
  const out: SessionMetrics[] = []
  for (const item of recent) {
    const s = parseKimiStateFile(item.file, item.mtimeMs)
    if (s) out.push(s)
  }
  return out
}

/* ============================================================================
 * 2. Muse (`muse`)
 *    ~/.local/share/muse/sessions/<id>/session.jsonl
 * ========================================================================== */

const museCache = new LruCache<string, { sig: string; session: SessionMetrics | null }>(150)
const museDiscovery = new DirectoryDiscoveryCache(16, 10_000)
const museInternalIdIndex = new InternalFileIdIndex(2048)

function defaultMuseRoots(homeDir: string): string[] {
  const roots: string[] = []
  const envDir = (process.env.MUSE_SESSIONS_DIR ?? '').trim()
  if (envDir) roots.push(envDir)
  const xdg = (process.env.XDG_DATA_HOME ?? '').trim()
  if (xdg) roots.push(path.join(xdg, 'muse', 'sessions'))
  roots.push(path.join(homeDir, '.local', 'share', 'muse', 'sessions'))
  if (process.platform === 'win32') {
    const appData = process.env.APPDATA || path.join(homeDir, 'AppData', 'Roaming')
    roots.push(path.join(appData, 'muse', 'sessions'))
  } else if (process.platform === 'darwin') {
    roots.push(path.join(homeDir, 'Library', 'Application Support', 'muse', 'sessions'))
  }
  return [...new Set(roots)]
}

export function parseMuseFile(filePath: string, mtimeMs: number): SessionMetrics | null {
  const st = statSafe(filePath)
  if (!st || !st.isFile() || st.size <= 0) return null
  const sig = `${st.size}:${Math.round(st.mtimeMs)}`
  const hit = museCache.get(filePath)
  if (hit && hit.sig === sig) {
    return cloneSessionMetrics(
      hit.session,
      hit.session ? Date.now() - hit.session.updatedAt < 8000 : undefined
    )
  }

  let raw = ''
  try {
    raw = fs.readFileSync(filePath, 'utf8')
  } catch {
    return cloneSessionMetrics(hit?.session ?? null)
  }

  const sessionId = path.basename(path.dirname(filePath)) || path.basename(filePath, '.jsonl')
  let cwd: string | undefined
  let branch: string | undefined
  let model: string | undefined
  let title = ''
  let turnCount = 0
  let lastEventTs = 0
  let prevUserTs = 0
  const steps: RawStep[] = []

  const processRecord = (rec: Record<string, unknown>) => {
    if (Array.isArray(rec.children)) {
      for (const ch of rec.children) {
        if (!ch || typeof ch !== 'object') continue
        const chObj = ch as Record<string, unknown>
        if (typeof chObj.record_json === 'string') {
          try {
            const sub = JSON.parse(chObj.record_json)
            if (sub && typeof sub === 'object' && !Array.isArray(sub)) {
              processRecord(sub as Record<string, unknown>)
            }
          } catch {
            /* ignore */
          }
        } else {
          processRecord(chObj)
        }
      }
      return
    }

    const ts = parseTimestampAny(rec.recorded_at)
    if (ts > lastEventTs) lastEventTs = ts
    const pType = String(rec.payload_type || '')
    const payload =
      rec.payload && typeof rec.payload === 'object'
        ? (rec.payload as Record<string, unknown>)
        : {}
    const innerRecord =
      payload.record && typeof payload.record === 'object'
        ? (payload.record as Record<string, unknown>)
        : payload

    if (pType === 'runtime.session.metadata') {
      const wsRoot = innerRecord.workspace_root
      if (typeof wsRoot === 'string' && wsRoot.trim() && !cwd) cwd = wsRoot.trim()
      return
    }
    if (pType === 'runtime.session.route_facts') {
      const rCwd = innerRecord.cwd
      if (typeof rCwd === 'string' && rCwd.trim() && !cwd) cwd = rCwd.trim()
      return
    }
    if (pType === 'session.workspace_branch.observed') {
      const ref = innerRecord.reference as Record<string, unknown> | undefined
      if (typeof ref?.name === 'string' && ref.name.trim()) branch = ref.name.trim()
      return
    }
    if (pType === 'run.model.configured') {
      const m = normalizeModelName(typeof innerRecord.model_id === 'string' ? innerRecord.model_id : '')
      if (m) model = m
      return
    }
    if (pType === 'runtime.user_intent.accepted') {
      turnCount++
      if (ts > 0) prevUserTs = ts
      if (!title) {
        const cleaned =
          extractCleanTitleFromParts(payload.refill_blocks) ||
          (Array.isArray(payload.model_messages)
            ? payload.model_messages
                .map((mm) => extractCleanTitleFromParts((mm as Record<string, unknown>)?.content))
                .find(Boolean) || ''
            : '')
        if (cleaned) title = cleaned
      }
      return
    }
    if (pType === 'runtime.session') {
      const ev = (payload.event && typeof payload.event === 'object'
        ? payload.event
        : {}) as Record<string, unknown>
      if (ev.kind === 'started') {
        if (turnCount === 0) turnCount = 1
        if (ts > 0) prevUserTs = ts
        if (!title && typeof ev.prompt === 'string') {
          const cleaned = extractCleanSessionTitle(ev.prompt)
          if (cleaned) title = cleaned
        }
      } else if (ev.kind === 'model_completed') {
        const m = normalizeModelName(typeof ev.model === 'string' ? ev.model : '') || model
        if (m) model = m
        const u = (ev.usage && typeof ev.usage === 'object' ? ev.usage : {}) as Record<
          string,
          unknown
        >
        const rawIn = Math.max(0, Number(u.input_tokens ?? u.inputTokens ?? 0))
        const cached = Math.max(0, Number(u.cache_read_input_tokens ?? u.cacheReadTokens ?? 0))
        const cacheWrite = Math.max(0, Number(u.cache_creation_input_tokens ?? u.cacheWriteTokens ?? 0))
        const reasoning = Math.max(0, Number(u.reasoning_tokens ?? u.reasoningTokens ?? 0))
        const output = Math.max(Math.max(0, Number(u.output_tokens ?? u.outputTokens ?? 0)), reasoning)
        const input = rawIn >= cached + cacheWrite ? Math.max(0, rawIn - cached - cacheWrite) : rawIn
        if (input + cached + cacheWrite + output > 0) {
          const durMs = prevUserTs > 0 && ts > prevUserTs && ts - prevUserTs < 600_000 ? ts - prevUserTs : null
          steps.push({
            turnIndex: Math.max(1, turnCount),
            startedAt: prevUserTs || ts,
            endedAt: ts,
            model: m,
            input,
            cached,
            cacheWrite,
            output,
            reasoning,
            ttftMs: null,
            durMs
          })
          if (ts > 0) prevUserTs = ts
        }
      }
    }
  }

  for (const line of raw.split(/\r?\n/)) {
    const t = line.trim()
    if (!t) continue
    try {
      const parsed = JSON.parse(t)
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        processRecord(parsed as Record<string, unknown>)
      }
    } catch {
      continue
    }
  }

  const updatedAt = resolveEffectiveUpdatedAt(steps, Math.max(mtimeMs, st.mtimeMs), lastEventTs)
  const session = buildSessionMetrics({
    source: 'muse',
    sessionId,
    title: resolveSessionTitle(title, cwd, `Muse ${sessionId.slice(0, 8)}`),
    cwd,
    branch,
    model,
    updatedAt,
    running: Date.now() - updatedAt < 8000,
    turnCount,
    steps
  })

  museCache.set(filePath, { sig, session })
  if (session) museInternalIdIndex.set(session.sessionId.toLowerCase(), filePath)
  return cloneSessionMetrics(session)
}

export function scanMuseSessions(
  homeDir = defaultHomeDir(),
  limit = 12,
  maxAgeMs = 30 * 86_400_000,
  priorityIds: AdapterPriorityInput = []
): SessionMetrics[] {
  const roots = defaultMuseRoots(homeDir).filter((r) => fs.existsSync(r))
  if (!roots.length) return []
  const cacheKey = rootsCacheKey('muse', roots)
  const { allFiles, recent, dirSig } = museDiscovery.scan(
    cacheKey,
    roots,
    (p) => path.basename(p) === 'session.jsonl',
    limit,
    maxAgeMs
  )
  const seenFiles = new Set(recent.map((r) => r.file))
  const query = parseAdapterPriorityQuery(priorityIds)
  if (query.allLower.length) {
    const extra = selectPriorityFiles({
      allFiles,
      seenFiles,
      query,
      discoveryCache: museDiscovery,
      missScope: cacheKey,
      dirSig,
      internalIdIndex: museInternalIdIndex,
      fileIdExtractor: (f) => [path.basename(path.dirname(f)).toLowerCase()]
    })
    recent.push(...extra)
  }
  const out: SessionMetrics[] = []
  for (const item of recent) {
    const s = parseMuseFile(item.file, item.mtimeMs)
    if (s) out.push(s)
  }
  return out
}

/* ============================================================================
 * 3. Devin CLI (`devin`)
 *    $DEVIN_HOME/{transcripts,agent_logs}/*.json
 *    or %APPDATA%/devin/cli/... or ~/.local/share/devin/cli/...
 * ========================================================================== */

const devinCache = new LruCache<string, { sig: string; session: SessionMetrics | null }>(150)
const devinDiscovery = new DirectoryDiscoveryCache(16, 10_000)
const devinInternalIdIndex = new InternalFileIdIndex(2048)

function defaultDevinRoots(homeDir: string): string[] {
  const envHome = (process.env.DEVIN_HOME ?? '').trim()
  const base =
    envHome ||
    (process.platform === 'win32'
      ? path.join(process.env.APPDATA || path.join(homeDir, 'AppData', 'Roaming'), 'devin', 'cli')
      : path.join(process.env.XDG_DATA_HOME || path.join(homeDir, '.local', 'share'), 'devin', 'cli'))
  return [path.join(base, 'transcripts'), path.join(base, 'agent_logs')]
}

function firstMetricNum(
  sources: Array<Record<string, unknown> | undefined>,
  keys: string[]
): number {
  for (const src of sources) {
    if (!src) continue
    for (const k of keys) {
      const v = Number(src[k])
      if (Number.isFinite(v) && v > 0) return v
    }
  }
  return 0
}

export function parseDevinFile(filePath: string, mtimeMs: number): SessionMetrics | null {
  const st = statSafe(filePath)
  if (!st || !st.isFile() || st.size <= 0) return null
  const sig = `${st.size}:${Math.round(st.mtimeMs)}`
  const hit = devinCache.get(filePath)
  if (hit && hit.sig === sig) {
    return cloneSessionMetrics(
      hit.session,
      hit.session ? Date.now() - hit.session.updatedAt < 8000 : undefined
    )
  }

  let doc: Record<string, unknown>
  try {
    const parsed: unknown = JSON.parse(fs.readFileSync(filePath, 'utf8'))
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null
    doc = parsed as Record<string, unknown>
  } catch {
    return cloneSessionMetrics(hit?.session ?? null)
  }

  const sessionId =
    (typeof doc.session_id === 'string' && doc.session_id.trim()) ||
    (typeof doc.sessionId === 'string' && doc.sessionId.trim()) ||
    path.basename(filePath, '.json')
  const cwd = typeof doc.working_directory === 'string' ? doc.working_directory.trim() || undefined : undefined
  const agentObj = (doc.agent && typeof doc.agent === 'object' ? doc.agent : {}) as Record<string, unknown>
  let model = normalizeModelName(
    String(agentObj.model_name || agentObj.model || doc.generation_model || '')
  )
  let title = ''
  let turnCount = 0
  let lastEventTs = 0
  let prevTs = 0
  const steps: RawStep[] = []
  const rawSteps = Array.isArray(doc.steps) ? doc.steps : []

  for (const rawStep of rawSteps) {
    if (!rawStep || typeof rawStep !== 'object') continue
    const s = rawStep as Record<string, unknown>
    const meta = (s.metadata && typeof s.metadata === 'object' ? s.metadata : undefined) as
      | Record<string, unknown>
      | undefined
    const metaMetrics = (meta?.metrics && typeof meta.metrics === 'object'
      ? meta.metrics
      : undefined) as Record<string, unknown> | undefined
    const stepMetrics = (s.metrics && typeof s.metrics === 'object' ? s.metrics : undefined) as
      | Record<string, unknown>
      | undefined
    const extra = (s.extra && typeof s.extra === 'object' ? s.extra : undefined) as
      | Record<string, unknown>
      | undefined

    const ts = parseTimestampAny(s.timestamp ?? meta?.created_at)
    if (ts > lastEventTs) lastEventTs = ts

    const m =
      normalizeModelName(
        String(
          s.model_name ||
            extra?.generation_model ||
            meta?.generation_model ||
            metaMetrics?.generation_model ||
            ''
        )
      ) || model
    if (m) model = m

    const src = String(s.source || '')
    const isUser = src === 'user' || meta?.is_user_input === true
    if (isUser) {
      turnCount++
      if (!title) {
        const cleaned = extractCleanTitleFromParts(s.message ?? s.content ?? s.text)
        if (cleaned) title = cleaned
      }
      if (ts > 0) prevTs = ts
    }

    const metricObjs = [meta, metaMetrics, stepMetrics]
    const rawIn = firstMetricNum(metricObjs, ['input_tokens', 'prompt_tokens'])
    const cached = firstMetricNum(metricObjs, ['cache_read_tokens', 'cache_read_input_tokens'])
    const cacheWrite = firstMetricNum(metricObjs, [
      'cache_creation_tokens',
      'cache_creation_input_tokens'
    ])
    const output = firstMetricNum(metricObjs, ['output_tokens', 'completion_tokens'])
    const reasoning = firstMetricNum(metricObjs, ['reasoning_tokens', 'reasoning_output_tokens'])
    const input = rawIn >= cached + cacheWrite ? Math.max(0, rawIn - cached - cacheWrite) : rawIn
    if (input + cached + cacheWrite + output > 0) {
      const durMs = prevTs > 0 && ts > prevTs && ts - prevTs < 600_000 ? ts - prevTs : null
      steps.push({
        turnIndex: Math.max(1, turnCount),
        startedAt: prevTs || ts,
        endedAt: ts,
        model: m,
        input,
        cached,
        cacheWrite,
        output: Math.max(output, reasoning),
        reasoning,
        ttftMs: null,
        durMs
      })
      if (ts > 0) prevTs = ts
    }
  }

  const updatedAt = resolveEffectiveUpdatedAt(steps, Math.max(mtimeMs, st.mtimeMs), lastEventTs)
  const session = buildSessionMetrics({
    source: 'devin',
    sessionId,
    title: resolveSessionTitle(title, cwd, `Devin ${sessionId.slice(0, 8)}`),
    cwd,
    model,
    updatedAt,
    running: Date.now() - updatedAt < 8000,
    turnCount,
    steps
  })

  devinCache.set(filePath, { sig, session })
  if (session) devinInternalIdIndex.set(session.sessionId.toLowerCase(), filePath)
  return cloneSessionMetrics(session)
}

export function scanDevinSessions(
  homeDir = defaultHomeDir(),
  limit = 12,
  maxAgeMs = 30 * 86_400_000,
  priorityIds: AdapterPriorityInput = []
): SessionMetrics[] {
  const roots = defaultDevinRoots(homeDir).filter((r) => fs.existsSync(r))
  if (!roots.length) return []
  const cacheKey = rootsCacheKey('devin', roots)
  const { allFiles, recent, dirSig } = devinDiscovery.scan(
    cacheKey,
    roots,
    (p) => p.endsWith('.json'),
    limit,
    maxAgeMs
  )
  const seenFiles = new Set(recent.map((r) => r.file))
  const query = parseAdapterPriorityQuery(priorityIds)
  if (query.allLower.length) {
    const extra = selectPriorityFiles({
      allFiles,
      seenFiles,
      query,
      discoveryCache: devinDiscovery,
      missScope: cacheKey,
      dirSig,
      internalIdIndex: devinInternalIdIndex,
      peekHeaderIds: true
    })
    recent.push(...extra)
  }
  const out: SessionMetrics[] = []
  for (const item of recent) {
    const s = parseDevinFile(item.file, item.mtimeMs)
    if (s) out.push(s)
  }
  return out
}

/* ============================================================================
 * 4. Jcode (`jcode`)
 *    $JCODE_HOME/sessions/session_*.json or ~/.jcode/sessions/session_*.json
 * ========================================================================== */

const jcodeCache = new LruCache<string, { sig: string; session: SessionMetrics | null }>(150)
const jcodeDiscovery = new DirectoryDiscoveryCache(16, 10_000)
const jcodeInternalIdIndex = new InternalFileIdIndex(2048)

export function parseJcodeFile(filePath: string, mtimeMs: number): SessionMetrics | null {
  const st = statSafe(filePath)
  if (!st || !st.isFile() || st.size <= 0) return null
  const sig = `${st.size}:${Math.round(st.mtimeMs)}`
  const hit = jcodeCache.get(filePath)
  if (hit && hit.sig === sig) {
    return cloneSessionMetrics(
      hit.session,
      hit.session ? Date.now() - hit.session.updatedAt < 8000 : undefined
    )
  }

  let doc: Record<string, unknown>
  try {
    const parsed: unknown = JSON.parse(fs.readFileSync(filePath, 'utf8'))
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null
    doc = parsed as Record<string, unknown>
  } catch {
    return cloneSessionMetrics(hit?.session ?? null)
  }

  const sessionId =
    (typeof doc.id === 'string' && doc.id.trim()) ||
    (typeof doc.session_id === 'string' && doc.session_id.trim()) ||
    path.basename(filePath, '.json')
  const cwd =
    (typeof doc.working_dir === 'string' && doc.working_dir.trim()) ||
    (typeof doc.working_directory === 'string' && doc.working_directory.trim()) ||
    undefined
  let model = normalizeModelName(typeof doc.model === 'string' ? doc.model : '')
  let title =
    extractCleanSessionTitle(
      (typeof doc.custom_title === 'string' && doc.custom_title) ||
        (typeof doc.title === 'string' && doc.title) ||
        ''
    ) || ''
  let turnCount = 0
  let lastEventTs = Math.max(parseTimestampAny(doc.updated_at), parseTimestampAny(doc.created_at))
  let prevTs = parseTimestampAny(doc.created_at)
  const steps: RawStep[] = []
  const messages = Array.isArray(doc.messages) ? doc.messages : []

  for (const rawMsg of messages) {
    if (!rawMsg || typeof rawMsg !== 'object') continue
    const m = rawMsg as Record<string, unknown>
    const ts = parseTimestampAny(m.timestamp) || lastEventTs
    if (ts > lastEventTs) lastEventTs = ts
    const role = String(m.role || '')
    if (role === 'system' || m.display_role === 'system' || m.display_role === 'background_task') {
      continue
    }
    if (role === 'user') {
      turnCount++
      if (!title) {
        const cleaned = extractCleanTitleFromParts(m.content)
        if (cleaned) title = cleaned
      }
      if (ts > 0) prevTs = ts
      continue
    }
    const tu = m.token_usage as Record<string, unknown> | undefined
    if (!tu || typeof tu !== 'object') continue
    const msgModel = normalizeModelName(typeof m.model === 'string' ? m.model : '') || model
    if (msgModel) model = msgModel
    const rawIn = Math.max(0, Number(tu.input_tokens ?? 0))
    const cached = Math.max(0, Number(tu.cache_read_input_tokens ?? tu.cached_input_tokens ?? 0))
    const cacheWrite = Math.max(0, Number(tu.cache_creation_input_tokens ?? 0))
    const reasoning = Math.max(0, Number(tu.reasoning_tokens ?? 0))
    const output = Math.max(Math.max(0, Number(tu.output_tokens ?? 0)), reasoning)
    const input = rawIn >= cached + cacheWrite ? Math.max(0, rawIn - cached - cacheWrite) : rawIn
    if (input + cached + cacheWrite + output > 0) {
      const durMs = prevTs > 0 && ts > prevTs && ts - prevTs < 600_000 ? ts - prevTs : null
      steps.push({
        turnIndex: Math.max(1, turnCount),
        startedAt: prevTs || ts,
        endedAt: ts,
        model: msgModel,
        input,
        cached,
        cacheWrite,
        output,
        reasoning,
        ttftMs: null,
        durMs
      })
      if (ts > 0) prevTs = ts
    }
  }

  const updatedAt = resolveEffectiveUpdatedAt(steps, Math.max(mtimeMs, st.mtimeMs), lastEventTs)
  const session = buildSessionMetrics({
    source: 'jcode',
    sessionId,
    title: resolveSessionTitle(title, cwd, `Jcode ${sessionId.slice(0, 8)}`),
    cwd,
    model,
    updatedAt,
    running: Date.now() - updatedAt < 8000,
    turnCount,
    steps
  })

  jcodeCache.set(filePath, { sig, session })
  if (session) jcodeInternalIdIndex.set(session.sessionId.toLowerCase(), filePath)
  return cloneSessionMetrics(session)
}

export function scanJcodeSessions(
  homeDir = defaultHomeDir(),
  limit = 12,
  maxAgeMs = 30 * 86_400_000,
  priorityIds: AdapterPriorityInput = []
): SessionMetrics[] {
  const jcodeHome = (process.env.JCODE_HOME ?? '').trim() || path.join(homeDir, '.jcode')
  const root = path.join(jcodeHome, 'sessions')
  if (!fs.existsSync(root)) return []
  const cacheKey = rootsCacheKey('jcode', [root])
  const { allFiles, recent, dirSig } = jcodeDiscovery.scan(
    cacheKey,
    [root],
    (p) => path.basename(p).startsWith('session_') && p.endsWith('.json'),
    limit,
    maxAgeMs
  )
  const seenFiles = new Set(recent.map((r) => r.file))
  const query = parseAdapterPriorityQuery(priorityIds)
  if (query.allLower.length) {
    const extra = selectPriorityFiles({
      allFiles,
      seenFiles,
      query,
      discoveryCache: jcodeDiscovery,
      missScope: cacheKey,
      dirSig,
      internalIdIndex: jcodeInternalIdIndex,
      peekHeaderIds: true
    })
    recent.push(...extra)
  }
  const out: SessionMetrics[] = []
  for (const item of recent) {
    const s = parseJcodeFile(item.file, item.mtimeMs)
    if (s) out.push(s)
  }
  return out
}

// ============================================================================
// 5. Factory Droid (`droid`)
//    ~/.factory/{sessions,projects}/**/*.jsonl + sibling <stem>.settings.json
// ============================================================================

const droidCache = new LruCache<string, { sig: string; session: SessionMetrics | null }>(150)
const droidDiscovery = new DirectoryDiscoveryCache(16, 10_000)
const droidInternalIdIndex = new InternalFileIdIndex(2048)

export function parseDroidFile(filePath: string, mtimeMs: number): SessionMetrics | null {
  const st = statSafe(filePath)
  if (!st || !st.isFile() || st.size <= 0) return null
  const settingsPath = `${filePath.slice(0, -6)}.settings.json`
  const setSt = statSafe(settingsPath)
  const sig = `${st.size}:${Math.round(st.mtimeMs)}:${setSt?.size || 0}:${Math.round(setSt?.mtimeMs || 0)}`
  const hit = droidCache.get(filePath)
  if (hit && hit.sig === sig) {
    return cloneSessionMetrics(
      hit.session,
      hit.session ? Date.now() - hit.session.updatedAt < 8000 : undefined
    )
  }

  let settingsDoc: Record<string, unknown> | null = null
  if (setSt && setSt.isFile()) {
    try {
      const parsed: unknown = JSON.parse(fs.readFileSync(settingsPath, 'utf8'))
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        settingsDoc = parsed as Record<string, unknown>
      }
    } catch {
      settingsDoc = null
    }
  }

  let raw = ''
  try {
    raw = fs.readFileSync(filePath, 'utf8')
  } catch {
    return cloneSessionMetrics(hit?.session ?? null)
  }

  let sessionId = path.basename(filePath, '.jsonl')
  let cwd: string | undefined
  let title = ''
  let turnCount = 0
  let firstTs = 0
  let lastTs = 0

  for (const line of raw.split(/\r?\n/)) {
    const t = line.trim()
    if (!t) continue
    let row: Record<string, unknown>
    try {
      const parsed: unknown = JSON.parse(t)
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) continue
      row = parsed as Record<string, unknown>
    } catch {
      continue
    }
    const ts = parseTimestampAny(row.timestamp)
    if (ts > 0) {
      if (!firstTs || ts < firstTs) firstTs = ts
      if (ts > lastTs) lastTs = ts
    }
    if (row.type === 'session_start' || row.type === 'session') {
      if (typeof row.id === 'string' && row.id.trim()) sessionId = row.id.trim()
      if (typeof row.cwd === 'string' && row.cwd.trim()) cwd = row.cwd.trim()
      if (typeof row.title === 'string' && row.title.trim()) {
        const cleaned = extractCleanSessionTitle(row.title)
        if (cleaned) title = cleaned
      }
      continue
    }
    const sid = typeof row.session_id === 'string' ? row.session_id : typeof row.sessionId === 'string' ? row.sessionId : ''
    if (sid.trim()) sessionId = sid.trim()
    if (row.type === 'message') {
      const msg = row.message as Record<string, unknown> | undefined
      const role = String(row.role || msg?.role || '')
      if (role === 'user') {
        turnCount++
        if (!title) {
          const cleaned = extractCleanTitleFromParts(row.text ?? msg?.content)
          if (cleaned) title = cleaned
        }
      }
    }
  }

  const tu = (settingsDoc?.tokenUsage && typeof settingsDoc.tokenUsage === 'object'
    ? settingsDoc.tokenUsage
    : null) as Record<string, unknown> | null
  if (!tu) {
    droidCache.set(filePath, { sig, session: null })
    return null
  }

  const model = normalizeModelName(typeof settingsDoc?.model === 'string' ? settingsDoc.model : '')
  const input = Math.max(0, Number(tu.inputTokens ?? 0))
  const cached = Math.max(0, Number(tu.cacheReadTokens ?? 0))
  const cacheWrite = Math.max(0, Number(tu.cacheCreationTokens ?? 0))
  const reasoning = Math.max(0, Number(tu.thinkingTokens ?? tu.reasoningTokens ?? 0))
  const output = Math.max(Math.max(0, Number(tu.outputTokens ?? 0)), reasoning)
  if (input + cached + cacheWrite + output <= 0) {
    droidCache.set(filePath, { sig, session: null })
    return null
  }

  const updatedAt = Math.max(lastTs, mtimeMs, st.mtimeMs, setSt?.mtimeMs || 0)
  const startDate = firstTs > 0 ? toLocalDateKey(firstTs) : ''
  const endDate = updatedAt > 0 ? toLocalDateKey(updatedAt) : ''
  const isSingleDay = Boolean(endDate && (!startDate || startDate === endDate))

  const steps: RawStep[] = isSingleDay
    ? [
        {
          turnIndex: 1,
          startedAt: firstTs || updatedAt,
          endedAt: updatedAt,
          model,
          input,
          cached,
          cacheWrite,
          output,
          reasoning,
          ttftMs: null,
          durMs: null,
          representedTurns: Math.max(1, turnCount)
        }
      ]
    : []

  const session = buildSessionMetrics({
    source: 'droid',
    sessionId,
    title: resolveSessionTitle(title, cwd, `Droid ${sessionId.slice(0, 8)}`),
    cwd,
    model,
    updatedAt,
    running: Date.now() - updatedAt < 8000,
    turnCount,
    steps,
    hasMeasuredContext: false,
    ...(isSingleDay
      ? {}
      : {
          extraSessionTotals: {
            input,
            cached,
            cacheWrite,
            output,
            reasoning,
            turns: Math.max(1, turnCount)
          }
        })
  })

  droidCache.set(filePath, { sig, session })
  if (session) droidInternalIdIndex.set(session.sessionId.toLowerCase(), filePath)
  return cloneSessionMetrics(session)
}

export function scanDroidSessions(
  homeDir = defaultHomeDir(),
  limit = 12,
  maxAgeMs = 30 * 86_400_000,
  priorityIds: AdapterPriorityInput = []
): SessionMetrics[] {
  const roots = [
    path.join(homeDir, '.factory', 'sessions'),
    path.join(homeDir, '.factory', 'projects')
  ].filter((r) => fs.existsSync(r))
  if (!roots.length) return []
  const cacheKey = rootsCacheKey('droid', roots)
  const { allFiles, recent, dirSig } = droidDiscovery.scan(
    cacheKey,
    roots,
    (p) => p.endsWith('.jsonl'),
    limit,
    maxAgeMs
  )
  const seenFiles = new Set(recent.map((r) => r.file))
  const query = parseAdapterPriorityQuery(priorityIds)
  if (query.allLower.length) {
    const extra = selectPriorityFiles({
      allFiles,
      seenFiles,
      query,
      discoveryCache: droidDiscovery,
      missScope: cacheKey,
      dirSig,
      internalIdIndex: droidInternalIdIndex,
      peekHeaderIds: true
    })
    recent.push(...extra)
  }
  const out: SessionMetrics[] = []
  for (const item of recent) {
    const s = parseDroidFile(item.file, item.mtimeMs)
    if (s) out.push(s)
  }
  return out
}

export function clearExtraAgentsCache(): void {
  kimiCache.clear()
  kimiDiscovery.clear()
  kimiInternalIdIndex.clear()
  museCache.clear()
  museDiscovery.clear()
  museInternalIdIndex.clear()
  devinCache.clear()
  devinDiscovery.clear()
  devinInternalIdIndex.clear()
  jcodeCache.clear()
  jcodeDiscovery.clear()
  jcodeInternalIdIndex.clear()
  droidCache.clear()
  droidDiscovery.clear()
  droidInternalIdIndex.clear()
}
