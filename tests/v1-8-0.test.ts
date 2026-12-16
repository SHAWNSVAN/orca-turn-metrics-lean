import assert from 'node:assert/strict'
import fs from 'node:fs'
import { createRequire } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import vm from 'node:vm'
import {
  clearAntigravityCache,
  parseAntigravityFile,
  scanAntigravitySessions
} from '../src/adapters/antigravity.ts'
import { clearClaudeCache, parseClaudeFile, scanClaudeSessions } from '../src/adapters/claude.ts'
import { clearCodexCache, parseCodexFile, scanCodexSessions } from '../src/adapters/codex.ts'
import {
  DirectoryDiscoveryCache,
  InternalFileIdIndex,
  annotateTurnContextDeltas,
  buildSessionMetrics,
  extractCleanSessionTitle,
  isNoiseTitleCandidate,
  parseAdapterPriorityQuery,
  parsePositiveContextWindow,
  resolveSessionTitle,
  selectPriorityFiles,
  sqlPrefixUpperBound
} from '../src/adapters/common.ts'
import { clearGeminiCache, parseGeminiFile, scanGeminiSessions } from '../src/adapters/gemini.ts'
import { clearHermesFileCaches, parseHermesFile, scanHermesSessions } from '../src/adapters/hermes.ts'
import { collectAllSessions } from '../src/adapters/index.ts'
import { clearOpenCodeCache, scanOpenCodeSessions } from '../src/adapters/opencode.ts'
import { clearPiCache, parsePiFile, scanPiSessions } from '../src/adapters/pi.ts'
import { annotateCacheExpiryTurns, computeCacheHealth, computeColdResendTokens } from '../src/cache-health.ts'
import { loadOrcaDomainIndex, resolveWorkspaceDomainMatch } from '../src/orca-domain.ts'
import {
  ALL_COLLAPSIBLE_SECTIONS,
  DEFAULT_STATUS_BAR_SECTIONS,
  STATUS_BAR_TEXT_MAX_LEN,
  STATUS_BAR_TOOLTIP_MAX_LEN,
  formatStatusBarText,
  normalizeCollapsedSections,
  type MetricsStatePayload,
  type PluginConfig,
  type SessionMetrics,
  type TurnMetric
} from '../src/protocol.ts'
import { buildStatusBarTooltip } from '../src/i18n.ts'
import { pickActiveSession } from '../src/selection.ts'
import activate, { deactivate } from '../src/worker.ts'

const req = createRequire(import.meta.url)
const CJK_RE = /[\u4e00-\u9fff\u3000-\u303f\uff00-\uffef]/

function withTempDir(fn: (dir: string) => void | Promise<void>): Promise<void> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'orca-turn-metrics-v18-'))
  return Promise.resolve()
    .then(() => fn(dir))
    .finally(() => {
      fs.rmSync(dir, { recursive: true, force: true })
    })
}

function makeDefaultConfig(overrides: Partial<PluginConfig> = {}): PluginConfig {
  return {
    clickOpenMode: 'sidebar',
    defaultPanelTab: 'live',
    popoverAutoClose: true,
    tokenScope: 'session',
    statusBarPreset: 'full',
    statusBarSections: [...DEFAULT_STATUS_BAR_SECTIONS],
    panelTheme: 'dark',
    language: 'en',
    showAgentPrefix: false,
    pollIntervalSec: 3,
    enableCacheExpiryWarning: true,
    cacheTtlMinutes: 0,
    compactRecommendK: 120,
    opencodeDbPath: '',
    piSessionsPath: '',
    hermesStatePath: '',
    enabledSources: {
      antigravity: true,
      claude: true,
      codex: true,
      opencode: true,
      gemini: true,
      pi: true,
      hermes: true
    },
    ...overrides
  }
}

function writeCodexSessionFile(
  dir: string,
  uuid: string,
  tsMs: number,
  userMsg: string,
  extra?: { cwd?: string; contextWindow?: number }
): string {
  const file = path.join(dir, `rollout-2026-12-10T10-00-00-${uuid}.jsonl`)
  const iso = (ms: number) => new Date(ms).toISOString()
  const info: Record<string, unknown> = {
    last_token_usage: { input_tokens: 12_000, cached_input_tokens: 9_000, output_tokens: 400 },
    total_token_usage: { total_tokens: 12_400 }
  }
  if (extra?.contextWindow) info.model_context_window = extra.contextWindow
  const lines = [
    JSON.stringify({
      type: 'session_meta',
      timestamp: iso(tsMs - 4000),
      payload: { id: uuid, cwd: extra?.cwd || '/repo/demo' }
    }),
    JSON.stringify({
      type: 'event_msg',
      timestamp: iso(tsMs - 3500),
      payload: { type: 'user_message', message: userMsg }
    }),
    JSON.stringify({
      type: 'turn_context',
      timestamp: iso(tsMs - 3000),
      payload: { model: 'gpt-5-codex', cwd: extra?.cwd || '/repo/demo' }
    }),
    JSON.stringify({
      type: 'response_item',
      timestamp: iso(tsMs - 2000),
      payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Done.' }] }
    }),
    JSON.stringify({
      type: 'event_msg',
      timestamp: iso(tsMs),
      payload: { type: 'token_count', info }
    })
  ]
  fs.writeFileSync(file, lines.join('\n') + '\n', 'utf8')
  const sec = tsMs / 1000
  fs.utimesSync(file, sec, sec)
  return file
}

function writeClaudeSessionFile(
  dir: string,
  sessionId: string,
  tsMs: number,
  userMsg: string,
  cwd = '/repo/claude-demo'
): string {
  const file = path.join(dir, `${sessionId}.jsonl`)
  const iso = (ms: number) => new Date(ms).toISOString()
  const lines = [
    JSON.stringify({
      type: 'user',
      timestamp: iso(tsMs - 3000),
      sessionId,
      cwd,
      message: { role: 'user', content: userMsg }
    }),
    JSON.stringify({
      type: 'assistant',
      timestamp: iso(tsMs),
      sessionId,
      cwd,
      message: {
        id: `msg-${sessionId}`,
        model: 'claude-sonnet-4-5',
        usage: {
          input_tokens: 1500,
          cache_read_input_tokens: 8000,
          cache_creation_input_tokens: 500,
          output_tokens: 300
        }
      }
    })
  ]
  fs.writeFileSync(file, lines.join('\n') + '\n', 'utf8')
  const sec = tsMs / 1000
  fs.utimesSync(file, sec, sec)
  return file
}

test('All-agent targeted lookup finds rank #25+ focused/pinned sessions across all 7 adapters', async () => {
  await withTempDir((homeDir) => {
    clearAntigravityCache()
    clearClaudeCache()
    clearCodexCache()
    clearPiCache()
    clearHermesFileCaches()

    const now = Date.now()
    const totalCount = 28 // older target will be rank #28 (outside top-24)

    // 1. Codex: 28 sessions
    const codexDir = path.join(homeDir, '.codex', 'sessions', '2026', '12', '10')
    fs.mkdirSync(codexDir, { recursive: true })
    const oldCodexId = 'aaaaaaaa-1111-2222-3333-444444444444'
    writeCodexSessionFile(codexDir, oldCodexId, now - 45 * 86_400_000, 'Old pinned Codex session')
    for (let i = 1; i < totalCount; i++) {
      const hex = i.toString(16).padStart(12, '0')
      writeCodexSessionFile(
        codexDir,
        `bbbbbbbb-1111-2222-3333-${hex}`,
        now - i * 60_000,
        `Recent Codex ${i}`
      )
    }

    // 2. Claude: 28 sessions
    const claudeDir = path.join(homeDir, '.claude', 'projects', 'demo')
    fs.mkdirSync(claudeDir, { recursive: true })
    const oldClaudeId = 'claude-old-session-28'
    writeClaudeSessionFile(claudeDir, oldClaudeId, now - 40 * 86_400_000, 'Old focused Claude session')
    for (let i = 1; i < totalCount; i++) {
      writeClaudeSessionFile(claudeDir, `claude-recent-${i}`, now - i * 60_000, `Recent Claude ${i}`)
    }

    // 3. OpenCode SQLite DB: 28 sessions
    const ocDbPath = path.join(homeDir, 'opencode.db')
    const { DatabaseSync } = req('node:sqlite') as { DatabaseSync: new (p: string) => any }
    const ocDb = new DatabaseSync(ocDbPath)
    try {
      ocDb.exec(`
        CREATE TABLE session (
          id TEXT PRIMARY KEY,
          directory TEXT,
          title TEXT,
          model TEXT,
          time_updated INTEGER,
          time_busy INTEGER,
          time_idle INTEGER
        );
        CREATE TABLE message (
          id TEXT PRIMARY KEY,
          session_id TEXT,
          type TEXT,
          time_created INTEGER,
          time_updated INTEGER,
          data TEXT
        );
      `)
      const insSess = ocDb.prepare(
        'INSERT INTO session (id, directory, title, model, time_updated) VALUES (?, ?, ?, ?, ?)'
      )
      const insMsg = ocDb.prepare(
        'INSERT INTO message (id, session_id, type, time_created, time_updated, data) VALUES (?, ?, ?, ?, ?, ?)'
      )
      const addOc = (id: string, ts: number, title: string) => {
        insSess.run(id, '/repo/oc', title, 'claude-sonnet-4-5', ts)
        insMsg.run(`u-${id}`, id, 'user', ts - 2000, ts - 2000, JSON.stringify({ role: 'user', content: title }))
        insMsg.run(
          `a-${id}`,
          id,
          'assistant',
          ts - 1500,
          ts,
          JSON.stringify({
            role: 'assistant',
            modelID: 'claude-sonnet-4-5',
            time: { created: ts - 1500, completed: ts },
            tokens: { input: 1000, output: 200, reasoning: 0, cache: { read: 5000, write: 0 } }
          })
        )
      }
      const oldOcId = 'ses_old_opencode_00028'
      addOc(oldOcId, now - 40 * 86_400_000, 'Old focused OpenCode session')
      for (let i = 1; i < totalCount; i++) {
        addOc(`ses_recent_${i}`, now - i * 60_000, `Recent OC ${i}`)
      }
    } finally {
      ocDb.close()
    }

    // 4. Gemini CLI: 28 sessions (filename uses 8-char prefix of full sessionId)
    const gemDir = path.join(homeDir, '.gemini', 'tmp', 'proj1', 'chats')
    fs.mkdirSync(gemDir, { recursive: true })
    const oldGemId = 'deadbeef-1234-5678-90ab-cdef12345678'
    const writeGem = (fileBase: string, sid: string, ts: number, msg: string) => {
      const f = path.join(gemDir, `${fileBase}.json`)
      fs.writeFileSync(
        f,
        JSON.stringify({
          sessionId: sid,
          startTime: new Date(ts - 3000).toISOString(),
          messages: [
            { type: 'user', timestamp: new Date(ts - 2500).toISOString(), content: msg },
            {
              type: 'gemini',
              timestamp: new Date(ts).toISOString(),
              model: 'gemini-2.5-pro',
              tokens: { input: 3000, cached: 2000, output: 300, thoughts: 0 }
            }
          ]
        }),
        'utf8'
      )
      fs.utimesSync(f, ts / 1000, ts / 1000)
    }
    writeGem('session-2026-10-01T10-00-deadbeef', oldGemId, now - 45 * 86_400_000, 'Old Gemini session')
    for (let i = 1; i < totalCount; i++) {
      writeGem(`session-2026-12-10T10-00-0000${String(i).padStart(4, '0')}`, `gem-rec-${i}`, now - i * 60_000, `Recent Gem ${i}`)
    }

    // 5. pi: 28 sessions
    const piDir = path.join(homeDir, 'pi-sessions')
    fs.mkdirSync(piDir, { recursive: true })
    const oldPiId = '2026-10-01_pi-old-session-28'
    const writePi = (sid: string, ts: number, msg: string) => {
      const f = path.join(piDir, `${sid}.jsonl`)
      fs.writeFileSync(
        f,
        [
          JSON.stringify({ type: 'session', cwd: '/repo/pi' }),
          JSON.stringify({ type: 'message', timestamp: new Date(ts - 2000).toISOString(), message: { role: 'user', content: msg, timestamp: ts - 2000 } }),
          JSON.stringify({
            type: 'message',
            timestamp: new Date(ts).toISOString(),
            message: { role: 'assistant', model: 'claude-sonnet-4-5', timestamp: ts, durationMs: 1000, usage: { input: 1000, cacheRead: 4000, output: 200, reasoning: 0 } }
          })
        ].join('\n') + '\n',
        'utf8'
      )
      fs.utimesSync(f, ts / 1000, ts / 1000)
    }
    writePi(oldPiId, now - 45 * 86_400_000, 'Old pi session')
    for (let i = 1; i < totalCount; i++) {
      writePi(`2026-12-10_pi-recent-${i}`, now - i * 60_000, `Recent pi ${i}`)
    }

    // 6. Hermes SQLite DB: 28 sessions
    const hermesDbPath = path.join(homeDir, 'hermes-state.db')
    const hDb = new DatabaseSync(hermesDbPath)
    try {
      hDb.exec(`
        CREATE TABLE sessions (
          id TEXT PRIMARY KEY,
          title TEXT,
          model TEXT,
          cwd TEXT,
          started_at INTEGER,
          ended_at INTEGER,
          updated_at INTEGER,
          input_tokens INTEGER,
          output_tokens INTEGER,
          cache_read_tokens INTEGER
        );
      `)
      const insH = hDb.prepare(
        'INSERT INTO sessions (id, title, model, cwd, started_at, ended_at, updated_at, input_tokens, output_tokens, cache_read_tokens) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
      )
      insH.run('hermes_old_session_28', 'Old Hermes session', 'gpt-5-codex', '/repo/h', now - 45 * 86_400_000, now - 45 * 86_400_000 + 2000, now - 45 * 86_400_000 + 2000, 1000, 200, 3000)
      for (let i = 1; i < totalCount; i++) {
        const ts = now - i * 60_000
        insH.run(`hermes_recent_${i}`, `Recent Hermes ${i}`, 'gpt-5-codex', '/repo/h', ts - 2000, ts, ts, 1000, 200, 3000)
      }
    } finally {
      hDb.close()
    }

    // 7. Antigravity: 28 sessions
    const agyBrainRoot = path.join(homeDir, '.gemini', 'antigravity-cli', 'brain')
    const oldAgyId = 'agy-old-session-00028'
    const writeAgy = (convId: string, ts: number, msg: string) => {
      const logsDir = path.join(agyBrainRoot, convId, '.system_generated', 'logs')
      fs.mkdirSync(logsDir, { recursive: true })
      const f = path.join(logsDir, 'transcript.jsonl')
      fs.writeFileSync(
        f,
        [
          JSON.stringify({ type: 'USER_INPUT', step_index: 1, created_at: new Date(ts - 2000).toISOString(), content: `<USER_REQUEST>${msg}</USER_REQUEST>` }),
          JSON.stringify({ type: 'MODEL_RESPONSE', step_index: 2, created_at: new Date(ts).toISOString(), model: 'gemini-2.5-pro', input_tokens: 1000, cache_read_tokens: 4000, output_tokens: 200 })
        ].join('\n') + '\n',
        'utf8'
      )
      fs.utimesSync(f, ts / 1000, ts / 1000)
    }
    writeAgy(oldAgyId, now - 45 * 86_400_000, 'Old AGY session')
    for (let i = 1; i < totalCount; i++) {
      writeAgy(`agy-recent-${i}`, now - i * 60_000, `Recent AGY ${i}`)
    }

    // Without priorityIds: none of the #28 old sessions appear in top-24
    assert.equal(scanCodexSessions(homeDir, 24).some((s) => s.sessionId === oldCodexId), false)
    assert.equal(scanClaudeSessions(homeDir, 24).some((s) => s.sessionId === oldClaudeId), false)
    assert.equal(scanOpenCodeSessions(homeDir, ocDbPath, 24).some((s) => s.sessionId === 'ses_old_opencode_00028'), false)
    assert.equal(scanGeminiSessions(homeDir, 24).some((s) => s.sessionId === oldGemId), false)
    assert.equal(scanPiSessions(homeDir, piDir, 24).some((s) => s.sessionId === oldPiId), false)
    assert.equal(scanHermesSessions(homeDir, hermesDbPath, 24).some((s) => s.sessionId === 'hermes_old_session_28'), false)
    assert.equal(scanAntigravitySessions(homeDir, 24).some((s) => s.sessionId === oldAgyId), false)

    // With priorityIds via collectAllSessions: ALL 7 #28 sessions are found cleanly!
    const cfg = makeDefaultConfig({
      opencodeDbPath: ocDbPath,
      piSessionsPath: piDir,
      hermesStatePath: hermesDbPath
    })
    const allWithPrio = collectAllSessions(cfg, homeDir, 24, [
      oldCodexId,
      oldClaudeId,
      'ses_old_opencode_00028',
      oldGemId,
      oldPiId,
      'hermes_old_session_28',
      oldAgyId
    ])

    for (const [source, expectedId] of [
      ['codex', oldCodexId],
      ['claude', oldClaudeId],
      ['opencode', 'ses_old_opencode_00028'],
      ['gemini', oldGemId],
      ['pi', oldPiId],
      ['hermes', 'hermes_old_session_28'],
      ['antigravity', oldAgyId]
    ] as const) {
      const found = allWithPrio.find((s) => s.source === source && s.sessionId === expectedId)
      assert.ok(found, `Expected ${source} priority session ${expectedId} to be found`)

      // Verify pickActiveSession resolves to focused-session (NOT empty-chat)
      const pickedFocused = pickActiveSession(allWithPrio, {
        pinnedKey: null,
        hasFocusedWorkspace: true,
        workspaceSessionPrefixes: new Set(),
        focusedHint: { surface: 'chat', providerSessionId: expectedId, agent: source }
      })
      assert.equal(pickedFocused.followMode, 'focused-session', `${source} focused #28 must not fall back to empty-chat`)
      assert.equal(pickedFocused.session?.sessionId, expectedId)

      // Verify pinned resolution
      const pickedPinned = pickActiveSession(allWithPrio, {
        pinnedKey: `${source}:${expectedId}`,
        hasFocusedWorkspace: true,
        workspaceSessionPrefixes: new Set()
      })
      assert.equal(pickedPinned.followMode, 'pinned')
      assert.equal(pickedPinned.session?.sessionId, expectedId)
    }
  })
})

