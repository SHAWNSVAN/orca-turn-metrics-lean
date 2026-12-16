import assert from 'node:assert/strict'
import fs from 'node:fs'
import { createRequire } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import vm from 'node:vm'
import zlib from 'node:zlib'
import { clearAntigravityCache, parseAntigravityFile } from '../src/adapters/antigravity.ts'
import { clearClaudeCache, scanQoderSessions } from '../src/adapters/claude.ts'
import { clearCopilotCache, scanCopilotSessions } from '../src/adapters/copilot.ts'
import { clearDshCache, parseDshFile, scanDshSessions } from '../src/adapters/dsh.ts'
import {
  clearExtraAgentsCache,
  scanDevinSessions,
  scanDroidSessions,
  scanJcodeSessions,
  scanKimiSessions,
  scanMuseSessions
} from '../src/adapters/extra-agents.ts'
import { clearGeminiCache, scanQwenCodeSessions } from '../src/adapters/gemini.ts'
import { collectAllSessions } from '../src/adapters/index.ts'
import { clearOpenCodeCache, scanOpenCodeSessions } from '../src/adapters/opencode.ts'
import {
  clearPiCache,
  scanOmpSessions,
  scanOpenClawSessions,
  scanPrimeAgentSessions
} from '../src/adapters/pi.ts'
import { clearZcodeCache, scanZcodeSessions } from '../src/adapters/zcode.ts'
import { computeCacheHealth } from '../src/cache-health.ts'
import { buildUsageHistory } from '../src/history.ts'
import { buildStatusBarTooltip } from '../src/i18n.ts'
import { computeSessionCostSummary, estimateCostUsd, lookupModelPrice } from '../src/pricing.ts'
import { extractCleanSessionTitle } from '../src/adapters/common.ts'
import {
  ALL_SOURCES,
  ORCA_TUI_AGENT_NAMES,
  SOURCE_LABELS,
  STATUS_BAR_TEXT_MAX_LEN,
  STATUS_BAR_TOOLTIP_MAX_LEN,
  formatStatusBarText,
  type PluginConfig,
  type SessionMetrics
} from '../src/protocol.ts'
import {
  normalizeAgentHint,
  pickActiveSession,
  resolveFocusedAgentInfo
} from '../src/selection.ts'
import activate, { deactivate } from '../src/worker.ts'

const req = createRequire(import.meta.url)
const CJK_RE = /[\u4e00-\u9fff]/
const REPO_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix))
}

function makeConcatenatedZstd(chunks: string[]): Buffer {
  const zstdCompress = (zlib as unknown as { zstdCompressSync: (b: Buffer) => Buffer })
    .zstdCompressSync
  return Buffer.concat(chunks.map((c) => zstdCompress(Buffer.from(c, 'utf8'))))
}

function allEnabledConfig(overrides?: Partial<PluginConfig>): PluginConfig {
  const enabledSources: Record<string, boolean> = {}
  for (const s of ALL_SOURCES) enabledSources[s] = true
  return {
    clickOpenMode: 'sidebar',
    defaultPanelTab: 'history',
    popoverAutoClose: true,
    tokenScope: 'session',
    statusBarPreset: 'full',
    statusBarSections: ['tokens', 'cache', 'reasoning', 'turns', 'ttft', 'speed'],
    panelTheme: 'auto',
    language: 'en',
    showAgentPrefix: true,
    pollIntervalSec: 3,
    enableCacheExpiryWarning: true,
    cacheTtlMinutes: 0,
    compactRecommendK: 120,
    opencodeDbPath: '',
    piSessionsPath: '',
    hermesStatePath: '',
    dshSessionsPath: '',
    zcodeDbPath: '',
    enabledSources,
    ...overrides
  }
}

test('v1.10.0 DSH adapter parses multi-frame zstd session, exact TTFT/tok/s, context window, DeepSeek 60m TTL, pricing, history & rank #26+ deep lookup', () => {
  clearDshCache()
  const tmpHome = makeTempDir('tm-v110-dsh-')
  try {
    const now = Date.now()
    const wrasseCwd = 'C:\\Users\\ASUS\\orca\\workspaces\\测试111\\wrasse'
    const sessId = 'b2666000-ed9e-4cb4-bf82-54da4536419a'
    const sessDir = path.join(
      tmpHome,
      '.dsh',
      'sessions',
      '--C-Users-ASUS-orca-workspaces-test-wrasse--',
      sessId
    )
    fs.mkdirSync(sessDir, { recursive: true })

    const t0 = now - 60_000
    const frame1 =
      JSON.stringify({
        type: 'session',
        version: 4,
        id: sessId,
        createdAt: t0,
        cwd: wrasseCwd,
        isSeeded: false,
        delegationDepth: 0
      }) + '\n'
    const frame2 =
      [
        JSON.stringify({
          type: 'model/selection',
          seq: 3,
          time: t0 + 100,
          data: { provider: 'deepseek-official', model: 'deepseek-flash', reasoningEffort: 'max' }
        }),
        JSON.stringify({
          type: 'turn/start',
          seq: 6,
          time: t0 + 200,
          data: { turn: 1 }
        }),
        JSON.stringify({
          type: 'step/start',
          seq: 8,
          time: t0 + 300,
          data: { turn: 1, step: 1 }
        }),
        JSON.stringify({
          type: 'user/message',
          seq: 10,
          time: t0 + 310,
          data: { content: [{ type: 'text', text: 'Draw a pelican riding a bicycle' }], source: { kind: 'user' } }
        }),
        JSON.stringify({
          type: 'request/context',
          seq: 14,
          time: t0 + 320,
          data: { provider: 'deepseek-official', model: 'deepseek-flash', contextWindow: 1048576 }
        }),
        JSON.stringify({
          type: 'session/title',
          seq: 15,
          time: t0 + 330,
          data: { title: 'Pelican Bike Art', source: { kind: 'generated' } }
        })
      ].join('\n') + '\n'
    const frame3 =
      [
        JSON.stringify({
          type: 'assistant/message',
          seq: 17,
          time: t0 + 3800,
          data: {
            turn: 1,
            step: 1,
            message: {
              role: 'assistant',
              source: { kind: 'model', provider: 'deepseek-official', model: 'deepseek-flash' }
            },
            usage: {
              inputTokens: 1200,
              outputTokens: 600,
              cacheReadTokens: 120000,
              cacheWriteTokens: 0,
              totalTokens: 121800
            },
            stream: [
              { type: 'chunk', time: t0 + 1300, chunk: { type: 'block-start', index: 0, blockType: 'text' } },
              { type: 'chunk', time: t0 + 3300, chunk: { type: 'finish', reason: { kind: 'stop' } } }
            ]
          }
        }),
        JSON.stringify({ type: 'turn/end', seq: 18, time: t0 + 3850, data: { turn: 1 } })
      ].join('\n') + '\n'

    const zstdPath = path.join(sessDir, 'session.v4.jsonl.zstd')
    fs.writeFileSync(zstdPath, makeConcatenatedZstd([frame1, frame2, frame3]))

    // Add a subagent session (delegationDepth: 1) which MUST be skipped
    const subDir = path.join(tmpHome, '.dsh', 'sessions', '--sub--', 'subagent-0001')
    fs.mkdirSync(subDir, { recursive: true })
    fs.writeFileSync(
      path.join(subDir, 'session.v4.jsonl.zstd'),
      makeConcatenatedZstd([
        JSON.stringify({
          type: 'session',
          version: 4,
          id: 'subagent-0001',
          createdAt: t0,
          cwd: wrasseCwd,
          delegationDepth: 1
        }) + '\n'
      ])
    )

    // Add 26 newer dummy sessions to verify rank #26+ deep priority lookup
    const oldTargetTime = new Date(now - 5 * 86_400_000)
    fs.utimesSync(zstdPath, oldTargetTime, oldTargetTime)
    for (let i = 0; i < 26; i++) {
      const id = `dsh-newer-${String(i).padStart(2, '0')}`
      const d = path.join(tmpHome, '.dsh', 'sessions', '--newer--', id)
      fs.mkdirSync(d, { recursive: true })
      fs.writeFileSync(
        path.join(d, 'session.jsonl'),
        [
          JSON.stringify({ type: 'session', version: 4, id, createdAt: now - 1000 * (i + 1), cwd: '/tmp/other', delegationDepth: 0 }),
          JSON.stringify({
            type: 'assistant/message',
            time: now - 1000 * (i + 1),
            data: {
              turn: 1,
              step: 1,
              message: { source: { provider: 'deepseek-official', model: 'deepseek-flash' } },
              usage: { inputTokens: 100, outputTokens: 20, cacheReadTokens: 0, cacheWriteTokens: 0, totalTokens: 120 }
            }
          })
        ].join('\n')
      )
    }

    const parsed = parseDshFile(zstdPath, oldTargetTime.getTime())
    assert.ok(parsed)
    assert.equal(parsed.source, 'dsh')
    assert.equal(parsed.sessionId, sessId)
    assert.equal(parsed.title, 'Pelican Bike Art')
    assert.equal(parsed.cwd, wrasseCwd)
    assert.equal(parsed.model, 'deepseek-flash')
    assert.equal(parsed.contextWindowTokens, 1048576)
    assert.equal(parsed.turnCount, 1)
    assert.equal(parsed.totals.input, 1200)
    assert.equal(parsed.totals.cached, 120000)
    assert.equal(parsed.totals.output, 600)
    assert.equal(parsed.totals.totalTokens, 121800)
    assert.equal(parsed.totals.cachePct, 99)
    assert.equal(parsed.latestTurn?.ttftMs, 1000)
    assert.equal(parsed.latestTurn?.genMs, 2000)
    assert.equal(parsed.latestTurn?.durMs, 3000)
    assert.ok(parsed.latestTurn?.tps != null && Math.abs(parsed.latestTurn.tps - 300) < 1)

    // Auto cache TTL -> DeepSeek 60m
    const ch = computeCacheHealth(parsed, { nowMs: t0 + 10_000, cacheTtlMinutes: 0, compactRecommendK: 120 })
    assert.equal(ch.effectiveTtlMinutes, 60)
    assert.equal(ch.ttlProvider, 'DeepSeek')
    assert.equal(ch.status, 'warm')

    // Official pricing for deepseek-flash
    const rate = lookupModelPrice(parsed.model)
    assert.deepEqual(rate, { input: 0.3, cached: 0.006, cacheWrite: 0.3, output: 1.2 })
    const cost = estimateCostUsd(parsed.model, parsed.totals.input, parsed.totals.cached, 0, parsed.totals.output)
    assert.ok(cost != null && cost > 0)

    // Deep priority lookup finds rank #27 session and excludes subagent
    const scanned = scanDshSessions(tmpHome, undefined, 24, 30 * 86_400_000, [sessId])
    assert.ok(scanned.some((s) => s.sessionId === sessId), 'deep lookup should recover rank #27 DSH session')
    assert.ok(!scanned.some((s) => s.sessionId === 'subagent-0001'), 'subagent must be skipped')

    // History aggregation reconciles DSH usageBuckets
    const hist = buildUsageHistory([parsed], '365d', now)
    assert.equal(hist.totalTokens, 121800)
    assert.equal(hist.agents.find((a) => a.source === 'dsh')?.totalTokens, 121800)
    assert.ok(hist.estimatedCostUsd != null && hist.estimatedCostUsd > 0)
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true })
  }
})