test('Worker resolves focused and pinned rank #25+ OpenCode session instead of empty-chat and keeps display list <= 24', async () => {
  await withTempDir(async (tmpDir) => {
    const ocDbPath = path.join(tmpDir, 'opencode.db')
    const { DatabaseSync } = req('node:sqlite') as { DatabaseSync: new (p: string) => any }
    const db = new DatabaseSync(ocDbPath)
    const now = Date.now()
    const targetId = 'ses_old_focused_rank28'
    try {
      db.exec(`
        CREATE TABLE session (id TEXT PRIMARY KEY, directory TEXT, title TEXT, model TEXT, time_updated INTEGER, time_busy INTEGER, time_idle INTEGER);
        CREATE TABLE message (id TEXT PRIMARY KEY, session_id TEXT, type TEXT, time_created INTEGER, time_updated INTEGER, data TEXT);
      `)
      const insS = db.prepare('INSERT INTO session (id, directory, title, model, time_updated) VALUES (?, ?, ?, ?, ?)')
      const insM = db.prepare('INSERT INTO message (id, session_id, type, time_created, time_updated, data) VALUES (?, ?, ?, ?, ?, ?)')
      const insertOne = (id: string, ts: number, title: string) => {
        insS.run(id, tmpDir, title, 'gpt-5-codex', ts)
        insM.run(`u-${id}`, id, 'user', ts - 2000, ts - 2000, JSON.stringify({ role: 'user', content: title }))
        insM.run(
          `a-${id}`,
          id,
          'assistant',
          ts - 1000,
          ts,
          JSON.stringify({
            role: 'assistant',
            modelID: 'gpt-5-codex',
            time: { created: ts - 1000, completed: ts },
            tokens: { input: 2000, output: 300, reasoning: 0, cache: { read: 8000, write: 0 } }
          })
        )
      }
      insertOne(targetId, now - 40 * 86_400_000, 'Deep history focused session')
      for (let i = 1; i <= 27; i++) {
        insertOne(`ses_recent_${i}`, now - i * 60_000, `Recent session ${i}`)
      }
    } finally {
      db.close()
    }

    let focusedProviderId: string | null = targetId
    const rpcHandlers = new Map<string, (input: unknown) => Promise<unknown>>()
    const settingsStore: Record<string, unknown> = {
      language: 'en',
      opencodeDbPath: ocDbPath,
      enableAntigravity: false,
      enableClaude: false,
      enableCodex: false,
      enableOpenCode: true,
      enableGemini: false,
      enablePi: false,
      enableHermes: false
    }
    const mockOrca: any = {
      api: { major: 1, minor: 10 },
      settings: {
        get: async () => ({ ...settingsStore }),
        set: async (k: string, v: unknown) => {
          settingsStore[k] = v
        },
        onDidChange: () => ({ dispose() {} })
      },
      storage: {
        get: async () => null,
        set: async () => undefined,
        onDidChange: () => ({ dispose() {} })
      },
      panels: {
        handle: (name: string, fn: (input: unknown) => Promise<unknown>) => {
          rpcHandlers.set(name, fn)
          return { dispose() {} }
        },
        post: () => undefined
      },
      commands: { register: () => ({ dispose() {} }) },
      events: { on: () => ({ dispose() {} }) },
      host: {
        has: (m: string) => m === 'statusBar.update' || m === 'workspace.readContext',
        call: async (m: string) => {
          if (m === 'workspace.readContext') {
            return {
              workspaceId: 'ws-rank28',
              displayName: 'Rank28 Repo',
              branch: 'main',
              activeAgent: focusedProviderId
                ? { surface: 'chat', agent: 'opencode', providerSessionId: focusedProviderId }
                : undefined
            }
          }
          return { ok: true }
        }
      },
      log: () => undefined
    }

    activate(mockOrca)
    try {
      const refresh = rpcHandlers.get('refresh')!
      const pinSession = rpcHandlers.get('pinSession')!

      // Focused #28 resolves to focused-session (NOT empty-chat) and is present in the 24-item display list
      const sFocused = (await refresh(undefined)) as MetricsStatePayload
      assert.equal(sFocused.followMode, 'focused-session')
      assert.equal(sFocused.active?.sessionId, targetId)
      assert.ok(sFocused.sessions.length <= 24)
      assert.ok(sFocused.sessions.some((s) => s.sessionId === targetId))

      // Remove focus hint, pin #28 directly -> resolves to pinned and stays in 24-item display list
      focusedProviderId = null
      const sPinned = (await pinSession({ key: `opencode:${targetId}` })) as MetricsStatePayload
      assert.equal(sPinned.followMode, 'pinned')
      assert.equal(sPinned.active?.sessionId, targetId)
      assert.ok(sPinned.sessions.length <= 24)
      assert.ok(sPinned.sessions.some((s) => s.sessionId === targetId))
    } finally {
      deactivate()
    }
  })
})

test('Session title denoising rejects real Orca/agent wrapper noise and preserves ZH/EN prompts', () => {
  // Pure punctuation / symbol delimiters
  assert.equal(isNoiseTitleCandidate('>>>'), true)
  assert.equal(isNoiseTitleCandidate('<<<'), true)
  assert.equal(isNoiseTitleCandidate('---'), true)
  assert.equal(isNoiseTitleCandidate('────'), true)
  assert.equal(extractCleanSessionTitle('>>>'), null)
  assert.equal(extractCleanSessionTitle('<<<\n---\n>>>'), null)

  // Orca bootstrap & worker system prompts
  assert.equal(
    extractCleanSessionTitle('Orca: you were just created. Start your first-run onboarding now.'),
    null
  )
  assert.equal(
    extractCleanSessionTitle('Your owner gave no goal for it yet. Run no commands and wait.'),
    null
  )
  assert.equal(
    extractCleanSessionTitle('You are working inside Orca, a multi-agent IDE. You are a dispatched worker.'),
    null
  )
  assert.equal(extractCleanSessionTitle('[Orca rules update: check policy]'), null)
  assert.equal(extractCleanSessionTitle('<CONTEXT_SUMMARY>Long previous summary...</CONTEXT_SUMMARY>'), null)
  assert.equal(extractCleanSessionTitle('──── From: coordinator\n>>>'), null)

  // Unwrapping <USER_REQUEST> & stripping leading wrapper blocks
  assert.equal(
    extractCleanSessionTitle('<USER_REQUEST>[Orca: workspace context]\nFix login redirect bug</USER_REQUEST>'),
    'Fix login redirect bug'
  )
  assert.equal(
    extractCleanSessionTitle('[Your SOUL.md was updated]\n[Image #1] 排查缓存命中率骤降的原因'),
    '排查缓存命中率骤降的原因'
  )
  assert.equal(
    extractCleanSessionTitle('<USER_REQUEST>\n[Your MEMORY.md was refreshed]\n>>>\nAdd collapsible sections\n</USER_REQUEST>'),
    'Add collapsible sections'
  )
  assert.equal(
    extractCleanSessionTitle('<SYSTEM_MESSAGE>hook notice</SYSTEM_MESSAGE>\n[Orca: note] Optimize SQLite WAL cache'),
    'Optimize SQLite WAL cache'
  )

  // Normal ZH & EN prompts stay crisp
  assert.equal(extractCleanSessionTitle('帮我把 v1.8.0 的测试补全'), '帮我把 v1.8.0 的测试补全')
  assert.equal(extractCleanSessionTitle('Refactor status bar formatting'), 'Refactor status bar formatting')

  // Fallback uses workspace basename (skipping internal scratch paths) or fallback label
  assert.equal(resolveSessionTitle('>>>', '/Users/dev/orca-turn-metrics', 'Claude abcd1234'), 'orca-turn-metrics')
  assert.equal(
    resolveSessionTitle('>>>', 'C:\\Users\\ASUS\\AppData\\Roaming\\orca\\chat-scratch\\2487998', 'Antigravity 12345678'),
    'Antigravity 12345678'
  )
  assert.equal(resolveSessionTitle('>>>', undefined, 'Codex 87654321'), 'Codex 87654321')
})

test('Adapters skip noisy Turn 1 prompts in favor of Turn 2 human message and fall back cleanly', async () => {
  await withTempDir((dir) => {
    clearAntigravityCache()
    clearClaudeCache()
    clearCodexCache()
    clearPiCache()
    clearHermesFileCaches()
    const now = Date.now()
    const iso = (ms: number) => new Date(ms).toISOString()

    // Claude: Turn 1 is ">>>", Turn 2 has "[Orca: ...] 修复分页问题"
    const claudeFile = path.join(dir, 'claude-noise.jsonl')
    fs.writeFileSync(
      claudeFile,
      [
        JSON.stringify({ type: 'user', timestamp: iso(now - 5000), sessionId: 'c-noise', cwd: '/repo/app', message: { role: 'user', content: '>>>' } }),
        JSON.stringify({ type: 'assistant', timestamp: iso(now - 4000), sessionId: 'c-noise', message: { id: 'm1', model: 'claude-sonnet-4-5', usage: { input_tokens: 1000, output_tokens: 100 } } }),
        JSON.stringify({ type: 'user', timestamp: iso(now - 3000), sessionId: 'c-noise', cwd: '/repo/app', message: { role: 'user', content: '[Orca: active tab]\n修复分页问题' } }),
        JSON.stringify({ type: 'assistant', timestamp: iso(now - 2000), sessionId: 'c-noise', message: { id: 'm2', model: 'claude-sonnet-4-5', usage: { input_tokens: 1200, cache_read_input_tokens: 1000, output_tokens: 120 } } })
      ].join('\n') + '\n',
      'utf8'
    )
    const cParsed = parseClaudeFile(claudeFile, now)
    assert.ok(cParsed)
    assert.equal(cParsed.title, '修复分页问题')
    assert.equal(cParsed.turnCount, 2)

    // Codex: Turn 1 is Orca bootstrap, Turn 2 is real prompt
    const codexFile = path.join(dir, 'rollout-11111111-1111-1111-1111-111111111119.jsonl')
    fs.writeFileSync(
      codexFile,
      [
        JSON.stringify({ type: 'session_meta', timestamp: iso(now - 6000), payload: { id: '11111111-1111-1111-1111-111111111119', cwd: '/repo/codex-proj' } }),
        JSON.stringify({ type: 'event_msg', timestamp: iso(now - 5500), payload: { type: 'user_message', message: 'Orca: you were just created. Start your first-run.' } }),
        JSON.stringify({ type: 'event_msg', timestamp: iso(now - 4000), payload: { type: 'token_count', info: { last_token_usage: { input_tokens: 2000, cached_input_tokens: 0, output_tokens: 100 }, total_token_usage: { total_tokens: 2100 } } } }),
        JSON.stringify({ type: 'event_msg', timestamp: iso(now - 3000), payload: { type: 'user_message', message: '[Your SOUL.md was updated]\nClean up CSS tokens' } }),
        JSON.stringify({ type: 'event_msg', timestamp: iso(now - 1000), payload: { type: 'token_count', info: { last_token_usage: { input_tokens: 2500, cached_input_tokens: 1800, output_tokens: 150 }, total_token_usage: { total_tokens: 4750 } } } })
      ].join('\n') + '\n',
      'utf8'
    )
    const cdxParsed = parseCodexFile(codexFile, now)
    assert.ok(cdxParsed)
    assert.equal(cdxParsed.title, 'Clean up CSS tokens')

    // Antigravity: Turn 1 has <USER_REQUEST> with >>> only, Turn 2 has real prompt
    const agyLogs = path.join(dir, 'brain', 'agy-noise-1', '.system_generated', 'logs')
    fs.mkdirSync(agyLogs, { recursive: true })
    const agyFile = path.join(agyLogs, 'transcript.jsonl')
    fs.writeFileSync(
      agyFile,
      [
        JSON.stringify({ type: 'USER_INPUT', step_index: 1, created_at: iso(now - 5000), content: '<USER_REQUEST>>>></USER_REQUEST>' }),
        JSON.stringify({ type: 'MODEL_RESPONSE', step_index: 2, created_at: iso(now - 4000), model: 'gemini-2.5-pro', input_tokens: 1000, output_tokens: 100 }),
        JSON.stringify({ type: 'USER_INPUT', step_index: 3, created_at: iso(now - 3000), content: '<USER_REQUEST>[Orca: ctx]\nAudit SQLite query latency</USER_REQUEST>' }),
        JSON.stringify({ type: 'MODEL_RESPONSE', step_index: 4, created_at: iso(now - 2000), model: 'gemini-2.5-pro', input_tokens: 1000, cache_read_tokens: 1000, output_tokens: 120 })
      ].join('\n') + '\n',
      'utf8'
    )
    const agyParsed = parseAntigravityFile(agyFile, now)
    assert.ok(agyParsed)
    assert.equal(agyParsed.title, 'Audit SQLite query latency')

    // Gemini & pi pure-system session falls back cleanly to workspace basename instead of ">>>"
    const piFile = path.join(dir, 'pi-system-only.jsonl')
    fs.writeFileSync(
      piFile,
      [
        JSON.stringify({ type: 'session', cwd: '/repo/my-cool-app' }),
        JSON.stringify({ type: 'message', timestamp: iso(now - 3000), message: { role: 'user', content: 'Your owner gave no goal for it yet. Run no commands.', timestamp: now - 3000 } }),
        JSON.stringify({ type: 'message', timestamp: iso(now - 1000), message: { role: 'assistant', model: 'claude-sonnet-4-5', timestamp: now - 1000, durationMs: 1000, usage: { input: 1000, cacheRead: 0, output: 100, reasoning: 0 } } })
      ].join('\n') + '\n',
      'utf8'
    )
    const piParsed = parsePiFile(piFile, now)
    assert.ok(piParsed)
    assert.equal(piParsed.title, 'my-cool-app')

    const gemChats = path.join(dir, 'gem-proj', 'chats')
    fs.mkdirSync(gemChats, { recursive: true })
    fs.writeFileSync(path.join(dir, 'gem-proj', '.project_root'), '/repo/gem-service', 'utf8')
    const gemFile = path.join(gemChats, 'session-noise.json')
    fs.writeFileSync(
      gemFile,
      JSON.stringify({
        sessionId: 'gem-noise-1',
        startTime: iso(now - 4000),
        messages: [
          { type: 'user', timestamp: iso(now - 3500), content: '>>>' },
          { type: 'gemini', timestamp: iso(now - 2500), model: 'gemini-2.5-pro', tokens: { input: 1000, cached: 0, output: 100 } },
          { type: 'user', timestamp: iso(now - 2000), content: 'Refactor auth middleware' },
          { type: 'gemini', timestamp: iso(now - 1000), model: 'gemini-2.5-pro', tokens: { input: 1500, cached: 1000, output: 150 } }
        ]
      }),
      'utf8'
    )
    const gemParsed = parseGeminiFile(gemFile, now)
    assert.ok(gemParsed)
    assert.equal(gemParsed.title, 'Refactor auth middleware')
  })
})

test('Adjacent-turn net context delta and cross-model cache-miss false positive guard work accurately', () => {
  const makeTurn = (turnIndex: number, overrides: Partial<TurnMetric>): TurnMetric => ({
    turnIndex,
    startedAt: turnIndex * 10_000,
    endedAt: turnIndex * 10_000 + 1000,
    input: 0,
    cached: 0,
    cacheWrite: 0,
    output: 500,
    reasoning: 0,
    ttftMs: 500,
    genMs: 500,
    durMs: 1000,
    tps: 50,
    live: false,
    ...overrides
  })

  // 1. Cross-model switch MUST NOT trigger cacheExpiredTokens, while same-model (even with vendor/date suffix) MUST
  const turns = annotateCacheExpiryTurns([
    makeTurn(1, { model: 'anthropic/claude-sonnet-4-5-20250929', input: 59_500, cached: 0, output: 500, endContextTokens: 60_000 }),
    // Switch to gpt-5-codex: 0 cached on 61k prompt -> MUST NOT flag cacheExpiredTokens!
    makeTurn(2, { model: 'gpt-5-codex', input: 61_000, cached: 0, output: 500, endContextTokens: 61_500 }),
    // Same model (different provider/date wrapper): 0 cached on 62k prompt -> MUST flag!
    makeTurn(3, { model: 'openai/gpt-5-codex-2026-01-01', input: 62_000, cached: 0, output: 500, endContextTokens: 62_500 })
  ])
  assert.equal(turns[1].cacheExpiredTokens, undefined, 'Cross-model switch must not be flagged as cache expiry')
  assert.equal(turns[2].cacheExpiredTokens, 61_500, 'Same normalized model cache drop must still be caught')

  // 2. Context net delta: growth (+12.4k), surge (+38.5k), /compact drop (-48.2k), cross-model skipped
  const deltaTurns = annotateTurnContextDeltas([
    makeTurn(1, { model: 'gpt-5-codex', endContextTokens: 20_000 }),
    makeTurn(2, { model: 'gpt-5-codex', endContextTokens: 32_400 }), // +12,400
    makeTurn(3, { model: 'gpt-5-codex', endContextTokens: 70_900 }), // +38,500
    makeTurn(4, { model: 'gpt-5-codex', endContextTokens: 22_700 }), // -48,200 (/compact)
    makeTurn(5, { model: 'claude-sonnet-4-5', endContextTokens: 28_000 }) // cross-model -> undefined
  ])
  assert.equal(deltaTurns[0].contextDeltaTokens, undefined)
  assert.equal(deltaTurns[1].contextDeltaTokens, 12_400)
  assert.equal(deltaTurns[2].contextDeltaTokens, 38_500)
  assert.equal(deltaTurns[3].contextDeltaTokens, -48_200)
  assert.equal(deltaTurns[4].contextDeltaTokens, undefined)

  // 3. Synthetic turns (skipCacheExpiryDetection: true) must NOT fabricate contextDeltaTokens
  const synthetic = buildSessionMetrics({
    source: 'hermes',
    sessionId: 'synth-1',
    title: 'Synthetic',
    updatedAt: 100_000,
    turnCount: 2,
    skipCacheExpiryDetection: true,
    steps: [
      { turnIndex: 1, startedAt: 1000, endedAt: 2000, model: 'gpt-5-codex', input: 10_000, cached: 0, cacheWrite: 0, output: 500, reasoning: 0 },
      { turnIndex: 2, startedAt: 3000, endedAt: 4000, model: 'gpt-5-codex', input: 50_000, cached: 0, cacheWrite: 0, output: 500, reasoning: 0 }
    ]
  })
  assert.ok(synthetic)
  assert.equal(synthetic.turns[0].contextDeltaTokens, undefined)
  assert.equal(synthetic.turns[1].contextDeltaTokens, undefined)
})

test('Logged-only context window limit parses explicit Codex model_context_window and never guesses on unlogged sessions', async () => {
  await withTempDir((dir) => {
    clearCodexCache()
    clearClaudeCache()
    const now = Date.now()

    const withLimit = writeCodexSessionFile(dir, '11111111-2222-3333-4444-555555555555', now, 'With window', {
      contextWindow: 200_000
    })
    const parsedWith = parseCodexFile(withLimit, now)
    assert.ok(parsedWith)
    assert.equal(parsedWith.contextWindowTokens, 200_000)

    const withoutLimit = writeCodexSessionFile(dir, '11111111-2222-3333-4444-666666666666', now, 'Without window')
    const parsedWithout = parseCodexFile(withoutLimit, now)
    assert.ok(parsedWithout)
    assert.equal(parsedWithout.contextWindowTokens, undefined, 'Never guess context window when not logged')

    const claudeFile = writeClaudeSessionFile(dir, 'claude-no-limit', now, 'Claude normal')
    const parsedClaude = parseClaudeFile(claudeFile, now)
    assert.ok(parsedClaude)
    assert.equal(parsedClaude.contextWindowTokens, undefined, 'Claude logs have no window limit -> must remain undefined')
  })
})

function createLivePanelHarness(opts: {
  initialLocalStorage?: Record<string, string>
  rpcHandler?: (name: string, input: unknown) => Promise<unknown>
} = {}) {
  const repoDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
  const i18nCode = fs.readFileSync(path.join(repoDir, 'panel', 'i18n.js'), 'utf8')
  const appCode = fs.readFileSync(path.join(repoDir, 'panel', 'app.js'), 'utf8')

  const makeNode = (id = '') => {
    const classes = new Set<string>()
    const attrs = new Map<string, string>()
    const listeners = new Map<string, Array<(ev: any) => unknown>>()
    const node: any = {
      id,
      textContent: '',
      innerHTML: '',
      title: '',
      checked: false,
      style: { setProperty: () => undefined },
      dataset: {},
      children: [] as any[],
      className: '',
      parentNode: null as any,
      classList: {
        add: (...c: string[]) => c.forEach((x) => classes.add(x)),
        remove: (...c: string[]) => c.forEach((x) => classes.delete(x)),
        toggle: (c: string, force?: boolean) => {
          const on = force === undefined ? !classes.has(c) : Boolean(force)
          if (on) classes.add(c)
          else classes.delete(c)
          return on
        },
        contains: (c: string) => classes.has(c)
      },
      setAttribute: (k: string, v: string) => attrs.set(k, String(v)),
      getAttribute: (k: string) => attrs.get(k) ?? null,
      removeAttribute: (k: string) => attrs.delete(k),
      addEventListener: (ev: string, fn: (e: any) => unknown) => {
        const list = listeners.get(ev) || []
        list.push(fn)
        listeners.set(ev, list)
      },
      removeEventListener: () => undefined,
      dispatch: async (ev: string, payload: any = {}) => {
        for (const fn of listeners.get(ev) || []) {
          await fn(payload)
        }
      },
      querySelectorAll: () => [],
      querySelector: (sel: string) => {
        if (sel === '.collapse-chevron') {
          if (!node._chevron) node._chevron = makeNode(`${id}-chev`)
          return node._chevron
        }
        return null
      },
      appendChild: (c: any) => {
        c.parentNode = node
        node.children.push(c)
        return c
      },
      insertBefore: (c: any, ref: any) => {
        c.parentNode = node
        const idx = ref ? node.children.indexOf(ref) : -1
        if (idx >= 0) node.children.splice(idx, 0, c)
        else node.children.push(c)
        return c
      },
      remove: () => undefined
    }
    return node
  }

  const elements = new Map<string, any>()
  const getEl = (id: string) => {
    let n = elements.get(id)
    if (!n) {
      n = makeNode(id)
      elements.set(id, n)
    }
    return n
  }
  const docEl = makeNode('html')
  const ls = new Map<string, string>(Object.entries(opts.initialLocalStorage || {}))

  const sandbox: any = {
    URLSearchParams,
    console,
    Date,
    Math,
    Number,
    String,
    Array,
    Object,
    Map,
    Set,
    Promise,
    JSON,
    Intl,
    encodeURIComponent,
    setTimeout,
    clearTimeout,
    requestAnimationFrame: () => 0,
    cancelAnimationFrame: () => undefined,
    performance: { now: () => 0 },
    matchMedia: () => ({ matches: false, addEventListener: () => undefined, removeEventListener: () => undefined }),
    navigator: { language: 'en-US', languages: ['en-US'] },
    localStorage: {
      getItem: (k: string) => ls.get(k) ?? null,
      setItem: (k: string, v: string) => ls.set(k, String(v))
    },
    getComputedStyle: () => ({ getPropertyValue: () => '', visibility: 'visible', color: 'rgb(0,0,0)' }),
    document: {
      documentElement: docEl,
      title: '',
      hidden: false,
      visibilityState: 'visible',
      body: makeNode('body'),
      getElementById: getEl,
      querySelectorAll: () => [],
      createElement: () => makeNode(),
      addEventListener: () => undefined,
      removeEventListener: () => undefined
    },
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
    location: { search: '' },
    innerWidth: 340,
    innerHeight: 680
  }
  if (opts.rpcHandler) {
    sandbox.orca = {
      locale: 'en-US',
      on: () => ({ dispose() {} }),
      plugin: {
        on: () => ({ dispose() {} }),
        request: (name: string, input: unknown) => opts.rpcHandler!(name, input)
      }
    }
  }
  sandbox.window = sandbox
  sandbox.globalThis = sandbox

  vm.runInNewContext(i18nCode, sandbox, { filename: 'panel/i18n.js' })
  vm.runInNewContext(appCode, sandbox, { filename: 'panel/app.js' })

  return { ui: sandbox.TurnMetricsUI, getEl, ls }
}