test('v1.10.0 screenshot bug regression: AGY branch-naming helper is filtered and focused DSH / non-metrics CLI NEVER falls back to AGY', () => {
  clearAntigravityCache()
  const tmpHome = makeTempDir('tm-v110-agy-')
  try {
    const wrasseCwd = 'C:\\Users\\ASUS\\orca\\workspaces\\测试111\\wrasse'
    // 1. Single-turn Orca internal branch-naming helper transcript -> MUST be filtered out
    const helperDir = path.join(
      tmpHome,
      '.gemini',
      'antigravity-cli',
      'brain',
      '00903a52-ae38-4ef3-8fcc-4e9b403f1254',
      '.system_generated',
      'logs'
    )
    fs.mkdirSync(helperDir, { recursive: true })
    const helperFile = path.join(helperDir, 'transcript.jsonl')
    fs.writeFileSync(
      helperFile,
      [
        JSON.stringify({
          step_index: 0,
          type: 'USER_INPUT',
          created_at: new Date().toISOString(),
          content:
            '<USER_REQUEST>\nGenerate a short git branch name that summarizes the coding task described below.\nOutput ONLY the branch name on a single line, nothing else.\n\nUser request:\n你好\n</USER_REQUEST>'
        }),
        JSON.stringify({
          step_index: 1,
          type: 'MODEL_RESPONSE',
          model: 'gemini-4-neon-high',
          input_tokens: 150,
          output_tokens: 10,
          created_at: new Date().toISOString()
        })
      ].join('\n')
    )
    assert.equal(parseAntigravityFile(helperFile, Date.now()), null)

    // 2. Real user AGY session in the same wrasse cwd
    const now = Date.now()
    const agySession: SessionMetrics = {
      key: 'antigravity:agy-real-1',
      source: 'antigravity',
      sessionId: 'agy-real-1',
      title: 'Real AGY chat',
      cwd: wrasseCwd,
      model: 'gemini-4-neon-high',
      updatedAt: now - 5000,
      running: false,
      turnCount: 2,
      totals: { input: 500, cached: 1000, cacheWrite: 0, output: 100, reasoning: 0, totalTokens: 1600, cachePct: 67 },
      latestTurn: null,
      latestContext: null,
      avgTps: null,
      avgTtftMs: null,
      turns: []
    }
    const dshSession: SessionMetrics = {
      key: 'dsh:b2666000-ed9e-4cb4-bf82-54da4536419a',
      source: 'dsh',
      sessionId: 'b2666000-ed9e-4cb4-bf82-54da4536419a',
      title: '你好',
      cwd: wrasseCwd,
      model: 'deepseek-flash',
      updatedAt: now - 10_000,
      running: false,
      turnCount: 3,
      totals: { input: 45542, cached: 4207232, cacheWrite: 0, output: 89353, reasoning: 0, totalTokens: 4342127, cachePct: 99 },
      latestTurn: null,
      latestContext: null,
      avgTps: 292.3,
      avgTtftMs: 1164,
      turns: []
    }

    // 2a. Focused DSH terminal WITHOUT providerSessionId picks DSH even when AGY is newer in same cwd
    const resDsh = pickActiveSession([agySession, dshSession], {
      pinnedKey: null,
      focusedPath: wrasseCwd,
      hasFocusedWorkspace: true,
      workspaceSessionPrefixes: new Set(),
      focusedHint: { surface: 'terminal', terminalId: 'term-dsh', agent: 'dsh' }
    })
    assert.equal(resDsh.session?.source, 'dsh')
    assert.equal(resDsh.session?.sessionId, dshSession.sessionId)

    // 2b. Focused DSH terminal when NO DSH session exists yet -> empty-chat, NEVER hijacks with AGY!
    const resDshEmpty = pickActiveSession([agySession], {
      pinnedKey: null,
      focusedPath: wrasseCwd,
      hasFocusedWorkspace: true,
      workspaceSessionPrefixes: new Set(),
      focusedHint: { surface: 'terminal', terminalId: 'term-dsh', agent: 'dsh' }
    })
    assert.equal(resDshEmpty.session, null)
    assert.equal(resDshEmpty.followMode, 'empty-chat')
    assert.equal(resDshEmpty.focusedAgent?.source, 'dsh')
    assert.equal(resDshEmpty.focusedAgent?.hasLocalMetrics, true)

    // 2c. Focused non-metrics Orca CLI (Cursor / CodeBuddy / Grok) -> unsupported-agent, NEVER hijacks with AGY!
    for (const nonMetricsAgent of ['cursor', 'codebuddy', 'cline', 'grok', 'kiro', 'rovo', 'continue', 'aider']) {
      const resUnsup = pickActiveSession([agySession, dshSession], {
        pinnedKey: null,
        focusedPath: wrasseCwd,
        hasFocusedWorkspace: true,
        workspaceSessionPrefixes: new Set(),
        focusedHint: { surface: 'terminal', terminalId: `term-${nonMetricsAgent}`, agent: nonMetricsAgent }
      })
      assert.equal(resUnsup.session, null, `${nonMetricsAgent} must never hijack with another agent`)
      assert.equal(resUnsup.followMode, 'unsupported-agent')
      assert.equal(resUnsup.focusedAgent?.hasLocalMetrics, false)
      assert.ok(resUnsup.focusedAgent?.name)
    }

    // 2d. exactWorkspaceEntries tagged with a non-metrics provider never matches another agent by ID
    const resScoped = pickActiveSession([agySession], {
      pinnedKey: null,
      focusedPath: wrasseCwd,
      hasFocusedWorkspace: true,
      workspaceSessionPrefixes: new Set(),
      strictWorkspaceIsolation: true,
      exactWorkspaceEntries: [{ id: 'agy-real-1', provider: 'cursor' }]
    })
    assert.equal(resScoped.session, null)
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true })
  }
})

test('v1.10.0 all 12 additional local-metrics CLI adapters parse real-format fixtures accurately', () => {
  clearZcodeCache()
  clearCopilotCache()
  clearPiCache()
  clearClaudeCache()
  clearGeminiCache()
  clearOpenCodeCache()
  clearExtraAgentsCache()

  const tmpHome = makeTempDir('tm-v110-all-')
  const now = Date.now()
  const isoNow = new Date(now - 30_000).toISOString()
  const isoLater = new Date(now - 25_000).toISOString()

  try {
    // 1. ZCode SQLite (verifies input - cache subtraction & reasoning subset & TTFT/dur)
    const { DatabaseSync } = req('node:sqlite')
    const zcodeDb = path.join(tmpHome, '.zcode', 'cli', 'db', 'db.sqlite')
    fs.mkdirSync(path.dirname(zcodeDb), { recursive: true })
    const db = new DatabaseSync(zcodeDb)
    db.exec(`
      CREATE TABLE session (id TEXT PRIMARY KEY, directory TEXT, title TEXT, time_created INT, time_updated INT, time_deleted INT, parent_id TEXT);
      CREATE TABLE model_usage (
        id TEXT PRIMARY KEY, session_id TEXT, turn_id TEXT, provider_id TEXT, model_id TEXT, status TEXT,
        started_at INT, first_token_at INT, completed_at INT, duration_ms INT, time_to_first_token_ms INT,
        input_tokens INT, output_tokens INT, reasoning_tokens INT,
        cache_creation_input_tokens INT, cache_read_input_tokens INT, computed_total_tokens INT
      );
    `)
    db.prepare(`INSERT INTO session VALUES (?, ?, ?, ?, ?, NULL, NULL)`).run(
      'sess_zcode_01',
      '/proj/zcode',
      'Build chart',
      now - 40_000,
      now - 20_000
    )
    db.prepare(
      `INSERT INTO model_usage VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      'u1',
      'sess_zcode_01',
      'turn_1',
      'deepseek-official',
      'deepseek-v4.1-flash',
      'completed',
      now - 30_000,
      now - 28_000,
      now - 24_000,
      6000,
      2000,
      304631,
      1270,
      869,
      0,
      300672,
      305901
    )
    db.close()

    const zSessions = scanZcodeSessions(tmpHome, undefined, 10)
    assert.equal(zSessions.length, 1)
    assert.equal(zSessions[0].source, 'zcode')
    assert.equal(zSessions[0].totals.input, 304631 - 300672)
    assert.equal(zSessions[0].totals.cached, 300672)
    assert.equal(zSessions[0].totals.output, 1270)
    assert.equal(zSessions[0].totals.reasoning, 869)
    assert.equal(zSessions[0].totals.totalTokens, 305901)
    assert.equal(zSessions[0].latestTurn?.ttftMs, 2000)

    // 2. GitHub Copilot CLI (shutdown modelMetrics with accountingSnapshot dedup)
    const copilotDir = path.join(tmpHome, '.copilot', 'session-state', '1b087d44-eb9c-41cc-9f6c-2e22795cd065')
    fs.mkdirSync(copilotDir, { recursive: true })
    fs.writeFileSync(
      path.join(copilotDir, 'events.jsonl'),
      [
        JSON.stringify({
          type: 'session.start',
          timestamp: isoNow,
          data: {
            sessionId: '1b087d44-eb9c-41cc-9f6c-2e22795cd065',
            startTime: isoNow,
            selectedModel: 'gpt-5.3-codex',
            context: { cwd: '/proj/copilot', branch: 'main' }
          }
        }),
        JSON.stringify({ type: 'user.message', timestamp: isoNow, data: { content: 'Explain this file' } }),
        JSON.stringify({
          type: 'session.shutdown',
          timestamp: isoLater,
          data: {
            currentModel: 'gpt-5.3-codex',
            totalApiDurationMs: 4200,
            accountingSnapshot: { v: 1 },
            modelMetrics: {
              'gpt-5.3-codex': {
                usage: { inputTokens: 22858, outputTokens: 139, cacheReadTokens: 10000, cacheWriteTokens: 0, reasoningTokens: 77 }
              }
            }
          }
        })
      ].join('\n')
    )
    const cSessions = scanCopilotSessions(tmpHome, 10)
    assert.equal(cSessions.length, 1)
    assert.equal(cSessions[0].source, 'copilot')
    assert.equal(cSessions[0].totals.input, 12858)
    assert.equal(cSessions[0].totals.cached, 10000)
    assert.equal(cSessions[0].totals.output, 139)
    assert.equal(cSessions[0].totals.reasoning, 77)
    assert.equal(cSessions[0].hasMeasuredContext, false)

    // 3. Pi-family: OMP, Prime Agent, OpenClaw
    const piSample = [
      JSON.stringify({ type: 'session', id: 'pi-fam-001', cwd: '/proj/pi-fam', timestamp: isoNow }),
      JSON.stringify({ type: 'message', timestamp: isoNow, message: { role: 'user', content: 'Refactor auth' } }),
      JSON.stringify({
        type: 'message',
        timestamp: isoLater,
        message: {
          role: 'assistant',
          model: 'claude-sonnet-4-5',
          usage: { input: 500, cacheRead: 2000, cacheWrite: 100, output: 300, reasoning: 50 }
        }
      })
    ].join('\n')

    const ompFile = path.join(tmpHome, '.omp', 'agent', 'sessions', 'omp-1.jsonl')
    fs.mkdirSync(path.dirname(ompFile), { recursive: true })
    fs.writeFileSync(ompFile, piSample)
    assert.equal(scanOmpSessions(tmpHome, 10)[0]?.source, 'omp')
    assert.equal(scanOmpSessions(tmpHome, 10)[0]?.totals.output, 350)

    const primeFile = path.join(tmpHome, '.prime', 'agent', 'sessions', 'prime-1.jsonl')
    fs.mkdirSync(path.dirname(primeFile), { recursive: true })
    fs.writeFileSync(primeFile, piSample)
    assert.equal(scanPrimeAgentSessions(tmpHome, 10)[0]?.source, 'prime-agent')

    const clawFile = path.join(tmpHome, '.openclaw', 'agents', 'default', 'sessions', 'claw-1.jsonl')
    fs.mkdirSync(path.dirname(clawFile), { recursive: true })
    fs.writeFileSync(clawFile, piSample)
    assert.equal(scanOpenClawSessions(tmpHome, 10)[0]?.source, 'openclaw')

    // 4. Qoder CLI (including qoder-cn)
    const qoderFile = path.join(tmpHome, '.qoder', 'projects', 'p1', 'qoder-001.jsonl')
    fs.mkdirSync(path.dirname(qoderFile), { recursive: true })
    fs.writeFileSync(
      qoderFile,
      [
        JSON.stringify({ type: 'workspace-directories', directories: ['/proj/qoder'], timestamp: isoNow }),
        JSON.stringify({ type: 'user', sessionId: 'qoder-001', timestamp: isoNow, message: { content: 'Fix SQL query' } }),
        JSON.stringify({
          type: 'assistant',
          sessionId: 'qoder-001',
          timestamp: isoLater,
          message: {
            id: 'm1',
            model: 'qwen3-coder',
            usage: { input_tokens: 800, cache_read_input_tokens: 4000, cache_creation_input_tokens: 0, output_tokens: 250 }
          }
        })
      ].join('\n')
    )
    const qoderSessions = scanQoderSessions(tmpHome, 10)
    assert.equal(qoderSessions.length, 1)
    assert.equal(qoderSessions[0].source, 'qoder')
    assert.equal(qoderSessions[0].cwd, '/proj/qoder')
    assert.equal(qoderSessions[0].totals.totalTokens, 5050)

    // 5. Kimi Code
    const kimiRoot = path.join(tmpHome, '.kimi-code', 'sessions')
    const kimiSessDir = path.join(kimiRoot, 'projhash', 'session_kimi01')
    fs.mkdirSync(path.join(kimiSessDir, 'agents', 'main'), { recursive: true })
    fs.writeFileSync(
      path.join(kimiRoot, 'session_index.jsonl'),
      JSON.stringify({ sessionId: 'session_kimi01', workDir: '/proj/kimi' }) + '\n'
    )
    fs.writeFileSync(
      path.join(kimiSessDir, 'state.json'),
      JSON.stringify({ title: 'Optimize kernel', createdAt: now - 30_000, updatedAt: now - 20_000, agents: { main: { type: 'main', parentAgentId: null } } })
    )
    fs.writeFileSync(
      path.join(kimiSessDir, 'agents', 'main', 'wire.jsonl'),
      [
        JSON.stringify({ type: 'config.update', modelAlias: 'kimi-k2.5', timestamp: now - 29_000 }),
        JSON.stringify({ type: 'context.append_message', timestamp: now - 28_000, message: { role: 'user', content: 'Optimize kernel' } }),
        JSON.stringify({
          type: 'usage.record',
          usageScope: 'call',
          model: 'kimi-k2.5',
          timestamp: now - 24_000,
          usage: { inputOther: 600, inputCacheRead: 5000, inputCacheCreation: 0, output: 400 }
        }),
        JSON.stringify({
          type: 'usage.record',
          usageScope: 'session',
          model: 'kimi-k2.5',
          timestamp: now - 23_000,
          usage: { inputOther: 600, inputCacheRead: 5000, inputCacheCreation: 0, output: 400 }
        })
      ].join('\n')
    )
    const kimiSessions = scanKimiSessions(tmpHome, 10)
    assert.equal(kimiSessions.length, 1)
    assert.equal(kimiSessions[0].source, 'kimi')
    assert.equal(kimiSessions[0].cwd, '/proj/kimi')
    assert.equal(kimiSessions[0].totals.totalTokens, 6000)

    // 6. Muse
    const museFile = path.join(tmpHome, '.local', 'share', 'muse', 'sessions', 'muse-sess-1', 'session.jsonl')
    fs.mkdirSync(path.dirname(museFile), { recursive: true })
    fs.writeFileSync(
      museFile,
      [
        JSON.stringify({ payload_type: 'runtime.session.metadata', recorded_at: now * 1000, payload: { record: { workspace_root: '/proj/muse' } } }),
        JSON.stringify({ payload_type: 'run.model.configured', recorded_at: now * 1000, payload: { record: { model_id: 'claude-sonnet-5-5' } } }),
        JSON.stringify({ payload_type: 'runtime.user_intent.accepted', recorded_at: (now - 10_000) * 1000, payload: { refill_blocks: [{ type: 'text', text: 'Write tests' }] } }),
        JSON.stringify({
          payload_type: 'runtime.session',
          recorded_at: (now - 5_000) * 1000,
          payload: { event: { kind: 'model_completed', model: 'claude-sonnet-5-5', usage: { input_tokens: 1500, output_tokens: 300 } } }
        })
      ].join('\n')
    )
    const museSessions = scanMuseSessions(tmpHome, 10)
    assert.equal(museSessions.length, 1)
    assert.equal(museSessions[0].source, 'muse')
    assert.equal(museSessions[0].totals.totalTokens, 1800)

    // 7. Devin CLI
    const prevDevinHome = process.env.DEVIN_HOME
    try {
      const devinHome = path.join(tmpHome, 'devin-cli')
      process.env.DEVIN_HOME = devinHome
      const devinFile = path.join(devinHome, 'transcripts', 'devin-01.json')
      fs.mkdirSync(path.dirname(devinFile), { recursive: true })
      fs.writeFileSync(
        devinFile,
        JSON.stringify({
          session_id: 'devin-01',
          working_directory: '/proj/devin',
          agent: { model_name: 'gpt-5.4' },
          steps: [
            { source: 'user', timestamp: isoNow, message: 'Fix CI pipeline' },
            {
              source: 'agent',
              timestamp: isoLater,
              metadata: { metrics: { prompt_tokens: 3000, cache_read_tokens: 2000, completion_tokens: 400 } }
            }
          ]
        })
      )
      const devinSessions = scanDevinSessions(tmpHome, 10)
      assert.equal(devinSessions.length, 1)
      assert.equal(devinSessions[0].source, 'devin')
      assert.equal(devinSessions[0].totals.input, 1000)
      assert.equal(devinSessions[0].totals.cached, 2000)
      assert.equal(devinSessions[0].totals.output, 400)
    } finally {
      if (prevDevinHome === undefined) delete process.env.DEVIN_HOME
      else process.env.DEVIN_HOME = prevDevinHome
    }

    // 8. Jcode
    const jcodeFile = path.join(tmpHome, '.jcode', 'sessions', 'session_jc01.json')
    fs.mkdirSync(path.dirname(jcodeFile), { recursive: true })
    fs.writeFileSync(
      jcodeFile,
      JSON.stringify({
        id: 'jc01',
        title: 'Add webhook',
        working_dir: '/proj/jcode',
        model: 'claude-opus-4-6',
        created_at: isoNow,
        updated_at: isoLater,
        messages: [
          { role: 'user', timestamp: isoNow, content: 'Add webhook' },
          { role: 'assistant', timestamp: isoLater, content: 'Done', token_usage: { input_tokens: 1800, output_tokens: 320 } }
        ]
      })
    )
    const jcodeSessions = scanJcodeSessions(tmpHome, 10)
    assert.equal(jcodeSessions.length, 1)
    assert.equal(jcodeSessions[0].source, 'jcode')
    assert.equal(jcodeSessions[0].totals.totalTokens, 2120)

    // 9. Factory Droid
    const droidFile = path.join(tmpHome, '.factory', 'sessions', 'droid-01.jsonl')
    fs.mkdirSync(path.dirname(droidFile), { recursive: true })
    fs.writeFileSync(
      droidFile,
      [
        JSON.stringify({ type: 'session_start', id: 'droid-01', cwd: '/proj/droid', timestamp: isoNow }),
        JSON.stringify({ type: 'message', role: 'user', text: 'Audit Dockerfile', timestamp: isoNow })
      ].join('\n')
    )
    fs.writeFileSync(
      path.join(tmpHome, '.factory', 'sessions', 'droid-01.settings.json'),
      JSON.stringify({
        model: 'claude-sonnet-4-5',
        tokenUsage: { inputTokens: 1200, cacheReadTokens: 8000, cacheCreationTokens: 300, outputTokens: 500 }
      })
    )
    const droidSessions = scanDroidSessions(tmpHome, 10)
    assert.equal(droidSessions.length, 1)
    assert.equal(droidSessions[0].source, 'droid')
    assert.equal(droidSessions[0].totals.totalTokens, 10000)
    assert.equal(droidSessions[0].hasMeasuredContext, false)

    // 10. Qwen Code
    const qwenFile = path.join(tmpHome, '.qwen', 'projects', 'p1', 'chats', 'qwen-01.jsonl')
    fs.mkdirSync(path.dirname(qwenFile), { recursive: true })
    fs.writeFileSync(
      qwenFile,
      [
        JSON.stringify({ type: 'user', sessionId: 'qwen-01', cwd: '/proj/qwen', timestamp: isoNow, content: 'Write unit test' }),
        JSON.stringify({
          type: 'assistant',
          sessionId: 'qwen-01',
          model: 'qwen3-coder',
          timestamp: isoLater,
          usageMetadata: { promptTokenCount: 2500, cachedContentTokenCount: 1500, candidatesTokenCount: 300, thoughtsTokenCount: 100 }
        })
      ].join('\n')
    )
    const qwenSessions = scanQwenCodeSessions(tmpHome, 10)
    assert.equal(qwenSessions.length, 1)
    assert.equal(qwenSessions[0].source, 'qwen-code')
    assert.equal(qwenSessions[0].totals.input, 1000)
    assert.equal(qwenSessions[0].totals.cached, 1500)
    assert.equal(qwenSessions[0].totals.output, 400)
    assert.equal(qwenSessions[0].totals.reasoning, 100)

    // 11. OpenCode 2 channel DB (`opencode-beta.db`)
    const prevXdg = process.env.XDG_DATA_HOME
    try {
      process.env.XDG_DATA_HOME = path.join(tmpHome, 'xdg-data')
      const ocDir = path.join(tmpHome, 'xdg-data', 'opencode')
      fs.mkdirSync(ocDir, { recursive: true })
      const oc2DbPath = path.join(ocDir, 'opencode-beta.db')
      const ocDb = new DatabaseSync(oc2DbPath)
      ocDb.exec(`
        CREATE TABLE session (id TEXT PRIMARY KEY, directory TEXT, title TEXT, model TEXT, time_updated INT, time_busy INT, time_idle INT);
        CREATE TABLE message (id TEXT PRIMARY KEY, session_id TEXT, type TEXT, time_created INT, time_updated INT, data TEXT);
      `)
      ocDb.prepare(`INSERT INTO session VALUES (?, ?, ?, ?, ?, NULL, ?)`).run('ses_oc2_01', '/proj/oc2', 'OC2 Test', 'gpt-5.4', now - 5000, now - 5000)
      ocDb.prepare(`INSERT INTO message VALUES (?, ?, ?, ?, ?, ?)`).run('m1', 'ses_oc2_01', 'user', now - 10_000, now - 10_000, JSON.stringify({ role: 'user', content: 'Hi OC2' }))
      ocDb.prepare(`INSERT INTO message VALUES (?, ?, ?, ?, ?, ?)`).run(
        'm2',
        'ses_oc2_01',
        'assistant',
        now - 9000,
        now - 5000,
        JSON.stringify({ role: 'assistant', modelID: 'gpt-5.4', tokens: { input: 900, output: 100, reasoning: 20, cache: { read: 1000, write: 0 } }, time: { created: now - 9000, completed: now - 5000 } })
      )
      ocDb.close()
      const ocSessions = scanOpenCodeSessions(tmpHome, undefined, 10)
      assert.ok(ocSessions.some((s) => s.sessionId === 'ses_oc2_01'))
    } finally {
      if (prevXdg === undefined) delete process.env.XDG_DATA_HOME
      else process.env.XDG_DATA_HOME = prevXdg
    }

    // Verify collectAllSessions picks up all newly created sessions cleanly
    const all = collectAllSessions(allEnabledConfig(), tmpHome, 10)
    for (const expectedSource of ['zcode', 'copilot', 'omp', 'prime-agent', 'openclaw', 'qoder', 'kimi', 'muse', 'jcode', 'droid', 'qwen-code']) {
      assert.ok(all.some((s) => s.source === expectedSource), `collectAllSessions should include ${expectedSource}`)
    }
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true })
  }
})

test('v1.10.0 manifest, 47-agent registry, panel SOURCE_LABELS parity, EN/ZH zero-CJK & 64/256 bounds across all 20 adapters + unsupported agents', () => {
  const manifest = JSON.parse(fs.readFileSync(path.join(REPO_DIR, 'orca-plugin.json'), 'utf8'))
  const pkg = JSON.parse(fs.readFileSync(path.join(REPO_DIR, 'package.json'), 'utf8'))

  assert.equal(manifest.version, '1.10.0')
  assert.equal(pkg.version, '1.10.0')
  assert.deepEqual(
    (manifest.capabilities || []).map((c: { kind: string }) => c.kind),
    ['storage:own', 'settings:own', 'workspace:read', 'agent:read', 'history:read']
  )

  // All 47 Orca TUI agents must exist in ORCA_TUI_AGENT_NAMES
  assert.equal(Object.keys(ORCA_TUI_AGENT_NAMES).length, 47)
  assert.equal(ALL_SOURCES.length, 20)

  // Verify every Orca agent resolves cleanly (either hasLocalMetrics=true with valid AgentSource, or hasLocalMetrics=false)
  for (const agentId of Object.keys(ORCA_TUI_AGENT_NAMES)) {
    const info = resolveFocusedAgentInfo(agentId)
    assert.ok(info, `resolveFocusedAgentInfo(${agentId}) must not be null`)
    assert.ok(info.name.length > 0)
    if (info.hasLocalMetrics) {
      assert.ok(info.source && ALL_SOURCES.includes(info.source))
    } else {
      assert.equal(info.source, null)
    }
  }
  assert.equal(normalizeAgentHint('opencode2'), 'opencode')
  assert.equal(normalizeAgentHint('claude-agent-teams'), 'claude')
  assert.equal(normalizeAgentHint('qoder-cn'), 'qoder')
  assert.equal(normalizeAgentHint('dsh'), 'dsh')

  // Verify panel/i18n.js & panel/app.js parity with ALL_SOURCES and 0 stray CJK in EN
  const ctx: Record<string, unknown> = {}
  ctx.window = ctx
  ctx.globalThis = ctx
  vm.runInNewContext(fs.readFileSync(path.join(REPO_DIR, 'panel/i18n.js'), 'utf8'), ctx)
  const i18n = (ctx as Record<string, any>).TurnMetricsI18n
  assert.equal(i18n.DICT.en.followMode['unsupported-agent'], 'No Local Logs')
  assert.equal(i18n.DICT.zh.followMode['unsupported-agent'], '无本地日志')
  assert.doesNotMatch(i18n.formatUnsupportedAgentTitle('Cursor', 'en'), CJK_RE)

  const appSource = fs.readFileSync(path.join(REPO_DIR, 'panel/app.js'), 'utf8')
  const styleSource = fs.readFileSync(path.join(REPO_DIR, 'panel/style.css'), 'utf8')
  for (const src of ALL_SOURCES) {
    assert.ok(SOURCE_LABELS[src], `SOURCE_LABELS missing ${src}`)
    assert.ok(appSource.includes(`src-${src}`), `panel/app.js missing src-${src}`)
    assert.ok(styleSource.includes(`--src-${src}`), `panel/style.css missing --src-${src}`)
  }

  // Status bar <= 64 and tooltip <= 256 across all 20 adapters + unsupported-agent in EN & ZH
  const now = Date.now()
  for (const src of ALL_SOURCES) {
    const sample: SessionMetrics = {
      key: `${src}:s1`,
      source: src,
      sessionId: 's1',
      title: 'Test session',
      model: 'deepseek-v4.1-flash',
      updatedAt: now - 3_600_000,
      running: false,
      turnCount: 12,
      totals: { input: 50_000, cached: 4_200_000, cacheWrite: 0, output: 90_000, reasoning: 45_000, totalTokens: 4_340_000, cachePct: 99 },
      latestTurn: {
        turnIndex: 12,
        startedAt: now - 3_610_000,
        endedAt: now - 3_600_000,
        model: 'deepseek-v4.1-flash',
        input: 1200,
        cached: 130_000,
        cacheWrite: 0,
        output: 4000,
        reasoning: 2000,
        ttftMs: 1600,
        genMs: 14_000,
        durMs: 15_600,
        tps: 285.7,
        live: false
      },
      latestContext: { input: 1200, cached: 130_000, cacheWrite: 0, output: 4000, reasoning: 2000, totalTokens: 135_200, cachePct: 99 },
      avgTps: 285.7,
      avgTtftMs: 1600,
      turns: []
    }
    const ch = computeCacheHealth(sample, { nowMs: now, cacheTtlMinutes: 0, compactRecommendK: 120 })
    for (const lang of ['en', 'zh'] as const) {
      for (const preset of ['minimal', 'standard', 'full'] as const) {
        const bar = formatStatusBarText(sample, 'session', true, lang, ch, preset)
        assert.ok(bar.length <= STATUS_BAR_TEXT_MAX_LEN, `${src}/${lang}/${preset} bar too long (${bar.length}): ${bar}`)
        if (lang === 'en') assert.doesNotMatch(bar, CJK_RE, `Stray CJK in EN bar: ${bar}`)
      }
      const tip = buildStatusBarTooltip(sample, 'session', 'focused-session', 'sidebar', 'wrasse', lang, ch, false)
      assert.ok(tip.length <= STATUS_BAR_TOOLTIP_MAX_LEN, `${src}/${lang} tooltip too long (${tip.length})`)
      if (lang === 'en') assert.doesNotMatch(tip, CJK_RE, `Stray CJK in EN tooltip: ${tip}`)
    }
  }

  const cursorInfo = resolveFocusedAgentInfo('cursor')!
  for (const lang of ['en', 'zh'] as const) {
    const bar = formatStatusBarText(null, 'session', true, lang, null, 'full', undefined, cursorInfo)
    assert.ok(bar.length <= STATUS_BAR_TEXT_MAX_LEN)
    const tip = buildStatusBarTooltip(null, 'session', 'unsupported-agent', 'sidebar', 'wrasse', lang, null, false, cursorInfo)
    assert.ok(tip.length <= STATUS_BAR_TOOLTIP_MAX_LEN)
    if (lang === 'en') {
      assert.doesNotMatch(bar, CJK_RE)
      assert.doesNotMatch(tip, CJK_RE)
    }
  }
})

test('v1.10.0 review regression #1: Orca 1.4.311 workspace.readContext omitting activeTerminalId never falls back by cwd to Antigravity when sole working terminal is dsh or cursor', async () => {
  clearAntigravityCache()
  clearDshCache()
  const tmpHome = makeTempDir('tm-v110-notermid-')
  const wsPath = path.join(tmpHome, 'workspaces', 'wrasse')
  fs.mkdirSync(wsPath, { recursive: true })

  const now = Date.now()
  // Seed an existing 66M-token Antigravity session in the exact same cwd
  const agyDir = path.join(
    tmpHome,
    '.gemini',
    'antigravity-cli',
    'brain',
    'agy-big-66m-session',
    '.system_generated',
    'logs'
  )
  fs.mkdirSync(agyDir, { recursive: true })
  fs.writeFileSync(
    path.join(agyDir, 'transcript.jsonl'),
    [
      JSON.stringify({
        step_index: 0,
        type: 'USER_INPUT',
        created_at: new Date(now - 60_000).toISOString(),
        content: `<USER_REQUEST>\nAudit architecture\n</USER_REQUEST>\nCommand Working Directory: ${wsPath}`
      }),
      JSON.stringify({
        step_index: 1,
        type: 'MODEL_RESPONSE',
        model: 'gemini-4-neon-high',
        input_tokens: 157_348,
        cache_read_tokens: 65_000_000,
        output_tokens: 1_000_000,
        created_at: new Date(now - 50_000).toISOString()
      })
    ].join('\n')
  )

  const prevHome = process.env.HOME
  const prevUserProfile = process.env.USERPROFILE
  const prevAppData = process.env.APPDATA
  process.env.HOME = tmpHome
  process.env.USERPROFILE = tmpHome
  process.env.APPDATA = path.join(tmpHome, 'AppData', 'Roaming')

  let mockAgentType: 'dsh' | 'cursor' = 'dsh'
  const rpcHandlers = new Map<string, (input?: unknown) => Promise<unknown>>()
  try {
    activate({
      log: () => undefined,
      settings: {
        get: async () => ({
          language: 'en',
          enableAntigravity: true,
          enableDsh: true,
          enableClaude: false,
          enableCodex: false,
          enableOpenCode: false,
          enableGemini: false,
          enablePi: false,
          enableHermes: false,
          enableZcode: false,
          enableCopilot: false,
          enableOmp: false,
          enablePrimeAgent: false,
          enableOpenClaw: false,
          enableQoder: false,
          enableKimi: false,
          enableMuse: false,
          enableDevin: false,
          enableJcode: false,
          enableDroid: false,
          enableQwenCode: false
        }),
        set: async () => undefined,
        onDidChange: () => ({ dispose() {} })
      },
      storage: {
        get: async () => undefined,
        set: async () => undefined,
        onDidChange: () => ({ dispose() {} })
      },
      panels: {
        handle: (name: string, fn: (input?: unknown) => Promise<unknown>) => {
          rpcHandlers.set(name, fn)
          return { dispose() {} }
        },
        post: () => undefined
      },
      commands: { register: () => ({ dispose() {} }) },
      events: { on: () => ({ dispose() {} }) },
      host: {
        has: (m: string) =>
          m === 'workspace.readContext' ||
          m === 'workspace.list' ||
          m === 'agents.list' ||
          m === 'statusBar.update',
        call: async (m: string) => {
          if (m === 'workspace.readContext') {
            // Orca 1.4.311 shape: supplies `terminals` WITHOUT `activeTerminalId` or `activeAgent`!
            return {
              workspaceId: 'ws-wrasse',
              displayName: 'wrasse',
              branch: 'main',
              terminals: [{ id: 'term-sole-1', title: mockAgentType }]
            }
          }
          if (m === 'workspace.list') {
            return { workspaces: [{ id: 'ws-wrasse', name: 'wrasse', path: wsPath }] }
          }
          if (m === 'agents.list') {
            return {
              agents: [
                {
                  terminalId: 'term-sole-1',
                  workspaceId: 'ws-wrasse',
                  agent: mockAgentType,
                  state: 'working'
                  // No native sessionId yet!
                }
              ]
            }
          }
          return undefined
        }
      }
    } as any)

    const refresh = rpcHandlers.get('refresh')!

    // Case A: Sole working terminal is `dsh` with no DSH session yet -> empty-chat, NEVER 66M AGY!
    mockAgentType = 'dsh'
    const stateDshEmpty = (await refresh()) as any
    assert.equal(stateDshEmpty.active, null, 'must NOT hijack with Antigravity from same cwd')
    assert.equal(stateDshEmpty.followMode, 'empty-chat')
    assert.equal(stateDshEmpty.focusedAgent?.source, 'dsh')

    // Case B: Sole working terminal is `cursor` (no local metrics) -> unsupported-agent, NEVER 66M AGY!
    mockAgentType = 'cursor'
    const stateCursor = (await refresh()) as any
    assert.equal(stateCursor.active, null, 'cursor must NOT hijack with Antigravity from same cwd')
    assert.equal(stateCursor.followMode, 'unsupported-agent')
    assert.equal(stateCursor.focusedAgent?.id, 'cursor')
    assert.equal(stateCursor.focusedAgent?.hasLocalMetrics, false)

    // Case C: Once a DSH session IS written in that cwd, switching back to `dsh` picks DSH (not AGY)!
    const dshDir = path.join(tmpHome, '.dsh', 'sessions', '--wrasse--', 'dsh-live-001')
    fs.mkdirSync(dshDir, { recursive: true })
    fs.writeFileSync(
      path.join(dshDir, 'session.jsonl'),
      [
        JSON.stringify({ type: 'session', version: 4, id: 'dsh-live-001', createdAt: now - 5000, cwd: wsPath, delegationDepth: 0 }),
        JSON.stringify({ type: 'turn/start', time: now - 4000, data: { turn: 1 } }),
        JSON.stringify({
          type: 'assistant/message',
          time: now - 2000,
          data: {
            turn: 1,
            step: 1,
            message: { source: { provider: 'deepseek-official', model: 'deepseek-flash' } },
            usage: { inputTokens: 800, outputTokens: 120, cacheReadTokens: 4000, cacheWriteTokens: 0, totalTokens: 4920 }
          }
        })
      ].join('\n')
    )
    clearDshCache()
    mockAgentType = 'dsh'
    const stateDshLive = (await refresh()) as any
    assert.equal(stateDshLive.active?.source, 'dsh')
    assert.equal(stateDshLive.active?.sessionId, 'dsh-live-001')
  } finally {
    deactivate()
    if (prevHome === undefined) delete process.env.HOME
    else process.env.HOME = prevHome
    if (prevUserProfile === undefined) delete process.env.USERPROFILE
    else process.env.USERPROFILE = prevUserProfile
    if (prevAppData === undefined) delete process.env.APPDATA
    else process.env.APPDATA = prevAppData
    fs.rmSync(tmpHome, { recursive: true, force: true })
  }
})

test('v1.10.0 review regression #2: Kimi adapter ignores injected <system-reminder> messages and avoids double-counting turn.prompt', () => {
  clearExtraAgentsCache()
  const tmpHome = makeTempDir('tm-v110-kimi-rem-')
  try {
    const now = Date.now()
    const kimiRoot = path.join(tmpHome, '.kimi-code', 'sessions')
    const sessDir = path.join(kimiRoot, 'wd_ws', 'session_5926cbe7-31c9-4b0d-afd6-43d1e0e12650')
    fs.mkdirSync(path.join(sessDir, 'agents', 'main'), { recursive: true })
    fs.writeFileSync(
      path.join(sessDir, 'state.json'),
      JSON.stringify({
        title: '研读一下里面的论文',
        createdAt: now - 60_000,
        updatedAt: now - 10_000,
        agents: { main: { type: 'main', parentAgentId: null } }
      })
    )
    const wireLines = [
      // 1 real user turn (`turn.prompt` + mirrored `context.append_message`)
      JSON.stringify({
        type: 'turn.prompt',
        agentId: 'main',
        promptId: 'msg_real_1',
        turnId: 0,
        input: [{ type: 'text', text: '研读一下里面的论文' }],
        origin: { kind: 'user' },
        time: now - 55_000
      }),
      JSON.stringify({
        type: 'context.append_message',
        agentId: 'main',
        message: {
          role: 'user',
          id: 'msg_real_1',
          content: [{ type: 'text', text: '研读一下里面的论文' }],
          origin: { kind: 'user' }
        },
        time: now - 55_000
      }),
      // 5 injected system reminders (exact Kimi schema!)
      JSON.stringify({
        type: 'context.append_message',
        agentId: 'main',
        message: {
          role: 'user',
          content: [{ type: 'text', text: "<system-reminder>\nToday's date is 2026-09-24.\n</system-reminder>" }],
          origin: { kind: 'injection', variant: 'date_change' }
        },
        time: now - 54_900
      }),
      ...Array.from({ length: 4 }, (_, i) =>
        JSON.stringify({
          type: 'context.append_message',
          agentId: 'main',
          message: {
            role: 'user',
            content: [{ type: 'text', text: `<system-reminder>\nPlugin "p${i}" was installed.\n</system-reminder>` }],
            origin: { kind: 'injection', variant: 'plugin_change' }
          },
          time: now - 40_000 + i * 1000
        })
      ),
      // 2 model usage calls within that single turn
      JSON.stringify({
        type: 'usage.record',
        agentId: 'main',
        model: 'deepseek-v4.1-flash',
        usageScope: 'turn',
        usage: { inputOther: 30000, output: 200, inputCacheRead: 0, inputCacheCreation: 0 },
        time: now - 50_000
      }),
      JSON.stringify({
        type: 'usage.record',
        agentId: 'main',
        model: 'deepseek-v4.1-flash',
        usageScope: 'turn',
        usage: { inputOther: 5000, output: 800, inputCacheRead: 30000, inputCacheCreation: 0 },
        time: now - 45_000
      })
    ]
    fs.writeFileSync(path.join(sessDir, 'agents', 'main', 'wire.jsonl'), wireLines.join('\n'))

    const sessions = scanKimiSessions(tmpHome, 10)
    assert.equal(sessions.length, 1)
    assert.equal(sessions[0].turnCount, 1, 'Live turnCount must be 1 (not 6)')
    assert.equal(sessions[0].turns.length, 1)

    const hist = buildUsageHistory(sessions, '365d', now)
    assert.equal(hist.turnCount, 1, 'History turnCount must be 1')
    assert.equal(hist.models[0]?.turnCount, 1)
    assert.equal(hist.projects[0]?.turnCount, 1)
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true })
  }
})

test('v1.10.0 review regression #3: Copilot multi-model same-day shutdown reconciles identical turn counts across Live, History & CSV', () => {
  clearCopilotCache()
  const tmpHome = makeTempDir('tm-v110-copilot-turns-')
  try {
    const now = Date.now()
    const t0 = new Date(now - 20_000).toISOString()
    const t1 = new Date(now - 10_000).toISOString()
    const t2 = new Date(now - 5_000).toISOString()

    // Scenario A: 2 user messages + 2 same-day models in session.shutdown -> MUST be 2 Live = 2 History = 2 CSV
    const dirA = path.join(tmpHome, '.copilot', 'session-state', 'cpl-2turns-2models')
    fs.mkdirSync(dirA, { recursive: true })
    fs.writeFileSync(
      path.join(dirA, 'events.jsonl'),
      [
        JSON.stringify({
          type: 'session.start',
          timestamp: t0,
          data: { sessionId: 'cpl-2turns-2models', startTime: t0, selectedModel: 'gpt-5.3-codex', context: { cwd: '/proj/cpl-a' } }
        }),
        JSON.stringify({ type: 'user.message', timestamp: t0, data: { content: 'First question' } }),
        JSON.stringify({ type: 'user.message', timestamp: t1, data: { content: 'Second question' } }),
        JSON.stringify({
          type: 'session.shutdown',
          timestamp: t2,
          data: {
            currentModel: 'claude-sonnet-4-5',
            accountingSnapshot: { v: 1 },
            modelMetrics: {
              'gpt-5.3-codex': { usage: { inputTokens: 10000, outputTokens: 200, cacheReadTokens: 4000, cacheWriteTokens: 0, reasoningTokens: 50 } },
              'claude-sonnet-4-5': { usage: { inputTokens: 8000, outputTokens: 300, cacheReadTokens: 2000, cacheWriteTokens: 0, reasoningTokens: 0 } }
            }
          }
        })
      ].join('\n')
    )

    // Scenario B: 1 user message + 2 same-day models -> MUST be 1 Live = 1 History (never inflated to 2)
    const dirB = path.join(tmpHome, '.copilot', 'session-state', 'cpl-1turn-2models')
    fs.mkdirSync(dirB, { recursive: true })
    fs.writeFileSync(
      path.join(dirB, 'events.jsonl'),
      [
        JSON.stringify({
          type: 'session.start',
          timestamp: t0,
          data: { sessionId: 'cpl-1turn-2models', startTime: t0, selectedModel: 'gpt-5.3-codex', context: { cwd: '/proj/cpl-b' } }
        }),
        JSON.stringify({ type: 'user.message', timestamp: t0, data: { content: 'Single question' } }),
        JSON.stringify({
          type: 'session.shutdown',
          timestamp: t2,
          data: {
            currentModel: 'claude-sonnet-4-5',
            accountingSnapshot: { v: 1 },
            modelMetrics: {
              'gpt-5.3-codex': { usage: { inputTokens: 5000, outputTokens: 100, cacheReadTokens: 0, cacheWriteTokens: 0 } },
              'claude-sonnet-4-5': { usage: { inputTokens: 3000, outputTokens: 150, cacheReadTokens: 0, cacheWriteTokens: 0 } }
            }
          }
        })
      ].join('\n')
    )

    const sessions = scanCopilotSessions(tmpHome, 10)
    const sessA = sessions.find((s) => s.sessionId === 'cpl-2turns-2models')!
    const sessB = sessions.find((s) => s.sessionId === 'cpl-1turn-2models')!
    assert.ok(sessA && sessB)

    // Scenario A assertions
    assert.equal(sessA.turnCount, 2, 'Live turnCount must be 2')
    const histA = buildUsageHistory([sessA], '365d', now)
    assert.equal(histA.turnCount, 2, 'History overview turnCount must be 2')
    assert.equal(histA.heatmapDays.reduce((acc, d) => acc + d.turns, 0), 2, 'Daily heatmap turns sum must be 2')
    assert.equal(histA.models.reduce((acc, m) => acc + m.turnCount, 0), 2, 'Models turns sum must be 2')
    assert.equal(histA.projects.reduce((acc, p) => acc + p.turnCount, 0), 2, 'Projects turns sum must be 2')
    assert.equal(histA.totalTokens, 18500, 'Both models tokens preserved accurately')

    // Scenario B assertions
    assert.equal(sessB.turnCount, 1, 'Live turnCount for 1-turn 2-model shutdown must be 1')
    const histB = buildUsageHistory([sessB], '365d', now)
    assert.equal(histB.turnCount, 1, 'History turnCount for 1-turn 2-model shutdown must be 1')
    assert.equal(histB.models.reduce((acc, m) => acc + m.turnCount, 0), 1)
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true })
  }
})

test('v1.10.0 review regression #4: Antigravity branch-naming filter rejects exact Orca template but preserves real user prompts asking for a git branch name', () => {
  clearAntigravityCache()
  const tmpHome = makeTempDir('tm-v110-agy-narrow-')
  try {
    const nowIso = new Date().toISOString()

    // 1. Exact Orca internal branch-naming helper template -> filtered (null)
    const helperDir = path.join(tmpHome, 'brain', 'helper-1', '.system_generated', 'logs')
    fs.mkdirSync(helperDir, { recursive: true })
    const helperFile = path.join(helperDir, 'transcript.jsonl')
    fs.writeFileSync(
      helperFile,
      [
        JSON.stringify({
          step_index: 0,
          type: 'USER_INPUT',
          created_at: nowIso,
          content:
            '<USER_REQUEST>\nGenerate a short git branch name that summarizes the coding task described below.\nOutput ONLY the branch name on a single line, nothing else.\n\nUser request:\n你好\n</USER_REQUEST>'
        }),
        JSON.stringify({
          step_index: 1,
          type: 'MODEL_RESPONSE',
          model: 'gemini-4-neon-high',
          input_tokens: 150,
          output_tokens: 10,
          created_at: nowIso
        })
      ].join('\n')
    )
    assert.equal(parseAntigravityFile(helperFile, Date.now()), null)

    // 2. Real single-turn user request starting with "Generate a short git branch name that summarizes..." -> MUST be kept!
    const realUserDir = path.join(tmpHome, 'brain', 'real-user-1', '.system_generated', 'logs')
    fs.mkdirSync(realUserDir, { recursive: true })
    const realUserFile = path.join(realUserDir, 'transcript.jsonl')
    fs.writeFileSync(
      realUserFile,
      [
        JSON.stringify({
          step_index: 0,
          type: 'USER_INPUT',
          created_at: nowIso,
          content:
            '<USER_REQUEST>\nGenerate a short git branch name that summarizes my fix for missing invoice totals\n</USER_REQUEST>'
        }),
        JSON.stringify({
          step_index: 1,
          type: 'MODEL_RESPONSE',
          model: 'gemini-4-neon-high',
          input_tokens: 120,
          output_tokens: 40,
          created_at: nowIso
        })
      ].join('\n')
    )
    const parsedReal = parseAntigravityFile(realUserFile, Date.now())
    assert.ok(parsedReal, 'Real user single-turn branch-name prompt must NOT be filtered')
    assert.equal(parsedReal.totals.totalTokens, 160)
    assert.equal(parsedReal.turnCount, 1)
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true })
  }
})

test('v1.10.0 polish #1: Live Session official API cost matches Usage History across single/multi-model/unpriced & honors tokens-only mode', () => {
  const now = Date.now()
  const today = new Date(now)
  const dateKey = `${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2, '0')}-${String(today.getDate()).padStart(2, '0')}`

  // 1. Single-model priced session (DeepSeek V4.1-Flash with 99% cache hit)
  const singleSess: SessionMetrics = {
    key: 'dsh:live-cost-1',
    source: 'dsh',
    sessionId: 'live-cost-1',
    title: 'DSH cost parity',
    cwd: '/proj/wrasse',
    model: 'deepseek-flash',
    updatedAt: now,
    running: false,
    turnCount: 3,
    totals: {
      input: 40_000,
      cached: 4_200_000,
      cacheWrite: 0,
      output: 100_000,
      reasoning: 0,
      totalTokens: 4_340_000,
      cachePct: 99
    },
    latestTurn: null,
    latestContext: null,
    avgTps: 280,
    avgTtftMs: 1100,
    turns: [],
    usageBuckets: [
      {
        date: dateKey,
        model: 'deepseek-flash',
        input: 40_000,
        cached: 4_200_000,
        cacheWrite: 0,
        output: 100_000,
        reasoning: 0,
        totalTokens: 4_340_000,
        turns: 3,
        calls: 5
      }
    ]
  }
  const singleCost = computeSessionCostSummary(singleSess)!
  const singleHist = buildUsageHistory([singleSess], '365d', now)
  assert.ok(singleCost)
  assert.equal(singleCost.pricingCoverage.coveragePct, 100)
  assert.equal(singleCost.hasUnpricedModels, false)
  assert.equal(singleCost.pricedTokens, 4_340_000)
  assert.ok(singleCost.estimatedCostUsd != null && singleHist.estimatedCostUsd != null)
  assert.ok(Math.abs(singleCost.estimatedCostUsd - singleHist.estimatedCostUsd) < 1e-12)
  // Cache savings: 4.2M * (0.3 - 0.006) / 1M = $1.2348
  assert.ok(Math.abs(singleCost.savedUsd - (4_200_000 * (0.3 - 0.006)) / 1_000_000) < 1e-9)
  assert.deepEqual(singleCost.officialRate, lookupModelPrice('deepseek-flash'))

  // 2. Multi-model mixed priced + unpriced session (must NOT apply only last model rate!)
  const mixedSess: SessionMetrics = {
    key: 'opencode:live-cost-mixed',
    source: 'opencode',
    sessionId: 'live-cost-mixed',
    title: 'Multi-model session',
    cwd: '/proj/multi',
    model: 'local/qwen2.5:free',
    updatedAt: now,
    running: false,
    turnCount: 3,
    totals: {
      input: 1_500_000,
      cached: 500_000,
      cacheWrite: 0,
      output: 300_000,
      reasoning: 0,
      totalTokens: 2_300_000,
      cachePct: 25
    },
    latestTurn: null,
    latestContext: null,
    avgTps: 60,
    avgTtftMs: 500,
    turns: [],
    usageBuckets: [
      {
        date: dateKey,
        model: 'claude-sonnet-4-5',
        input: 500_000,
        cached: 500_000,
        cacheWrite: 0,
        output: 100_000,
        reasoning: 0,
        totalTokens: 1_100_000,
        turns: 1,
        calls: 1
      },
      {
        date: dateKey,
        model: 'gpt-5.4',
        input: 500_000,
        cached: 0,
        cacheWrite: 0,
        output: 100_000,
        reasoning: 0,
        totalTokens: 600_000,
        turns: 1,
        calls: 1
      },
      {
        date: dateKey,
        model: 'local/qwen2.5:free',
        input: 500_000,
        cached: 0,
        cacheWrite: 0,
        output: 100_000,
        reasoning: 0,
        totalTokens: 600_000,
        turns: 1,
        calls: 1
      }
    ]
  }
  const mixedCost = computeSessionCostSummary(mixedSess)!
  const mixedHist = buildUsageHistory([mixedSess], '365d', now)
  const expectedMixed =
    (estimateCostUsd('claude-sonnet-4-5', 500_000, 500_000, 0, 100_000) || 0) +
    (estimateCostUsd('gpt-5.4', 500_000, 0, 0, 100_000) || 0)
  assert.ok(Math.abs((mixedCost.estimatedCostUsd || 0) - expectedMixed) < 1e-12)
  assert.ok(Math.abs((mixedCost.estimatedCostUsd || 0) - (mixedHist.estimatedCostUsd || 0)) < 1e-12)
  assert.equal(mixedCost.pricedTokens, 1_700_000)
  assert.equal(mixedCost.totalTokens, 2_300_000)
  assert.equal(mixedCost.pricingCoverage.coveragePct, Math.round((1_700_000 / 2_300_000) * 100))
  assert.equal(mixedCost.hasUnpricedModels, true)

  // 3. 100% unpriced model: MUST return estimatedCostUsd: null (never $0.00!)
  const unpricedSess: SessionMetrics = {
    ...singleSess,
    key: 'opencode:live-cost-unpriced',
    sessionId: 'live-cost-unpriced',
    model: 'group/nyro-gpt',
    usageBuckets: [
      {
        date: dateKey,
        model: 'group/nyro-gpt',
        input: 100_000,
        cached: 0,
        cacheWrite: 0,
        output: 20_000,
        reasoning: 0,
        totalTokens: 120_000,
        turns: 1,
        calls: 1
      }
    ]
  }
  const unpricedCost = computeSessionCostSummary(unpricedSess)!
  assert.equal(unpricedCost.estimatedCostUsd, null)
  assert.equal(unpricedCost.pricedTokens, 0)
  assert.equal(unpricedCost.pricingCoverage.coveragePct, 0)
  assert.equal(unpricedCost.hasUnpricedModels, true)

  // 4. Verify i18n formatting helpers for EN & ZH (0 CJK in EN, honest unpriced copy, no $0.00)
  const i18nSrc = fs.readFileSync(path.join(REPO_DIR, 'panel', 'i18n.js'), 'utf8')
  const ctx: any = { globalThis: {} }
  vm.runInNewContext(i18nSrc, ctx)
  const I18N = ctx.globalThis.TurnMetricsI18n
  const fmtTok = (n: number) => `${Math.round(n / 1000)}k`
  const fmtUsd = (u: number) => (u < 0.01 ? '<$0.01' : `$${u.toFixed(2)}`)
  const enTip = I18N.formatLiveCostTooltip(singleCost, fmtTok, fmtUsd, 'en')
  const zhTip = I18N.formatLiveCostTooltip(singleCost, fmtTok, fmtUsd, 'zh')
  assert.ok(!/[\u4e00-\u9fff]/.test(enTip), `EN live cost tooltip must have 0 CJK: ${enTip}`)
  assert.ok(enTip.includes('$0.3') && enTip.includes('$0.006') && enTip.includes('$1.2'))
  assert.ok(zhTip.includes('输入 $0.3') && zhTip.includes('缓存读 $0.006') && zhTip.includes('输出 $1.2'))
  assert.ok(I18N.formatLiveCostSaved('$1.23', 'en') === 'Saved $1.23')
  assert.ok(I18N.formatLiveCostSaved('$1.23', 'zh') === '缓存已省 $1.23')
  assert.equal(I18N.formatLiveCostCoverageShort(74, 'en'), '74% priced')
  assert.equal(I18N.formatLiveCostCoverageShort(74, 'zh'), '覆盖 74%')
  assert.ok(!I18N.formatLiveCostTooltip(unpricedCost, fmtTok, fmtUsd, 'en').includes('0.00$'))
})

test('v1.10.0 polish #2: Antigravity title denoising strips [Orca: ...] + <<< chat:<uuid> ... >>> blocks and scans to real human turn', () => {
  clearAntigravityCache()
  const tmpHome = makeTempDir('tm-v110-orca-titles-')
  try {
    const nowIso = new Date().toISOString()

    // 1. Multi-turn chat where Turn 1 is a >440-char [Orca: your owner just handed you the workspace...]
    //    and Turn 2 has [Orca: your other chats...] <<< chat:<uuid> "Home" ... >>> followed by real user prompt
    const multiDir = path.join(tmpHome, 'brain', 'ningyo-handover-1', '.system_generated', 'logs')
    fs.mkdirSync(multiDir, { recursive: true })
    const multiFile = path.join(multiDir, 'transcript.jsonl')
    fs.writeFileSync(
      multiFile,
      [
        JSON.stringify({
          step_index: 0,
          type: 'USER_INPUT',
          created_at: nowIso,
          content:
            '<USER_REQUEST>\n' +
            '[Orca: your owner just handed you the workspace ningyo (id:f060fe1a-7059-4524-be09-0486bce32e69::C:/Users/ASUS/orca/workspaces/测试111/ningyo, project 测试111). Orca already moved it under your home, so don\'t move it. Its path is C:/Users/ASUS/orca/workspaces/测试111/ningyo; use full paths under it when pointing at its files (relative paths resolve against your home folder). Its agents keep running and now work for you: Codex. `orca worktree ps --json` gives each one\'s handle.]\n\n' +
            'Your owner gave no goal for it yet. Run no commands and don\'t contact its agents.\n</USER_REQUEST>'
        }),
        JSON.stringify({
          step_index: 1,
          type: 'MODEL_RESPONSE',
          model: 'gemini-4-neon-high',
          input_tokens: 1000,
          output_tokens: 100,
          created_at: nowIso
        }),
        JSON.stringify({
          step_index: 2,
          type: 'USER_INPUT',
          created_at: nowIso,
          content:
            '<USER_REQUEST>\n' +
            '[Orca: your other chats active in the last 48 h, newest first. `orca bot chats` lists them.]\n' +
            '<<<\n' +
            'chat:22d54fa1-09e1-416a-8c9f-aae2b415344a  "Home"  40m ago  last reply: "hello"\n' +
            '>>>\n\n' +
            '看一下gpt说的有没有道理\n</USER_REQUEST>'
        }),
        JSON.stringify({
          step_index: 3,
          type: 'MODEL_RESPONSE',
          model: 'gemini-4-neon-high',
          input_tokens: 2000,
          output_tokens: 200,
          created_at: nowIso
        })
      ].join('\n')
    )
    const parsedMulti = parseAntigravityFile(multiFile, Date.now())
    assert.ok(parsedMulti)
    assert.equal(parsedMulti.title, '看一下gpt说的有没有道理')
    assert.ok(!parsedMulti.title.includes('[Orca:'))
    assert.ok(!parsedMulti.title.includes('chat:'))

    // 2. Pure Orca system-block-only 1-turn session (nothing after >>>) -> falls back cleanly, NEVER chat:<uuid> or [Orca: ...]
    const sysOnlyDir = path.join(tmpHome, 'brain', 'orca-sysonly-1234', '.system_generated', 'logs')
    fs.mkdirSync(sysOnlyDir, { recursive: true })
    const sysOnlyFile = path.join(sysOnlyDir, 'transcript.jsonl')
    fs.writeFileSync(
      sysOnlyFile,
      [
        JSON.stringify({
          step_index: 0,
          type: 'USER_INPUT',
          created_at: nowIso,
          content:
            '<USER_REQUEST>\n' +
            '[Orca: your other chats active in the last 48 h, newest first.]\n' +
            '<<<\n' +
            'chat:2dfaefa4-eaf1-4020-8392-257f8ea7399d  "Took over ningyo"  3h ago  last reply: "hi"\n' +
            '>>>\n</USER_REQUEST>'
        }),
        JSON.stringify({
          step_index: 1,
          type: 'MODEL_RESPONSE',
          model: 'gemini-4-neon-high',
          input_tokens: 500,
          output_tokens: 80,
          created_at: nowIso
        })
      ].join('\n')
    )
    const parsedSysOnly = parseAntigravityFile(sysOnlyFile, Date.now())
    assert.ok(parsedSysOnly)
    assert.ok(!/chat:[0-9a-f-]{8}|\[Orca:/i.test(parsedSysOnly.title), `Unexpected leaked title: ${parsedSysOnly.title}`)
    assert.equal(parsedSysOnly.title, 'Antigravity orca-sys')

    // 3. Direct unit assertions: unclosed/truncated [Orca: ... and unclosed <<< after [Orca: ...] return null,
    //    while legitimate bracketed titles remain intact
    assert.equal(
      extractCleanSessionTitle('[Orca: your owner just handed you the workspace ningyo (truncated without bracket'),
      null
    )
    assert.equal(
      extractCleanSessionTitle('[Orca: your other chats]\n<<<\nchat:22d54fa1-09e1-416a-8c9f-aae2b415344a "Home"'),
      null
    )
    assert.equal(extractCleanSessionTitle('[ContextMenu] fix focus trap'), '[ContextMenu] fix focus trap')
    assert.equal(extractCleanSessionTitle('[FileNotFoundError] 如何处理？'), '[FileNotFoundError] 如何处理？')
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true })
  }
})

test('v1.10.0 polish #3: Selected-day API estimate & daily model breakdown match History/CSV and honor tokens-only mode', () => {
  const now = Date.now()
  const today = new Date(now)
  const dateKey = `${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2, '0')}-${String(today.getDate()).padStart(2, '0')}`
  const prevDate = new Date(now - 86_400_000)
  const prevDateKey = `${prevDate.getFullYear()}-${String(prevDate.getMonth() + 1).padStart(2, '0')}-${String(prevDate.getDate()).padStart(2, '0')}`

  // 5 models on today (4 priced + 1 unpriced -> tests top-3 + Other + partial coverage) + 1 unpriced-only day yesterday
  const sessToday: SessionMetrics = {
    key: 'opencode:day-models-1',
    source: 'opencode',
    sessionId: 'day-models-1',
    title: 'Multi-model day',
    cwd: '/proj/day-models',
    model: 'gemini-4-neon-high',
    updatedAt: now,
    running: false,
    turnCount: 5,
    totals: {
      input: 2_000_000,
      cached: 0,
      cacheWrite: 0,
      output: 500_000,
      reasoning: 0,
      totalTokens: 2_500_000,
      cachePct: 0
    },
    latestTurn: null,
    latestContext: null,
    avgTps: 80,
    avgTtftMs: 400,
    turns: [],
    usageBuckets: [
      { date: dateKey, model: 'gemini-4-neon-high', input: 800_000, cached: 0, cacheWrite: 0, output: 200_000, reasoning: 0, totalTokens: 1_000_000, turns: 1, calls: 1 },
      { date: dateKey, model: 'gpt-6.3-astra', input: 600_000, cached: 0, cacheWrite: 0, output: 150_000, reasoning: 0, totalTokens: 750_000, turns: 1, calls: 1 },
      { date: dateKey, model: 'deepseek-flash', input: 300_000, cached: 0, cacheWrite: 0, output: 50_000, reasoning: 0, totalTokens: 350_000, turns: 1, calls: 1 },
      { date: dateKey, model: 'claude-sonnet-4-5', input: 200_000, cached: 0, cacheWrite: 0, output: 50_000, reasoning: 0, totalTokens: 250_000, turns: 1, calls: 1 },
      { date: dateKey, model: 'local/custom-llm', input: 100_000, cached: 0, cacheWrite: 0, output: 50_000, reasoning: 0, totalTokens: 150_000, turns: 1, calls: 1 },
      { date: prevDateKey, model: 'local/custom-llm', input: 80_000, cached: 0, cacheWrite: 0, output: 20_000, reasoning: 0, totalTokens: 100_000, turns: 1, calls: 1 }
    ]
  }

  const hist = buildUsageHistory([sessToday], '365d', now)
  const dayToday = hist.heatmapDays.find((d) => d.date === dateKey)!
  const dayPrev = hist.heatmapDays.find((d) => d.date === prevDateKey)!
  const zeroDay = hist.heatmapDays.find((d) => d.totalTokens === 0)!

  // Zero-token days omit modelBreakdown to keep 365-day payload lean
  assert.equal(zeroDay.modelBreakdown, undefined)

  // Today has 5 models sorted descending by totalTokens, matching day total & cost exactly
  assert.ok(dayToday.modelBreakdown && dayToday.modelBreakdown.length === 5)
  assert.deepEqual(
    dayToday.modelBreakdown.map((m) => m.model),
    ['gemini-4-neon-high', 'gpt-6.3-astra', 'deepseek-flash', 'claude-sonnet-4-5', 'local/custom-llm']
  )
  assert.equal(
    dayToday.modelBreakdown.reduce((s, m) => s + m.totalTokens, 0),
    dayToday.totalTokens
  )
  const breakdownCostSum = dayToday.modelBreakdown.reduce((s, m) => s + (m.estimatedCostUsd || 0), 0)
  assert.ok(Math.abs(breakdownCostSum - (dayToday.estimatedCostUsd || 0)) < 1e-12)
  assert.ok(Math.abs((dayToday.estimatedCostUsd || 0) - (hist.estimatedCostUsd || 0)) < 1e-12)
  assert.equal(dayToday.pricingCoverage.coveragePct, Math.round((2_350_000 / 2_500_000) * 100))

  // Unpriced-only day has null cost (never $0.00) and hasOfficialRate=false
  assert.equal(dayPrev.estimatedCostUsd, null)
  assert.equal(dayPrev.pricingCoverage.pricedTokens, 0)
  assert.equal(dayPrev.modelBreakdown?.[0]?.hasOfficialRate, false)

  // Verify heatmap day tip formatting & tokens-only hiding via panel/i18n.js
  const i18nSrc = fs.readFileSync(path.join(REPO_DIR, 'panel', 'i18n.js'), 'utf8')
  const ctx: any = { globalThis: {} }
  vm.runInNewContext(i18nSrc, ctx)
  const I18N = ctx.globalThis.TurnMetricsI18n
  const fmtUsd = (u: number) => (u < 0.01 ? '<$0.01' : u < 10 ? `$${u.toFixed(2)}` : `$${u.toFixed(1)}`)

  const tipApiZh = I18N.formatHeatmapDayTip(dayToday, '2.50M', 'zh', { showValue: true, fmtCost: fmtUsd })
  const tipApiEn = I18N.formatHeatmapDayTip(dayToday, '2.50M', 'en', { showValue: true, fmtCost: fmtUsd })
  const tipTokZh = I18N.formatHeatmapDayTip(dayToday, '2.50M', 'zh', { showValue: false, fmtCost: fmtUsd })
  const tipTokEn = I18N.formatHeatmapDayTip(dayToday, '2.50M', 'en', { showValue: false, fmtCost: fmtUsd })
  const tipUnpricedEn = I18N.formatHeatmapDayTip(dayPrev, '100.0k', 'en', { showValue: true, fmtCost: fmtUsd })
  const tipUnpricedZh = I18N.formatHeatmapDayTip(dayPrev, '100.0k', 'zh', { showValue: true, fmtCost: fmtUsd })

  assert.ok(tipApiZh.includes('~$') && tipApiZh.includes('94% 计价'))
  assert.ok(tipApiEn.includes('~$') && tipApiEn.includes('94% priced'))
  assert.ok(!/[\u4e00-\u9fff]/.test(tipApiEn), `EN heatmap tip must have 0 CJK: ${tipApiEn}`)
  assert.ok(!tipTokZh.includes('$') && !tipTokZh.includes('计价'))
  assert.ok(!tipTokEn.includes('$') && !tipTokEn.includes('priced'))
  assert.ok(tipUnpricedEn.includes('No official rate') && !tipUnpricedEn.includes('$0.00'))
  assert.ok(tipUnpricedZh.includes('无官方单价') && !tipUnpricedZh.includes('$0.00'))
})

test('v1.10.0 review round-2 regression #1: cross-day Copilot shutdown preserves per-model totals for exact Live pricing without fabricating History dates', () => {
  clearCopilotCache()
  const tmpHome = makeTempDir('tm-v110-copilot-xday-')
  try {
    const now = Date.now()
    const day1Iso = new Date(now - 2 * 86_400_000).toISOString()
    const day2Iso = new Date(now - 60_000).toISOString()

    // Test BOTH currentModel='gpt-5.4' AND currentModel='group/nyro-gpt':
    // both MUST compute exact $0.2875 cost, $0.1125 saved, 50% coverage (and 0 fabricated dates in usageBuckets).
    for (const currentModel of ['gpt-5.4', 'group/nyro-gpt'] as const) {
      const sid = `cpl-xday-${currentModel.replace(/[^a-z0-9]/gi, '_')}`
      const dir = path.join(tmpHome, '.copilot', 'session-state', sid)
      fs.mkdirSync(dir, { recursive: true })
      fs.writeFileSync(
        path.join(dir, 'events.jsonl'),
        [
          JSON.stringify({
            type: 'session.start',
            timestamp: day1Iso,
            data: { sessionId: sid, startTime: day1Iso, selectedModel: 'gpt-5.4', context: { cwd: '/proj/xday' } }
          }),
          JSON.stringify({ type: 'user.message', timestamp: day1Iso, data: { content: 'Cross-day task' } }),
          JSON.stringify({
            type: 'session.shutdown',
            timestamp: day2Iso,
            data: {
              currentModel,
              accountingSnapshot: { v: 1 },
              modelMetrics: {
                'gpt-5.4': {
                  usage: { inputTokens: 100_000, outputTokens: 10_000, cacheReadTokens: 50_000, cacheWriteTokens: 0, reasoningTokens: 0 }
                },
                'group/nyro-gpt': {
                  usage: { inputTokens: 100_000, outputTokens: 10_000, cacheReadTokens: 50_000, cacheWriteTokens: 0, reasoningTokens: 0 }
                }
              }
            }
          })
        ].join('\n')
      )
    }

    const sessions = scanCopilotSessions(tmpHome, 10)
    assert.equal(sessions.length, 2)
    for (const s of sessions) {
      // Cross-day shutdown aggregate MUST NOT fabricate dates in usageBuckets
      assert.equal(s.usageBuckets?.length, 0)
      assert.equal(s.unattributedUsage?.byModel?.length, 2)

      const cost = computeSessionCostSummary(s)!
      assert.ok(cost)
      assert.ok(Math.abs((cost.estimatedCostUsd ?? -1) - 0.2875) < 1e-9, `Expected $0.2875 for ${s.sessionId}, got ${cost.estimatedCostUsd}`)
      assert.ok(Math.abs(cost.savedUsd - 0.1125) < 1e-9, `Expected $0.1125 saved for ${s.sessionId}, got ${cost.savedUsd}`)
      assert.equal(cost.pricingCoverage.coveragePct, 50, `Expected 50% coverage for ${s.sessionId}`)
      assert.equal(cost.hasUnpricedModels, true)

      // History stays honest (no fabricated daily buckets)
      const hist = buildUsageHistory([s], '365d', now)
      assert.equal(hist.totalTokens, 0)
      assert.equal(hist.unattributedTokens, 220_000)
    }
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true })
  }
})

test('v1.10.0 review round-2 regression #2: <<< >>> stripping applies ONLY to Orca-preamble-attached exact fences (preserves user <<< prompts & Git conflicts)', () => {
  clearAntigravityCache()
  const tmpHome = makeTempDir('tm-v110-fence-narrow-')
  try {
    const nowIso = new Date().toISOString()

    // 1. Standalone 3-line user prompt wrapped in <<< ... >>> MUST keep human title
    assert.equal(
      extractCleanSessionTitle('<<<\nPlease fix timezone handling\n>>>'),
      'Please fix timezone handling'
    )

    // 2. Pasted Git conflict marker after an [Orca: ...] preamble MUST NOT be stripped to null
    const conflictPrompt =
      '[Orca: active workspace]\n<<<<<<< HEAD\nconst tz = "UTC"\n=======\nconst tz = "Asia/Shanghai"\n>>>>>>> feat/tz'
    assert.equal(extractCleanSessionTitle(conflictPrompt), '<<<<<<< HEAD')

    // 3. Even after a recognized fenced Orca preamble, Git conflict `<<<<<<< HEAD` is NOT an exact `<<<` fence
    const conflictAfterOtherChats =
      '[Orca: your other chats active in the last 48 h.]\n<<<<<<< HEAD\nfoo\n=======\nbar\n>>>>>>> main'
    assert.equal(extractCleanSessionTitle(conflictAfterOtherChats), '<<<<<<< HEAD')

    // 4. Real Orca fenced block `[Orca: your other chats...] <<< chat:<uuid> ... >>>` followed by human text still strips cleanly
    const orcaFenced =
      '[Orca: your other chats active in the last 48 h, newest first.]\n<<<\nchat:22d54fa1-09e1-416a-8c9f-aae2b415344a  "Home"  2h ago\n>>>\n\nPlease fix timezone handling'
    assert.equal(extractCleanSessionTitle(orcaFenced), 'Please fix timezone handling')

    // 5. End-to-end Antigravity transcript with standalone <<< prompt keeps the real title (never generic fallback)
    const dir = path.join(tmpHome, 'brain', 'user-fence-1234', '.system_generated', 'logs')
    fs.mkdirSync(dir, { recursive: true })
    const file = path.join(dir, 'transcript.jsonl')
    fs.writeFileSync(
      file,
      [
        JSON.stringify({
          step_index: 0,
          type: 'USER_INPUT',
          created_at: nowIso,
          content: '<USER_REQUEST>\n<<<\nPlease fix timezone handling\n>>>\n</USER_REQUEST>'
        }),
        JSON.stringify({
          step_index: 1,
          type: 'MODEL_RESPONSE',
          model: 'gemini-4-neon-high',
          input_tokens: 300,
          output_tokens: 100,
          created_at: nowIso
        })
      ].join('\n')
    )
    const parsed = parseAntigravityFile(file, Date.now())
    assert.ok(parsed)
    assert.equal(parsed.title, 'Please fix timezone handling')
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true })
  }
})