test('Live Session UI renders turn context delta pills, logged-only context window bar, and honest miss wording in EN & ZH', () => {
  const { ui, getEl } = createLivePanelHarness()
  try {
    const t0 = 1_700_000_000_000
    const sess: SessionMetrics = {
      key: 'codex:s-delta',
      source: 'codex',
      sessionId: 's-delta',
      title: 'Context delta & window test',
      model: 'gpt-5-codex',
      updatedAt: t0,
      running: false,
      turnCount: 4,
      contextWindowTokens: 200_000,
      totals: {
        input: 50_000,
        cached: 150_000,
        cacheWrite: 0,
        output: 4_000,
        reasoning: 0,
        totalTokens: 204_000,
        cachePct: 75
      },
      latestTurn: {
        turnIndex: 4,
        startedAt: t0 - 3000,
        endedAt: t0,
        model: 'gpt-5-codex',
        input: 1000,
        cached: 79_000,
        cacheWrite: 0,
        output: 500,
        reasoning: 0,
        ttftMs: 900,
        genMs: 1500,
        durMs: 2400,
        tps: 80,
        live: false,
        endContextTokens: 80_500,
        contextDeltaTokens: -48_200
      },
      latestContext: {
        input: 1000,
        cached: 79_000,
        cacheWrite: 0,
        output: 500,
        reasoning: 0,
        totalTokens: 80_500,
        cachePct: 99
      },
      avgTps: 80,
      avgTtftMs: 900,
      turns: [
        {
          turnIndex: 4,
          startedAt: t0 - 3000,
          endedAt: t0,
          input: 1000,
          cached: 79_000,
          cacheWrite: 0,
          output: 500,
          reasoning: 0,
          ttftMs: 900,
          genMs: 1500,
          durMs: 2400,
          tps: 80,
          live: false,
          endContextTokens: 80_500,
          contextDeltaTokens: -48_200
        },
        {
          turnIndex: 3,
          startedAt: t0 - 20_000,
          endedAt: t0 - 17_000,
          input: 45_000,
          cached: 2000,
          cacheWrite: 0,
          output: 500,
          reasoning: 0,
          ttftMs: 1100,
          genMs: 1500,
          durMs: 2600,
          tps: 75,
          live: false,
          endContextTokens: 128_700,
          contextDeltaTokens: 38_500,
          cacheExpiredTokens: 45_000
        },
        {
          turnIndex: 2,
          startedAt: t0 - 40_000,
          endedAt: t0 - 37_000,
          input: 12_400,
          cached: 77_000,
          cacheWrite: 0,
          output: 800,
          reasoning: 0,
          ttftMs: 800,
          genMs: 1200,
          durMs: 2000,
          tps: 85,
          live: false,
          endContextTokens: 90_200,
          contextDeltaTokens: 12_400
        },
        {
          turnIndex: 1,
          startedAt: t0 - 60_000,
          endedAt: t0 - 57_000,
          input: 5_000,
          cached: 72_000,
          cacheWrite: 0,
          output: 800,
          reasoning: 0,
          ttftMs: 700,
          genMs: 1200,
          durMs: 1900,
          tps: 85,
          live: false,
          endContextTokens: 77_800,
          contextDeltaTokens: 3_200 // < 10k -> hidden pill, surfaced in tooltip
        }
      ]
    }
    const health = computeCacheHealth(sess, { nowMs: t0 + 60_000, cacheTtlMinutes: 5, compactRecommendK: 120 })
    const makePayload = (lang: 'en' | 'zh', s: SessionMetrics | null): MetricsStatePayload => ({
      updatedAt: t0 + 60_000,
      focusedWorkspace: null,
      config: makeDefaultConfig({ language: lang }),
      resolvedLanguage: lang,
      selectedKey: s?.key || null,
      pinnedKey: null,
      followMode: 'workspace-recent',
      active: s,
      cacheHealth: health,
      sessions: s ? [s] : [],
      collapsedSections: [],
      statusBarText: formatStatusBarText(s, 'session', false, lang, health),
      statusBarTone: 'accent'
    })

    // EN mode
    ui.render(makePayload('en', sess), { immediate: true })
    const rows = getEl('turnList').children
    assert.equal(rows.length, 4)

    // Turn 4: -48.2k compact shrink pill
    assert.equal(rows[0]._refs.deltaBadge.style.display, 'inline-flex')
    assert.equal(rows[0]._refs.deltaBadge.textContent, '-48.2k')
    assert.equal(rows[0]._refs.deltaBadge.className, 'turn-delta-badge is-shrink')
    assert.match(rows[0]._refs.deltaBadge.title, /Net context change -48\.2k tokens/)
    assert.doesNotMatch(rows[0]._refs.deltaBadge.title, CJK_RE)

    // Turn 3: +38.5k warning surge pill + honest "Likely miss" badge
    assert.equal(rows[1]._refs.deltaBadge.style.display, 'inline-flex')
    assert.equal(rows[1]._refs.deltaBadge.textContent, '+38.5k')
    assert.equal(rows[1]._refs.deltaBadge.className, 'turn-delta-badge is-surge')
    assert.equal(rows[1]._refs.coldBadge.textContent, 'Likely miss 45.0k')
    assert.match(rows[1]._refs.coldBadge.title, /Inferred from a sharp drop/)
    assert.doesNotMatch(rows[1]._refs.coldBadge.title, CJK_RE)

    // Turn 2: +12.4k subtle growth pill
    assert.equal(rows[2]._refs.deltaBadge.style.display, 'inline-flex')
    assert.equal(rows[2]._refs.deltaBadge.textContent, '+12.4k')
    assert.equal(rows[2]._refs.deltaBadge.className, 'turn-delta-badge is-grow')

    // Turn 1: +3.2k (< 10k) hidden pill, tooltip preserved on tokWrap
    assert.equal(rows[3]._refs.deltaBadge.style.display, 'none')
    assert.match(rows[3]._refs.tokWrap.title, /Net context change \+3\.2k tokens/)

    // Logged-only Context Window bar: 80.5k / 200.0k (40%) -> normal tint
    assert.equal(getEl('contextWindowRow').style.display, 'flex')
    assert.equal(getEl('contextWindowRow').className, 'ctx-window-row')
    assert.equal(getEl('contextWindowVal').textContent, '80.5k / 200.0k (40%)')
    assert.equal(getEl('contextWindowFill').style.width, '40%')
    assert.doesNotMatch(getEl('contextWindowRow').title, CJK_RE)

    // >= 75% warning tint, >= 85% danger tint
    ui.render(
      makePayload('en', {
        ...sess,
        latestTurn: { ...sess.latestTurn!, endContextTokens: 156_000 }
      }),
      { immediate: true }
    )
    assert.equal(getEl('contextWindowRow').className, 'ctx-window-row is-warn')
    assert.equal(getEl('contextWindowVal').textContent, '156.0k / 200.0k (78%)')

    ui.render(
      makePayload('en', {
        ...sess,
        latestTurn: { ...sess.latestTurn!, endContextTokens: 180_000 }
      }),
      { immediate: true }
    )
    assert.equal(getEl('contextWindowRow').className, 'ctx-window-row is-danger')
    assert.equal(getEl('contextWindowVal').textContent, '180.0k / 200.0k (90%)')

    // ZH mode copy
    ui.render(makePayload('zh', sess), { immediate: true })
    assert.equal(rows[1]._refs.coldBadge.textContent, '疑似未命中 45.0k')
    assert.match(rows[1]._refs.coldBadge.title, /推断/)
    assert.match(rows[1]._refs.deltaBadge.title, /本轮上下文净增 \+38\.5k/)
    assert.match(rows[0]._refs.deltaBadge.title, /本轮上下文净减 -48\.2k/)
    assert.match(getEl('contextWindowRow').title, /会话日志上报/)

    // Session without logged contextWindowTokens -> hides contextWindowRow completely
    const noWindow = { ...sess }
    delete noWindow.contextWindowTokens
    ui.render(makePayload('en', noWindow), { immediate: true })
    assert.equal(getEl('contextWindowRow').style.display, 'none')
  } finally {
    ui.disposePanel()
  }
})

test('Collapsible panel sections persist via orca.storage, sync via onDidChange, and survive cacheHealth re-renders', async () => {
  assert.deepEqual(normalizeCollapsedSections(['sessions', 'invalid', 'controls', 'sessions']), [
    'controls',
    'sessions'
  ])
  assert.deepEqual(ALL_COLLAPSIBLE_SECTIONS, ['controls', 'cacheHealth', 'turns', 'sessions'])

  // 1. Worker storage persistence + broadcast + onDidChange sync
  const storageMap = new Map<string, unknown>([['ui.collapsedSections', ['controls']]])
  const storageListeners: Array<(change: { key: string }) => void> = []
  const rpcHandlers = new Map<string, (input: unknown) => Promise<unknown>>()
  const postedStates: MetricsStatePayload[] = []

  const settingsStore: Record<string, unknown> = {
    language: 'en',
    enableAntigravity: false,
    enableClaude: false,
    enableCodex: false,
    enableOpenCode: false,
    enableGemini: false,
    enablePi: false,
    enableHermes: false
  }
  const mockOrca: any = {
    api: { major: 1, minor: 10 },
    settings: {
      get: async () => ({ ...settingsStore }),
      set: async (k: string, v: unknown) => {
        settingsStore[k] = v
      },
      onDidChange: () => ({ dispose() {} })
    },
    storage: {
      get: async (k: string) => (storageMap.has(k) ? storageMap.get(k) : null),
      set: async (k: string, v: unknown) => {
        storageMap.set(k, v)
      },
      onDidChange: (fn: (change: { key: string }) => void) => {
        storageListeners.push(fn)
        return { dispose() {} }
      }
    },
    panels: {
      handle: (name: string, fn: (input: unknown) => Promise<unknown>) => {
        rpcHandlers.set(name, fn)
        return { dispose() {} }
      },
      post: (event: string, payload: unknown) => {
        if (event === 'metrics.updated') postedStates.push(payload as MetricsStatePayload)
      }
    },
    commands: { register: () => ({ dispose() {} }) },
    events: { on: () => ({ dispose() {} }) },
    host: {
      has: (m: string) => m === 'statusBar.update',
      call: async () => ({ ok: true })
    },
    log: () => undefined
  }

  activate(mockOrca)
  try {
    const getState = rpcHandlers.get('getState')!
    const setCollapsed = rpcHandlers.get('setCollapsedSections')!
    assert.ok(setCollapsed)

    const initial = (await getState(undefined)) as MetricsStatePayload
    assert.deepEqual(initial.collapsedSections, ['controls'])

    const updated = (await setCollapsed({
      collapsedSections: ['cacheHealth', 'turns', 'bogus']
    })) as MetricsStatePayload
    assert.deepEqual(updated.collapsedSections, ['cacheHealth', 'turns'])
    assert.deepEqual(storageMap.get('ui.collapsedSections'), ['cacheHealth', 'turns'])

    // External storage change (e.g. another surface) triggers reload & broadcast
    storageMap.set('ui.collapsedSections', ['sessions'])
    for (const fn of storageListeners) fn({ key: 'ui.collapsedSections' })
    await new Promise((r) => setTimeout(r, 25))
    const lastBroadcast = postedStates[postedStates.length - 1]
    assert.deepEqual(lastBroadcast?.collapsedSections, ['sessions'])
  } finally {
    deactivate()
  }

  // 2. Panel UI collapse interactions, aria-expanded, chevron swap, auto-expand on chConfigBtn, and cacheHealth tick preservation
  const rpcCalls: Array<{ name: string; input: unknown }> = []
  const t0 = 1_700_000_000_000
  const sess: SessionMetrics = {
    key: 'claude:c1',
    source: 'claude',
    sessionId: 'c1',
    title: 'Collapse test',
    model: 'claude-sonnet-4-5',
    updatedAt: t0,
    running: false,
    turnCount: 2,
    totals: { input: 2000, cached: 58_000, cacheWrite: 0, output: 1000, reasoning: 0, totalTokens: 61_000, cachePct: 97 },
    latestTurn: {
      turnIndex: 2,
      startedAt: t0 - 2000,
      endedAt: t0,
      input: 1000,
      cached: 58_000,
      cacheWrite: 0,
      output: 1000,
      reasoning: 0,
      ttftMs: 800,
      genMs: 1200,
      durMs: 2000,
      tps: 80,
      live: false
    },
    latestContext: { input: 1000, cached: 58_000, cacheWrite: 0, output: 1000, reasoning: 0, totalTokens: 60_000, cachePct: 98 },
    avgTps: 80,
    avgTtftMs: 800,
    turns: []
  }
  const health = computeCacheHealth(sess, { nowMs: t0 + 60_000, cacheTtlMinutes: 5, compactRecommendK: 120 })
  let savedCollapsed: string[] = []
  const makeState = (): MetricsStatePayload => ({
    updatedAt: t0 + 60_000,
    focusedWorkspace: null,
    config: makeDefaultConfig(),
    resolvedLanguage: 'en',
    selectedKey: sess.key,
    pinnedKey: null,
    followMode: 'workspace-recent',
    active: sess,
    cacheHealth: health,
    sessions: [sess],
    collapsedSections: [...savedCollapsed] as any,
    statusBarText: formatStatusBarText(sess, 'session', false, 'en', health),
    statusBarTone: 'accent'
  })

  const { ui, getEl, ls } = createLivePanelHarness({
    rpcHandler: async (name, input: any) => {
      rpcCalls.push({ name, input })
      if (name === 'getState') return makeState()
      if (name === 'setCollapsedSections') {
        if (typeof input?.section === 'string' && typeof input?.collapsed === 'boolean') {
          const set = new Set(savedCollapsed)
          if (input.collapsed) set.add(input.section)
          else set.delete(input.section)
          savedCollapsed = normalizeCollapsedSections([...set])
        } else {
          savedCollapsed = normalizeCollapsedSections(input?.collapsedSections)
        }
        return makeState()
      }
      return { ok: true }
    }
  })

  try {
    await new Promise((r) => setTimeout(r, 20))
    // Default: all 4 sections expanded
    assert.deepEqual([...ui.getCollapsedSections()], [])
    assert.equal(getEl('turnsCollapseBtn').getAttribute('aria-expanded'), 'true')
    assert.equal(getEl('turnsCollapseBtn')._chevron.textContent, '▾')

    // Click to collapse cacheHealth & turns
    await getEl('cacheHealthCollapseBtn').dispatch('click')
    await getEl('turnsCollapseBtn').dispatch('click')
    assert.deepEqual([...ui.getCollapsedSections()], ['cacheHealth', 'turns'])
    assert.equal(getEl('cacheHealthCard').classList.contains('is-collapsed'), true)
    assert.equal(getEl('cacheHealthCollapseBtn').getAttribute('aria-expanded'), 'false')
    assert.equal(getEl('cacheHealthCollapseBtn')._chevron.textContent, '▸')
    assert.equal(getEl('turnsSection').classList.contains('is-collapsed'), true)
    assert.equal(JSON.parse(ls.get('orca-turn-metrics:collapsedSections') || '[]').join(','), 'cacheHealth,turns')

    // Live 1s cacheHealth re-render MUST preserve is-collapsed on cacheHealthCard!
    ui.renderCacheHealth(health, t0 + 90_000)
    assert.equal(
      getEl('cacheHealthCard').className.includes('is-collapsed'),
      true,
      'renderCacheHealth must preserve is-collapsed class'
    )

    // Clicking chConfigBtn while cacheHealth is collapsed auto-expands cacheHealth so editor is visible
    await getEl('chConfigBtn').dispatch('click')
    await new Promise((r) => setTimeout(r, 10))
    assert.equal(ui.getCollapsedSections().includes('cacheHealth'), false)
    assert.equal(getEl('chConfigEditor').style.display, 'flex')

    // Verify setCollapsedSections RPC was called
    assert.ok(rpcCalls.some((c) => c.name === 'setCollapsedSections'))
  } finally {
    ui.disposePanel()
  }
})

test('v1.8.0 manifest keeps strictly unchanged read-only capabilities and status bar stays within 64/256 limits', () => {
  const repoDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
  const manifest = JSON.parse(fs.readFileSync(path.join(repoDir, 'orca-plugin.json'), 'utf8'))
  const pkg = JSON.parse(fs.readFileSync(path.join(repoDir, 'package.json'), 'utf8'))

  assert.equal(manifest.version, pkg.version)
  assert.match(manifest.version, /^1\.(?:8|9|10)\.\d+$/)
  const capKinds = (manifest.capabilities || []).map((c: any) => c.kind).sort()
  assert.deepEqual(capKinds, [
    'agent:read',
    'history:read',
    'settings:own',
    'storage:own',
    'workspace:read'
  ])

  const sample: SessionMetrics = {
    key: 'codex:s-bar',
    source: 'codex',
    sessionId: 's-bar',
    title: 'Bar check',
    model: 'gpt-5-codex',
    updatedAt: Date.now(),
    running: false,
    turnCount: 12,
    contextWindowTokens: 200_000,
    totals: { input: 20_000, cached: 180_000, cacheWrite: 0, output: 10_000, reasoning: 4_000, totalTokens: 210_000, cachePct: 90 },
    latestTurn: {
      turnIndex: 12,
      startedAt: Date.now() - 4000,
      endedAt: Date.now(),
      input: 1000,
      cached: 79_000,
      cacheWrite: 0,
      output: 1200,
      reasoning: 600,
      ttftMs: 1400,
      genMs: 2000,
      durMs: 3400,
      tps: 112.5,
      live: false,
      endContextTokens: 80_600,
      contextDeltaTokens: 32_000
    },
    latestContext: { input: 1000, cached: 79_000, cacheWrite: 0, output: 1200, reasoning: 600, totalTokens: 81_200, cachePct: 99 },
    avgTps: 112.5,
    avgTtftMs: 1400,
    turns: []
  }

  for (const preset of ['minimal', 'standard', 'full', 'custom'] as const) {
    for (const lang of ['en', 'zh'] as const) {
      const text = formatStatusBarText(sample, 'session', true, lang, null, preset, DEFAULT_STATUS_BAR_SECTIONS)
      assert.ok(text.length <= STATUS_BAR_TEXT_MAX_LEN, `Status bar > 64: ${text}`)
      if (lang === 'en') assert.doesNotMatch(text, CJK_RE)

      const tip = buildStatusBarTooltip(sample, 'session', 'focused-session', 'sidebar', 'demo', lang, null)
      assert.ok(tip.length <= STATUS_BAR_TOOLTIP_MAX_LEN, `Tooltip > 256: ${tip}`)
      if (lang === 'en') assert.doesNotMatch(tip, CJK_RE)
    }
  }
})

// =========================================================================
// Audit Regression Tests (Addressing All 18 Review Findings)
// =========================================================================

test('High #1: known provider never falls back to another agent session in discovery or selection', () => {
  const now = Date.now()
  const claudeSess: SessionMetrics = {
    key: 'claude:deadbeef-1234-5678-9999-aaaaaaaaaaaa',
    source: 'claude',
    sessionId: 'deadbeef-1234-5678-9999-aaaaaaaaaaaa',
    title: 'Claude session',
    cwd: '/repo',
    updatedAt: now,
    running: false,
    turnCount: 2,
    totals: { input: 1000, cached: 500, cacheWrite: 0, output: 200, reasoning: 0, totalTokens: 1700, cachePct: 33 },
    latestTurn: null,
    latestContext: null,
    avgTps: 50,
    avgTtftMs: 500,
    turns: []
  }

  // Focused hint specifies agent='codex' with prefix matching Claude's UUID -> MUST return empty-chat, not Claude!
  const resFocused = pickActiveSession([claudeSess], {
    pinnedKey: null,
    focusedPath: '/repo',
    hasFocusedWorkspace: true,
    workspaceSessionPrefixes: new Set(),
    focusedHint: {
      surface: 'chat',
      agent: 'codex',
      providerSessionId: 'deadbeef-123'
    }
  })
  assert.equal(resFocused.session, null)
  assert.equal(resFocused.followMode, 'empty-chat')

  // Active chat tab records activeTabProvider='codex' with native ID matching Claude -> MUST return empty-chat!
  const resActiveTab = pickActiveSession([claudeSess], {
    pinnedKey: null,
    focusedPath: '/repo',
    hasFocusedWorkspace: true,
    workspaceSessionPrefixes: new Set(),
    activeTabOrcaSessionId: 'orca-tab-codex',
    activeTabNativeIds: ['deadbeef-123'],
    activeTabProvider: 'codex'
  })
  assert.equal(resActiveTab.session, null)
  assert.equal(resActiveTab.followMode, 'empty-chat')
})

test('High #2: exact ID wins globally over newer prefix collisions (ses_rec_1 vs ses_rec_199) in OpenCode, Hermes & selection, and ambiguous prefixes / full pins stay strict', async () => {
  const { DatabaseSync } = req('node:sqlite')
  await withTempDir(async (dir) => {
    const baseMs = Date.now() - 600_000

    // 1) OpenCode DB with 210 sessions: ses_rec_1 .. ses_rec_210 (ses_rec_199 is newer than ses_rec_1)
    const ocDbPath = path.join(dir, 'opencode.db')
    const ocDb = new DatabaseSync(ocDbPath)
    ocDb.exec(`
      CREATE TABLE session (id TEXT PRIMARY KEY, directory TEXT, title TEXT, model TEXT, time_created INTEGER, time_updated INTEGER, time_busy INTEGER, time_idle INTEGER);
      CREATE TABLE message (id TEXT PRIMARY KEY, session_id TEXT, type TEXT, time_created INTEGER, time_updated INTEGER, data TEXT);
    `)
    const insOcSess = ocDb.prepare('INSERT INTO session VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
    const insOcMsg = ocDb.prepare('INSERT INTO message VALUES (?, ?, ?, ?, ?, ?)')
    for (let i = 1; i <= 210; i++) {
      const id = `ses_rec_${i}`
      const t = baseMs + i * 1000
      insOcSess.run(id, '/repo', `OC ${i}`, 'gpt-5', t, t, null, t + 500)
      insOcMsg.run(
        `msg_${i}`,
        id,
        'assistant',
        t,
        t + 500,
        JSON.stringify({
          role: 'assistant',
          modelID: 'gpt-5',
          time: { created: t, completed: t + 500 },
          tokens: { input: 500, output: 100, reasoning: 0, cache: { read: 500, write: 0 } }
        })
      )
    }
    ocDb.close()

    const ocExact = scanOpenCodeSessions(dir, ocDbPath, 24, 30 * 86_400_000, {
      exactIds: ['ses_rec_1']
    })
    assert.ok(
      ocExact.some((s) => s.sessionId === 'ses_rec_1'),
      'OpenCode exact lookup for ses_rec_1 must not be suppressed by newer ses_rec_199'
    )
    const ocFlex = scanOpenCodeSessions(dir, ocDbPath, 24, 30 * 86_400_000, ['ses_rec_1'])
    assert.ok(
      ocFlex.some((s) => s.sessionId === 'ses_rec_1'),
      'OpenCode flexible lookup for ses_rec_1 must also fetch exact ses_rec_1 despite newer ses_rec_199'
    )

    // Pinning opencode:ses_rec_1 picks exact ses_rec_1 (not ses_rec_199)
    const pickedPin = pickActiveSession(ocExact, {
      pinnedKey: 'opencode:ses_rec_1',
      workspaceSessionPrefixes: new Set()
    })
    assert.equal(pickedPin.session?.sessionId, 'ses_rec_1')
    assert.equal(pickedPin.followMode, 'pinned')

    // Full pin for non-existent ses_rec_1 when only ses_rec_199..ses_rec_210 exist must NOT prefix-expand!
    const ocWithout1 = ocExact.filter((s) => s.sessionId !== 'ses_rec_1')
    const pickedMissingPin = pickActiveSession(ocWithout1, {
      pinnedKey: 'opencode:ses_rec_1',
      workspaceSessionPrefixes: new Set(),
      hasFocusedWorkspace: true
    })
    assert.notEqual(pickedMissingPin.session?.sessionId, 'ses_rec_199')

    // 2) Hermes DB with 210 sessions: ses_rec_1 .. ses_rec_210
    clearHermesFileCaches()
    const hmDbPath = path.join(dir, 'state.db')
    const hmDb = new DatabaseSync(hmDbPath)
    hmDb.exec(`
      CREATE TABLE sessions (
        id TEXT PRIMARY KEY, source TEXT, model TEXT, title TEXT,
        started_at REAL, ended_at REAL, message_count INTEGER,
        input_tokens INTEGER, output_tokens INTEGER, cache_read_tokens INTEGER, cache_write_tokens INTEGER
      );
      CREATE TABLE messages (
        id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT, role TEXT, content TEXT,
        timestamp REAL, token_count INTEGER, finish_reason TEXT
      );
    `)
    const insHmSess = hmDb.prepare('INSERT INTO sessions VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
    const insHmMsg = hmDb.prepare('INSERT INTO messages (session_id, role, content, timestamp, token_count, finish_reason) VALUES (?, ?, ?, ?, ?, ?)')
    for (let i = 1; i <= 210; i++) {
      const id = `ses_rec_${i}`
      const tSec = (baseMs + i * 1000) / 1000
      insHmSess.run(id, 'cli', 'gpt-5', `Hermes ${i}`, tSec, tSec + 1, 2, 1000, 200, 500, 0)
      insHmMsg.run(id, 'user', `Prompt ${i}`, tSec, 0, null)
      insHmMsg.run(id, 'assistant', `Reply ${i}`, tSec + 1, 200, 'stop')
    }
    hmDb.close()

    const hmExact = scanHermesSessions(dir, hmDbPath, 24, 30 * 86_400_000, {
      exactIds: ['ses_rec_1']
    })
    assert.ok(
      hmExact.some((s) => s.sessionId === 'ses_rec_1'),
      'Hermes exact lookup for ses_rec_1 must not be suppressed by newer ses_rec_199'
    )
    const hmFlex = scanHermesSessions(dir, hmDbPath, 24, 30 * 86_400_000, ['ses_rec_1'])
    assert.ok(
      hmFlex.some((s) => s.sessionId === 'ses_rec_1'),
      'Hermes flexible lookup for ses_rec_1 must also fetch exact ses_rec_1 despite newer ses_rec_199'
    )

    // 3) Ambiguous prefix matching 2 sessions returns empty-chat instead of arbitrary pick
    const mk = (id: string): SessionMetrics => ({
      key: `codex:${id}`,
      source: 'codex',
      sessionId: id,
      title: id,
      cwd: '/repo',
      updatedAt: baseMs,
      running: false,
      turnCount: 1,
      totals: { input: 100, cached: 0, cacheWrite: 0, output: 20, reasoning: 0, totalTokens: 120, cachePct: 0 },
      latestTurn: null,
      latestContext: null,
      avgTps: null,
      avgTtftMs: null,
      turns: []
    })
    const ambigRes = pickActiveSession([mk('abc12345-first'), mk('abc12345-second')], {
      pinnedKey: null,
      focusedPath: '/repo',
      hasFocusedWorkspace: true,
      workspaceSessionPrefixes: new Set(),
      focusedHint: { surface: 'chat', agent: 'codex', providerSessionId: 'abc12345' }
    })
    assert.equal(ambigRes.session, null)
    assert.equal(ambigRes.followMode, 'empty-chat')
  })
})

test('Medium #3: same-tab activeTabNativeIds resolve with focusedHint, and worker discovers rank #25+ working terminal without breaking empty-chat isolation', async () => {
  const now = Date.now()
  const targetSess: SessionMetrics = {
    key: 'codex:native-codex-uuid-999',
    source: 'codex',
    sessionId: 'native-codex-uuid-999',
    title: 'Active tab session',
    cwd: '/repo',
    updatedAt: now - 5000,
    running: false,
    turnCount: 3,
    totals: { input: 2000, cached: 8000, cacheWrite: 0, output: 500, reasoning: 0, totalTokens: 10500, cachePct: 80 },
    latestTurn: null,
    latestContext: null,
    avgTps: 60,
    avgTtftMs: 700,
    turns: []
  }

  // focusedHint has only orcaSessionId (no providerSessionId) matching activeTabOrcaSessionId -> resolves via activeTabNativeIds!
  const picked = pickActiveSession([targetSess], {
    pinnedKey: null,
    focusedPath: '/repo',
    hasFocusedWorkspace: true,
    workspaceSessionPrefixes: new Set(),
    activeTabOrcaSessionId: 'orca-chat-77',
    activeTabNativeIds: ['native-codex-uuid-999'],
    activeTabProvider: 'codex',
    focusedHint: {
      surface: 'chat',
      orcaSessionId: 'orca-chat-77',
      agent: 'codex'
    }
  })
  assert.equal(picked.session?.key, targetSess.key)
  assert.equal(picked.followMode, 'focused-session')

  // Worker discovers a rank #25+ working Gemini terminal from agents.list when no stronger focus exists
  await withTempDir(async (dir) => {
    clearGeminiCache()
    const chatsDir = path.join(dir, '.gemini', 'tmp', 'proj', 'chats')
    fs.mkdirSync(chatsDir, { recursive: true })
    const oldMs = now - 90_000
    const writeGem = (file: string, id: string, mtimeMs: number) => {
      fs.writeFileSync(
        file,
        JSON.stringify({
          sessionId: id,
          messages: [
            { type: 'user', content: `Work on ${id}`, timestamp: new Date(mtimeMs - 2000).toISOString() },
            {
              type: 'gemini',
              model: 'gemini-2.5-pro',
              timestamp: new Date(mtimeMs).toISOString(),
              tokens: { input: 1000, cached: 500, output: 120, thoughts: 20 }
            }
          ]
        }),
        'utf8'
      )
      fs.utimesSync(file, mtimeMs / 1000, mtimeMs / 1000)
    }
    const targetId = 'gem-working-rank25-id'
    writeGem(path.join(chatsDir, `session-2026-01-01T00-00-${targetId}.json`), targetId, oldMs)
    for (let i = 1; i <= 26; i++) {
      const id = `gem-newer-${String(i).padStart(3, '0')}`
      writeGem(path.join(chatsDir, `session-2026-01-02T00-00-${id}.json`), id, now - 60_000 + i * 1000)
    }

    const prevHome = process.env.HOME
    const prevUserProfile = process.env.USERPROFILE
    process.env.HOME = dir
    process.env.USERPROFILE = dir
    const rpcHandlers = new Map<string, (input?: unknown) => Promise<unknown>>()
    try {
      activate({
        log: () => undefined,
        settings: {
          get: async () => ({
            enableAntigravity: false,
            enableClaude: false,
            enableCodex: false,
            enableOpenCode: false,
            enableGemini: true,
            enablePi: false,
            enableHermes: false
          }),
          set: async () => undefined,
          onDidChange: () => ({ dispose() {} })
        },
        storage: {
          get: async () => [],
          set: async () => undefined,
          onDidChange: () => ({ dispose() {} })
        },
        panels: {
          post: () => undefined,
          handle: (name: string, fn: any) => {
            rpcHandlers.set(name, fn)
            return { dispose() {} }
          }
        },
        commands: { register: () => ({ dispose() {} }) },
        events: { on: () => ({ dispose() {} }) },
        host: {
          has: (m: string) =>
            m === 'workspace.readContext' || m === 'workspace.list' || m === 'agents.list',
          call: async (m: string) => {
            if (m === 'workspace.readContext') {
              return { workspaceId: 'ws-work', displayName: 'Work' }
            }
            if (m === 'workspace.list') {
              return { workspaces: [{ id: 'ws-work', name: 'Work', path: '/work' }] }
            }
            if (m === 'agents.list') {
              return {
                agents: [
                  {
                    workspaceId: 'ws-work',
                    terminalId: 'term-9',
                    sessionId: targetId,
                    agent: 'gemini',
                    state: 'working'
                  }
                ]
              }
            }
            return null
          }
        }
      } as any)

      const state = (await rpcHandlers.get('getState')!()) as MetricsStatePayload
      assert.equal(state.active?.sessionId, targetId)
      assert.equal(state.followMode, 'workspace-active')
    } finally {
      deactivate()
      if (prevHome === undefined) delete process.env.HOME
      else process.env.HOME = prevHome
      if (prevUserProfile === undefined) delete process.env.USERPROFILE
      else process.env.USERPROFILE = prevUserProfile
    }
  })
})

test('Medium #4: pi header UUID alias and noncanonical Gemini/Hermes filenames resolve at rank #25+', async () => {
  await withTempDir(async (dir) => {
    const now = Date.now()
    const oldMs = now - 600_000

    // 1) pi: filename has timestamp_stem, header has distinct UUID -> resolves by header UUID and 12-char prefix
    clearPiCache()
    const piDir = path.join(dir, '.pi', 'agent', 'sessions', 'proj')
    fs.mkdirSync(piDir, { recursive: true })
    const headerUuid = '11223344-5566-7788-99aa-bbccddeeff00'
    const piTargetFile = path.join(piDir, '2026-01-01T00-00-00Z_custom-stem-file.jsonl')
    fs.writeFileSync(
      piTargetFile,
      [
        JSON.stringify({ type: 'session', id: headerUuid, cwd: '/repo', timestamp: new Date(oldMs).toISOString() }),
        JSON.stringify({ type: 'message', timestamp: new Date(oldMs + 1000).toISOString(), message: { role: 'user', content: 'Fix pi alias' } }),
        JSON.stringify({
          type: 'message',
          timestamp: new Date(oldMs + 2000).toISOString(),
          message: { role: 'assistant', model: 'claude-sonnet-4-6', usage: { input: 500, cacheRead: 200, output: 80 } }
        })
      ].join('\n') + '\n',
      'utf8'
    )
    fs.utimesSync(piTargetFile, oldMs / 1000, oldMs / 1000)
    for (let i = 1; i <= 25; i++) {
      const f = path.join(piDir, `2026-01-02T00-00-${String(i).padStart(2, '0')}Z_pi-new-${i}.jsonl`)
      const t = now - 60_000 + i * 1000
      fs.writeFileSync(
        f,
        [
          JSON.stringify({ type: 'session', id: `pi-new-${i}`, cwd: '/repo', timestamp: new Date(t).toISOString() }),
          JSON.stringify({ type: 'message', timestamp: new Date(t + 500).toISOString(), message: { role: 'user', content: `New ${i}` } }),
          JSON.stringify({ type: 'message', timestamp: new Date(t + 1000).toISOString(), message: { role: 'assistant', model: 'claude-sonnet-4-6', usage: { input: 100, output: 20 } } })
        ].join('\n') + '\n',
        'utf8'
      )
      fs.utimesSync(f, t / 1000, t / 1000)
    }

    const piFound = scanPiSessions(dir, piDir, 24, 30 * 86_400_000, [headerUuid])
    const piSess = piFound.find((s) => s.sessionIdAliases?.includes(headerUuid) || s.sessionId === headerUuid)
    assert.ok(piSess, 'pi rank #25 file should be found via header UUID')
    const piPicked = pickActiveSession(piFound, {
      pinnedKey: null,
      focusedPath: '/repo',
      hasFocusedWorkspace: true,
      workspaceSessionPrefixes: new Set(),
      focusedHint: { surface: 'terminal', agent: 'pi', providerSessionId: headerUuid.slice(0, 12) }
    })
    assert.equal(piPicked.session?.key, piSess.key)

    // 2) Gemini noncanonical filename export.json at rank #25 resolves on cold start AND warm re-lookup
    clearGeminiCache()
    const gemDir = path.join(dir, '.gemini', 'tmp', 'p', 'chats')
    fs.mkdirSync(gemDir, { recursive: true })
    const gemInternalId = 'gem-internal-custom-8899'
    const gemExport = path.join(gemDir, 'export.json')
    fs.writeFileSync(
      gemExport,
      JSON.stringify({
        sessionId: gemInternalId,
        messages: [
          { type: 'user', content: 'Gemini export chat', timestamp: new Date(oldMs).toISOString() },
          { type: 'gemini', model: 'gemini-2.5-pro', timestamp: new Date(oldMs + 1000).toISOString(), tokens: { input: 600, cached: 100, output: 90 } }
        ]
      }),
      'utf8'
    )
    fs.utimesSync(gemExport, oldMs / 1000, oldMs / 1000)
    for (let i = 1; i <= 25; i++) {
      const f = path.join(gemDir, `session-2026-01-02T00-00-gemnew${String(i).padStart(2, '0')}.json`)
      const t = now - 60_000 + i * 1000
      fs.writeFileSync(
        f,
        JSON.stringify({
          sessionId: `gemnew${String(i).padStart(2, '0')}`,
          messages: [
            { type: 'user', content: `Gem ${i}`, timestamp: new Date(t).toISOString() },
            { type: 'gemini', model: 'gemini-2.5-pro', timestamp: new Date(t + 500).toISOString(), tokens: { input: 100, output: 20 } }
          ]
        }),
        'utf8'
      )
      fs.utimesSync(f, t / 1000, t / 1000)
    }
    const gemCold = scanGeminiSessions(dir, 24, 30 * 86_400_000, [gemInternalId])
    assert.ok(gemCold.some((s) => s.sessionId === gemInternalId), 'Gemini cold noncanonical export.json should resolve at rank #25')

    // 3) Hermes legacy noncanonical export.json at rank #25
    clearHermesFileCaches()
    const hmSessDir = path.join(dir, '.hermes', 'sessions')
    fs.mkdirSync(hmSessDir, { recursive: true })
    const hmInternalId = 'hermes-internal-legacy-7788'
    const hmExport = path.join(hmSessDir, 'export.json')
    fs.writeFileSync(
      hmExport,
      JSON.stringify({
        session_id: hmInternalId,
        model: 'gpt-5',
        messages: [
          { role: 'user', content: 'Legacy Hermes chat', timestamp: oldMs / 1000 },
          { role: 'assistant', content: 'Done', timestamp: (oldMs + 1000) / 1000, usage: { input_tokens: 400, output_tokens: 60 } }
        ]
      }),
      'utf8'
    )
    fs.utimesSync(hmExport, oldMs / 1000, oldMs / 1000)
    for (let i = 1; i <= 25; i++) {
      const f = path.join(hmSessDir, `session_new_${String(i).padStart(2, '0')}.json`)
      const t = now - 60_000 + i * 1000
      fs.writeFileSync(
        f,
        JSON.stringify({
          session_id: `hm_new_${i}`,
          model: 'gpt-5',
          messages: [
            { role: 'user', content: `New ${i}`, timestamp: t / 1000 },
            { role: 'assistant', content: 'Ok', timestamp: (t + 500) / 1000, usage: { input_tokens: 100, output_tokens: 20 } }
          ]
        }),
        'utf8'
      )
      fs.utimesSync(f, t / 1000, t / 1000)
    }
    const hmCold = scanHermesSessions(dir, hmSessDir, 24, 30 * 86_400_000, [hmInternalId])
    assert.ok(hmCold.some((s) => s.sessionId === hmInternalId), 'Hermes legacy noncanonical export.json should resolve at rank #25')
  })
})

test('Medium #5: discovery & miss caches bound stat calls on large directories and SQLite exact/prefix queries use index search', async () => {
  const { DatabaseSync } = req('node:sqlite')
  await withTempDir(async (dir) => {
    clearGeminiCache()
    const chatsDir = path.join(dir, '.gemini', 'tmp', 'big', 'chats')
    fs.mkdirSync(chatsDir, { recursive: true })
    const now = Date.now()
    for (let i = 1; i <= 260; i++) {
      const f = path.join(chatsDir, `session-2026-01-01T00-00-bulk${String(i).padStart(4, '0')}.json`)
      fs.writeFileSync(
        f,
        JSON.stringify({
          sessionId: `bulk${String(i).padStart(4, '0')}`,
          messages: [
            { type: 'user', content: `Msg ${i}`, timestamp: new Date(now - i * 1000).toISOString() },
            { type: 'gemini', model: 'gemini-2.5-pro', timestamp: new Date(now - i * 1000 + 200).toISOString(), tokens: { input: 50, output: 10 } }
          ]
        }),
        'utf8'
      )
    }

    // Warm scan (populates discovery cache + miss cache for nonexistent ID)
    scanGeminiSessions(dir, 12, 30 * 86_400_000, ['nonexistent-session-xyz'])

    // Measure statSync calls on 2nd poll with the same miss
    let statCalls = 0
    const origStatSync = fs.statSync
    ;(fs as any).statSync = function (...args: any[]) {
      statCalls++
      return (origStatSync as any).apply(fs, args)
    }
    try {
      scanGeminiSessions(dir, 12, 30 * 86_400_000, ['nonexistent-session-xyz'])
    } finally {
      ;(fs as any).statSync = origStatSync
    }
    assert.ok(
      statCalls < 60,
      `Cached poll over 260 files with repeated miss should do bounded stat calls (got ${statCalls})`
    )

    // Verify SQLite EXPLAIN QUERY PLAN for indexed exact and prefix range queries
    const dbPath = path.join(dir, 'plan.db')
    const db = new DatabaseSync(dbPath)
    db.exec('CREATE TABLE session (id TEXT PRIMARY KEY, title TEXT)')
    for (let i = 0; i < 50; i++) {
      db.prepare('INSERT INTO session VALUES (?, ?)').run(`ses_abc_${i}`, `T${i}`)
    }
    const exactPlan = db
      .prepare('EXPLAIN QUERY PLAN SELECT id FROM session WHERE id IN (?)')
      .all('ses_abc_1')
      .map((r: any) => String(r.detail || ''))
      .join(' ')
    const upper = sqlPrefixUpperBound('ses_abc_')!
    const prefixPlan = db
      .prepare('EXPLAIN QUERY PLAN SELECT id FROM session WHERE id >= ? AND id < ? ORDER BY id ASC LIMIT 2')
      .all('ses_abc_', upper)
      .map((r: any) => String(r.detail || ''))
      .join(' ')
    db.close()

    assert.match(exactPlan, /SEARCH/i, `Exact query should use index SEARCH: ${exactPlan}`)
    assert.doesNotMatch(exactPlan, /\bSCAN\b/i, `Exact query must not table SCAN: ${exactPlan}`)
    assert.match(prefixPlan, /SEARCH/i, `Prefix range query should use index SEARCH: ${prefixPlan}`)
    assert.doesNotMatch(prefixPlan, /\bSCAN\b/i, `Prefix range query must not table SCAN: ${prefixPlan}`)
  })
})

test('Medium #6 & Low #13, #14: linear-time title denoising preserves technical brackets/tags and scans multi-block content across adapters', async () => {
  // #6: Pathological unclosed [Image + 8000 spaces must complete in linear time (<50ms)
  const tStart = performance.now()
  const evil = '[Image' + ' '.repeat(8000) + 'trailing'
  extractCleanSessionTitle(evil)
  const elapsedMs = performance.now() - tStart
  assert.ok(elapsedMs < 50, `Linear-time bracket scan should take <50ms (took ${elapsedMs.toFixed(1)}ms)`)

  // #13: Legitimate titles with brackets or literal <USER_REQUEST> stay intact
  assert.equal(
    extractCleanSessionTitle('[ContextMenu] right click menu fails'),
    '[ContextMenu] right click menu fails'
  )
  assert.equal(
    extractCleanSessionTitle('[FileNotFoundError] 如何处理？'),
    '[FileNotFoundError] 如何处理？'
  )
  assert.equal(
    extractCleanSessionTitle('Why does <USER_REQUEST> disappear?'),
    'Why does <USER_REQUEST> disappear?'
  )
  // Bootstrap noise after [Orca: ...] prefix is rejected
  assert.equal(
    extractCleanSessionTitle('[Orca: ctx_123]\nYou are working inside Orca, a multi-agent IDE. You are a dispatched worker.'),
    null
  )
  // Real user text after [Orca rules update...] wrapper is preserved
  assert.equal(
    extractCleanSessionTitle('[Orca rules update: keep it clean]\nFix login redirect bug'),
    'Fix login redirect bug'
  )

  // #14: Multi-block non-tool extraction skips noisy block 1 and extracts real text from block 2 without altering turnCount
  await withTempDir((dir) => {
    const now = Date.now()
    // Claude multi-block
    clearClaudeCache()
    const claudeFile = path.join(dir, 'claude-multi.jsonl')
    fs.writeFileSync(
      claudeFile,
      [
        JSON.stringify({
          type: 'user',
          cwd: '/repo',
          timestamp: new Date(now - 2000).toISOString(),
          message: {
            role: 'user',
            content: [
              { type: 'text', text: '[Orca: bootstrap]' },
              { type: 'text', text: '[FileNotFoundError] 如何处理？' }
            ]
          }
        }),
        JSON.stringify({
          type: 'assistant',
          timestamp: new Date(now - 1000).toISOString(),
          message: {
            role: 'assistant',
            model: 'claude-sonnet-4-6',
            usage: { input_tokens: 400, cache_read_input_tokens: 100, output_tokens: 80 }
          }
        })
      ].join('\n') + '\n',
      'utf8'
    )
    const cSess = parseClaudeFile(claudeFile, now)
    assert.equal(cSess?.title, '[FileNotFoundError] 如何处理？')
    assert.equal(cSess?.turnCount, 1)

    // pi multi-block
    clearPiCache()
    const piFile = path.join(dir, '2026-01-01T00-00-00Z_pi-multi.jsonl')
    fs.writeFileSync(
      piFile,
      [
        JSON.stringify({ type: 'session', id: 'pi-multi-1', cwd: '/repo', timestamp: new Date(now - 3000).toISOString() }),
        JSON.stringify({
          type: 'message',
          timestamp: new Date(now - 2000).toISOString(),
          message: {
            role: 'user',
            content: [
              { type: 'text', text: '>>>' },
              { type: 'text', text: 'Real pi second block prompt' }
            ]
          }
        }),
        JSON.stringify({
          type: 'message',
          timestamp: new Date(now - 1000).toISOString(),
          message: { role: 'assistant', model: 'claude-sonnet-4-6', usage: { input: 300, output: 50 } }
        })
      ].join('\n') + '\n',
      'utf8'
    )
    const pSess = parsePiFile(piFile, now)
    assert.equal(pSess?.title, 'Real pi second block prompt')
    assert.equal(pSess?.turnCount, 1)

    // Gemini multi-part
    clearGeminiCache()
    const gemFile = path.join(dir, 'gem-multi.json')
    fs.writeFileSync(
      gemFile,
      JSON.stringify({
        sessionId: 'gem-multi-1',
        messages: [
          {
            type: 'user',
            content: [{ text: '<<<' }, { text: 'Real Gemini part 2 prompt' }],
            timestamp: new Date(now - 2000).toISOString()
          },
          {
            type: 'gemini',
            model: 'gemini-2.5-pro',
            timestamp: new Date(now - 1000).toISOString(),
            tokens: { input: 300, output: 50 }
          }
        ]
      }),
      'utf8'
    )
    const gSess = parseGeminiFile(gemFile, now)
    assert.equal(gSess?.title, 'Real Gemini part 2 prompt')
    assert.equal(gSess?.turnCount, 1)
  })
})

test('Medium #7, #8, #9, #10 & Low #15: consecutive turns, output-only guard, A->B->A entry model, model-switch window clearing, Hermes synthetic suppression & SQLite window column', async () => {
  const { DatabaseSync } = req('node:sqlite')
  const t0 = Date.now() - 60_000

  // #7a: Sparse turn indices (turn 1 -> turn 3, missing turn 2) must omit delta & cache miss
  const sparseTurns: TurnMetric[] = [
    {
      turnIndex: 1,
      startedAt: t0,
      endedAt: t0 + 1000,
      model: 'claude-sonnet-4-6',
      input: 1000,
      cached: 50_000,
      cacheWrite: 0,
      output: 400,
      reasoning: 0,
      ttftMs: 500,
      genMs: 500,
      durMs: 1000,
      tps: 80,
      live: false,
      entryInput: 1000,
      entryCached: 50_000,
      entryCacheWrite: 0,
      endContextTokens: 51_400
    },
    {
      turnIndex: 3,
      startedAt: t0 + 10_000,
      endedAt: t0 + 11_000,
      model: 'claude-sonnet-4-6',
      input: 90_000,
      cached: 0,
      cacheWrite: 0,
      output: 500,
      reasoning: 0,
      ttftMs: 600,
      genMs: 400,
      durMs: 1000,
      tps: 90,
      live: false,
      entryInput: 90_000,
      entryCached: 0,
      entryCacheWrite: 0,
      endContextTokens: 90_500
    }
  ]
  annotateCacheExpiryTurns(sparseTurns)
  annotateTurnContextDeltas(sparseTurns)
  assert.equal(sparseTurns[1].cacheExpiredTokens, undefined, 'Sparse turn gap must not mark cacheExpiredTokens')
  assert.equal(sparseTurns[1].contextDeltaTokens, undefined, 'Sparse turn gap must not compute contextDeltaTokens')

  // #7b: Output-only turn (0 prompt tokens) must not record endContextTokens or bogus negative delta
  const outOnlySession = buildSessionMetrics({
    source: 'claude',
    sessionId: 'out-only',
    title: 'Output only test',
    updatedAt: t0 + 5000,
    running: false,
    turnCount: 2,
    steps: [
      { turnIndex: 1, startedAt: t0, endedAt: t0 + 1000, model: 'claude-sonnet-4-6', input: 2000, cached: 48_000, cacheWrite: 0, output: 500, reasoning: 0 },
      { turnIndex: 2, startedAt: t0 + 2000, endedAt: t0 + 3000, model: 'claude-sonnet-4-6', input: 0, cached: 0, cacheWrite: 0, output: 300, reasoning: 0 }
    ]
  })
  const turn2OutOnly = outOnlySession.turns.find((t) => t.turnIndex === 2)!
  assert.equal(turn2OutOnly.endContextTokens, undefined)
  assert.equal(turn2OutOnly.contextDeltaTokens, undefined)

  // #8: Multi-call A -> B -> A switch (turn 1 ends on A, turn 2 enters on B then ends on A) must NOT false-positive cacheExpiredTokens
  const abaSession = buildSessionMetrics({
    source: 'claude',
    sessionId: 'aba-switch',
    title: 'ABA switch',
    updatedAt: t0 + 15_000,
    running: false,
    turnCount: 2,
    steps: [
      { turnIndex: 1, startedAt: t0, endedAt: t0 + 1000, model: 'claude-sonnet-4-6', input: 1000, cached: 60_000, cacheWrite: 0, output: 300, reasoning: 0 },
      { turnIndex: 2, startedAt: t0 + 5000, endedAt: t0 + 6000, model: 'claude-opus-4-6', input: 62_000, cached: 0, cacheWrite: 0, output: 200, reasoning: 0 },
      { turnIndex: 2, startedAt: t0 + 7000, endedAt: t0 + 8000, model: 'claude-sonnet-4-6', input: 1000, cached: 62_000, cacheWrite: 0, output: 300, reasoning: 0 }
    ]
  })
  const abaTurn2 = abaSession.turns.find((t) => t.turnIndex === 2)!
  assert.equal(abaTurn2.entryModel, 'claude-opus-4-6')
  assert.equal(abaTurn2.endModel, 'claude-sonnet-4-6')
  assert.equal(abaTurn2.cacheExpiredTokens, undefined, 'A->B->A entry model switch must not flag cacheExpiredTokens')

  // #9: parsePositiveContextWindow rejects booleans/objects/non-numeric strings
  assert.equal(parsePositiveContextWindow(true), undefined)
  assert.equal(parsePositiveContextWindow('200k'), undefined)
  assert.equal(parsePositiveContextWindow(null), undefined)
  assert.equal(parsePositiveContextWindow(200_000), 200_000)

  await withTempDir((dir) => {
    // #9: Codex model switch clears old model's contextWindowTokens when new model has no fresh limit
    clearCodexCache()
    const codexFile = path.join(dir, 'codex-switch.jsonl')
    fs.writeFileSync(
      codexFile,
      [
        JSON.stringify({ timestamp: new Date(t0).toISOString(), type: 'session_meta', payload: { id: 'cdx-sw', cwd: '/repo' } }),
        JSON.stringify({ timestamp: new Date(t0 + 100).toISOString(), type: 'turn_context', payload: { model: 'gpt-5-codex', model_context_window: 200_000 } }),
        JSON.stringify({ timestamp: new Date(t0 + 200).toISOString(), type: 'event_msg', payload: { type: 'user_message', message: 'First turn' } }),
        JSON.stringify({
          timestamp: new Date(t0 + 1000).toISOString(),
          type: 'event_msg',
          payload: {
            type: 'token_count',
            info: {
              model_context_window: 200_000,
              total_token_usage: { input_tokens: 10_000, cached_input_tokens: 5000, output_tokens: 200 },
              last_token_usage: { input_tokens: 10_000, cached_input_tokens: 5000, output_tokens: 200 }
            }
          }
        }),
        JSON.stringify({ timestamp: new Date(t0 + 2000).toISOString(), type: 'turn_context', payload: { model: 'o3-mini' } }),
        JSON.stringify({ timestamp: new Date(t0 + 2100).toISOString(), type: 'event_msg', payload: { type: 'user_message', message: 'Second turn on new model' } }),
        JSON.stringify({
          timestamp: new Date(t0 + 3000).toISOString(),
          type: 'event_msg',
          payload: {
            type: 'token_count',
            info: {
              total_token_usage: { input_tokens: 22_000, cached_input_tokens: 5000, output_tokens: 400 },
              last_token_usage: { input_tokens: 12_000, cached_input_tokens: 0, output_tokens: 200 }
            }
          }
        })
      ].join('\n') + '\n',
      'utf8'
    )
    const cdxSess = parseCodexFile(codexFile, t0 + 3000)
    assert.equal(cdxSess?.model, 'o3-mini')
    assert.equal(cdxSess?.contextWindowTokens, undefined, 'Switching model without fresh limit must clear stale contextWindowTokens')

    // #10 & #15: Hermes SQLite with model_context_window column:
    // (a) weighted/aggregate session suppresses contextWindowTokens & sets hasMeasuredContext: false
    // (b) measured per-message usage session DOES extract sessions.model_context_window
    clearHermesFileCaches()
    const hmDbPath = path.join(dir, 'hermes-ctx.db')
    const db = new DatabaseSync(hmDbPath)
    db.exec(`
      CREATE TABLE sessions (
        id TEXT PRIMARY KEY, source TEXT, model TEXT, title TEXT,
        started_at REAL, ended_at REAL, message_count INTEGER,
        input_tokens INTEGER, output_tokens INTEGER, cache_read_tokens INTEGER, cache_write_tokens INTEGER,
        model_context_window INTEGER
      );
      CREATE TABLE messages (
        id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT, role TEXT, content TEXT,
        timestamp REAL, token_count INTEGER, finish_reason TEXT,
        input_tokens INTEGER, output_tokens INTEGER, cache_read_tokens INTEGER
      );
    `)
    const tsSec = t0 / 1000
    // (a) Weighted session: messages have NO per-message input_tokens/cache_read_tokens -> synthetic distributeByWeights
    db.prepare('INSERT INTO sessions VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').run(
      'hm-synth', 'cli', 'gpt-5', 'Synthetic session', tsSec, tsSec + 5, 2, 40_000, 1000, 10_000, 0, 200_000
    )
    db.prepare('INSERT INTO messages (session_id, role, content, timestamp, token_count, finish_reason) VALUES (?, ?, ?, ?, ?, ?)').run(
      'hm-synth', 'user', 'Hello synthetic', tsSec, 0, null
    )
    db.prepare('INSERT INTO messages (session_id, role, content, timestamp, token_count, finish_reason) VALUES (?, ?, ?, ?, ?, ?)').run(
      'hm-synth', 'assistant', 'Synthetic reply', tsSec + 5, 1000, 'stop'
    )
    // (b) Measured session: message has real input_tokens & cache_read_tokens
    db.prepare('INSERT INTO sessions VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').run(
      'hm-measured', 'cli', 'gpt-5', 'Measured session', tsSec, tsSec + 6, 2, 10_000, 500, 50_000, 0, 200_000
    )
    db.prepare('INSERT INTO messages (session_id, role, content, timestamp, token_count, finish_reason) VALUES (?, ?, ?, ?, ?, ?)').run(
      'hm-measured', 'user', 'Hello measured', tsSec, 0, null
    )
    db.prepare('INSERT INTO messages (session_id, role, content, timestamp, token_count, finish_reason, input_tokens, output_tokens, cache_read_tokens) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)').run(
      'hm-measured', 'assistant', 'Measured reply', tsSec + 6, 500, 'stop', 10_000, 500, 50_000
    )
    db.close()

    const hmSessions = scanHermesSessions(dir, hmDbPath, 10, 30 * 86_400_000)
    const synth = hmSessions.find((s) => s.sessionId === 'hm-synth')
    const measured = hmSessions.find((s) => s.sessionId === 'hm-measured')
    assert.ok(synth)
    assert.equal(synth.hasMeasuredContext, false)
    assert.equal(synth.contextWindowTokens, undefined, 'Synthetic/weighted Hermes session must suppress contextWindowTokens')
    assert.ok(measured)
    assert.equal(measured.contextWindowTokens, 200_000, 'Measured Hermes SQLite session must extract model_context_window')

    // (c) Hermes aggregate-only JSON suppresses contextWindowTokens & sets hasMeasuredContext: false
    const aggJson = path.join(dir, 'hm-agg.json')
    fs.writeFileSync(
      aggJson,
      JSON.stringify({
        session_id: 'hm-agg-json',
        model: 'gpt-5',
        model_context_window: 200_000,
        usage: { input_tokens: 50_000, output_tokens: 1000 },
        messages: [
          { role: 'user', content: 'Aggregate json', timestamp: tsSec },
          { role: 'assistant', content: 'Reply', timestamp: tsSec + 2 }
        ]
      }),
      'utf8'
    )
    const aggSess = parseHermesFile(aggJson, t0 + 2000)
    assert.ok(aggSess)
    assert.equal(aggSess.hasMeasuredContext, false)
    assert.equal(aggSess.contextWindowTokens, undefined)
  })
})

test('Medium #11, #12 & Low #16, #17: concurrent per-section collapse merge, storage failure rollback, failed initial read fallback, gear-on-collapsed, and consistent overage %', async () => {
  // 1) Worker tests: concurrent per-section merge, storage write failure (no commit/broadcast), and failed initial read
  let storedVal: unknown = ['turns']
  let failSet = false
  let failGet = false
  let setDelayMs = 0
  const broadcasts: any[] = []
  const rpcHandlers = new Map<string, (input?: unknown) => Promise<unknown>>()

  try {
    activate({
      log: () => undefined,
      settings: {
        get: async () => ({
          enableAntigravity: false,
          enableClaude: false,
          enableCodex: false,
          enableOpenCode: false,
          enableGemini: false,
          enablePi: false,
          enableHermes: false
        }),
        set: async () => undefined,
        onDidChange: () => ({ dispose() {} })
      },
      storage: {
        get: async () => {
          if (failGet) throw new Error('storage read failed')
          return storedVal
        },
        set: async (_k: string, v: unknown) => {
          if (setDelayMs > 0) await new Promise((r) => setTimeout(r, setDelayMs))
          if (failSet) throw new Error('disk full')
          storedVal = v
        },
        onDidChange: () => ({ dispose() {} })
      },
      panels: {
        post: (ev: string, payload: any) => {
          if (ev === 'metrics.updated') broadcasts.push(payload)
        },
        handle: (name: string, fn: any) => {
          rpcHandlers.set(name, fn)
          return { dispose() {} }
        }
      },
      commands: { register: () => ({ dispose() {} }) },
      events: { on: () => ({ dispose() {} }) },
      host: { has: () => false, call: async () => null }
    } as any)

    const initial = (await rpcHandlers.get('getState')!()) as MetricsStatePayload
    assert.deepEqual(initial.collapsedSections, ['turns'])

    // #11: Concurrent sidebar collapses 'controls' while popover expands 'turns' -> merges to ['controls']!
    setDelayMs = 15
    const [r1, r2] = (await Promise.all([
      rpcHandlers.get('setCollapsedSections')!({ section: 'controls', collapsed: true }),
      rpcHandlers.get('setCollapsedSections')!({ section: 'turns', collapsed: false })
    ])) as [MetricsStatePayload, MetricsStatePayload]
    assert.deepEqual(r1.collapsedSections, ['controls', 'turns'])
    assert.deepEqual(r2.collapsedSections, ['controls'])
    assert.deepEqual(storedVal, ['controls'])

    // #12: Storage write failure must reject WITHOUT committing or broadcasting failed state!
    setDelayMs = 0
    failSet = true
    const beforeBroadcastCount = broadcasts.length
    await assert.rejects(
      () => rpcHandlers.get('setCollapsedSections')!({ section: 'sessions', collapsed: true }),
      /disk full/
    )
    assert.equal(broadcasts.length, beforeBroadcastCount, 'Failed storage write must not broadcast')
    const afterFail = (await rpcHandlers.get('getState')!()) as MetricsStatePayload
    assert.deepEqual(afterFail.collapsedSections, ['controls'])
  } finally {
    deactivate()
  }

  // #12b: Failed initial storage.get omits collapsedSections from payload so panel keeps local fallback
  failGet = true
  failSet = false
  rpcHandlers.clear()
  try {
    activate({
      log: () => undefined,
      settings: {
        get: async () => ({
          enableAntigravity: false,
          enableClaude: false,
          enableCodex: false,
          enableOpenCode: false,
          enableGemini: false,
          enablePi: false,
          enableHermes: false
        }),
        set: async () => undefined,
        onDidChange: () => ({ dispose() {} })
      },
      storage: {
        get: async () => {
          throw new Error('storage offline')
        },
        set: async () => undefined,
        onDidChange: () => ({ dispose() {} })
      },
      panels: {
        post: () => undefined,
        handle: (name: string, fn: any) => {
          rpcHandlers.set(name, fn)
          return { dispose() {} }
        }
      },
      commands: { register: () => ({ dispose() {} }) },
      events: { on: () => ({ dispose() {} }) },
      host: { has: () => false, call: async () => null }
    } as any)
    const state = (await rpcHandlers.get('getState')!()) as MetricsStatePayload
    assert.equal(state.collapsedSections, undefined, 'Failed initial storage read must omit collapsedSections')
  } finally {
    deactivate()
  }

  // 2) Panel UI tests: rollback + localized notice on write failure, #16 gear-on-collapsed & reset, #17 consistent tiny & overage %
  const t0 = Date.now() - 60_000
  let rejectCollapseRpc = false
  let savedCols: string[] = []
  const mkSession = (used: number, limit: number, measured = true): SessionMetrics => ({
    key: 'codex:ui-audit',
    source: 'codex',
    sessionId: 'ui-audit',
    title: 'UI audit',
    model: 'gpt-5-codex',
    updatedAt: t0,
    running: false,
    turnCount: 2,
    contextWindowTokens: limit,
    ...(measured ? {} : { hasMeasuredContext: false }),
    totals: { input: 1000, cached: used, cacheWrite: 0, output: 100, reasoning: 0, totalTokens: used + 1100, cachePct: 90 },
    latestTurn: {
      turnIndex: 2,
      startedAt: t0 - 2000,
      endedAt: t0,
      input: 100,
      cached: Math.max(0, used - 100),
      cacheWrite: 0,
      output: 50,
      reasoning: 0,
      ttftMs: 400,
      genMs: 500,
      durMs: 900,
      tps: 80,
      live: false,
      endContextTokens: used
    },
    latestContext: { input: 100, cached: Math.max(0, used - 100), cacheWrite: 0, output: 50, reasoning: 0, totalTokens: used + 50, cachePct: 90 },
    avgTps: 80,
    avgTtftMs: 400,
    turns: []
  })
  const baseSess = mkSession(80_000, 200_000)
  const health = computeCacheHealth(baseSess, { nowMs: t0 + 60_000, cacheTtlMinutes: 5, compactRecommendK: 120 })
  const mkState = (sess: SessionMetrics, omitCollapsed = false): MetricsStatePayload => ({
    updatedAt: t0 + 60_000,
    focusedWorkspace: null,
    config: makeDefaultConfig(),
    resolvedLanguage: 'en',
    selectedKey: sess.key,
    pinnedKey: null,
    followMode: 'workspace-recent',
    active: sess,
    cacheHealth: health,
    sessions: [sess],
    ...(omitCollapsed ? {} : { collapsedSections: [...savedCols] as any }),
    statusBarText: formatStatusBarText(sess, 'session', false, 'en', health),
    statusBarTone: 'accent'
  })

  const { ui, getEl, ls } = createLivePanelHarness({
    rpcHandler: async (name, input: any) => {
      if (name === 'getState') return mkState(baseSess)
      if (name === 'setCollapsedSections') {
        if (rejectCollapseRpc) throw new Error('storage write error')
        if (typeof input?.section === 'string' && typeof input?.collapsed === 'boolean') {
          const set = new Set(savedCols)
          if (input.collapsed) set.add(input.section)
          else set.delete(input.section)
          savedCols = normalizeCollapsedSections([...set])
        }
        return mkState(baseSess)
      }
      return { ok: true }
    }
  })

  try {
    await new Promise((r) => setTimeout(r, 20))

    // #12 panel rollback & localized error notice on storage failure
    rejectCollapseRpc = true
    await getEl('turnsCollapseBtn').dispatch('click')
    await new Promise((r) => setTimeout(r, 15))
    assert.deepEqual([...ui.getCollapsedSections()], [], 'Failed collapse write must roll back UI state')
    assert.equal(getEl('turnsSection').classList.contains('is-collapsed'), false)
    assert.equal(getEl('settingsNotice').style.display, 'block')
    assert.match(getEl('settingsNotice').textContent, /Failed to save section state/i)
    assert.doesNotMatch(getEl('settingsNotice').textContent, CJK_RE)

    // #12 panel preserves local fallback when state omits collapsedSections
    rejectCollapseRpc = false
    await getEl('controlsCollapseBtn').dispatch('click')
    await new Promise((r) => setTimeout(r, 15))
    assert.deepEqual([...ui.getCollapsedSections()], ['controls'])
    ui.render(mkState(baseSess, true), { immediate: true })
    assert.deepEqual([...ui.getCollapsedSections()], ['controls'], 'Omitted collapsedSections must preserve local state')

    // #16: Open gear editor -> collapse cacheHealth (resets chConfigOpen & aria-expanded) -> click gear ONCE (expands & opens editor!)
    await getEl('chConfigBtn').dispatch('click')
    assert.equal(getEl('chConfigEditor').style.display, 'flex')
    assert.equal(getEl('chConfigBtn').getAttribute('aria-expanded'), 'true')

    await getEl('cacheHealthCollapseBtn').dispatch('click')
    await new Promise((r) => setTimeout(r, 15))
    assert.equal(getEl('cacheHealthCard').classList.contains('is-collapsed'), true)
    assert.equal(getEl('chConfigEditor').style.display, 'none', 'Collapsing cacheHealth must close gear editor')
    assert.equal(getEl('chConfigBtn').getAttribute('aria-expanded'), 'false', 'Collapsing cacheHealth must reset gear aria-expanded')

    await getEl('chConfigBtn').dispatch('click')
    await new Promise((r) => setTimeout(r, 15))
    assert.equal(getEl('cacheHealthCard').classList.contains('is-collapsed'), false, 'Single gear click on collapsed card must expand it')
    assert.equal(getEl('chConfigEditor').style.display, 'flex', 'Single gear click on collapsed card must open editor immediately')

    // #17: Tiny usage (100 / 200k) -> consistent 1% bar & label (not 0% text + 1% bar)
    ui.render(mkState(mkSession(100, 200_000)), { immediate: true })
    assert.equal(getEl('contextWindowVal').textContent, '100 / 200.0k (1%)')
    assert.equal(getEl('contextWindowFill').style.width, '1%')

    // #17: Overage usage (240k / 200k) -> 100% bar, (100%+) label, raw 120% in tooltip
    ui.render(mkState(mkSession(240_000, 200_000)), { immediate: true })
    assert.equal(getEl('contextWindowVal').textContent, '240.0k / 200.0k (100%+)')
    assert.equal(getEl('contextWindowFill').style.width, '100%')
    assert.match(getEl('contextWindowRow').title, /120% raw/)

    // #10: Synthetic/unmeasured session hides contextWindowRow even if contextWindowTokens were somehow set
    ui.render(mkState(mkSession(80_000, 200_000, false)), { immediate: true })
    assert.equal(getEl('contextWindowRow').style.display, 'none')
  } finally {
    ui.disposePanel()
  }
})

// =========================================================================
// Re-Audit Regression Tests (3 High + 6 Medium Edge Cases)
// =========================================================================

test('Re-audit High #1: Codex working/focused terminal with same ID as Gemini never selects or marks Gemini running', async () => {
  await withTempDir(async (dir) => {
    clearGeminiCache()
    const now = Date.now()
    const sharedId = 'shared-cross-agent-123456'
    const chatsDir = path.join(dir, '.gemini', 'tmp', 'p', 'chats')
    fs.mkdirSync(chatsDir, { recursive: true })
    const gemFile = path.join(chatsDir, `session-2026-01-01T00-00-${sharedId}.json`)
    const recentTs = now - 30_000 // within HOST_WORKING_MAX_STALE_MS (120s), not within 8s local running
    fs.writeFileSync(
      gemFile,
      JSON.stringify({
        sessionId: sharedId,
        messages: [
          { type: 'user', content: 'Gemini session', timestamp: new Date(recentTs - 1000).toISOString() },
          { type: 'gemini', model: 'gemini-2.5-pro', timestamp: new Date(recentTs).toISOString(), tokens: { input: 500, output: 80 } }
        ]
      }),
      'utf8'
    )
    fs.utimesSync(gemFile, recentTs / 1000, recentTs / 1000)

    const prevHome = process.env.HOME
    const prevUserProfile = process.env.USERPROFILE
    process.env.HOME = dir
    process.env.USERPROFILE = dir
    const rpcHandlers = new Map<string, (input?: unknown) => Promise<unknown>>()
    try {
      activate({
        log: () => undefined,
        settings: {
          get: async () => ({
            enableAntigravity: false,
            enableClaude: false,
            enableCodex: true,
            enableOpenCode: false,
            enableGemini: true,
            enablePi: false,
            enableHermes: false
          }),
          set: async () => undefined,
          onDidChange: () => ({ dispose() {} })
        },
        storage: {
          get: async () => [],
          set: async () => undefined,
          onDidChange: () => ({ dispose() {} })
        },
        panels: {
          post: () => undefined,
          handle: (name: string, fn: any) => {
            rpcHandlers.set(name, fn)
            return { dispose() {} }
          }
        },
        commands: { register: () => ({ dispose() {} }) },
        events: { on: () => ({ dispose() {} }) },
        host: {
          has: (m: string) =>
            m === 'workspace.readContext' || m === 'workspace.list' || m === 'agents.list',
          call: async (m: string) => {
            if (m === 'workspace.readContext') {
              return {
                workspaceId: 'ws-codex',
                displayName: 'CodexWS',
                activeTerminalId: 'term-codex-1'
              }
            }
            if (m === 'workspace.list') {
              return { workspaces: [{ id: 'ws-codex', name: 'CodexWS', path: '/codex-ws' }] }
            }
            if (m === 'agents.list') {
              return {
                agents: [
                  {
                    workspaceId: 'ws-codex',
                    terminalId: 'term-codex-1',
                    sessionId: sharedId,
                    agent: 'codex',
                    state: 'working'
                  }
                ]
              }
            }
            return null
          }
        }
      } as any)

      const state = (await rpcHandlers.get('getState')!()) as MetricsStatePayload
      assert.equal(state.active, null, 'Focused Codex terminal must NOT select Gemini session sharing same ID')
      assert.equal(state.followMode, 'empty-chat')
      const gemInList = state.sessions.find((s) => s.source === 'gemini' && s.sessionId === sharedId)
      assert.ok(gemInList)
      assert.equal(gemInList.running, false, 'Codex working state must NOT mark Gemini session running=true')
    } finally {
      deactivate()
      if (prevHome === undefined) delete process.env.HOME
      else process.env.HOME = prevHome
      if (prevUserProfile === undefined) delete process.env.USERPROFILE
      else process.env.USERPROFILE = prevUserProfile
    }
  })
})

test('Re-audit High #2: mixed-case OpenCode IDs survive domain lookup, SQLite IN query, and cache key dedup', async () => {
  const { DatabaseSync } = req('node:sqlite')
  await withTempDir(async (dir) => {
    clearOpenCodeCache()
    const baseMs = Date.now() - 400_000
    const mixedId = 'ses_AbCdEf987654'

    // 1) OpenCode DB with 26 newer sessions + 1 older mixed-case session at rank #27
    const ocDbPath = path.join(dir, 'opencode.db')
    const ocDb = new DatabaseSync(ocDbPath)
    ocDb.exec(`
      CREATE TABLE session (id TEXT PRIMARY KEY, directory TEXT, title TEXT, model TEXT, time_created INTEGER, time_updated INTEGER, time_busy INTEGER, time_idle INTEGER);
      CREATE TABLE message (id TEXT PRIMARY KEY, session_id TEXT, type TEXT, time_created INTEGER, time_updated INTEGER, data TEXT);
    `)
    const insSess = ocDb.prepare('INSERT INTO session VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
    const insMsg = ocDb.prepare('INSERT INTO message VALUES (?, ?, ?, ?, ?, ?)')
    const addOc = (id: string, ts: number) => {
      insSess.run(id, '/repo', `Title ${id}`, 'gpt-5', ts, ts, null, ts + 200)
      insMsg.run(
        `m_${id}`,
        id,
        'assistant',
        ts,
        ts + 200,
        JSON.stringify({
          role: 'assistant',
          modelID: 'gpt-5',
          time: { created: ts, completed: ts + 200 },
          tokens: { input: 600, output: 100, reasoning: 0, cache: { read: 400, write: 0 } }
        })
      )
    }
    addOc(mixedId, baseMs)
    for (let i = 1; i <= 26; i++) {
      addOc(`ses_newer_${String(i).padStart(3, '0')}`, baseMs + 100_000 + i * 1000)
    }
    ocDb.close()

    // Earlier lowercased miss MUST NOT poison cache for mixed-case query!
    const lowerMiss = scanOpenCodeSessions(dir, ocDbPath, 24, 30 * 86_400_000, [mixedId.toLowerCase()])
    assert.equal(lowerMiss.some((s) => s.sessionId === mixedId), false)
    const mixedHit = scanOpenCodeSessions(dir, ocDbPath, 24, 30 * 86_400_000, [mixedId])
    assert.ok(mixedHit.some((s) => s.sessionId === mixedId), 'Mixed-case query must hit despite earlier lowercased miss')

    // 2) Orca domain DB with active OpenCode tab holding mixed-case adopted_native_id
    const orcaRoot =
      process.platform === 'win32'
        ? path.join(dir, 'AppData', 'Roaming', 'orca')
        : process.platform === 'darwin'
          ? path.join(dir, 'Library', 'Application Support', 'orca')
          : path.join(dir, '.config', 'orca')
    const profileDir = path.join(orcaRoot, 'profiles', 'local-default')
    fs.mkdirSync(profileDir, { recursive: true })
    const wsId = 'wt2:local:11111111-2222-3333-4444-555555555555'
    const orcaSessId = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee'

    const domDb = new DatabaseSync(path.join(orcaRoot, 'agent-session-domain.db'))
    domDb.exec(`
      CREATE TABLE agent_session_records (session_id TEXT PRIMARY KEY, adopted_native_id TEXT, record_json TEXT NOT NULL);
      CREATE TABLE journal_chat_state (session_id TEXT PRIMARY KEY, workspace_id TEXT, last_activity_at INTEGER);
      CREATE TABLE agent_session_tabs (tab_id TEXT PRIMARY KEY, session_id TEXT NOT NULL, position INTEGER NOT NULL);
    `)
    domDb
      .prepare('INSERT INTO agent_session_records VALUES (?, ?, ?)')
      .run(orcaSessId, mixedId, JSON.stringify({ provider: 'opencode', updatedAt: baseMs, location: { workspaceId: wsId } }))
    domDb.prepare('INSERT INTO journal_chat_state VALUES (?, ?, ?)').run(orcaSessId, wsId, baseMs)
    domDb
      .prepare('INSERT INTO agent_session_tabs VALUES (?, ?, ?)')
      .run(`structured-agent-session-${orcaSessId}`, orcaSessId, 1)
    domDb.close()

    const psDb = new DatabaseSync(path.join(profileDir, 'profile-state.db'))
    psDb.exec('CREATE TABLE profile_state_documents (domain TEXT PRIMARY KEY, payload TEXT NOT NULL)')
    psDb.prepare('INSERT INTO profile_state_documents VALUES (?, ?)').run(
      'workspaceSession',
      JSON.stringify({
        tabGroups: { [wsId]: [{ id: `g:${wsId}`, activeTabId: `structured-agent-session-${orcaSessId}` }] },
        activeGroupIdByWorktree: { [wsId]: `g:${wsId}` }
      })
    )
    psDb.close()

    const domIndex = loadOrcaDomainIndex(dir)
    const domMatch = resolveWorkspaceDomainMatch(wsId, domIndex)
    assert.ok(domMatch.activeTabNativeIds.includes(mixedId), 'activeTabNativeIds must retain original case')
    assert.ok(
      domMatch.nativeIdEntries?.some((e) => e.id === mixedId && e.provider === 'opencode'),
      'nativeIdEntries must retain original case'
    )
    const ocFromDomain = scanOpenCodeSessions(dir, ocDbPath, 24, 30 * 86_400_000, domMatch.activeTabNativeIds)
    const picked = pickActiveSession(ocFromDomain, {
      pinnedKey: null,
      hasFocusedWorkspace: true,
      workspaceSessionPrefixes: new Set(),
      activeTabOrcaSessionId: domMatch.activeTabOrcaSessionId,
      activeTabNativeIds: domMatch.activeTabNativeIds,
      activeTabProvider: domMatch.activeTabProvider
    })
    assert.equal(picked.session?.sessionId, mixedId)
    assert.equal(picked.followMode, 'focused-session')
  })
})

test('Re-audit High #3: switching Hermes root/override never leaks cached files from previous root', async () => {
  await withTempDir((dir) => {
    clearHermesFileCaches()
    const rootA = path.join(dir, 'rootA')
    const rootB = path.join(dir, 'rootB')
    fs.mkdirSync(rootA, { recursive: true })
    fs.mkdirSync(rootB, { recursive: true })
    const nowSec = Math.floor(Date.now() / 1000)

    fs.writeFileSync(
      path.join(rootA, 'export.json'),
      JSON.stringify({
        session_id: 'hermes-root-a-only',
        model: 'gpt-5',
        messages: [
          { role: 'user', content: 'From root A', timestamp: nowSec - 10 },
          { role: 'assistant', content: 'Ok', timestamp: nowSec - 5, usage: { input_tokens: 500, output_tokens: 50 } }
        ]
      }),
      'utf8'
    )
    fs.writeFileSync(
      path.join(rootB, 'other.json'),
      JSON.stringify({
        session_id: 'hermes-root-b-session',
        model: 'gpt-5',
        messages: [
          { role: 'user', content: 'From root B', timestamp: nowSec - 8 },
          { role: 'assistant', content: 'Ok', timestamp: nowSec - 4, usage: { input_tokens: 300, output_tokens: 40 } }
        ]
      }),
      'utf8'
    )

    // Populate index from root A
    const resA = scanHermesSessions(dir, rootA, 24, 30 * 86_400_000, ['hermes-root-a-only'])
    assert.ok(resA.some((s) => s.sessionId === 'hermes-root-a-only'))

    // Switch override to root B and query root A's ID -> MUST NOT leak root A's file!
    const resB = scanHermesSessions(dir, rootB, 24, 30 * 86_400_000, ['hermes-root-a-only'])
    assert.equal(
      resB.some((s) => s.sessionId === 'hermes-root-a-only'),
      false,
      'Switching Hermes root must never return cached file from previous root'
    )
  })
})

test('Re-audit Medium #4: monotonic header scan reaches file #1200 across refreshes and exact vs flexible misses stay separated', async () => {
  await withTempDir((dir) => {
    clearGeminiCache()
    const chatsDir = path.join(dir, '.gemini', 'tmp', 'huge', 'chats')
    fs.mkdirSync(chatsDir, { recursive: true })
    const now = Date.now()
    const oldMs = now - 600_000

    // Create 1,199 numbered files + zz-export.json at the end (rank #1200)
    const contentTpl = (id: string) =>
      JSON.stringify({
        sessionId: id,
        messages: [
          { type: 'user', content: `Msg ${id}`, timestamp: new Date(oldMs).toISOString() },
          { type: 'gemini', model: 'gemini-2.5-pro', timestamp: new Date(oldMs + 1000).toISOString(), tokens: { input: 100, output: 20 } }
        ]
      })

    for (let i = 1; i <= 1199; i++) {
      const f = path.join(chatsDir, `a${String(i).padStart(4, '0')}.json`)
      fs.writeFileSync(f, contentTpl(`gem-bulk-${i}`), 'utf8')
      const ts = (i <= 24 ? now - i * 1000 : oldMs) / 1000
      fs.utimesSync(f, ts, ts)
    }
    const targetId = 'gem-target-1200-last'
    const zzFile = path.join(chatsDir, 'zz-export.json')
    fs.writeFileSync(zzFile, contentTpl(targetId), 'utf8')
    fs.utimesSync(zzFile, oldMs / 1000, oldMs / 1000)

    // Monotonic scan over 1,200 files must reach zz-export.json within 60 refreshes (< 100)
    let foundOnTick = -1
    for (let tick = 1; tick <= 60; tick++) {
      const res = scanGeminiSessions(dir, 24, 30 * 86_400_000, [targetId])
      if (res.some((s) => s.sessionId === targetId)) {
        foundOnTick = tick
        break
      }
    }
    assert.ok(foundOnTick > 0 && foundOnTick <= 60, `Expected zz-export.json to be reached monotonically (got tick=${foundOnTick})`)

    // Exact-only miss for prefix 'pref1234' MUST NOT poison a subsequent flexible prefix query!
    clearGeminiCache()
    const prefDir = path.join(dir, '.gemini', 'tmp', 'pref', 'chats')
    fs.mkdirSync(prefDir, { recursive: true })
    const fullFile = path.join(prefDir, 'session-2026-01-01T00-00-pref1234-full-uuid.json')
    fs.writeFileSync(fullFile, contentTpl('pref1234-full-uuid'), 'utf8')
    fs.utimesSync(fullFile, oldMs / 1000, oldMs / 1000)
    // Add 25 newer files so fullFile is outside top-24
    for (let i = 1; i <= 25; i++) {
      const f = path.join(prefDir, `session-2026-01-02T00-00-new${String(i).padStart(2, '0')}.json`)
      fs.writeFileSync(f, contentTpl(`new${i}`), 'utf8')
      const ts = (now - i * 1000) / 1000
      fs.utimesSync(f, ts, ts)
    }
    // Use isolated home for prefDir test
    const prefHome = path.join(dir, 'prefHome')
    const pChats = path.join(prefHome, '.gemini', 'tmp', 'p', 'chats')
    fs.mkdirSync(pChats, { recursive: true })
    fs.copyFileSync(fullFile, path.join(pChats, path.basename(fullFile)))
    fs.utimesSync(path.join(pChats, path.basename(fullFile)), oldMs / 1000, oldMs / 1000)
    for (let i = 1; i <= 25; i++) {
      const f = path.join(pChats, `session-2026-01-02T00-00-new${String(i).padStart(2, '0')}.json`)
      fs.writeFileSync(f, contentTpl(`new${i}`), 'utf8')
      const ts = (now - i * 1000) / 1000
      fs.utimesSync(f, ts, ts)
    }
    // Exact-only query misses 'pref1234' (only 'pref1234-full-uuid' exists)
    const exactMiss = scanGeminiSessions(prefHome, 24, 30 * 86_400_000, { exactIds: ['pref1234'] })
    assert.equal(exactMiss.some((s) => s.sessionId === 'pref1234-full-uuid'), false)
    // Subsequent flexible prefix query for 'pref1234' MUST SUCCEED!
    const flexHit = scanGeminiSessions(prefHome, 24, 30 * 86_400_000, ['pref1234'])
    assert.ok(flexHit.some((s) => s.sessionId === 'pref1234-full-uuid'), 'Exact-only miss must not block flexible prefix query')
  })
})

test('Re-audit Medium #5: warm refreshes over 1,000+ old files and Hermes legacy files bound stat calls', async () => {
  await withTempDir((dir) => {
    clearGeminiCache()
    clearHermesFileCaches()
    const oldSec = Math.floor((Date.now() - 45 * 86_400_000) / 1000) // > 30d old!
    const nowSec = Math.floor(Date.now() / 1000)

    // 1) 1,050 old Gemini files (> maxAgeMs)
    const gemDir = path.join(dir, '.gemini', 'tmp', 'old', 'chats')
    fs.mkdirSync(gemDir, { recursive: true })
    const gemBody = JSON.stringify({
      sessionId: 'old-gem',
      messages: [
        { type: 'user', content: 'Old', timestamp: new Date(oldSec * 1000).toISOString() },
        { type: 'gemini', model: 'gemini-2.5-pro', timestamp: new Date((oldSec + 1) * 1000).toISOString(), tokens: { input: 50, output: 10 } }
      ]
    })
    for (let i = 1; i <= 1050; i++) {
      const f = path.join(gemDir, `session-2025-01-01T00-00-old${String(i).padStart(4, '0')}.json`)
      fs.writeFileSync(f, gemBody, 'utf8')
      fs.utimesSync(f, oldSec, oldSec)
    }

    // 2) 1,050 Hermes legacy files in sessions/
    const hmSessionsDir = path.join(dir, '.hermes', 'sessions')
    fs.mkdirSync(hmSessionsDir, { recursive: true })
    const hmBody = JSON.stringify({
      session_id: 'hm-bulk',
      model: 'gpt-5',
      messages: [
        { role: 'user', content: 'Hi', timestamp: nowSec - 10 },
        { role: 'assistant', content: 'Hello', timestamp: nowSec - 5, usage: { input_tokens: 100, output_tokens: 20 } }
      ]
    })
    for (let i = 1; i <= 1050; i++) {
      const f = path.join(hmSessionsDir, `session_${String(i).padStart(4, '0')}.json`)
      fs.writeFileSync(f, hmBody, 'utf8')
    }

    // Cold scans
    scanGeminiSessions(dir, 24, 30 * 86_400_000)
    scanHermesSessions(dir, undefined, 24, 30 * 86_400_000)

    // Measure warm-poll statSync counts for BOTH
    let gemStats = 0
    let hmStats = 0
    const origStatSync = fs.statSync
    ;(fs as any).statSync = function (...args: any[]) {
      gemStats++
      return (origStatSync as any).apply(fs, args)
    }
    try {
      scanGeminiSessions(dir, 24, 30 * 86_400_000)
    } finally {
      ;(fs as any).statSync = origStatSync
    }

    ;(fs as any).statSync = function (...args: any[]) {
      hmStats++
      return (origStatSync as any).apply(fs, args)
    }
    try {
      scanHermesSessions(dir, undefined, 24, 30 * 86_400_000)
    } finally {
      ;(fs as any).statSync = origStatSync
    }

    assert.ok(gemStats < 80, `Warm Gemini poll over 1,050 old files must be bounded (got ${gemStats})`)
    assert.ok(hmStats < 120, `Warm Hermes poll over 1,050 legacy files must be bounded (got ${hmStats})`)
  })
})

test('Re-audit Medium #6: Hermes single-file override honors pins older than maxAgeMs', async () => {
  await withTempDir((dir) => {
    clearHermesFileCaches()
    const oldSec = Math.floor((Date.now() - 45 * 86_400_000) / 1000) // 45 days old (> 30d maxAgeMs)
    const singleFile = path.join(dir, 'ancient-hermes.json')
    fs.writeFileSync(
      singleFile,
      JSON.stringify({
        session_id: 'hermes-ancient-pin-45d',
        model: 'gpt-5',
        messages: [
          { role: 'user', content: 'Old single file chat', timestamp: oldSec - 5 },
          { role: 'assistant', content: 'Old answer', timestamp: oldSec, usage: { input_tokens: 1000, output_tokens: 150 } }
        ]
      }),
      'utf8'
    )
    fs.utimesSync(singleFile, oldSec, oldSec)

    // Without priority/pin: filtered out by 30d maxAgeMs
    const unpinned = scanHermesSessions(dir, singleFile, 24, 30 * 86_400_000)
    assert.equal(unpinned.length, 0)

    // With priority/pin: honored despite mtime > 30d!
    const pinned = scanHermesSessions(dir, singleFile, 24, 30 * 86_400_000, {
      exactIds: ['hermes-ancient-pin-45d']
    })
    assert.equal(pinned.length, 1)
    assert.equal(pinned[0].sessionId, 'hermes-ancient-pin-45d')
  })
})

test('Re-audit Medium #7: malformed unclosed XML tags in title denoiser execute in linear time', () => {
  const evilTag = '<tag' + ' '.repeat(8000) + 'x'
  const evilBlock = '<CONTEXT_SUMMARY' + ' '.repeat(8000) + 'y'

  const t0 = performance.now()
  isNoiseTitleCandidate(evilTag)
  extractCleanSessionTitle(evilTag)
  extractCleanSessionTitle(evilBlock)
  const elapsedMs = performance.now() - t0
  assert.ok(elapsedMs < 50, `Linear-time XML denoiser should take <50ms (took ${elapsedMs.toFixed(1)}ms)`)

  // Valid standalone XML tags are still classified as noise
  assert.equal(isNoiseTitleCandidate('<USER_REQUEST>'), true)
  assert.equal(isNoiseTitleCandidate('</SYSTEM_MESSAGE>'), true)
  assert.equal(isNoiseTitleCandidate('<br/>'), true)
})

test('Re-audit Medium #8: output-only final call does not trigger false cacheExpiredTokens or output-only context bar', async () => {
  const t0 = Date.now() - 60_000
  // Multi-call Turn 1: call 1 had 60,000 prompt tokens, final call 2 was output-only (0 prompt tokens, 500 output)
  const sess = buildSessionMetrics({
    source: 'claude',
    sessionId: 'out-only-final',
    title: 'Output-only final call',
    model: 'claude-sonnet-4-6',
    contextWindowTokens: 200_000,
    updatedAt: t0 + 10_000,
    running: false,
    turnCount: 2,
    steps: [
      { turnIndex: 1, startedAt: t0, endedAt: t0 + 1000, model: 'claude-sonnet-4-6', input: 60_000, cached: 0, cacheWrite: 0, output: 100, reasoning: 0 },
      { turnIndex: 1, startedAt: t0 + 1500, endedAt: t0 + 2000, model: 'claude-sonnet-4-6', input: 0, cached: 0, cacheWrite: 0, output: 500, reasoning: 0 },
      { turnIndex: 2, startedAt: t0 + 5000, endedAt: t0 + 6000, model: 'claude-sonnet-4-6', input: 62_000, cached: 0, cacheWrite: 0, output: 200, reasoning: 0 }
    ]
  })
  const turn1 = sess.turns.find((t) => t.turnIndex === 1)!
  const turn2 = sess.turns.find((t) => t.turnIndex === 2)!
  assert.equal(turn1.endContextTokens, undefined)
  assert.equal(turn1.endContextMeasured, false)
  assert.equal(
    turn2.cacheExpiredTokens,
    undefined,
    'Output-only final call on turn 1 must NOT trigger false 60,500-token cacheExpiredTokens on turn 2'
  )

  // Session whose latestTurn ended on an output-only call (latestContext has 0 prompt tokens, 500 output)
  const outOnlyLatest = buildSessionMetrics({
    source: 'codex',
    sessionId: 'out-only-bar',
    title: 'Output-only bar',
    model: 'gpt-5-codex',
    contextWindowTokens: 200_000,
    updatedAt: t0 + 4000,
    running: false,
    turnCount: 1,
    steps: [
      { turnIndex: 1, startedAt: t0, endedAt: t0 + 1000, model: 'gpt-5-codex', input: 50_000, cached: 0, cacheWrite: 0, output: 100, reasoning: 0 },
      { turnIndex: 1, startedAt: t0 + 1500, endedAt: t0 + 2000, model: 'gpt-5-codex', input: 0, cached: 0, cacheWrite: 0, output: 500, reasoning: 0 }
    ]
  })
  const state: MetricsStatePayload = {
    updatedAt: t0 + 5000,
    focusedWorkspace: null,
    config: makeDefaultConfig(),
    resolvedLanguage: 'en',
    selectedKey: outOnlyLatest.key,
    pinnedKey: null,
    followMode: 'workspace-recent',
    active: outOnlyLatest,
    cacheHealth: null,
    sessions: [outOnlyLatest],
    collapsedSections: [],
    statusBarText: '50.6k tokens',
    statusBarTone: 'accent'
  }
  const { ui, getEl } = createLivePanelHarness({
    rpcHandler: async (name) => (name === 'getState' ? state : { ok: true })
  })
  try {
    await new Promise((r) => setTimeout(r, 20))
    assert.equal(
      getEl('contextWindowRow').style.display,
      'none',
      'Context window bar must be hidden when latest turn final call is output-only'
    )
  } finally {
    ui.disposePanel()
  }
})

test('Re-audit Medium #9: collapse write rejects instead of wiping saved sections when storage read repeatedly fails', async () => {
  let setCalled = false
  const broadcasts: any[] = []
  const rpcHandlers = new Map<string, (input?: unknown) => Promise<unknown>>()
  try {
    activate({
      log: () => undefined,
      settings: {
        get: async () => ({
          enableAntigravity: false,
          enableClaude: false,
          enableCodex: false,
          enableOpenCode: false,
          enableGemini: false,
          enablePi: false,
          enableHermes: false
        }),
        set: async () => undefined,
        onDidChange: () => ({ dispose() {} })
      },
      storage: {
        get: async () => {
          throw new Error('storage read offline')
        },
        set: async () => {
          setCalled = true
        },
        onDidChange: () => ({ dispose() {} })
      },
      panels: {
        post: (ev: string, payload: any) => {
          if (ev === 'metrics.updated') broadcasts.push(payload)
        },
        handle: (name: string, fn: any) => {
          rpcHandlers.set(name, fn)
          return { dispose() {} }
        }
      },
      commands: { register: () => ({ dispose() {} }) },
      events: { on: () => ({ dispose() {} }) },
      host: { has: () => false, call: async () => null }
    } as any)

    const initial = (await rpcHandlers.get('getState')!()) as MetricsStatePayload
    assert.equal(initial.collapsedSections, undefined)

    const beforeBroadcasts = broadcasts.length
    await assert.rejects(
      () => rpcHandlers.get('setCollapsedSections')!({ section: 'controls', collapsed: true }),
      /Storage unavailable/i
    )
    assert.equal(setCalled, false, 'Must NOT call storage.set when initial storage read still fails')
    assert.equal(broadcasts.length, beforeBroadcasts, 'Must NOT broadcast on rejected collapse write')
  } finally {
    deactivate()
  }
})

// =========================================================================
// Final Micro-Edge Case Regression Tests (1 High + 5 Medium)
// =========================================================================

test('Final High #1: untagged working terminal in agents.list reconciles provider from agent.listSessions and never selects or marks Gemini running', async () => {
  await withTempDir(async (dir) => {
    clearGeminiCache()
    const now = Date.now()
    const sharedId = 'reconcile-cross-agent-7788'
    const chatsDir = path.join(dir, '.gemini', 'tmp', 'p', 'chats')
    fs.mkdirSync(chatsDir, { recursive: true })
    const gemFile = path.join(chatsDir, `session-2026-01-01T00-00-${sharedId}.json`)
    const elevenSecAgo = now - 11_000 // > 8s local running threshold, < 30s runtime & 120s working threshold
    fs.writeFileSync(
      gemFile,
      JSON.stringify({
        sessionId: sharedId,
        messages: [
          { type: 'user', content: 'Gemini chat', timestamp: new Date(elevenSecAgo - 1000).toISOString() },
          { type: 'gemini', model: 'gemini-2.5-pro', timestamp: new Date(elevenSecAgo).toISOString(), tokens: { input: 500, output: 80 } }
        ]
      }),
      'utf8'
    )
    fs.utimesSync(gemFile, elevenSecAgo / 1000, elevenSecAgo / 1000)

    const prevHome = process.env.HOME
    const prevUserProfile = process.env.USERPROFILE
    process.env.HOME = dir
    process.env.USERPROFILE = dir
    const rpcHandlers = new Map<string, (input?: unknown) => Promise<unknown>>()
    try {
      activate({
        log: () => undefined,
        settings: {
          get: async () => ({
            enableAntigravity: false,
            enableClaude: false,
            enableCodex: true,
            enableOpenCode: false,
            enableGemini: true,
            enablePi: false,
            enableHermes: false
          }),
          set: async () => undefined,
          onDidChange: () => ({ dispose() {} })
        },
        storage: {
          get: async () => [],
          set: async () => undefined,
          onDidChange: () => ({ dispose() {} })
        },
        panels: {
          post: () => undefined,
          handle: (name: string, fn: any) => {
            rpcHandlers.set(name, fn)
            return { dispose() {} }
          }
        },
        commands: { register: () => ({ dispose() {} }) },
        events: { on: () => ({ dispose() {} }) },
        host: {
          has: (m: string) =>
            m === 'workspace.readContext' ||
            m === 'workspace.list' ||
            m === 'agents.list' ||
            m === 'agent.listSessions',
          call: async (m: string) => {
            if (m === 'workspace.readContext') {
              return { workspaceId: 'ws-rec', displayName: 'RecWS', activeTerminalId: 'term-untagged' }
            }
            if (m === 'workspace.list') {
              return { workspaces: [{ id: 'ws-rec', name: 'RecWS', path: '/rec-ws' }] }
            }
            if (m === 'agents.list') {
              // Untagged (agent: null) working terminal!
              return {
                agents: [
                  {
                    workspaceId: 'ws-rec',
                    terminalId: 'term-untagged',
                    sessionId: sharedId,
                    agent: null,
                    state: 'working'
                  }
                ]
              }
            }
            if (m === 'agent.listSessions') {
              // Tagged as 'codex' in agent.listSessions!
              return {
                sessions: [
                  {
                    workspaceId: 'ws-rec',
                    sessionId: sharedId,
                    agent: 'codex',
                    running: true
                  }
                ]
              }
            }
            return null
          }
        }
      } as any)

      const state = (await rpcHandlers.get('getState')!()) as MetricsStatePayload
      assert.equal(state.active, null, 'Reconciled Codex terminal must NOT select 11s-old Gemini session')
      assert.equal(state.followMode, 'empty-chat')
      const gemInList = state.sessions.find((s) => s.source === 'gemini' && s.sessionId === sharedId)
      assert.ok(gemInList)
      assert.equal(gemInList.running, false, 'Reconciled Codex working state must NOT mark Gemini running=true')
    } finally {
      deactivate()
      if (prevHome === undefined) delete process.env.HOME
      else process.env.HOME = prevHome
      if (prevUserProfile === undefined) delete process.env.USERPROFILE
      else process.env.USERPROFILE = prevUserProfile
    }
  })
})

test('Final Medium #2: domain nativeIdEntries deduplicates by composite (provider, id) keeping both providers', async () => {
  const { DatabaseSync } = req('node:sqlite')
  await withTempDir((dir) => {
    const orcaRoot =
      process.platform === 'win32'
        ? path.join(dir, 'AppData', 'Roaming', 'orca')
        : process.platform === 'darwin'
          ? path.join(dir, 'Library', 'Application Support', 'orca')
          : path.join(dir, '.config', 'orca')
    fs.mkdirSync(orcaRoot, { recursive: true })
    const wsId = 'wt2:local:aaaaaaaa-1111-2222-3333-444444444444'
    const sharedNativeId = 'shared-native-id-999'
    const now = Date.now()

    const domDb = new DatabaseSync(path.join(orcaRoot, 'agent-session-domain.db'))
    domDb.exec(`
      CREATE TABLE agent_session_records (session_id TEXT PRIMARY KEY, adopted_native_id TEXT, record_json TEXT NOT NULL);
      CREATE TABLE journal_chat_state (session_id TEXT PRIMARY KEY, workspace_id TEXT, last_activity_at INTEGER);
    `)
    domDb
      .prepare('INSERT INTO agent_session_records VALUES (?, ?, ?)')
      .run('orca-s-1', sharedNativeId, JSON.stringify({ provider: 'codex', updatedAt: now, location: { workspaceId: wsId } }))
    domDb.prepare('INSERT INTO journal_chat_state VALUES (?, ?, ?)').run('orca-s-1', wsId, now)
    domDb
      .prepare('INSERT INTO agent_session_records VALUES (?, ?, ?)')
      .run('orca-s-2', sharedNativeId, JSON.stringify({ provider: 'gemini', updatedAt: now - 1000, location: { workspaceId: wsId } }))
    domDb.prepare('INSERT INTO journal_chat_state VALUES (?, ?, ?)').run('orca-s-2', wsId, now - 1000)
    domDb.close()

    const idx = loadOrcaDomainIndex(dir)
    const match = resolveWorkspaceDomainMatch(wsId, idx)
    assert.ok(
      match.nativeIdEntries?.some((e) => e.provider === 'codex' && e.id === sharedNativeId),
      'codex entry must be kept'
    )
    assert.ok(
      match.nativeIdEntries?.some((e) => e.provider === 'gemini' && e.id === sharedNativeId),
      'gemini entry with same ID must not be dropped by id-only dedup'
    )
  })
})

test('Final Medium #3: exact filesystem root cache keys keep Project%20A and Project A strictly distinct', async () => {
  await withTempDir((dir) => {
    clearHermesFileCaches()
    const dirEncoded = path.join(dir, 'Project%20A')
    const dirSpaced = path.join(dir, 'Project A')
    fs.mkdirSync(dirEncoded, { recursive: true })
    fs.mkdirSync(dirSpaced, { recursive: true })
    const nowSec = Math.floor(Date.now() / 1000)

    fs.writeFileSync(
      path.join(dirEncoded, 's1.json'),
      JSON.stringify({
        session_id: 'hermes-percent-20-dir',
        model: 'gpt-5',
        messages: [
          { role: 'user', content: 'Encoded dir', timestamp: nowSec - 10 },
          { role: 'assistant', content: 'Ok', timestamp: nowSec - 5, usage: { input_tokens: 200, output_tokens: 40 } }
        ]
      }),
      'utf8'
    )
    fs.writeFileSync(
      path.join(dirSpaced, 's2.json'),
      JSON.stringify({
        session_id: 'hermes-spaced-dir',
        model: 'gpt-5',
        messages: [
          { role: 'user', content: 'Spaced dir', timestamp: nowSec - 8 },
          { role: 'assistant', content: 'Ok', timestamp: nowSec - 4, usage: { input_tokens: 300, output_tokens: 50 } }
        ]
      }),
      'utf8'
    )

    const resEncoded = scanHermesSessions(dir, dirEncoded, 24, 30 * 86_400_000)
    const resSpaced = scanHermesSessions(dir, dirSpaced, 24, 30 * 86_400_000)
    assert.deepEqual(resEncoded.map((s) => s.sessionId), ['hermes-percent-20-dir'])
    assert.deepEqual(resSpaced.map((s) => s.sessionId), ['hermes-spaced-dir'])
  })
})

test('Final Medium #4: header scan cursor wraps back to 0 cleanly after LRU eviction of early file ID', async () => {
  await withTempDir((dir) => {
    const files: string[] = []
    for (let i = 1; i <= 90; i++) {
      const f = path.join(dir, `export-${String(i).padStart(3, '0')}.json`)
      fs.writeFileSync(
        f,
        JSON.stringify({
          sessionId: `internal-sess-${String(i).padStart(3, '0')}`,
          messages: [{ id: `msg-${i}`, type: 'user', content: `Hi ${i}` }]
        }),
        'utf8'
      )
      files.push(f)
    }

    const disc = new DirectoryDiscoveryCache(8, 10_000)
    // Small capacity (64) so scanning all 90 files evicts internal-sess-001!
    const smallIndex = new InternalFileIdIndex(64)
    const dirSig = 'sig-evict-test'

    // Pass 1: search for file #90 -> scans 1..90 across 4 ticks, evicting internal-sess-001 from smallIndex
    let foundLast = false
    for (let t = 0; t < 5; t++) {
      const added = selectPriorityFiles({
        allFiles: files,
        seenFiles: new Set(),
        query: parseAdapterPriorityQuery(['internal-sess-090']),
        discoveryCache: disc,
        missScope: 'test-scope',
        dirSig,
        internalIdIndex: smallIndex,
        peekHeaderIds: true
      })
      if (added.some((x) => x.file === files[89])) {
        foundLast = true
        break
      }
    }
    assert.equal(foundLast, true, 'Pass 1 must reach file #90')
    assert.equal(smallIndex.peekAll('internal-sess-001').length, 0, 'Early entry should be evicted from 64-entry index')

    // Pass 2: now target evicted early file #1 -> cursor must wrap back to 0 and find it immediately!
    const wrapped = selectPriorityFiles({
      allFiles: files,
      seenFiles: new Set(),
      query: parseAdapterPriorityQuery(['internal-sess-001']),
      discoveryCache: disc,
      missScope: 'test-scope',
      dirSig,
      internalIdIndex: smallIndex,
      peekHeaderIds: true
    })
    assert.ok(
      wrapped.some((x) => x.file === files[0]),
      'Header scan cursor must wrap to 0 and rediscover evicted early file #1'
    )
  })
})

test('Final Medium #5: unclosed <USER_REQUEST> with 64k spaces runs in linear time without losing normal unwrapping', () => {
  const evil64k = '<USER_REQUEST>' + ' '.repeat(64_000) + 'Fix bug'
  const t0 = performance.now()
  const out = extractCleanSessionTitle(evil64k)
  const elapsedMs = performance.now() - t0
  assert.equal(out, 'Fix bug')
  assert.ok(elapsedMs < 50, `Unclosed <USER_REQUEST> + 64k spaces must run in <50ms (took ${elapsedMs.toFixed(1)}ms)`)

  // Inline mention & paired envelope behavior preserved
  assert.equal(
    extractCleanSessionTitle('Why does <USER_REQUEST> disappear?'),
    'Why does <USER_REQUEST> disappear?'
  )
  assert.equal(
    extractCleanSessionTitle('Prefix\n<USER_REQUEST>\n  Real prompt\n</USER_REQUEST>\nFooter'),
    'Real prompt'
  )
})

test('Final Medium #6: computeColdResendTokens returns 0 for output-only turns with no measured prompt tokens', () => {
  const t0 = Date.now() - 60_000
  const outputOnlySess = buildSessionMetrics({
    source: 'claude',
    sessionId: 'cold-resend-out-only',
    title: 'Output only',
    model: 'claude-sonnet-4-6',
    updatedAt: t0,
    running: false,
    turnCount: 1,
    steps: [
      { turnIndex: 1, startedAt: t0 - 2000, endedAt: t0, model: 'claude-sonnet-4-6', input: 0, cached: 0, cacheWrite: 0, output: 900, reasoning: 0 }
    ]
  })
  assert.equal(computeColdResendTokens(outputOnlySess), 0, 'Output-only turn must report 0 coldResendTokens')
  const health = computeCacheHealth(outputOnlySess, {
    nowMs: t0 + 600_000,
    cacheTtlMinutes: 5,
    compactRecommendK: 120
  })
  assert.equal(health.coldResendTokens, 0)
  assert.equal(health.status, 'disabled')
})

// =========================================================================
// Polish Regression Tests (3 Tiny Remaining Edge Cases)
// =========================================================================

test('Polish High #1: foreign-workspace runtime rows are filtered, untagged focused chat reconciles provider, and ambiguous IDs stay out of unrestricted fallback', async () => {
  await withTempDir(async (dir) => {
    clearGeminiCache()
    const now = Date.now()
    const sharedId = 'polish-reconcile-8899'
    const chatsDir = path.join(dir, '.gemini', 'tmp', 'p', 'chats')
    fs.mkdirSync(chatsDir, { recursive: true })
    const gemFile = path.join(chatsDir, `session-2026-01-01T00-00-${sharedId}.json`)
    const recentTs = now - 11_000
    fs.writeFileSync(
      gemFile,
      JSON.stringify({
        sessionId: sharedId,
        messages: [
          { type: 'user', content: 'Gemini session', timestamp: new Date(recentTs - 1000).toISOString() },
          { type: 'gemini', model: 'gemini-2.5-pro', timestamp: new Date(recentTs).toISOString(), tokens: { input: 500, output: 80 } }
        ]
      }),
      'utf8'
    )
    fs.utimesSync(gemFile, recentTs / 1000, recentTs / 1000)

    const prevHome = process.env.HOME
    const prevUserProfile = process.env.USERPROFILE
    process.env.HOME = dir
    process.env.USERPROFILE = dir

    // Case A: Foreign workspace runtime row (gemini in ws-other) must NOT pollute focused ws-mine (codex)
    // and untagged focused chat (agent: null) whose ID is Codex in ws-mine must NOT select Gemini!
    let hostScenario: 'foreign-and-chat' | 'ambiguous-in-ws' = 'foreign-and-chat'
    const rpcHandlers = new Map<string, (input?: unknown) => Promise<unknown>>()
    try {
      activate({
        log: () => undefined,
        settings: {
          get: async () => ({
            enableAntigravity: false,
            enableClaude: false,
            enableCodex: true,
            enableOpenCode: false,
            enableGemini: true,
            enablePi: false,
            enableHermes: false
          }),
          set: async () => undefined,
          onDidChange: () => ({ dispose() {} })
        },
        storage: {
          get: async () => [],
          set: async () => undefined,
          onDidChange: () => ({ dispose() {} })
        },
        panels: {
          post: () => undefined,
          handle: (name: string, fn: any) => {
            rpcHandlers.set(name, fn)
            return { dispose() {} }
          }
        },
        commands: { register: () => ({ dispose() {} }) },
        events: { on: () => ({ dispose() {} }) },
        host: {
          has: (m: string) =>
            m === 'workspace.readContext' ||
            m === 'workspace.list' ||
            m === 'agents.list' ||
            m === 'agent.listSessions',
          call: async (m: string) => {
            if (m === 'workspace.readContext') {
              return hostScenario === 'foreign-and-chat'
                ? {
                    workspaceId: 'ws-mine',
                    displayName: 'Mine',
                    activeAgent: { surface: 'chat', providerSessionId: sharedId, agent: null }
                  }
                : {
                    workspaceId: 'ws-mine',
                    displayName: 'Mine',
                    activeTerminalId: 'term-ambig'
                  }
            }
            if (m === 'workspace.list') {
              return { workspaces: [{ id: 'ws-mine', name: 'Mine', path: '/mine' }] }
            }
            if (m === 'agents.list') {
              return hostScenario === 'foreign-and-chat'
                ? {
                    agents: [
                      { workspaceId: 'ws-mine', terminalId: 'term-1', sessionId: sharedId, agent: null, state: 'working' }
                    ]
                  }
                : {
                    agents: [
                      { workspaceId: 'ws-mine', terminalId: 'term-ambig', sessionId: sharedId, agent: null, state: 'working' }
                    ]
                  }
            }
            if (m === 'agent.listSessions') {
              return hostScenario === 'foreign-and-chat'
                ? {
                    sessions: [
                      { workspaceId: 'ws-mine', sessionId: sharedId, agent: 'codex', running: true },
                      // Conflicting foreign-workspace row MUST be filtered out!
                      { workspaceId: 'ws-foreign', sessionId: sharedId, agent: 'gemini', running: true }
                    ]
                  }
                : {
                    // Genuinely ambiguous in ws-mine (both codex and claude claim sharedId)
                    sessions: [
                      { workspaceId: 'ws-mine', sessionId: sharedId, agent: 'codex', running: true },
                      { workspaceId: 'ws-mine', sessionId: sharedId, agent: 'claude', running: true }
                    ]
                  }
            }
            return null
          }
        }
      } as any)

      const s1 = (await rpcHandlers.get('refresh')!()) as MetricsStatePayload
      assert.equal(s1.active, null, 'Untagged focused chat reconciled as Codex must NOT select Gemini')
      assert.equal(s1.followMode, 'empty-chat')
      const gem1 = s1.sessions.find((s) => s.source === 'gemini' && s.sessionId === sharedId)
      assert.ok(gem1)
      assert.equal(gem1.running, false, 'Foreign-workspace row must NOT pollute reconciliation or mark Gemini running')

      // Case B: Genuinely ambiguous untagged ID in focused workspace must stay out of unrestricted fallback
      hostScenario = 'ambiguous-in-ws'
      const s2 = (await rpcHandlers.get('refresh')!()) as MetricsStatePayload
      assert.equal(s2.active, null, 'Ambiguous untagged terminal ID must return empty-chat, not Gemini')
      assert.equal(s2.followMode, 'empty-chat')
      const gem2 = s2.sessions.find((s) => s.source === 'gemini' && s.sessionId === sharedId)
      assert.ok(gem2)
      assert.equal(gem2.running, false, 'Ambiguous untagged working terminal must NOT mark Gemini running')
    } finally {
      deactivate()
      if (prevHome === undefined) delete process.env.HOME
      else process.env.HOME = prevHome
      if (prevUserProfile === undefined) delete process.env.USERPROFILE
      else process.env.USERPROFILE = prevUserProfile
    }
  })
})

test('Polish Medium #2: Hermes SQLite DB cache key uses exactFsKey so equal-signature Project A and Project%20A DBs never collide', async () => {
  const { DatabaseSync } = req('node:sqlite')
  await withTempDir((dir) => {
    clearHermesFileCaches()
    const dirA = path.join(dir, 'Project A')
    const dirB = path.join(dir, 'Project%20A')
    fs.mkdirSync(dirA, { recursive: true })
    fs.mkdirSync(dirB, { recursive: true })
    const dbA = path.join(dirA, 'state.db')
    const dbB = path.join(dirB, 'state.db')
    const nowSec = Math.floor(Date.now() / 1000)

    const seedDb = (dbPath: string, sessId: string) => {
      const db = new DatabaseSync(dbPath)
      db.exec(`
        CREATE TABLE sessions (
          id TEXT PRIMARY KEY, source TEXT, model TEXT, title TEXT,
          started_at REAL, ended_at REAL, message_count INTEGER,
          input_tokens INTEGER, output_tokens INTEGER, cache_read_tokens INTEGER, cache_write_tokens INTEGER
        );
        CREATE TABLE messages (
          id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT, role TEXT, content TEXT,
          timestamp REAL, token_count INTEGER, finish_reason TEXT
        );
      `)
      db.prepare('INSERT INTO sessions VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').run(
        sessId, 'cli', 'gpt-5', sessId, nowSec - 10, nowSec - 5, 2, 500, 100, 200, 0
      )
      db.prepare('INSERT INTO messages (session_id, role, content, timestamp, token_count, finish_reason) VALUES (?, ?, ?, ?, ?, ?)').run(
        sessId, 'user', sessId, nowSec - 10, 0, null
      )
      db.prepare('INSERT INTO messages (session_id, role, content, timestamp, token_count, finish_reason) VALUES (?, ?, ?, ?, ?, ?)').run(
        sessId, 'assistant', 'Done', nowSec - 5, 100, 'stop'
      )
      db.close()
    }

    // Equal-length IDs and identical mtime so dbSig(dbA) === dbSig(dbB)!
    seedDb(dbA, 'hermes_db_aaaa')
    seedDb(dbB, 'hermes_db_bbbb')
    fs.utimesSync(dbA, nowSec, nowSec)
    fs.utimesSync(dbB, nowSec, nowSec)

    const resA = scanHermesSessions(dir, dbA, 24, 30 * 86_400_000)
    const resB = scanHermesSessions(dir, dbB, 24, 30 * 86_400_000)
    assert.deepEqual(resA.map((s) => s.sessionId), ['hermes_db_aaaa'])
    assert.deepEqual(resB.map((s) => s.sessionId), ['hermes_db_bbbb'])
  })
})

test('Polish Medium #3: single-pass <USER_REQUEST> scan handles Turkish İ UTF-16 length change and 4k repeated unclosed tags in linear time', () => {
  // 1) UTF-16 length-changing Turkish İ ('\u0130'.toLowerCase().length === 2) before <USER_REQUEST> must NOT shift slice indices!
  const turkishPrefix = 'İ'.repeat(25)
  const turkishPrompt = `${turkishPrefix}\n<USER_REQUEST>\nFix Turkish encoding bug\n</USER_REQUEST>\nTrailing`
  assert.equal(extractCleanSessionTitle(turkishPrompt), 'Fix Turkish encoding bug')

  // 2) 4,000 repeated unclosed inline <USER_REQUEST> tags must stay strictly linear (<50ms)!
  const repeated4k = 'note <USER_REQUEST> '.repeat(4000) + 'end'
  const t0 = performance.now()
  const out = extractCleanSessionTitle(repeated4k)
  const elapsedMs = performance.now() - t0
  assert.ok(out && out.startsWith('note <USER_REQUEST>'))
  assert.ok(elapsedMs < 50, `4k repeated unclosed <USER_REQUEST> must run in <50ms (took ${elapsedMs.toFixed(1)}ms)`)
})

test('Final tiny Medium: focusedHint {agent, terminalId} associates provider with matching untagged agents.list terminal before building scoped buckets', async () => {
  await withTempDir(async (dir) => {
    clearGeminiCache()
    const now = Date.now()
    const sharedId = 'focused-term-reconcile-4455'
    const chatsDir = path.join(dir, '.gemini', 'tmp', 'p', 'chats')
    fs.mkdirSync(chatsDir, { recursive: true })
    const gemFile = path.join(chatsDir, `session-2026-01-01T00-00-${sharedId}.json`)
    const recentTs = now - 11_000
    fs.writeFileSync(
      gemFile,
      JSON.stringify({
        sessionId: sharedId,
        messages: [
          { type: 'user', content: 'Gemini session', timestamp: new Date(recentTs - 1000).toISOString() },
          { type: 'gemini', model: 'gemini-2.5-pro', timestamp: new Date(recentTs).toISOString(), tokens: { input: 500, output: 80 } }
        ]
      }),
      'utf8'
    )
    fs.utimesSync(gemFile, recentTs / 1000, recentTs / 1000)

    const prevHome = process.env.HOME
    const prevUserProfile = process.env.USERPROFILE
    process.env.HOME = dir
    process.env.USERPROFILE = dir
    const rpcHandlers = new Map<string, (input?: unknown) => Promise<unknown>>()
    try {
      activate({
        log: () => undefined,
        settings: {
          get: async () => ({
            enableAntigravity: false,
            enableClaude: false,
            enableCodex: true,
            enableOpenCode: false,
            enableGemini: true,
            enablePi: false,
            enableHermes: false
          }),
          set: async () => undefined,
          onDidChange: () => ({ dispose() {} })
        },
        storage: {
          get: async () => [],
          set: async () => undefined,
          onDidChange: () => ({ dispose() {} })
        },
        panels: {
          post: () => undefined,
          handle: (name: string, fn: any) => {
            rpcHandlers.set(name, fn)
            return { dispose() {} }
          }
        },
        commands: { register: () => ({ dispose() {} }) },
        events: { on: () => ({ dispose() {} }) },
        host: {
          has: (m: string) =>
            m === 'workspace.readContext' || m === 'workspace.list' || m === 'agents.list',
          call: async (m: string) => {
            if (m === 'workspace.readContext') {
              // focusedHint carries {agent: 'codex', terminalId} WITHOUT providerSessionId!
              return {
                workspaceId: 'ws-ft',
                displayName: 'FT',
                activeAgent: { surface: 'terminal', terminalId: 'term-ft-1', agent: 'codex' }
              }
            }
            if (m === 'workspace.list') {
              return { workspaces: [{ id: 'ws-ft', name: 'FT', path: '/ft' }] }
            }
            if (m === 'agents.list') {
              // Untagged working row matching terminalId with sessionId!
              return {
                agents: [
                  {
                    workspaceId: 'ws-ft',
                    terminalId: 'term-ft-1',
                    sessionId: sharedId,
                    agent: null,
                    state: 'working'
                  }
                ]
              }
            }
            return null
          }
        }
      } as any)

      const state = (await rpcHandlers.get('getState')!()) as MetricsStatePayload
      assert.equal(state.active, null, 'Focused Codex terminal must NOT select Gemini session sharing same ID')
      assert.equal(state.followMode, 'empty-chat')
      const gemInList = state.sessions.find((s) => s.source === 'gemini' && s.sessionId === sharedId)
      assert.ok(gemInList)
      assert.equal(
        gemInList.running,
        false,
        'focusedHint.agent must scope matching untagged terminal sessionId so Gemini is never marked running'
      )
    } finally {
      deactivate()
      if (prevHome === undefined) delete process.env.HOME
      else process.env.HOME = prevHome
      if (prevUserProfile === undefined) delete process.env.USERPROFILE
      else process.env.USERPROFILE = prevUserProfile
    }
  })
})
