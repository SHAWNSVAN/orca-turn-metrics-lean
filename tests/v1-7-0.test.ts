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
  parseAntigravityFile
} from '../src/adapters/antigravity.ts'
import {
  clearClaudeCache,
  getClaudeCacheStats,
  parseClaudeFile
} from '../src/adapters/claude.ts'
import {
  clearCodexCache,
  getCodexCacheStats,
  parseCodexFile
} from '../src/adapters/codex.ts'
import {
  IncrementalJsonlCache,
  LruCache,
  MAX_PLAUSIBLE_TPS,
  MIN_TPS_GEN_MS,
  MIN_TPS_OUTPUT_TOKENS,
  buildSessionMetrics,
  computeReliableTps,
  effectiveGenMs
} from '../src/adapters/common.ts'
import { parseGeminiFile } from '../src/adapters/gemini.ts'
import {
  clearHermesFileCaches,
  getHermesJsonlCacheStats,
  parseHermesFile,
  scanHermesDb
} from '../src/adapters/hermes.ts'
import { scanOpenCodeSessions } from '../src/adapters/opencode.ts'
import { clearPiCache, getPiCacheStats, parsePiFile } from '../src/adapters/pi.ts'
import { computeCacheHealth } from '../src/cache-health.ts'
import { buildUsageHistory } from '../src/history.ts'
import { buildStatusBarTooltip } from '../src/i18n.ts'
import {
  ALL_SOURCES,
  ALL_STATUS_BAR_SECTIONS,
  STATUS_BAR_TEXT_MAX_LEN,
  STATUS_BAR_TOOLTIP_MAX_LEN,
  calcReasoningPct,
  formatStatusBarText,
  normalizeStatusBarPreset,
  normalizeStatusBarSections,
  resolveEffectiveStatusBarSections,
  serializeStatusBarSections,
  type MetricsStatePayload,
  type SessionMetrics,
  type StatusBarPreset,
  type StatusBarSection
} from '../src/protocol.ts'
import { pickActiveSession } from '../src/selection.ts'
import activate, { deactivate } from '../src/worker.ts'

const req = createRequire(import.meta.url)
const CJK_RE = /[\u4e00-\u9fff\u3000-\u303f\uff00-\uffef]/

function withTempDir(fn: (dir: string) => void): void {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'orca-turn-metrics-v17-'))
  try {
    fn(dir)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
}

function makeSession(overrides: Partial<SessionMetrics> = {}): SessionMetrics {
  const now = 1_700_000_000_000
  return {
    key: 'codex:s-v17',
    source: 'codex',
    sessionId: 's-v17',
    title: 'Implement v1.7.0',
    model: 'gpt-5-codex',
    updatedAt: now,
    running: false,
    turnCount: 4,
    totals: {
      input: 1_000,
      cached: 11_000,
      cacheWrite: 0,
      output: 300,
      reasoning: 180,
      totalTokens: 12_300,
      cachePct: 92
    },
    latestTurn: {
      turnIndex: 4,
      startedAt: now - 4_000,
      endedAt: now,
      model: 'gpt-5-codex',
      input: 400,
      cached: 5_000,
      cacheWrite: 0,
      output: 300,
      reasoning: 180,
      ttftMs: 1200,
      genMs: 2366,
      durMs: 3566,
      tps: 126.8,
      live: false
    },
    latestContext: {
      input: 400,
      cached: 5_000,
      cacheWrite: 0,
      output: 300,
      reasoning: 180,
      totalTokens: 5_700,
      cachePct: 93
    },
    avgTps: 126.8,
    avgTtftMs: 1200,
    turns: [],
    ...overrides
  }
}

test('short-turn tok/s outlier guard rejects micro-turn spikes while preserving fast models', () => {
  // Below minimum generation window or token threshold -> null
  assert.equal(computeReliableTps(100, 10), null)
  assert.equal(computeReliableTps(100, MIN_TPS_GEN_MS - 1), null)
  assert.equal(computeReliableTps(MIN_TPS_OUTPUT_TOKENS - 1, 2000), null)
  assert.equal(computeReliableTps(5, 5000), null)

  // Extreme impossible spike even above min genMs -> null
  assert.equal(computeReliableTps(5000, 500), null)
  assert.equal(computeReliableTps(MAX_PLAUSIBLE_TPS + 1, 1000), null)

  // Legitimate fast models (200-500+ tok/s over real generation windows) -> preserved
  assert.equal(Math.round(computeReliableTps(150, 400)!), 375)
  assert.equal(Math.round(computeReliableTps(250, 500)!), 500)
  assert.equal(Math.round(computeReliableTps(100, 500)!), 200)
  assert.equal(Math.round(computeReliableTps(600, 1000)!), 600)
  assert.equal(Math.round(computeReliableTps(MIN_TPS_OUTPUT_TOKENS, MIN_TPS_GEN_MS)!), 46)

  // buildSessionMetrics: ultra-short micro-turn -> tps null (displays as -- tok/s)
  const micro = buildSessionMetrics({
    source: 'codex',
    sessionId: 'micro-1',
    title: 'Short ack',
    updatedAt: 1_700_000_000_000,
    turnCount: 1,
    steps: [
      {
        turnIndex: 1,
        startedAt: 1_700_000_000_000,
        endedAt: 1_700_000_000_012,
        input: 500,
        cached: 1500,
        cacheWrite: 0,
        output: 60,
        reasoning: 0,
        ttftMs: null,
        durMs: 12,
        genMs: 12
      }
    ]
  })
  assert.ok(micro)
  assert.equal(micro.latestTurn?.tps, null)
  assert.equal(micro.avgTps, null)
  assert.match(formatStatusBarText(micro, 'session', false, 'en'), /-- tok\/s/)

  // Multi-step turn: one bogus 5ms flush artifact must NOT pollute a legitimate 200 tok/s step
  const mixed = buildSessionMetrics({
    source: 'codex',
    sessionId: 'mixed-1',
    title: 'Mixed steps',
    updatedAt: 1_700_000_000_000,
    turnCount: 1,
    steps: [
      {
        turnIndex: 1,
        startedAt: 1_700_000_000_000,
        endedAt: 1_700_000_001_000,
        input: 500,
        cached: 1500,
        cacheWrite: 0,
        output: 200,
        reasoning: 0,
        ttftMs: null,
        durMs: 1000,
        genMs: 1000
      },
      {
        turnIndex: 1,
        startedAt: 1_700_000_001_000,
        endedAt: 1_700_000_001_005,
        input: 100,
        cached: 2000,
        cacheWrite: 0,
        output: 80,
        reasoning: 0,
        ttftMs: null,
        durMs: 5,
        genMs: 5
      }
    ]
  })
  assert.ok(mixed)
  assert.equal(Math.round(mixed.latestTurn?.tps || 0), 200)
  assert.equal(Math.round(mixed.avgTps || 0), 200)

  // History aggregation ignores outlier turns with tps === null
  const hist = buildUsageHistory([micro, mixed], 'all', 1_700_000_005_000)
  assert.equal(hist.models.length, 1)
  assert.equal(Math.round(hist.models[0].avgTps || 0), 200)
})

test('Codex separates first-activity from first visible assistant text across pure-text, reasoning+text, and multi-step tool turns', () => {
  withTempDir((dir) => {
    const mtime = Date.now()

    // (a) Pure text turn
    const pureFile = path.join(dir, 'rollout-11111111-1111-1111-1111-111111111111.jsonl')
    fs.writeFileSync(
      pureFile,
      [
        JSON.stringify({
          type: 'session_meta',
          timestamp: '2026-12-13T10:00:00.000Z',
          payload: { id: '11111111-1111-1111-1111-111111111111', cwd: 'E:/repo' }
        }),
        JSON.stringify({
          type: 'event_msg',
          timestamp: '2026-12-13T10:00:00.000Z',
          payload: { type: 'task_started' }
        }),
        JSON.stringify({
          type: 'turn_context',
          timestamp: '2026-12-13T10:00:00.500Z',
          payload: { model: 'gpt-5-codex', cwd: 'E:/repo' }
        }),
        JSON.stringify({
          type: 'response_item',
          timestamp: '2026-12-13T10:00:02.000Z',
          payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Hello!' }] }
        }),
        JSON.stringify({
          type: 'event_msg',
          timestamp: '2026-12-13T10:00:04.000Z',
          payload: {
            type: 'token_count',
            info: {
              last_token_usage: { input_tokens: 4000, cached_input_tokens: 3000, output_tokens: 400 },
              total_token_usage: { total_tokens: 4400 }
            }
          }
        })
      ].join('\n') + '\n',
      'utf8'
    )
    const pure = parseCodexFile(pureFile, mtime)
    assert.ok(pure)
    assert.equal(pure.latestTurn?.ttftMs, 1500)
    assert.equal(pure.latestTurn?.genMs, 2000)
    assert.equal(Math.round(pure.latestTurn?.tps || 0), 200)

    // (b) Reasoning + text turn: TTFT must reflect first visible text (5.0s), NOT reasoning start (1.0s),
    // while genMs must cover reasoning + text generation (6.0s) so 600 output tokens = 100 tok/s (not 300!)
    const reasFile = path.join(dir, 'rollout-22222222-2222-2222-2222-222222222222.jsonl')
    fs.writeFileSync(
      reasFile,
      [
        JSON.stringify({
          type: 'session_meta',
          timestamp: '2026-12-13T10:01:00.000Z',
          payload: { id: '22222222-2222-2222-2222-222222222222', cwd: 'E:/repo' }
        }),
        JSON.stringify({
          type: 'event_msg',
          timestamp: '2026-12-13T10:01:00.000Z',
          payload: { type: 'task_started' }
        }),
        JSON.stringify({
          type: 'turn_context',
          timestamp: '2026-12-13T10:01:00.000Z',
          payload: { model: 'gpt-5-codex', cwd: 'E:/repo' }
        }),
        JSON.stringify({
          type: 'response_item',
          timestamp: '2026-12-13T10:01:01.000Z',
          payload: { type: 'reasoning', summary: [{ type: 'summary_text', text: 'Thinking...' }] }
        }),
        JSON.stringify({
          type: 'response_item',
          timestamp: '2026-12-13T10:01:05.000Z',
          payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Final answer.' }] }
        }),
        JSON.stringify({
          type: 'event_msg',
          timestamp: '2026-12-13T10:01:07.000Z',
          payload: {
            type: 'token_count',
            info: {
              last_token_usage: {
                input_tokens: 8000,
                cached_input_tokens: 6000,
                output_tokens: 600,
                reasoning_output_tokens: 400
              },
              total_token_usage: { total_tokens: 8600 }
            }
          }
        })
      ].join('\n') + '\n',
      'utf8'
    )
    const reas = parseCodexFile(reasFile, mtime)
    assert.ok(reas)
    assert.equal(reas.latestTurn?.ttftMs, 5000)
    assert.equal(reas.latestTurn?.genMs, 6000)
    assert.equal(Math.round(reas.latestTurn?.tps || 0), 100)
    assert.equal(reas.totals.output, 600)
    assert.equal(reas.totals.reasoning, 400)
    assert.equal(calcReasoningPct(reas.totals.output, reas.totals.reasoning), 67)

    // (c) Multi-step: reasoning + tool_call + tool_output + reasoning + final visible text
    const multiFile = path.join(dir, 'rollout-33333333-3333-3333-3333-333333333333.jsonl')
    fs.writeFileSync(
      multiFile,
      [
        JSON.stringify({
          type: 'session_meta',
          timestamp: '2026-12-13T10:02:00.000Z',
          payload: { id: '33333333-3333-3333-3333-333333333333', cwd: 'E:/repo' }
        }),
        JSON.stringify({
          type: 'event_msg',
          timestamp: '2026-12-13T10:02:00.000Z',
          payload: { type: 'task_started' }
        }),
        JSON.stringify({
          type: 'turn_context',
          timestamp: '2026-12-13T10:02:00.100Z',
          payload: { model: 'gpt-5-codex', cwd: 'E:/repo' }
        }),
        // Step 1: reasoning + tool call only (no visible assistant text)
        JSON.stringify({
          type: 'response_item',
          timestamp: '2026-12-13T10:02:01.100Z',
          payload: { type: 'reasoning' }
        }),
        JSON.stringify({
          type: 'response_item',
          timestamp: '2026-12-13T10:02:02.600Z',
          payload: { type: 'function_call', name: 'shell' }
        }),
        JSON.stringify({
          type: 'event_msg',
          timestamp: '2026-12-13T10:02:04.100Z',
          payload: {
            type: 'token_count',
            info: {
              last_token_usage: {
                input_tokens: 5000,
                cached_input_tokens: 4000,
                output_tokens: 300,
                reasoning_output_tokens: 200
              },
              total_token_usage: { total_tokens: 5300 }
            }
          }
        }),
        // Tool output arrives at 05.000s -> starts step 2
        JSON.stringify({
          type: 'response_item',
          timestamp: '2026-12-13T10:02:05.000Z',
          payload: { type: 'function_call_output', output: 'ok' }
        }),
        // Step 2: reasoning at 06.000s, visible assistant text at 07.500s, token_count at 08.500s
        JSON.stringify({
          type: 'response_item',
          timestamp: '2026-12-13T10:02:06.000Z',
          payload: { type: 'reasoning' }
        }),
        JSON.stringify({
          type: 'response_item',
          timestamp: '2026-12-13T10:02:07.500Z',
          payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'All tests pass.' }] }
        }),
        JSON.stringify({
          type: 'event_msg',
          timestamp: '2026-12-13T10:02:08.500Z',
          payload: {
            type: 'token_count',
            info: {
              last_token_usage: {
                input_tokens: 6000,
                cached_input_tokens: 5000,
                output_tokens: 250,
                reasoning_output_tokens: 100
              },
              total_token_usage: { total_tokens: 11550 }
            }
          }
        })
      ].join('\n') + '\n',
      'utf8'
    )
    const multi = parseCodexFile(multiFile, mtime)
    assert.ok(multi)
    assert.equal(multi.turnCount, 1)
    assert.equal(multi.latestTurn?.ttftMs, 2500)
    assert.equal(multi.latestTurn?.genMs, 5500)
    assert.equal(multi.latestTurn?.output, 550)
    assert.equal(multi.latestTurn?.reasoning, 300)
    assert.equal(Math.round(multi.latestTurn?.tps || 0), 100)

    // (d) Tool-only turn (no visible text yet): ttftMs is null, but tps is still accurately computed
    const toolOnlyFile = path.join(dir, 'rollout-44444444-4444-4444-4444-444444444444.jsonl')
    fs.writeFileSync(
      toolOnlyFile,
      [
        JSON.stringify({
          type: 'event_msg',
          timestamp: '2026-12-13T10:03:00.000Z',
          payload: { type: 'task_started' }
        }),
        JSON.stringify({
          type: 'turn_context',
          timestamp: '2026-12-13T10:03:00.000Z',
          payload: { model: 'gpt-5-codex' }
        }),
        JSON.stringify({
          type: 'response_item',
          timestamp: '2026-12-13T10:03:01.000Z',
          payload: { type: 'function_call', name: 'read_file' }
        }),
        JSON.stringify({
          type: 'event_msg',
          timestamp: '2026-12-13T10:03:03.000Z',
          payload: {
            type: 'token_count',
            info: {
              last_token_usage: { input_tokens: 2000, cached_input_tokens: 1000, output_tokens: 200 },
              total_token_usage: { total_tokens: 2200 }
            }
          }
        })
      ].join('\n') + '\n',
      'utf8'
    )
    const toolOnly = parseCodexFile(toolOnlyFile, mtime)
    assert.ok(toolOnly)
    assert.equal(toolOnly.latestTurn?.ttftMs, null)
    assert.equal(toolOnly.latestTurn?.genMs, 2000)
    assert.equal(Math.round(toolOnly.latestTurn?.tps || 0), 100)
  })
})

test('LruCache touches on get and evicts only the least-recently-used entry', () => {
  const lru = new LruCache<string, number>(3)
  lru.set('a', 1)
  lru.set('b', 2)
  lru.set('c', 3)
  assert.equal(lru.size, 3)

  // Touch 'a' via get -> 'b' becomes least-recently-used
  assert.equal(lru.get('a'), 1)
  // peek('b') must NOT touch 'b'
  assert.equal(lru.peek('b'), 2)

  // Inserting 'd' evicts 'b', keeping 'c', 'a', 'd'
  lru.set('d', 4)
  assert.equal(lru.size, 3)
  assert.equal(lru.peek('b'), undefined)
  assert.equal(lru.peek('a'), 1)
  assert.equal(lru.peek('c'), 3)
  assert.equal(lru.peek('d'), 4)
})

test('incremental JSONL reading matches fresh full parse across appends, partial UTF-8 lines, no-trailing-newline, truncation, and replacement', () => {
  withTempDir((dir) => {
    clearCodexCache()
    clearClaudeCache()
    clearPiCache()
    clearHermesFileCaches()

    const fixedMtime = 1_700_000_000_000
    const codexFile = path.join(dir, 'rollout-55555555-5555-5555-5555-555555555555.jsonl')
    const freshCopy = path.join(dir, 'fresh-55555555-5555-5555-5555-555555555555.jsonl')

    const line1 = JSON.stringify({
      type: 'session_meta',
      timestamp: '2026-12-13T11:00:00.000Z',
      payload: { id: '55555555-5555-5555-5555-555555555555', cwd: 'E:/repo', git: { branch: 'main' } }
    })
    const line2 = JSON.stringify({
      type: 'event_msg',
      timestamp: '2026-12-13T11:00:00.200Z',
      payload: { type: 'task_started' }
    })
    const line3 = JSON.stringify({
      type: 'event_msg',
      timestamp: '2026-12-13T11:00:00.300Z',
      payload: { type: 'user_message', message: '你好世界 incremental test' }
    })
    const line4 = JSON.stringify({
      type: 'turn_context',
      timestamp: '2026-12-13T11:00:00.500Z',
      payload: { model: 'gpt-5-codex', cwd: 'E:/repo' }
    })
    const line5 = JSON.stringify({
      type: 'response_item',
      timestamp: '2026-12-13T11:00:01.500Z',
      payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'First reply' }] }
    })
    const line6 = JSON.stringify({
      type: 'event_msg',
      timestamp: '2026-12-13T11:00:03.500Z',
      payload: {
        type: 'token_count',
        info: {
          last_token_usage: { input_tokens: 3000, cached_input_tokens: 2000, output_tokens: 200, reasoning_output_tokens: 80 },
          total_token_usage: { total_tokens: 3200 }
        }
      }
    })

    // 1. Write initial lines WITHOUT trailing newline -> full read includes trailing complete line
    fs.writeFileSync(codexFile, [line1, line2, line3, line4, line5, line6].join('\n'), 'utf8')
    const r1 = parseCodexFile(codexFile, fixedMtime)
    assert.ok(r1)
    assert.equal(getCodexCacheStats(codexFile)?.lastReadMode, 'full')
    assert.equal(r1.turnCount, 1)
    assert.equal(r1.totals.output, 200)

    // 2. Re-parse unchanged file -> instant cache hit
    const r1Hit = parseCodexFile(codexFile, fixedMtime)
    assert.deepEqual(r1Hit, r1)
    assert.equal(getCodexCacheStats(codexFile)?.lastReadMode, 'hit')

    // 3. Append newline + half of a multi-byte UTF-8 JSON line (mid-character split!)
    const turn2User = JSON.stringify({
      type: 'event_msg',
      timestamp: '2026-12-13T11:01:00.000Z',
      payload: { type: 'task_started' }
    })
    const turn2MsgLine = JSON.stringify({
      type: 'event_msg',
      timestamp: '2026-12-13T11:01:00.100Z',
      payload: { type: 'user_message', message: '继续测试中文多字节切分' }
    })
    const msgBuf = Buffer.from(turn2MsgLine, 'utf8')
    const cjkIdx = msgBuf.indexOf(Buffer.from('中', 'utf8'))
    assert.ok(cjkIdx > 0)
    // Split right in the middle of the 3-byte UTF-8 sequence for '中'
    const partA = Buffer.concat([Buffer.from('\n' + turn2User + '\n', 'utf8'), msgBuf.subarray(0, cjkIdx + 1)])
    const partB = Buffer.concat([msgBuf.subarray(cjkIdx + 1), Buffer.from('\n', 'utf8')])

    fs.appendFileSync(codexFile, partA)
    const rPartial = parseCodexFile(codexFile, fixedMtime)
    assert.ok(rPartial)
    assert.equal(getCodexCacheStats(codexFile)?.lastReadMode, 'incremental')
    // Must not double-count line6 from step 1!
    assert.equal(rPartial.totals.output, 200)
    assert.equal(rPartial.turnCount, 2)

    // 4. Finish the split UTF-8 line + append turn 2 completion
    const turn2Ctx = JSON.stringify({
      type: 'turn_context',
      timestamp: '2026-12-13T11:01:00.200Z',
      payload: { model: 'gpt-5-codex' }
    })
    const turn2Resp = JSON.stringify({
      type: 'response_item',
      timestamp: '2026-12-13T11:01:01.200Z',
      payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Second reply' }] }
    })
    const turn2Tok = JSON.stringify({
      type: 'event_msg',
      timestamp: '2026-12-13T11:01:03.200Z',
      payload: {
        type: 'token_count',
        info: {
          last_token_usage: { input_tokens: 4000, cached_input_tokens: 3000, output_tokens: 300, reasoning_output_tokens: 120 },
          total_token_usage: { total_tokens: 7500 }
        }
      }
    })
    fs.appendFileSync(
      codexFile,
      Buffer.concat([partB, Buffer.from([turn2Ctx, turn2Resp, turn2Tok].join('\n') + '\n', 'utf8')])
    )
    const rInc = parseCodexFile(codexFile, fixedMtime)
    assert.ok(rInc)
    assert.equal(getCodexCacheStats(codexFile)?.lastReadMode, 'incremental')

    // Compare incremental result against a fresh full-file parse -> MUST be identical!
    fs.copyFileSync(codexFile, freshCopy)
    const rFresh = parseCodexFile(freshCopy, fixedMtime)
    assert.deepEqual(rInc, rFresh)
    assert.equal(rInc.turnCount, 2)
    assert.equal(rInc.totals.output, 500)
    assert.equal(rInc.totals.reasoning, 200)

    // 5. File shrink / truncation -> transparently falls back to full re-read
    fs.writeFileSync(codexFile, [line1, line2, line3, line4, line5, line6].join('\n') + '\n', 'utf8')
    const rTrunc = parseCodexFile(codexFile, fixedMtime)
    assert.ok(rTrunc)
    assert.equal(getCodexCacheStats(codexFile)?.lastReadMode, 'full')
    assert.equal(rTrunc.turnCount, 1)
    assert.equal(rTrunc.totals.output, 200)

    // 6. In-place replacement with DIFFERENT content that is LARGER -> header check catches it & falls back to full
    const replacedLines = [
      JSON.stringify({
        type: 'session_meta',
        timestamp: '2026-12-13T12:00:00.000Z',
        payload: { id: '99999999-9999-9999-9999-999999999999', cwd: 'E:/other-repo', git: { branch: 'dev' } }
      }),
      JSON.stringify({
        type: 'event_msg',
        timestamp: '2026-12-13T12:00:00.500Z',
        payload: { type: 'task_started' }
      }),
      JSON.stringify({
        type: 'event_msg',
        timestamp: '2026-12-13T12:00:00.600Z',
        payload: { type: 'user_message', message: 'Replaced session with much longer title padding '.repeat(6) }
      }),
      JSON.stringify({
        type: 'turn_context',
        timestamp: '2026-12-13T12:00:00.700Z',
        payload: { model: 'gpt-5-codex' }
      }),
      JSON.stringify({
        type: 'response_item',
        timestamp: '2026-12-13T12:00:01.700Z',
        payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Replaced reply' }] }
      }),
      JSON.stringify({
        type: 'event_msg',
        timestamp: '2026-12-13T12:00:03.700Z',
        payload: {
          type: 'token_count',
          info: {
            last_token_usage: { input_tokens: 9000, cached_input_tokens: 7000, output_tokens: 400 },
            total_token_usage: { total_tokens: 9400 }
          }
        }
      })
    ]
    fs.writeFileSync(codexFile, replacedLines.join('\n') + '\n', 'utf8')
    const rReplaced = parseCodexFile(codexFile, fixedMtime)
    assert.ok(rReplaced)
    assert.equal(getCodexCacheStats(codexFile)?.lastReadMode, 'full')
    assert.equal(rReplaced.sessionId, '99999999-9999-9999-9999-999999999999')
    assert.equal(rReplaced.totals.output, 400)

    // 7. Verify incremental equivalence on Claude, pi, and Hermes JSONL adapters too
    const claudeFile = path.join(dir, 'claude-inc.jsonl')
    const claudeFresh = path.join(dir, 'claude-fresh.jsonl')
    const c1 = [
      JSON.stringify({ type: 'user', timestamp: '2026-12-13T10:00:00.000Z', sessionId: 'c-inc', message: { role: 'user', content: 'Turn 1' } }),
      JSON.stringify({ type: 'api-request', id: 'r1', timestamp: '2026-12-13T10:00:00.200Z', params: { model: 'claude-sonnet-4-5' } }),
      JSON.stringify({
        type: 'assistant',
        timestamp: '2026-12-13T10:00:02.200Z',
        requestId: 'r1',
        message: { id: 'm1', model: 'claude-sonnet-4-5', usage: { input_tokens: 1000, cache_read_input_tokens: 4000, output_tokens: 300, output_tokens_details: { thinking_tokens: 100 } } }
      })
    ]
    const c2 = [
      JSON.stringify({ type: 'user', timestamp: '2026-12-13T10:01:00.000Z', sessionId: 'c-inc', message: { role: 'user', content: 'Turn 2' } }),
      JSON.stringify({ type: 'api-request', id: 'r2', timestamp: '2026-12-13T10:01:00.100Z', params: { model: 'claude-sonnet-4-5' } }),
      JSON.stringify({
        type: 'assistant',
        timestamp: '2026-12-13T10:01:02.100Z',
        requestId: 'r2',
        message: { id: 'm2', model: 'claude-sonnet-4-5', usage: { input_tokens: 800, cache_read_input_tokens: 5000, output_tokens: 200, output_tokens_details: { thinking_tokens: 50 } } }
      })
    ]
    fs.writeFileSync(claudeFile, c1.join('\n') + '\n', 'utf8')
    assert.ok(parseClaudeFile(claudeFile, fixedMtime))
    fs.appendFileSync(claudeFile, c2.join('\n') + '\n', 'utf8')
    const cInc = parseClaudeFile(claudeFile, fixedMtime)
    assert.equal(getClaudeCacheStats(claudeFile)?.lastReadMode, 'incremental')
    fs.copyFileSync(claudeFile, claudeFresh)
    assert.deepEqual(cInc, parseClaudeFile(claudeFresh, fixedMtime))

    const piFile = path.join(dir, 'pi-inc.jsonl')
    const piFresh = path.join(dir, 'pi-fresh.jsonl')
    const p1 = [
      JSON.stringify({ type: 'session', cwd: 'E:/repo' }),
      JSON.stringify({ type: 'message', timestamp: '2026-12-13T10:00:00.000Z', message: { role: 'user', content: 'Hi' } }),
      JSON.stringify({ type: 'message', timestamp: '2026-12-13T10:00:02.000Z', message: { role: 'assistant', model: 'claude-sonnet-4', durationMs: 2000, usage: { input: 500, cacheRead: 1000, output: 120, reasoning: 80 } } })
    ]
    const p2 = [
      JSON.stringify({ type: 'message', timestamp: '2026-12-13T10:01:00.000Z', message: { role: 'user', content: 'Next' } }),
      JSON.stringify({ type: 'message', timestamp: '2026-12-13T10:01:02.000Z', message: { role: 'assistant', model: 'claude-sonnet-4', durationMs: 2000, usage: { input: 400, cacheRead: 1600, output: 150, reasoning: 50 } } })
    ]
    fs.writeFileSync(piFile, p1.join('\n') + '\n', 'utf8')
    assert.ok(parsePiFile(piFile, fixedMtime))
    fs.appendFileSync(piFile, p2.join('\n') + '\n', 'utf8')
    const pInc = parsePiFile(piFile, fixedMtime)
    assert.equal(getPiCacheStats(piFile)?.lastReadMode, 'incremental')
    fs.copyFileSync(piFile, piFresh)
    const pFreshRes = parsePiFile(piFresh, fixedMtime)
    assert.deepEqual({ ...pInc, sessionId: 'x', key: 'x', title: 'x' }, { ...pFreshRes, sessionId: 'x', key: 'x', title: 'x' })

    const hermesFile = path.join(dir, 'hermes-inc.jsonl')
    const hermesFresh = path.join(dir, 'hermes-fresh.jsonl')
    const h1 = [
      JSON.stringify({ type: 'session_meta', session_id: 'h-inc', cwd: 'E:/repo', model: 'gpt-5' }),
      JSON.stringify({ role: 'user', content: 'One', timestamp: '2026-12-13T10:00:00.000Z' }),
      JSON.stringify({ role: 'assistant', content: 'R1', timestamp: '2026-12-13T10:00:02.000Z', usage: { input_tokens: 1000, cache_read_tokens: 2000, output_tokens: 200, reasoning_tokens: 60 } })
    ]
    const h2 = [
      JSON.stringify({ role: 'user', content: 'Two', timestamp: '2026-12-13T10:01:00.000Z' }),
      JSON.stringify({ role: 'assistant', content: 'R2', timestamp: '2026-12-13T10:01:02.000Z', usage: { input_tokens: 800, cache_read_tokens: 3000, output_tokens: 300, reasoning_tokens: 90 } })
    ]
    fs.writeFileSync(hermesFile, h1.join('\n') + '\n', 'utf8')
    assert.ok(parseHermesFile(hermesFile, fixedMtime))
    fs.appendFileSync(hermesFile, h2.join('\n') + '\n', 'utf8')
    const hInc = parseHermesFile(hermesFile, fixedMtime)
    assert.equal(getHermesJsonlCacheStats(hermesFile)?.lastReadMode, 'incremental')
    fs.copyFileSync(hermesFile, hermesFresh)
    assert.deepEqual(hInc, parseHermesFile(hermesFresh, fixedMtime))
  })
})

test('status bar display presets (minimal / standard / full) format cleanly in EN & ZH, respect 64-char limit, and keep rich tooltips', () => {
  assert.equal(normalizeStatusBarPreset('minimal'), 'minimal')
  assert.equal(normalizeStatusBarPreset('standard'), 'standard')
  assert.equal(normalizeStatusBarPreset('full'), 'full')
  assert.equal(normalizeStatusBarPreset('unknown'), 'full')
  assert.equal(normalizeStatusBarPreset(undefined), 'full')

  const t0 = 1_700_000_000_000
  const s = makeSession({ updatedAt: t0 })
  const noTps = makeSession({
    updatedAt: t0,
    latestTurn: { ...s.latestTurn!, tps: null },
    avgTps: null
  })
  const warmHealth = computeCacheHealth(s, { nowMs: t0 + 60_000, cacheTtlMinutes: 5, compactRecommendK: 120 })
  const coldHealth = computeCacheHealth(s, { nowMs: t0 + 12 * 60_000, cacheTtlMinutes: 5, compactRecommendK: 120 })

  // Idle (no session)
  assert.equal(formatStatusBarText(null, 'session', false, 'en', null, 'minimal'), '0 tokens')
  assert.equal(formatStatusBarText(null, 'session', false, 'zh', null, 'minimal'), '0 tokens')
  assert.equal(formatStatusBarText(null, 'session', false, 'en', null, 'standard'), '0 tokens • 0% cache │ TTFT -- │ -- tok/s')
  assert.equal(formatStatusBarText(null, 'session', false, 'zh', null, 'standard'), '0 tokens • 0% 缓存 │ TTFT -- │ -- tok/s')

  // Minimal preset
  assert.equal(formatStatusBarText(s, 'session', false, 'en', warmHealth, 'minimal'), '126.8 tok/s')
  assert.equal(formatStatusBarText(s, 'session', true, 'en', warmHealth, 'minimal'), '[CDX] 126.8 tok/s')
  assert.equal(formatStatusBarText(noTps, 'session', false, 'en', warmHealth, 'minimal'), '12.3k tokens')
  assert.equal(formatStatusBarText(s, 'session', false, 'en', coldHealth, 'minimal'), '⚠Cold │ 126.8 tok/s')
  assert.equal(formatStatusBarText(s, 'session', true, 'zh', coldHealth, 'minimal'), '[CDX] ⚠已过期 │ 126.8 tok/s')
  assert.equal(formatStatusBarText(noTps, 'session', false, 'en', coldHealth, 'minimal'), '12.3k tok • ⚠Cold')

  // Standard preset (omits turn count)
  assert.equal(formatStatusBarText(s, 'session', false, 'en', warmHealth, 'standard'), '12.3k • 92% │ TTFT 1.2s │ 126.8 tok/s')
  assert.equal(formatStatusBarText(s, 'session', true, 'zh', warmHealth, 'standard'), '[CDX] 12.3k • 92% │ TTFT 1.2s │ 126.8 tok/s')
  assert.equal(formatStatusBarText(s, 'session', false, 'en', coldHealth, 'standard'), '12.3k • ⚠Cold │ TTFT 1.2s │ 126.8 tok/s')
  assert.match(formatStatusBarText(s, 'session', false, 'zh', coldHealth, 'standard'), /12\.3k • ⚠(缓存已过|已过期) │ TTFT 1\.2s │ 126\.8 tok\/s/)

  // Full preset matches default
  assert.equal(
    formatStatusBarText(s, 'session', false, 'en', warmHealth, 'full'),
    formatStatusBarText(s, 'session', false, 'en', warmHealth)
  )

  // Exhaustive stress matrix across all 7 agents, 3 presets, scopes, prefixes, langs, health states
  const presets: StatusBarPreset[] = ['minimal', 'standard', 'full']
  for (const source of ALL_SOURCES) {
    const sess = { ...s, source, turnCount: 9999 }
    for (const preset of presets) {
      for (const scope of ['session', 'turn', 'context'] as const) {
        for (const prefix of [false, true]) {
          for (const lang of ['en', 'zh'] as const) {
            for (const health of [warmHealth, coldHealth]) {
              const bar = formatStatusBarText(sess, scope, prefix, lang, health, preset)
              assert.ok(bar.length <= STATUS_BAR_TEXT_MAX_LEN, `Overflow (${bar.length}): ${bar}`)
              if (lang === 'en') {
                assert.doesNotMatch(bar, CJK_RE, `Stray CJK in EN (${preset}): ${bar}`)
              }
            }
          }
        }
      }
    }
  }

  // Tooltip remains rich (including reasoning breakdown) regardless of status bar preset
  const enTip = buildStatusBarTooltip(s, 'session', 'workspace-recent', 'sidebar', 'repo', 'en', warmHealth)
  assert.match(enTip, /In 1\.0k \/ Cache 11\.0k \/ Out 300 \(Reasoning 180, 60%\)/)
  assert.doesNotMatch(enTip, CJK_RE)
  assert.ok(enTip.length <= STATUS_BAR_TOOLTIP_MAX_LEN)

  const zhTip = buildStatusBarTooltip(s, 'session', 'workspace-recent', 'sidebar', 'repo', 'zh', warmHealth)
  assert.match(zhTip, /入 1\.0k \/ 缓 11\.0k \/ 出 300（思考 180，60%）/)
  assert.ok(zhTip.length <= STATUS_BAR_TOOLTIP_MAX_LEN)

  // When reasoning === 0, tooltip omits reasoning clutter cleanly
  const noReas = makeSession({ totals: { ...s.totals, reasoning: 0 } })
  const enTipNoReas = buildStatusBarTooltip(noReas, 'session', 'workspace-recent', 'sidebar', 'repo', 'en')
  assert.doesNotMatch(enTipNoReas, /Reasoning/)
  const zhTipNoReas = buildStatusBarTooltip(noReas, 'session', 'workspace-recent', 'sidebar', 'repo', 'zh')
  assert.doesNotMatch(zhTipNoReas, /思考/)
})

test('reasoning ratio calculation stays within 0-100% and never double-counts across subset-style and additive-style adapters', () => {
  // Helper boundary checks
  assert.equal(calcReasoningPct(500, 0), 0)
  assert.equal(calcReasoningPct(0, 0), 0)
  assert.equal(calcReasoningPct(400, 300), 75)
  assert.equal(calcReasoningPct(400, 400), 100)
  // Defensive clamp if malformed upstream data ever has reasoning > output
  assert.equal(calcReasoningPct(100, 250), 100)

  withTempDir((dir) => {
    const now = Date.now()

    // 1. Subset-style: Codex (output_tokens already includes reasoning_output_tokens)
    const codexFile = path.join(dir, 'rollout-aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa.jsonl')
    fs.writeFileSync(
      codexFile,
      [
        JSON.stringify({ type: 'event_msg', timestamp: '2026-12-13T10:00:00.000Z', payload: { type: 'task_started' } }),
        JSON.stringify({
          type: 'event_msg',
          timestamp: '2026-12-13T10:00:03.000Z',
          payload: {
            type: 'token_count',
            info: {
              last_token_usage: { input_tokens: 1000, cached_input_tokens: 600, output_tokens: 400, reasoning_output_tokens: 300 },
              total_token_usage: { total_tokens: 1400 }
            }
          }
        })
      ].join('\n') + '\n',
      'utf8'
    )
    const codex = parseCodexFile(codexFile, now)!
    assert.equal(codex.totals.output, 400)
    assert.equal(codex.totals.reasoning, 300)
    assert.equal(codex.totals.totalTokens, 1400) // NOT 1700!
    assert.equal(calcReasoningPct(codex.totals.output, codex.totals.reasoning), 75)

    // 2. Subset-style: Claude (output_tokens includes thinking_tokens)
    const claudeFile = path.join(dir, 'claude-reas.jsonl')
    fs.writeFileSync(
      claudeFile,
      [
        JSON.stringify({ type: 'user', timestamp: '2026-12-13T10:00:00.000Z', sessionId: 'c-r', message: { role: 'user', content: 'Think' } }),
        JSON.stringify({
          type: 'assistant',
          timestamp: '2026-12-13T10:00:03.000Z',
          message: {
            id: 'm-r',
            model: 'claude-sonnet-4-5',
            usage: { input_tokens: 500, cache_read_input_tokens: 500, output_tokens: 500, output_tokens_details: { thinking_tokens: 200 } }
          }
        })
      ].join('\n') + '\n',
      'utf8'
    )
    const claude = parseClaudeFile(claudeFile, now)!
    assert.equal(claude.totals.output, 500)
    assert.equal(claude.totals.reasoning, 200)
    assert.equal(claude.totals.totalTokens, 1500)
    assert.equal(calcReasoningPct(claude.totals.output, claude.totals.reasoning), 40)

    // 3. Additive-style: Gemini CLI (tokens.output + tokens.thoughts)
    const gemDir = path.join(dir, 'gem', 'chats')
    fs.mkdirSync(gemDir, { recursive: true })
    const gemFile = path.join(gemDir, 'chat.json')
    fs.writeFileSync(
      gemFile,
      JSON.stringify({
        sessionId: 'g-r',
        startTime: '2026-12-13T10:00:00.000Z',
        messages: [
          { type: 'user', content: 'Solve', timestamp: '2026-12-13T10:00:01.000Z' },
          { type: 'gemini', model: 'gemini-2.5-pro', timestamp: '2026-12-13T10:00:04.000Z', tokens: { input: 1000, cached: 400, output: 150, thoughts: 50 } }
        ]
      }),
      'utf8'
    )
    const gem = parseGeminiFile(gemFile, now)!
    assert.equal(gem.totals.output, 200)
    assert.equal(gem.totals.reasoning, 50)
    assert.equal(gem.totals.totalTokens, 1200)
    assert.equal(calcReasoningPct(gem.totals.output, gem.totals.reasoning), 25)

    // 4. Additive-style: pi (usage.output + usage.reasoning)
    const piFile = path.join(dir, 'pi-r.jsonl')
    fs.writeFileSync(
      piFile,
      [
        JSON.stringify({ type: 'message', timestamp: '2026-12-13T10:00:00.000Z', message: { role: 'user', content: 'Hi' } }),
        JSON.stringify({ type: 'message', timestamp: '2026-12-13T10:00:02.000Z', message: { role: 'assistant', durationMs: 2000, usage: { input: 300, cacheRead: 700, output: 120, reasoning: 80 } } })
      ].join('\n') + '\n',
      'utf8'
    )
    const pi = parsePiFile(piFile, now)!
    assert.equal(pi.totals.output, 200)
    assert.equal(pi.totals.reasoning, 80)
    assert.equal(pi.totals.totalTokens, 1200)
    assert.equal(calcReasoningPct(pi.totals.output, pi.totals.reasoning), 40)

    // 5. Additive-style: OpenCode (tokens.output + tokens.reasoning)
    const { DatabaseSync } = req('node:sqlite') as { DatabaseSync: new (p: string) => any }
    const ocDbPath = path.join(dir, 'opencode.db')
    const db = new DatabaseSync(ocDbPath)
    db.exec(`
      CREATE TABLE session (id TEXT PRIMARY KEY, directory TEXT, title TEXT, model TEXT, time_updated INTEGER, time_busy INTEGER, time_idle INTEGER);
      CREATE TABLE message (id TEXT PRIMARY KEY, session_id TEXT, type TEXT, time_created INTEGER, time_updated INTEGER, data TEXT);
    `)
    db.prepare('INSERT INTO session VALUES (?, ?, ?, ?, ?, NULL, NULL)').run('oc-r', 'E:/repo', 'OC', 'claude-sonnet-4', now)
    db.prepare('INSERT INTO message VALUES (?, ?, ?, ?, ?, ?)').run('u1', 'oc-r', 'user', now - 4000, now - 4000, JSON.stringify({ role: 'user' }))
    db.prepare('INSERT INTO message VALUES (?, ?, ?, ?, ?, ?)').run(
      'a1',
      'oc-r',
      'assistant',
      now - 3000,
      now,
      JSON.stringify({
        role: 'assistant',
        modelID: 'claude-sonnet-4',
        tokens: { input: 500, output: 150, reasoning: 150, cache: { read: 500, write: 0 } },
        time: { created: now - 3000, firstToken: now - 2000, completed: now }
      })
    )
    db.close()
    const ocList = scanOpenCodeSessions(dir, ocDbPath, 5)
    assert.equal(ocList.length, 1)
    assert.equal(ocList[0].totals.output, 300)
    assert.equal(ocList[0].totals.reasoning, 150)
    assert.equal(ocList[0].totals.totalTokens, 1300)
    assert.equal(calcReasoningPct(ocList[0].totals.output, ocList[0].totals.reasoning), 50)
  })
})

test('worker setStatusBarPreset RPC and settings.onDidChange persist preset and update status bar immediately', async () => {
  const settingsStore: Record<string, unknown> = {
    language: 'en',
    statusBarPreset: 'full',
    enableAntigravity: false,
    enableClaude: false,
    enableCodex: false,
    enableOpenCode: false,
    enableGemini: false,
    enablePi: false,
    enableHermes: false,
    enableDsh: false,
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
  }
  const rpcHandlers = new Map<string, (input: unknown) => Promise<unknown>>()
  const settingsListeners: Array<() => void> = []
  const statusUpdates: Array<{ text?: string; tooltip?: string }> = []

  const mockOrca: any = {
    api: { major: 1, minor: 10 },
    settings: {
      get: async () => ({ ...settingsStore }),
      set: async (k: string, v: unknown) => {
        settingsStore[k] = v
      },
      onDidChange: (fn: () => void) => {
        settingsListeners.push(fn)
        return { dispose() {} }
      }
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
      has: (m: string) => m === 'statusBar.update',
      call: async (m: string, params: any) => {
        if (m === 'statusBar.update') statusUpdates.push({ text: params.text, tooltip: params.tooltip })
        return { ok: true }
      }
    },
    log: () => undefined
  }

  activate(mockOrca)
  try {
    const getState = rpcHandlers.get('getState')!
    const setPreset = rpcHandlers.get('setStatusBarPreset')!
    assert.ok(getState && setPreset)

    const s0 = (await getState(undefined)) as MetricsStatePayload
    assert.equal(s0.config.statusBarPreset, 'full')
    assert.equal(s0.statusBarText, '0 tokens • 0% cache │ 0 turns │ TTFT -- │ -- tok/s')

    const sMin = (await setPreset({ preset: 'minimal' })) as MetricsStatePayload
    assert.equal(settingsStore.statusBarPreset, 'minimal')
    assert.equal(sMin.config.statusBarPreset, 'minimal')
    assert.equal(sMin.statusBarText, '0 tokens')
    assert.equal(statusUpdates[statusUpdates.length - 1]?.text, '0 tokens')

    const sStd = (await setPreset({ preset: 'standard' })) as MetricsStatePayload
    assert.equal(settingsStore.statusBarPreset, 'standard')
    assert.equal(sStd.statusBarText, '0 tokens • 0% cache │ TTFT -- │ -- tok/s')

    // External settings change to 'full'
    settingsStore.statusBarPreset = 'full'
    for (const fn of settingsListeners) fn()
    await new Promise((r) => setTimeout(r, 30))
    const sFull = (await getState(undefined)) as MetricsStatePayload
    assert.equal(sFull.config.statusBarPreset, 'full')
    assert.equal(sFull.statusBarText, '0 tokens • 0% cache │ 0 turns │ TTFT -- │ -- tok/s')
  } finally {
    deactivate()
  }
})

test('Live Session UI displays reasoning tokens & ratio when present, hides when zero, and switches status bar preset', async () => {
  const repoDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
  const i18nCode = fs.readFileSync(path.join(repoDir, 'panel', 'i18n.js'), 'utf8')
  const appCode = fs.readFileSync(path.join(repoDir, 'panel', 'app.js'), 'utf8')

  const makeNode = (id = '') => {
    const classes = new Set<string>()
    const attrs = new Map<string, string>()
    const listeners = new Map<string, Array<(ev: any) => void>>()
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
      addEventListener: (ev: string, fn: (e: any) => void) => {
        const list = listeners.get(ev) || []
        list.push(fn)
        listeners.set(ev, list)
      },
      dispatch: async (ev: string, payload: any = {}) => {
        for (const fn of [...(listeners.get(ev) || [])]) await fn(payload)
      },
      querySelectorAll: () => node.children,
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
      remove: () => {
        if (!node.parentNode) return
        const idx = node.parentNode.children.indexOf(node)
        if (idx >= 0) node.parentNode.children.splice(idx, 1)
        node.parentNode = null
      }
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
  const presetCtrl = getEl('presetCtrl')
  for (const p of ['minimal', 'standard', 'full']) {
    const b = makeNode(`preset-${p}`)
    b.dataset.preset = p
    b.closest = () => b
    presetCtrl.appendChild(b)
  }

  const rpcCalls: Array<{ name: string; input: any }> = []
  const docEl = makeNode('html')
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
    localStorage: { getItem: () => null, setItem: () => undefined },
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
    orca: {
      locale: 'en-US',
      on: () => ({ dispose() {} }),
      plugin: {
        on: () => ({ dispose() {} }),
        request: async (name: string, input: any) => {
          rpcCalls.push({ name, input })
          return null
        }
      }
    },
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
    location: { search: '' },
    innerWidth: 420,
    innerHeight: 620
  }
  sandbox.window = sandbox
  sandbox.globalThis = sandbox

  vm.runInNewContext(i18nCode, sandbox, { filename: 'panel/i18n.js' })
  vm.runInNewContext(appCode, sandbox, { filename: 'panel/app.js' })

  const ui = sandbox.TurnMetricsUI
  const sessWithReas = makeSession({
    turns: [
      {
        turnIndex: 2,
        startedAt: 1000,
        endedAt: 5000,
        input: 500,
        cached: 2000,
        cacheWrite: 0,
        output: 400,
        reasoning: 300,
        ttftMs: 1200,
        genMs: 2800,
        durMs: 4000,
        tps: 142.9,
        live: false
      },
      {
        turnIndex: 1,
        startedAt: 100,
        endedAt: 900,
        input: 500,
        cached: 0,
        cacheWrite: 0,
        output: 100,
        reasoning: 0,
        ttftMs: 300,
        genMs: 500,
        durMs: 800,
        tps: 200,
        live: false
      }
    ]
  })

  // Render in EN with reasoning > 0 and preset = 'standard'
  ui.render(
    {
      updatedAt: Date.now(),
      focusedWorkspace: null,
      config: {
        clickOpenMode: 'sidebar',
        defaultPanelTab: 'live',
        popoverAutoClose: true,
        tokenScope: 'session',
        statusBarPreset: 'standard',
        panelTheme: 'dark',
        language: 'en',
        showAgentPrefix: false,
        enableCacheExpiryWarning: true
      },
      resolvedLanguage: 'en',
      selectedKey: sessWithReas.key,
      pinnedKey: null,
      followMode: 'workspace-recent',
      active: sessWithReas,
      cacheHealth: null,
      sessions: [sessWithReas],
      statusBarText: formatStatusBarText(sessWithReas, 'session', false, 'en', null, 'standard'),
      statusBarTone: 'accent'
    },
    { immediate: true }
  )

  // Session summary shows reasoning count & ratio in EN
  assert.equal(getEl('sReasoning').style.display, 'block')
  assert.equal(getEl('sReasoning').textContent, 'Reasoning 180 (60%)')
  assert.doesNotMatch(getEl('sReasoning').textContent, CJK_RE)

  // Per-turn list: turn #2 shows reasoning badge, turn #1 hides it cleanly
  const rows = getEl('turnList').children
  assert.equal(rows.length, 2)
  assert.equal(rows[0]._refs.reasBadge.style.display, 'inline-flex')
  assert.equal(rows[0]._refs.reasBadge.textContent, 'Reasoning 300 (75%)')
  assert.equal(rows[1]._refs.reasBadge.style.display, 'none')

  // Preset control highlights 'standard'
  assert.equal(presetCtrl.children[1].classList.contains('on'), true)
  assert.equal(presetCtrl.children[2].classList.contains('on'), false)

  // Clicking 'minimal' dispatches setStatusBarPreset RPC
  await presetCtrl.dispatch('click', { target: presetCtrl.children[0] })
  assert.ok(
    rpcCalls.some((c) => c.name === 'setStatusBarPreset' && c.input?.preset === 'minimal')
  )

  // Render in ZH with reasoning === 0 -> shows muted "not logged" hint on summary, keeps per-turn badge hidden
  const sessNoReas = makeSession({
    totals: { ...sessWithReas.totals, reasoning: 0 },
    turns: [{ ...sessWithReas.turns[1] }]
  })
  ui.render(
    {
      updatedAt: Date.now(),
      focusedWorkspace: null,
      config: {
        clickOpenMode: 'sidebar',
        defaultPanelTab: 'live',
        popoverAutoClose: true,
        tokenScope: 'session',
        statusBarPreset: 'minimal',
        panelTheme: 'dark',
        language: 'zh',
        showAgentPrefix: false,
        enableCacheExpiryWarning: true
      },
      resolvedLanguage: 'zh',
      selectedKey: sessNoReas.key,
      pinnedKey: null,
      followMode: 'workspace-recent',
      active: sessNoReas,
      cacheHealth: null,
      sessions: [sessNoReas],
      statusBarText: formatStatusBarText(sessNoReas, 'session', false, 'zh', null, 'minimal'),
      statusBarTone: 'accent'
    },
    { immediate: true }
  )
  assert.equal(getEl('sReasoning').style.display, 'block')
  assert.equal(getEl('sReasoning').textContent, '该会话未单独上报思考 Token')
  assert.equal(getEl('sReasoning').classList.contains('is-unreported'), true)
  assert.ok(getEl('sReasoning').title.length > 0)
  assert.equal(getEl('turnList').children[0]._refs.reasBadge.style.display, 'none')

  // When no session is active, #sReasoning hides cleanly and clears its tooltip
  ui.render(
    {
      updatedAt: Date.now(),
      focusedWorkspace: null,
      config: {
        clickOpenMode: 'sidebar',
        defaultPanelTab: 'live',
        popoverAutoClose: true,
        tokenScope: 'session',
        statusBarPreset: 'minimal',
        panelTheme: 'dark',
        language: 'zh',
        showAgentPrefix: false,
        enableCacheExpiryWarning: true
      },
      resolvedLanguage: 'zh',
      selectedKey: null,
      pinnedKey: null,
      followMode: 'empty-chat',
      active: null,
      cacheHealth: null,
      sessions: [],
      statusBarText: '0 tokens',
      statusBarTone: 'neutral'
    },
    { immediate: true }
  )
  assert.equal(getEl('sReasoning').style.display, 'none')
  assert.equal(getEl('sReasoning').title, '')
  assert.equal(getEl('sReasoning').classList.contains('is-unreported'), false)
  ui.disposePanel()
})

// ========== Review Regression Tests (P1 #1-#4, P2 #5-#10, Nit #11) ==========

test('P1 #1 regression: incremental JSONL detects mid-file rewrite past byte 256 and same-size overwrite via tail anchor + nanosecond stat', () => {
  withTempDir((dir) => {
    clearCodexCache()
    const file = path.join(dir, 'rollout-77777777-7777-7777-7777-777777777777.jsonl')
    const fixedMtime = 1_700_000_000_000

    // Header line > 300 bytes so bytes [0..256) remain identical across edits
    const header = JSON.stringify({
      type: 'session_meta',
      timestamp: '2026-12-13T10:00:00.000Z',
      payload: {
        id: '77777777-7777-7777-7777-777777777777',
        cwd: 'E:/repo/' + 'x'.repeat(280),
        git: { branch: 'main' }
      }
    })
    assert.ok(Buffer.byteLength(header, 'utf8') > 300)

    const mkTurn = (outTok: number, totalTok: number, tsEnd: string) =>
      [
        JSON.stringify({ type: 'event_msg', timestamp: '2026-12-13T10:00:01.000Z', payload: { type: 'task_started' } }),
        JSON.stringify({ type: 'turn_context', timestamp: '2026-12-13T10:00:01.000Z', payload: { model: 'gpt-5-codex' } }),
        JSON.stringify({
          type: 'event_msg',
          timestamp: tsEnd,
          payload: {
            type: 'token_count',
            info: {
              last_token_usage: { input_tokens: 1000, cached_input_tokens: 500, output_tokens: outTok },
              total_token_usage: { total_tokens: totalTok }
            }
          }
        })
      ].join('\n')

    const initial = `${header}\n${mkTurn(100, 1100, '2026-12-13T10:00:03.000Z')}\n`
    fs.writeFileSync(file, initial, 'utf8')
    const r0 = parseCodexFile(file, fixedMtime)!
    assert.equal(r0.totals.output, 100)
    assert.equal(getCodexCacheStats(file)?.lastReadMode, 'full')

    // Case A: First >300 bytes UNCHANGED, bytes after 256 rewritten in-place (100 -> 250) AND extra line appended
    const extraLine = JSON.stringify({
      type: 'event_msg',
      timestamp: '2026-12-13T10:00:06.000Z',
      payload: {
        type: 'token_count',
        info: {
          last_token_usage: { input_tokens: 1000, cached_input_tokens: 500, output_tokens: 300 },
          total_token_usage: { total_tokens: 2550 }
        }
      }
    })
    const rewrittenAndAppended = `${header}\n${mkTurn(250, 1250, '2026-12-13T10:00:03.000Z')}\n${extraLine}\n`
    fs.writeFileSync(file, rewrittenAndAppended, 'utf8')
    const rRewritten = parseCodexFile(file, fixedMtime)!
    // Tail anchor mismatch MUST trigger full re-read -> 250 + 300 = 550 (NOT stale 100 + 300 = 400!)
    assert.equal(getCodexCacheStats(file)?.lastReadMode, 'full')
    assert.equal(rRewritten.totals.output, 550)

    // Case B: Same-size in-place rewrite (250 -> 450, 1250 -> 1450, exact same byte length) with different mtime
    const sameSizeContent = `${header}\n${mkTurn(450, 1450, '2026-12-13T10:00:03.000Z')}\n${extraLine}\n`
    assert.equal(Buffer.byteLength(sameSizeContent, 'utf8'), Buffer.byteLength(rewrittenAndAppended, 'utf8'))
    fs.writeFileSync(file, sameSizeContent, 'utf8')
    const bump = new Date(Date.now() + 2000)
    fs.utimesSync(file, bump, bump)
    const rSameSize = parseCodexFile(file, fixedMtime)!
    assert.equal(getCodexCacheStats(file)?.lastReadMode, 'full')
    assert.equal(rSameSize.totals.output, 750)
  })
})

test('P1 #2 regression: sub-300ms positive generation window is preserved for outlier/short-window guard (no durMs fallback bypass)', () => {
  // effectiveGenMs preserves real positive window < 300ms instead of falling back to durMs
  assert.equal(effectiveGenMs(900, 1000), 100)
  assert.equal(effectiveGenMs(800, 1000), 200)
  // Invalid / missing ttftMs still falls back to durMs
  assert.equal(effectiveGenMs(null, 1000), 1000)
  assert.equal(effectiveGenMs(1000, 1000), 1000)

  // Exact review case: 900ms first activity, 1000ms token_count, 500 output tokens -> tps MUST be null (not 500!)
  withTempDir((dir) => {
    const file = path.join(dir, 'rollout-88888888-8888-8888-8888-888888888888.jsonl')
    fs.writeFileSync(
      file,
      [
        JSON.stringify({ type: 'event_msg', timestamp: '2026-12-13T10:00:00.000Z', payload: { type: 'task_started' } }),
        JSON.stringify({ type: 'turn_context', timestamp: '2026-12-13T10:00:00.000Z', payload: { model: 'gpt-5-codex' } }),
        JSON.stringify({ type: 'response_item', timestamp: '2026-12-13T10:00:00.900Z', payload: { type: 'reasoning' } }),
        JSON.stringify({
          type: 'event_msg',
          timestamp: '2026-12-13T10:00:01.000Z',
          payload: {
            type: 'token_count',
            info: {
              last_token_usage: { input_tokens: 2000, cached_input_tokens: 1000, output_tokens: 500 },
              total_token_usage: { total_tokens: 2500 }
            }
          }
        })
      ].join('\n') + '\n',
      'utf8'
    )
    const s = parseCodexFile(file, Date.now())!
    assert.equal(s.latestTurn?.tps, null)
    assert.equal(s.avgTps, null)
  })
})

test('P1 #3 regression: latestTurn null tps/ttft does NOT silently fall back to stale session avgTps/avgTtftMs', () => {
  const s = makeSession({
    avgTps: 145.2,
    avgTtftMs: 1100,
    latestTurn: {
      turnIndex: 5,
      startedAt: 1000,
      endedAt: 1120,
      input: 500,
      cached: 5000,
      cacheWrite: 0,
      output: 12,
      reasoning: 0,
      ttftMs: null,
      genMs: 120,
      durMs: 120,
      tps: null,
      live: false
    }
  })

  // standard and full MUST show TTFT -- and -- tok/s, NOT stale 1.1s / 145.2 tok/s
  const stdEn = formatStatusBarText(s, 'session', false, 'en', null, 'standard')
  assert.equal(stdEn, '12.3k • 92% │ TTFT -- │ -- tok/s')
  const fullZh = formatStatusBarText(s, 'session', false, 'zh', null, 'full')
  assert.match(fullZh, /TTFT -- │ -- tok\/s/)

  // minimal falls back to compact token summary when latestTurn.tps is null
  const minEn = formatStatusBarText(s, 'session', false, 'en', null, 'minimal')
  assert.equal(minEn, '12.3k tokens')

  // Only when latestTurn is null entirely does it use session avgTps / avgTtftMs
  const noLatest = makeSession({ latestTurn: null, avgTps: 145.2, avgTtftMs: 1100 })
  assert.equal(formatStatusBarText(noLatest, 'session', false, 'en', null, 'minimal'), '145.2 tok/s')
  assert.equal(formatStatusBarText(noLatest, 'session', false, 'en', null, 'standard'), '12.3k • 92% │ TTFT 1.1s │ 145.2 tok/s')
})

test('P1 #4 regression: Codex/Claude reasoning tokens are excluded from coldResendTokens & endContextTokens (119k input + 2k reasoning does not trigger 120k /compact)', () => {
  withTempDir((dir) => {
    const t0 = 1_700_000_000_000
    const codexFile = path.join(dir, 'rollout-66666666-6666-6666-6666-666666666666.jsonl')
    fs.writeFileSync(
      codexFile,
      [
        JSON.stringify({ type: 'event_msg', timestamp: new Date(t0 - 5000).toISOString(), payload: { type: 'task_started' } }),
        JSON.stringify({ type: 'turn_context', timestamp: new Date(t0 - 5000).toISOString(), payload: { model: 'gpt-5-codex' } }),
        JSON.stringify({
          type: 'event_msg',
          timestamp: new Date(t0).toISOString(),
          payload: {
            type: 'token_count',
            info: {
              last_token_usage: {
                input_tokens: 119_000,
                cached_input_tokens: 100_000,
                output_tokens: 2_000,
                reasoning_output_tokens: 2_000
              },
              total_token_usage: { total_tokens: 121_000 }
            }
          }
        })
      ].join('\n') + '\n',
      'utf8'
    )
    const codex = parseCodexFile(codexFile, t0)!
    // Billing / total output keeps reasoning (2k), totalTokens = 121k
    assert.equal(codex.totals.output, 2_000)
    assert.equal(codex.totals.reasoning, 2_000)
    assert.equal(codex.totals.totalTokens, 121_000)
    // Next-turn context carry-over excludes reasoning -> 119k (NOT 121k!)
    assert.equal(codex.latestTurn?.endContextTokens, 119_000)
    const health = computeCacheHealth(codex, {
      nowMs: t0 + 10 * 60_000,
      cacheTtlMinutes: 5,
      compactRecommendK: 120
    })
    assert.equal(health.status, 'cold')
    assert.equal(health.coldResendTokens, 119_000)
    assert.equal(health.suggestCompact, false)

    // Claude with 119k prompt + 2k thinking + 500 visible text (output_tokens=2500, thinking_tokens=2000) -> 119.5k carry-over
    const claudeFile = path.join(dir, 'claude-cold.jsonl')
    fs.writeFileSync(
      claudeFile,
      [
        JSON.stringify({ type: 'user', timestamp: new Date(t0 - 5000).toISOString(), sessionId: 'c-cold', message: { role: 'user', content: 'Analyze' } }),
        JSON.stringify({
          type: 'assistant',
          timestamp: new Date(t0).toISOString(),
          message: {
            id: 'm-cold',
            model: 'claude-sonnet-4-5',
            usage: {
              input_tokens: 19_000,
              cache_read_input_tokens: 100_000,
              output_tokens: 2_500,
              output_tokens_details: { thinking_tokens: 2_000 }
            }
          }
        })
      ].join('\n') + '\n',
      'utf8'
    )
    const claude = parseClaudeFile(claudeFile, t0)!
    assert.equal(claude.latestTurn?.endContextTokens, 119_500)
    const claudeHealth = computeCacheHealth(claude, {
      nowMs: t0 + 10 * 60_000,
      cacheTtlMinutes: 5,
      compactRecommendK: 120
    })
    assert.equal(claudeHealth.coldResendTokens, 119_500)
    assert.equal(claudeHealth.suggestCompact, false)
  })
})

test('P2 #5 & #6 regression: non-object JSONL lines never throw, transactional cache does not poison state on error, and cached SessionMetrics are deep-cloned', () => {
  withTempDir((dir) => {
    clearPiCache()
    clearCodexCache()
    const piFile = path.join(dir, 'pi-null.jsonl')
    const now = Date.now()
    const first = [
      JSON.stringify({ type: 'message', timestamp: '2026-12-13T10:00:00.000Z', message: { role: 'user', content: 'Hello' } }),
      JSON.stringify({ type: 'message', timestamp: '2026-12-13T10:00:02.000Z', message: { role: 'assistant', durationMs: 2000, usage: { input: 500, cacheRead: 1000, output: 100, reasoning: 50 } } })
    ].join('\n') + '\n'
    fs.writeFileSync(piFile, first, 'utf8')
    const p1 = parsePiFile(piFile, now)!
    assert.equal(p1.totals.output, 150)

    // P2 #6: Mutating returned SessionMetrics must NOT poison the cache!
    p1.totals.output = 999_999
    p1.turns[0].output = 999_999
    const p1Again = parsePiFile(piFile, now)!
    assert.equal(p1Again.totals.output, 150)
    assert.equal(p1Again.turns[0].output, 150)

    // P2 #5: Appending valid line + JSON `null`, primitive `42`, array `[]` must NOT crash or double-count
    const appendBad = [
      JSON.stringify({ type: 'message', timestamp: '2026-12-13T10:01:00.000Z', message: { role: 'assistant', durationMs: 2000, usage: { input: 100, cacheRead: 400, output: 50, reasoning: 0 } } }),
      'null',
      '42',
      '"hello"',
      '[1,2,3]'
    ].join('\n') + '\n'
    fs.appendFileSync(piFile, appendBad, 'utf8')
    const p2 = parsePiFile(piFile, now)!
    assert.equal(p2.totals.output, 200)
    assert.equal(p2.totals.input, 600)

    // Transactional IncrementalJsonlCache: throwing mid-parse must not leave mutated state in cache
    let shouldThrow = false
    const txCache = new IncrementalJsonlCache<{ count: number }, { count: number }>({
      createState: () => ({ count: 0 }),
      cloneState: (s) => ({ ...s }),
      feedLine: (s, line) => {
        if (line.trim() === 'BOOM' && shouldThrow) throw new Error('boom')
        s.count += 1
      },
      buildResult: (s) => ({ count: s.count })
    })
    const txFile = path.join(dir, 'tx.jsonl')
    fs.writeFileSync(txFile, 'line1\n', 'utf8')
    assert.deepEqual(txCache.parse(txFile, now), { count: 1 })
    shouldThrow = true
    fs.appendFileSync(txFile, 'line2\nBOOM\n', 'utf8')
    // Falls back to previous unmutated result (count 1) and evicts entry so next clean parse re-reads accurately
    assert.deepEqual(txCache.parse(txFile, now), { count: 1 })
    shouldThrow = false
    assert.deepEqual(txCache.parse(txFile, now), { count: 3 })
  })
})

test('P2 #7 regression: Codex ignores empty output_text, empty agent_message, and tool-call rows for firstVisibleTextTs', () => {
  withTempDir((dir) => {
    const file = path.join(dir, 'rollout-99999999-aaaa-bbbb-cccc-111111111111.jsonl')
    fs.writeFileSync(
      file,
      [
        JSON.stringify({ type: 'event_msg', timestamp: '2026-12-13T10:00:00.000Z', payload: { type: 'task_started' } }),
        JSON.stringify({ type: 'turn_context', timestamp: '2026-12-13T10:00:00.000Z', payload: { model: 'gpt-5-codex' } }),
        // Empty output_text at +1s -> MUST NOT set ttftMs
        JSON.stringify({ type: 'response_item', timestamp: '2026-12-13T10:00:01.000Z', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: '   ' }] } }),
        // Empty agent_message at +1.5s -> MUST NOT set ttftMs
        JSON.stringify({ type: 'event_msg', timestamp: '2026-12-13T10:00:01.500Z', payload: { type: 'agent_message', message: '  ' } }),
        // Assistant tool_use row with no visible text at +2s -> MUST NOT set ttftMs
        JSON.stringify({ type: 'response_item', timestamp: '2026-12-13T10:00:02.000Z', payload: { type: 'message', role: 'assistant', content: [{ type: 'tool_use', name: 'shell' }] } }),
        // First real non-empty visible text at +4s -> sets ttftMs = 4000
        JSON.stringify({ type: 'response_item', timestamp: '2026-12-13T10:00:04.000Z', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Real reply!' }] } }),
        JSON.stringify({
          type: 'event_msg',
          timestamp: '2026-12-13T10:00:06.000Z',
          payload: {
            type: 'token_count',
            info: {
              last_token_usage: { input_tokens: 4000, cached_input_tokens: 3000, output_tokens: 400 },
              total_token_usage: { total_tokens: 4400 }
            }
          }
        })
      ].join('\n') + '\n',
      'utf8'
    )
    const s = parseCodexFile(file, Date.now())!
    assert.equal(s.latestTurn?.ttftMs, 4000)
  })
})

test('P2 #8 regression: Hermes DB surfaces session-level reasoning tokens without fabricating per-turn reasoning attribution', () => {
  withTempDir((dir) => {
    const { DatabaseSync } = req('node:sqlite') as { DatabaseSync: new (p: string) => any }
    const dbPath = path.join(dir, 'state.db')
    const db = new DatabaseSync(dbPath)
    const nowSec = Math.floor(Date.now() / 1000)
    db.exec(`
      CREATE TABLE sessions (
        id TEXT PRIMARY KEY,
        title TEXT,
        model TEXT,
        started_at REAL,
        ended_at REAL,
        message_count INTEGER DEFAULT 0,
        input_tokens INTEGER DEFAULT 0,
        output_tokens INTEGER DEFAULT 0,
        cache_read_tokens INTEGER DEFAULT 0,
        reasoning_tokens INTEGER DEFAULT 0
      );
      CREATE TABLE messages (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        session_id TEXT NOT NULL,
        role TEXT NOT NULL,
        content TEXT,
        timestamp REAL,
        usage TEXT
      );
    `)
    // Session totals have output=300, reasoning=100; messages sum to output=300, reasoning=0
    db.prepare(
      `INSERT INTO sessions (id, title, model, started_at, ended_at, message_count, input_tokens, output_tokens, cache_read_tokens, reasoning_tokens)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run('h-rem-reas', 'Session level reasoning', 'gpt-5', nowSec - 30, nowSec - 5, 4, 1000, 300, 2000, 100)
    db.prepare(`INSERT INTO messages (session_id, role, content, timestamp, usage) VALUES (?, 'user', 'Q1', ?, NULL)`).run('h-rem-reas', nowSec - 25)
    db.prepare(`INSERT INTO messages (session_id, role, content, timestamp, usage) VALUES (?, 'assistant', 'A1', ?, ?)`).run(
      'h-rem-reas',
      nowSec - 20,
      JSON.stringify({ input_tokens: 500, cache_read_tokens: 1000, output_tokens: 150 })
    )
    db.prepare(`INSERT INTO messages (session_id, role, content, timestamp, usage) VALUES (?, 'user', 'Q2', ?, NULL)`).run('h-rem-reas', nowSec - 15)
    db.prepare(`INSERT INTO messages (session_id, role, content, timestamp, usage) VALUES (?, 'assistant', 'A2', ?, ?)`).run(
      'h-rem-reas',
      nowSec - 10,
      JSON.stringify({ input_tokens: 500, cache_read_tokens: 1000, output_tokens: 150 })
    )
    db.close()

    const list = scanHermesDb(dbPath, 10)
    assert.equal(list.length, 1)
    const s = list[0]
    assert.equal(s.totals.output, 300)
    assert.equal(s.totals.reasoning, 100)
    assert.equal(calcReasoningPct(s.totals.output, s.totals.reasoning), 33)
    // Per-turn reasoning must remain 0 (not fabricated onto turn #2!)
    for (const t of s.turns) {
      assert.equal(t.reasoning, 0)
    }
  })
})

test('P2 #9 & Nit #11 regression: worker reverts on settings.set error, panel guards rapid out-of-order clicks, and sAvg title clears on empty session', async () => {
  const settingsStore: Record<string, unknown> = {
    language: 'en',
    statusBarPreset: 'full',
    enableAntigravity: false,
    enableClaude: false,
    enableCodex: false,
    enableOpenCode: false,
    enableGemini: false,
    enablePi: false,
    enableHermes: false,
    enableDsh: false,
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
  }
  let failSettingsWrite = false
  const rpcHandlers = new Map<string, (input: unknown) => Promise<unknown>>()
  const statusUpdates: Array<{ text?: string }> = []

  const mockOrca: any = {
    api: { major: 1, minor: 10 },
    settings: {
      get: async () => ({ ...settingsStore }),
      set: async (k: string, v: unknown) => {
        if (failSettingsWrite) throw new Error('disk_readonly')
        settingsStore[k] = v
      },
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
      has: (m: string) => m === 'statusBar.update',
      call: async (m: string, params: any) => {
        if (m === 'statusBar.update') statusUpdates.push({ text: params.text })
        return { ok: true }
      }
    },
    log: () => undefined
  }

  activate(mockOrca)
  try {
    const getState = rpcHandlers.get('getState')!
    const setPreset = rpcHandlers.get('setStatusBarPreset')!
    await getState(undefined)

    // Settings write failure MUST reject AND revert in-memory config + status bar to 'full'
    failSettingsWrite = true
    await assert.rejects(() => setPreset({ preset: 'minimal' }), /disk_readonly/)
    const afterFail = (await getState(undefined)) as MetricsStatePayload
    assert.equal(afterFail.config.statusBarPreset, 'full')
    assert.equal(statusUpdates[statusUpdates.length - 1]?.text, '0 tokens • 0% cache │ 0 turns │ TTFT -- │ -- tok/s')
  } finally {
    deactivate()
  }

  // Panel rapid out-of-order preset clicks + write error revert + sAvg.title clearing (Nit #11)
  const repoDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
  const i18nCode = fs.readFileSync(path.join(repoDir, 'panel', 'i18n.js'), 'utf8')
  const appCode = fs.readFileSync(path.join(repoDir, 'panel', 'app.js'), 'utf8')

  const makeNode = (id = '') => {
    const classes = new Set<string>()
    const attrs = new Map<string, string>()
    const listeners = new Map<string, Array<(ev: any) => void>>()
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
      addEventListener: (ev: string, fn: (e: any) => void) => {
        const list = listeners.get(ev) || []
        list.push(fn)
        listeners.set(ev, list)
      },
      dispatch: (ev: string, payload: any = {}) =>
        Promise.all([...(listeners.get(ev) || [])].map((fn) => fn(payload))),
      querySelectorAll: () => node.children,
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
  const presetCtrl = getEl('presetCtrl')
  for (const p of ['minimal', 'standard', 'full']) {
    const b = makeNode(`preset-${p}`)
    b.dataset.preset = p
    b.closest = () => b
    presetCtrl.appendChild(b)
  }

  const pendingResolvers: Array<{ preset: string; resolve: (v: any) => void; reject: (e: Error) => void }> = []
  const makePanelState = (preset: StatusBarPreset, active: SessionMetrics | null = makeSession()) => ({
    updatedAt: Date.now(),
    focusedWorkspace: null,
    config: {
      clickOpenMode: 'sidebar',
      defaultPanelTab: 'live',
      popoverAutoClose: true,
      tokenScope: 'session',
      statusBarPreset: preset,
      panelTheme: 'dark',
      language: 'en',
      showAgentPrefix: false,
      enableCacheExpiryWarning: true
    },
    resolvedLanguage: 'en',
    selectedKey: active?.key ?? null,
    pinnedKey: null,
    followMode: 'workspace-recent',
    active,
    cacheHealth: null,
    sessions: active ? [active] : [],
    statusBarText: formatStatusBarText(active, 'session', false, 'en', null, preset),
    statusBarTone: 'accent'
  })

  const docEl = makeNode('html')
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
    localStorage: { getItem: () => null, setItem: () => undefined },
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
    orca: {
      locale: 'en-US',
      on: () => ({ dispose() {} }),
      plugin: {
        on: () => ({ dispose() {} }),
        request: (name: string, input: any) => {
          if (name === 'setStatusBarPreset') {
            return new Promise((resolve, reject) => {
              pendingResolvers.push({ preset: input.preset, resolve, reject })
            })
          }
          return Promise.resolve(makePanelState('full'))
        }
      }
    },
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
    location: { search: '' },
    innerWidth: 320,
    innerHeight: 600
  }
  sandbox.window = sandbox
  sandbox.globalThis = sandbox

  vm.runInNewContext(i18nCode, sandbox, { filename: 'panel/i18n.js' })
  vm.runInNewContext(appCode, sandbox, { filename: 'panel/app.js' })
  await new Promise((r) => setTimeout(r, 20))

  // Nit #11: sAvg has tooltip when active, updates on language switch, and clears when session becomes null
  assert.ok(getEl('sAvg').title.includes('TTFT'))
  sandbox.TurnMetricsUI.applyPanelLanguage('zh', 'zh')
  assert.ok(getEl('sAvg').title.includes('首字延迟'))
  sandbox.TurnMetricsUI.applyPanelLanguage('en', 'en')
  sandbox.TurnMetricsUI.render(makePanelState('full', null), { immediate: true })
  assert.equal(getEl('sAvg').title, '')

  // Restore active state at 'full'
  sandbox.TurnMetricsUI.render(makePanelState('full'), { immediate: true })

  // P2 #9: Rapid out-of-order clicks: click 'minimal' (#0), then click 'standard' (#1)
  const p1 = presetCtrl.dispatch('click', { target: presetCtrl.children[0] })
  const p2 = presetCtrl.dispatch('click', { target: presetCtrl.children[1] })
  assert.equal(pendingResolvers.length, 2)

  // Resolve #1 ('standard') first, then stale #0 ('minimal') second -> UI MUST stay on 'standard'!
  pendingResolvers[1].resolve(makePanelState('standard'))
  await p2
  assert.equal(presetCtrl.children[1].classList.contains('on'), true)
  pendingResolvers[0].resolve(makePanelState('minimal'))
  await p1
  assert.equal(presetCtrl.children[1].classList.contains('on'), true)
  assert.equal(presetCtrl.children[0].classList.contains('on'), false)

  // Write error on click 'minimal' (#2) -> reverts highlight back to lastState ('standard')
  const p3 = presetCtrl.dispatch('click', { target: presetCtrl.children[0] })
  pendingResolvers[2].reject(new Error('disk_readonly'))
  await p3
  assert.equal(presetCtrl.children[1].classList.contains('on'), true)
  assert.equal(presetCtrl.children[0].classList.contains('on'), false)

  sandbox.TurnMetricsUI.disposePanel()
})

// ========== Round-2 Review Regression Tests (P1 #1-#2, P2 #3-#6) ==========

test('Round-2 P1 #1: incremental JSONL detects equal-length mid-file rewrite between unchanged >320B head and >320B tail via prefix SHA-256', () => {
  withTempDir((dir) => {
    clearCodexCache()
    const file = path.join(dir, 'rollout-12121212-1212-1212-1212-121212121212.jsonl')
    const fixedMtime = 1_700_000_000_000

    // >320 bytes unchanged head
    const headLine = JSON.stringify({
      type: 'session_meta',
      timestamp: '2026-12-13T10:00:00.000Z',
      payload: { id: '12121212-1212-1212-1212-121212121212', cwd: 'E:/head/' + 'h'.repeat(300) }
    })
    assert.ok(Buffer.byteLength(headLine, 'utf8') > 320)

    // Middle line that will be overwritten equal-length: 100 -> 900
    const mkMid = (outTok: number, totTok: number) =>
      JSON.stringify({
        type: 'event_msg',
        timestamp: '2026-12-13T10:00:02.000Z',
        payload: {
          type: 'token_count',
          info: {
            last_token_usage: { input_tokens: 1000, cached_input_tokens: 500, output_tokens: outTok },
            total_token_usage: { total_tokens: totTok }
          }
        }
      })

    // >320 bytes unchanged tail before committedOffset
    const tailLine = JSON.stringify({
      type: 'event_msg',
      timestamp: '2026-12-13T10:00:03.000Z',
      payload: { type: 'user_message', message: 'tail-anchor-' + 't'.repeat(320) }
    })
    assert.ok(Buffer.byteLength(tailLine, 'utf8') > 320)

    const initial = `${headLine}\n${mkMid(100, 1100)}\n${tailLine}\n`
    fs.writeFileSync(file, initial, 'utf8')
    const r0 = parseCodexFile(file, fixedMtime)!
    assert.equal(r0.totals.output, 100)
    assert.equal(getCodexCacheStats(file)?.lastReadMode, 'full')

    // Overwrite middle line equal-length (100 -> 900, 1100 -> 1900) while keeping head (>320B) & tail (>320B) identical, AND append 50
    const appendedLine = JSON.stringify({
      type: 'event_msg',
      timestamp: '2026-12-13T10:00:06.000Z',
      payload: {
        type: 'token_count',
        info: {
          last_token_usage: { input_tokens: 1000, cached_input_tokens: 500, output_tokens: 50 },
          total_token_usage: { total_tokens: 2950 }
        }
      }
    })
    const modified = `${headLine}\n${mkMid(900, 1900)}\n${tailLine}\n${appendedLine}\n`
    assert.equal(Buffer.byteLength(mkMid(100, 1100), 'utf8'), Buffer.byteLength(mkMid(900, 1900), 'utf8'))
    fs.writeFileSync(file, modified, 'utf8')

    const r1 = parseCodexFile(file, fixedMtime)!
    assert.equal(getCodexCacheStats(file)?.lastReadMode, 'full')
    assert.equal(r1.totals.output, 950)
  })
})

test('Round-2 P1 #2: Hermes mixed session residual (remOut + remReas) preserves totals without fabricating turn reasoning or zeroing latestContext', () => {
  withTempDir((dir) => {
    const { DatabaseSync } = req('node:sqlite') as { DatabaseSync: new (p: string) => any }
    const dbPath = path.join(dir, 'state.db')
    const db = new DatabaseSync(dbPath)
    const nowSec = Math.floor(Date.now() / 1000)
    db.exec(`
      CREATE TABLE sessions (
        id TEXT PRIMARY KEY,
        title TEXT,
        model TEXT,
        started_at REAL,
        ended_at REAL,
        message_count INTEGER DEFAULT 0,
        input_tokens INTEGER DEFAULT 0,
        output_tokens INTEGER DEFAULT 0,
        cache_read_tokens INTEGER DEFAULT 0,
        reasoning_tokens INTEGER DEFAULT 0
      );
      CREATE TABLE messages (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        session_id TEXT NOT NULL,
        role TEXT NOT NULL,
        content TEXT,
        timestamp REAL,
        usage TEXT
      );
    `)
    // Session totals: output=400, reasoning=100; 2 messages each output=150 without reasoning; last real call input=120k
    db.prepare(
      `INSERT INTO sessions (id, title, model, started_at, ended_at, message_count, input_tokens, output_tokens, cache_read_tokens, reasoning_tokens)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run('h-mixed-res', 'Mixed residual', 'claude-sonnet-4-5', nowSec - 600, nowSec - 500, 4, 150_000, 400, 10_000, 100)
    db.prepare(`INSERT INTO messages (session_id, role, content, timestamp, usage) VALUES (?, 'user', 'Turn 1', ?, NULL)`).run('h-mixed-res', nowSec - 590)
    db.prepare(`INSERT INTO messages (session_id, role, content, timestamp, usage) VALUES (?, 'assistant', 'Resp 1', ?, ?)`).run(
      'h-mixed-res',
      nowSec - 580,
      JSON.stringify({ input_tokens: 30_000, cache_read_tokens: 5_000, output_tokens: 150 })
    )
    db.prepare(`INSERT INTO messages (session_id, role, content, timestamp, usage) VALUES (?, 'user', 'Turn 2', ?, NULL)`).run('h-mixed-res', nowSec - 520)
    db.prepare(`INSERT INTO messages (session_id, role, content, timestamp, usage) VALUES (?, 'assistant', 'Resp 2', ?, ?)`).run(
      'h-mixed-res',
      nowSec - 500,
      JSON.stringify({ input_tokens: 120_000, cache_read_tokens: 5_000, output_tokens: 150 })
    )
    db.close()

    const list = scanHermesDb(dbPath, 10)
    assert.equal(list.length, 1)
    const s = list[0]
    assert.equal(s.totals.output, 400)
    assert.equal(s.totals.reasoning, 100)
    assert.equal(s.latestTurn?.reasoning, 0)
    assert.equal(s.latestContext?.input, 120_000)
    assert.equal(s.latestContext?.cached, 5_000)

    const health = computeCacheHealth(s, {
      nowMs: (nowSec + 100) * 1000,
      cacheTtlMinutes: 5,
      compactRecommendK: 120
    })
    assert.equal(health.status, 'cold')
    assert.equal(health.coldResendTokens, 125_150)
    assert.equal(health.suggestCompact, true)
  })
})

test('Round-2 P2 #3: short read in IncrementalJsonlCache does NOT commit truncated data to cache', () => {
  withTempDir((dir) => {
    const file = path.join(dir, 'short.jsonl')
    // 13 bytes total: "line1\nline2\n" = 12 bytes, make it 13 bytes: "line1\nline22\n"
    fs.writeFileSync(file, 'line1\nline22\n', 'utf8')
    let simulateShortRead = true
    let shortCalls = 0
    const cache = new IncrementalJsonlCache<{ lines: string[] }, { lines: string[] }>({
      createState: () => ({ lines: [] }),
      cloneState: (s) => ({ lines: [...s.lines] }),
      feedLine: (s, line) => {
        s.lines.push(line)
      },
      buildResult: (s) => ({ lines: [...s.lines] }),
      readSync: (fd, buf, offset, length, position) => {
        if (simulateShortRead) {
          shortCalls++
          if (shortCalls === 1) {
            return fs.readSync(fd, buf, offset, Math.min(6, length), position)
          }
          // Return 0 (EOF) immediately after first 6 bytes to simulate short read
          return 0
        }
        return fs.readSync(fd, buf, offset, length, position)
      }
    })

    const now = Date.now()
    const rShort = cache.parse(file, now)
    assert.deepEqual(rShort, { lines: ['line1'] })
    // Critical: incomplete short-read result MUST NOT be committed to cache!
    assert.equal(cache.getEntryStats(file), null)

    // Subsequent poll with unchanged file stat reads cleanly and caches full 2 lines
    simulateShortRead = false
    const rFull = cache.parse(file, now)
    assert.deepEqual(rFull, { lines: ['line1', 'line22'] })
    assert.equal(cache.getEntryStats(file)?.lastReadMode, 'full')
  })
})

test('Round-2 P2 #4: worker serializes concurrent settings writes in arrival order with monotonic stateSeq', async () => {
  const settingsStore: Record<string, unknown> = {
    language: 'en',
    statusBarPreset: 'full',
    tokenScope: 'session',
    enableAntigravity: false,
    enableClaude: false,
    enableCodex: false,
    enableOpenCode: false,
    enableGemini: false,
    enablePi: false,
    enableHermes: false,
    enableDsh: false,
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
  }
  const writeLog: Array<{ key: string; value: unknown }> = []
  const rpcHandlers = new Map<string, (input: unknown) => Promise<unknown>>()
  const postedSeqs: number[] = []
  let firstWriteGate: (() => void) | null = null

  const mockOrca: any = {
    api: { major: 1, minor: 10 },
    settings: {
      get: async () => ({ ...settingsStore }),
      set: async (k: string, v: unknown) => {
        if (k === 'statusBarPreset' && v === 'minimal') {
          await new Promise<void>((r) => {
            firstWriteGate = r
          })
        }
        writeLog.push({ key: k, value: v })
        settingsStore[k] = v
      },
      onDidChange: () => ({ dispose() {} })
    },
    panels: {
      handle: (name: string, fn: (input: unknown) => Promise<unknown>) => {
        rpcHandlers.set(name, fn)
        return { dispose() {} }
      },
      post: (_ev: string, payload: any) => {
        if (typeof payload?.stateSeq === 'number') postedSeqs.push(payload.stateSeq)
      }
    },
    commands: { register: () => ({ dispose() {} }) },
    events: { on: () => ({ dispose() {} }) },
    host: { has: () => false, call: async () => ({ ok: true }) },
    log: () => undefined
  }

  activate(mockOrca)
  try {
    const getState = rpcHandlers.get('getState')!
    const setPreset = rpcHandlers.get('setStatusBarPreset')!
    const setScope = rpcHandlers.get('setScope')!
    await getState(undefined)

    // Fire 3 concurrent cross-key/same-key mutations while the first write is blocked
    const p1 = setPreset({ preset: 'minimal' }) as Promise<MetricsStatePayload>
    const p2 = setPreset({ preset: 'standard' }) as Promise<MetricsStatePayload>
    const p3 = setScope({ scope: 'turn' }) as Promise<MetricsStatePayload>

    await new Promise((r) => setTimeout(r, 15))
    assert.ok(firstWriteGate, 'first write should be waiting')
    firstWriteGate!()

    const [s1, s2, s3] = await Promise.all([p1, p2, p3])
    // Writes MUST have persisted strictly in arrival order: minimal -> standard -> turn
    assert.deepEqual(writeLog, [
      { key: 'statusBarPreset', value: 'minimal' },
      { key: 'statusBarPreset', value: 'standard' },
      { key: 'tokenScope', value: 'turn' }
    ])
    assert.equal(settingsStore.statusBarPreset, 'standard')
    assert.equal(settingsStore.tokenScope, 'turn')
    // Final snapshot reflects BOTH latest preset and latest scope with strictly increasing stateSeq
    assert.equal(s3.config.statusBarPreset, 'standard')
    assert.equal(s3.config.tokenScope, 'turn')
    assert.ok((s1.stateSeq || 0) < (s2.stateSeq || 0))
    assert.ok((s2.stateSeq || 0) < (s3.stateSeq || 0))
    for (let i = 1; i < postedSeqs.length; i++) {
      assert.ok(postedSeqs[i] >= postedSeqs[i - 1])
    }
  } finally {
    deactivate()
  }
})

test('Round-2 P2 #5 & #6: panel catches save errors preserving edited form values with bilingual notice, ignores stale stateSeq, and labels warm cache as Est. prompt resend', async () => {
  const repoDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
  const i18nCode = fs.readFileSync(path.join(repoDir, 'panel', 'i18n.js'), 'utf8')
  const appCode = fs.readFileSync(path.join(repoDir, 'panel', 'app.js'), 'utf8')

  const makeNode = (id = '') => {
    const classes = new Set<string>()
    const attrs = new Map<string, string>()
    const listeners = new Map<string, Array<(ev: any) => void>>()
    const node: any = {
      id,
      textContent: '',
      innerHTML: '',
      title: '',
      value: '',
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
      addEventListener: (ev: string, fn: (e: any) => void) => {
        const list = listeners.get(ev) || []
        list.push(fn)
        listeners.set(ev, list)
      },
      dispatch: (ev: string, payload: any = {}) =>
        Promise.all([...(listeners.get(ev) || [])].map((fn) => fn(payload))),
      querySelectorAll: () => node.children,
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
  const presetCtrl = getEl('presetCtrl')
  for (const p of ['minimal', 'standard', 'full']) {
    const b = makeNode(`preset-${p}`)
    b.dataset.preset = p
    b.closest = () => b
    presetCtrl.appendChild(b)
  }

  const baseNow = Date.now()
  const freshSess = makeSession({
    updatedAt: baseNow - 60_000,
    latestTurn: {
      ...makeSession().latestTurn!,
      startedAt: baseNow - 64_000,
      endedAt: baseNow - 60_000
    }
  })

  const makeState = (seq: number, preset: StatusBarPreset = 'full', lang: 'en' | 'zh' = 'en') => ({
    updatedAt: baseNow,
    stateSeq: seq,
    focusedWorkspace: null,
    config: {
      clickOpenMode: 'sidebar',
      defaultPanelTab: 'live',
      popoverAutoClose: true,
      tokenScope: 'session',
      statusBarPreset: preset,
      panelTheme: 'dark',
      language: lang,
      showAgentPrefix: false,
      enableCacheExpiryWarning: true,
      cacheTtlMinutes: 0,
      compactRecommendK: 120
    },
    resolvedLanguage: lang,
    selectedKey: freshSess.key,
    pinnedKey: null,
    followMode: 'workspace-recent',
    active: freshSess,
    cacheHealth: computeCacheHealth(freshSess, { nowMs: baseNow, cacheTtlMinutes: 5, compactRecommendK: 120 }),
    sessions: [freshSess],
    statusBarText: formatStatusBarText(freshSess, 'session', false, lang, null, preset),
    statusBarTone: 'accent'
  })

  const docEl = makeNode('html')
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
    localStorage: { getItem: () => null, setItem: () => undefined },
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
    orca: {
      locale: 'en-US',
      on: () => ({ dispose() {} }),
      plugin: {
        on: () => ({ dispose() {} }),
        request: async (name: string) => {
          if (name === 'getState') return makeState(10, 'standard', 'en')
          if (
            name === 'setCacheExpiryConfig' ||
            name === 'setClickOpenMode' ||
            name === 'setCacheExpiryWarningEnabled'
          ) {
            throw new Error('settings_write_failed')
          }
          return makeState(10, 'standard', 'en')
        }
      }
    },
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
    location: { search: '' },
    innerWidth: 360,
    innerHeight: 600
  }
  sandbox.window = sandbox
  sandbox.globalThis = sandbox

  vm.runInNewContext(i18nCode, sandbox, { filename: 'panel/i18n.js' })
  vm.runInNewContext(appCode, sandbox, { filename: 'panel/app.js' })
  try {
    await new Promise((r) => setTimeout(r, 20))

    // P2 #4: stale stateSeq (5 < 10) must be ignored and NOT overwrite 'standard' with 'full'
    sandbox.TurnMetricsUI.render(makeState(5, 'full', 'en'), { immediate: true })
    assert.equal(presetCtrl.children[1].classList.contains('on'), true)
    assert.equal(presetCtrl.children[2].classList.contains('on'), false)

    // P2 #6: Cache Card warm label says "Est. prompt resend" in EN and "预计复用量" in ZH
    assert.match(getEl('chResendText').textContent, /Est\. prompt resend/)
    assert.doesNotMatch(getEl('chResendText').textContent, /Current context/)
    assert.doesNotMatch(getEl('chResendText').textContent, CJK_RE)

    // P2 #5: saveChConfigEditor failure keeps editor open, preserves user's edited input values, and shows bilingual error
    sandbox.TurnMetricsUI.setChConfigEditorOpen(true)
    getEl('chCompactInput').value = '180'
    getEl('chTtlInput').value = '15'
    await getEl('chSaveBtn').dispatch('click')
    await new Promise((r) => setTimeout(r, 15))
    assert.equal(getEl('chConfigEditor').style.display, 'flex')
    assert.equal(getEl('chCompactInput').value, '180')
    assert.equal(getEl('chTtlInput').value, '15')
    assert.equal(getEl('chEditorError').style.display, 'block')
    assert.match(getEl('chEditorError').textContent, /Failed to save setting/)
    assert.equal(getEl('settingsNotice').style.display, 'block')

    // Switching to ZH translates the visible error notice & cache resend label cleanly
    sandbox.TurnMetricsUI.applyPanelLanguage('zh', 'zh')
    assert.match(getEl('chEditorError').textContent, /保存设置失败/)
    sandbox.TurnMetricsUI.render(makeState(11, 'standard', 'zh'), { immediate: true })
    assert.match(getEl('chResendText').textContent, /预计复用量/)
    assert.doesNotMatch(getEl('chResendText').textContent, /当前上下文/)

    // popoverModeBtn and cacheAlertToggleBtn catch errors cleanly without unhandled rejections
    await getEl('popoverModeBtn').dispatch('click')
    await getEl('cacheAlertToggleBtn').dispatch('click')
    assert.equal(getEl('settingsNotice').style.display, 'block')
  } finally {
    sandbox.TurnMetricsUI.disposePanel()
  }
})

// ========== Owner Preview Enhancements + Final P2 / Nit Cleanup Tests ==========

test('Item #1 & #2: status bar reasoning ratio segment matches tokenScope and custom 6-section selection formats cleanly', () => {
  const s = makeSession({
    source: 'codex',
    totals: {
      input: 1000,
      cached: 9000,
      output: 500,
      reasoning: 250, // 50% in session scope
      totalTokens: 10500,
      cachePct: 90
    },
    latestContext: {
      input: 200,
      cached: 1800,
      output: 400,
      reasoning: 100, // 25% in context scope
      totalTokens: 2400,
      cachePct: 90
    },
    latestTurn: {
      index: 4,
      startedAt: 1_700_000_000_000,
      endedAt: 1_700_000_004_000,
      durationMs: 4000,
      ttftMs: 1200,
      tps: 126.8,
      input: 300,
      cached: 2700,
      cacheWrite: 0,
      output: 200,
      reasoning: 150, // 75% in turn scope
      totalTokens: 3200
    }
  })

  // Reasoning ratio matches active tokenScope
  assert.match(formatStatusBarText(s, 'session', false, 'zh', null, 'full'), /推理 50%/)
  assert.match(formatStatusBarText(s, 'session', false, 'en', null, 'full'), /Reas 50%/)
  assert.match(formatStatusBarText(s, 'turn', false, 'zh', null, 'full'), /推理 75%/)
  assert.match(formatStatusBarText(s, 'turn', false, 'en', null, 'full'), /Reas 75%/)
  assert.match(formatStatusBarText(s, 'context', false, 'zh', null, 'full'), /推理 25%/)
  assert.match(formatStatusBarText(s, 'context', false, 'en', null, 'full'), /Reas 25%/)

  // When reasoning === 0: full preset omits reasoning, custom preset with reasoning ON displays '推理 --' / 'Reas --'
  const sNoReas = makeSession({
    source: 'antigravity',
    totals: { input: 1000, cached: 9000, output: 500, reasoning: 0, totalTokens: 10500, cachePct: 90 },
    latestContext: { input: 200, cached: 1800, output: 400, reasoning: 0, totalTokens: 2400, cachePct: 90 },
    latestTurn: {
      index: 2,
      startedAt: 1_700_000_000_000,
      endedAt: 1_700_000_004_000,
      durationMs: 4000,
      ttftMs: 1200,
      tps: 126.8,
      input: 300,
      cached: 2700,
      cacheWrite: 0,
      output: 200,
      reasoning: 0,
      totalTokens: 3200
    }
  })
  const fullNoReasZh = formatStatusBarText(sNoReas, 'session', false, 'zh', null, 'full')
  const fullNoReasEn = formatStatusBarText(sNoReas, 'session', false, 'en', null, 'full')
  assert.doesNotMatch(fullNoReasZh, /推理/)
  assert.doesNotMatch(fullNoReasEn, /Reas/)

  const customReasOnlyZh = formatStatusBarText(sNoReas, 'session', false, 'zh', null, 'custom', ['reasoning'])
  const customReasOnlyEn = formatStatusBarText(sNoReas, 'session', false, 'en', null, 'custom', ['reasoning'])
  assert.equal(customReasOnlyZh, '推理 --')
  assert.equal(customReasOnlyEn, 'Reas --')

  // Free section combinations: tokens-only, cache-only, tokens+cache, reasoning+speed, zero dangling dots/pipes
  assert.equal(formatStatusBarText(s, 'session', false, 'en', null, 'custom', ['tokens']), '10.5k tokens')
  assert.equal(formatStatusBarText(s, 'session', false, 'en', null, 'custom', ['cache']), '90% cache')
  assert.equal(formatStatusBarText(s, 'session', false, 'zh', null, 'custom', ['cache']), '90% 缓存')
  assert.equal(
    formatStatusBarText(s, 'session', false, 'en', null, 'custom', ['tokens', 'cache']),
    '10.5k tokens • 90% cache'
  )
  assert.equal(
    formatStatusBarText(s, 'session', false, 'zh', null, 'custom', ['reasoning', 'speed']),
    '推理 50% │ 126.8 tok/s'
  )
  assert.equal(
    formatStatusBarText(s, 'session', false, 'en', null, 'custom', ['reasoning', 'speed']),
    'Reas 50% │ 126.8 tok/s'
  )

  // Undefined defaults to all 6 sections; empty / invalid sections safely fall back to tokens+speed (never blank)
  assert.deepEqual(normalizeStatusBarSections(undefined), [...ALL_STATUS_BAR_SECTIONS])
  assert.deepEqual(normalizeStatusBarSections(''), ['tokens', 'speed'])
  assert.deepEqual(normalizeStatusBarSections(['bogus' as any]), ['tokens', 'speed'])
  assert.equal(serializeStatusBarSections(['speed', 'tokens', 'speed']), 'tokens,speed')
  assert.deepEqual(resolveEffectiveStatusBarSections('standard', ['tokens']), [
    'tokens',
    'cache',
    'ttft',
    'speed'
  ])
  assert.deepEqual(resolveEffectiveStatusBarSections('custom', ['reasoning', 'speed']), [
    'reasoning',
    'speed'
  ])
  assert.equal(normalizeStatusBarPreset('custom'), 'custom')

  // Stress 64-char limit + zero CJK in EN with prefix + all 6 sections + cold alert
  const cold = computeCacheHealth(
    { ...s, updatedAt: Date.now() - 20 * 60_000, running: false },
    { nowMs: Date.now(), cacheTtlMinutes: 5, compactRecommendK: 5 }
  )
  const combos: StatusBarSection[][] = [
    [...ALL_STATUS_BAR_SECTIONS],
    ['tokens', 'reasoning', 'ttft', 'speed'],
    ['cache', 'reasoning', 'turns'],
    ['reasoning']
  ]
  for (const lang of ['en', 'zh'] as const) {
    for (const secs of combos) {
      const bar = formatStatusBarText(s, 'session', true, lang, cold, 'custom', secs)
      assert.ok(bar.length > 0 && bar.length <= STATUS_BAR_TEXT_MAX_LEN, `len=${bar.length}: ${bar}`)
      assert.ok(!bar.startsWith('│') && !bar.endsWith('│') && !bar.includes('• │'), `dangling sep: ${bar}`)
      if (lang === 'en') assert.doesNotMatch(bar, CJK_RE, `CJK in EN: ${bar}`)
    }
  }
})

test('Item #2 & #3: panel section pills toggle to custom, guard last active section, and show unreported reasoning hint in EN/ZH', async () => {
  const repoDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
  const i18nCode = fs.readFileSync(path.join(repoDir, 'panel', 'i18n.js'), 'utf8')
  const appCode = fs.readFileSync(path.join(repoDir, 'panel', 'app.js'), 'utf8')

  const makeNode = (id = '') => {
    const classes = new Set<string>()
    const attrs = new Map<string, string>()
    const listeners = new Map<string, Array<(ev: any) => void>>()
    const node: any = {
      id,
      textContent: '',
      innerHTML: '',
      title: '',
      value: '',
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
      addEventListener: (ev: string, fn: (e: any) => void) => {
        const list = listeners.get(ev) || []
        list.push(fn)
        listeners.set(ev, list)
      },
      dispatch: async (ev: string, payload: any = {}) => {
        for (const fn of [...(listeners.get(ev) || [])]) await fn(payload)
      },
      querySelectorAll: () => node.children,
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
      remove: () => {
        if (!node.parentNode) return
        const idx = node.parentNode.children.indexOf(node)
        if (idx >= 0) node.parentNode.children.splice(idx, 1)
        node.parentNode = null
      }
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

  const presetCtrl = getEl('presetCtrl')
  for (const p of ['minimal', 'standard', 'full', 'custom']) {
    const b = makeNode(`preset-${p}`)
    b.dataset.preset = p
    b.closest = () => b
    presetCtrl.appendChild(b)
  }

  const sectionCtrl = getEl('sectionCtrl')
  const sectionButtons = new Map<string, any>()
  for (const sec of ALL_STATUS_BAR_SECTIONS) {
    const b = makeNode(`sec-${sec}`)
    b.dataset.section = sec
    b.closest = () => b
    sectionCtrl.appendChild(b)
    sectionButtons.set(sec, b)
  }

  const rpcCalls: Array<{ name: string; input: any }> = []
  let nextSeq = 1
  const sessNoReas = makeSession({
    source: 'antigravity',
    totals: { input: 1000, cached: 3000, output: 400, reasoning: 0, totalTokens: 4400, cachePct: 75 },
    turns: [
      {
        index: 1,
        startedAt: Date.now() - 5000,
        endedAt: Date.now() - 2000,
        durationMs: 3000,
        ttftMs: 500,
        tps: 160,
        usage: { input: 1000, cached: 3000, output: 400, reasoning: 0, totalTokens: 4400, cachePct: 75 }
      }
    ]
  })
  const buildState = (preset: StatusBarPreset, sections: StatusBarSection[], lang: 'en' | 'zh', active: SessionMetrics | null) => ({
    updatedAt: Date.now(),
    stateSeq: nextSeq++,
    focusedWorkspace: null,
    config: {
      clickOpenMode: 'sidebar',
      defaultPanelTab: 'live',
      popoverAutoClose: true,
      tokenScope: 'session',
      statusBarPreset: preset,
      statusBarSections: sections,
      panelTheme: 'dark',
      language: lang,
      showAgentPrefix: false,
      enableCacheExpiryWarning: true
    },
    resolvedLanguage: lang,
    selectedKey: active?.key || null,
    pinnedKey: null,
    followMode: active ? 'workspace-recent' : 'empty-chat',
    active,
    cacheHealth: null,
    sessions: active ? [active] : [],
    statusBarText: formatStatusBarText(active, 'session', false, lang, null, preset, sections),
    statusBarTone: 'accent'
  })

  let serverFailPartial = false
  const docEl = makeNode('html')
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
    localStorage: { getItem: () => null, setItem: () => undefined },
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
    orca: {
      locale: 'en-US',
      on: () => ({ dispose() {} }),
      plugin: {
        on: () => ({ dispose() {} }),
        request: async (name: string, input: any) => {
          rpcCalls.push({ name, input })
          if (serverFailPartial) {
            throw new Error('PARTIAL_SETTINGS_WRITE: disk_full')
          }
          if (name === 'getState') return buildState('full', [...ALL_STATUS_BAR_SECTIONS], 'en', sessNoReas)
          if (name === 'setStatusBarSections') {
            return buildState('custom', input.sections, 'en', sessNoReas)
          }
          return buildState('full', [...ALL_STATUS_BAR_SECTIONS], 'en', sessNoReas)
        }
      }
    },
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
    location: { search: '' },
    innerWidth: 360,
    innerHeight: 600
  }
  sandbox.window = sandbox
  sandbox.globalThis = sandbox

  vm.runInNewContext(i18nCode, sandbox, { filename: 'panel/i18n.js' })
  vm.runInNewContext(appCode, sandbox, { filename: 'panel/app.js' })
  try {
    await new Promise((r) => setTimeout(r, 20))

    // Item #3 in EN: reasoning === 0 on active session shows muted "Reasoning tokens not logged"
    assert.equal(getEl('sReasoning').style.display, 'block')
    assert.equal(getEl('sReasoning').textContent, 'Reasoning tokens not logged')
    assert.equal(getEl('sReasoning').classList.contains('is-unreported'), true)
    assert.doesNotMatch(getEl('sReasoning').title, CJK_RE)

    // Clicking 'turns' pill toggles it off, switches preset to 'custom', and calls setStatusBarSections
    await sectionCtrl.dispatch('click', { target: sectionButtons.get('turns') })
    const call = rpcCalls.find((c) => c.name === 'setStatusBarSections')
    assert.ok(call)
    assert.equal(call.input.preset, 'custom')
    assert.deepEqual(Array.from(call.input.sections), ['tokens', 'cache', 'reasoning', 'ttft', 'speed'])
    assert.equal(presetCtrl.children[3].classList.contains('on'), true)
    assert.equal(sectionButtons.get('turns').classList.contains('on'), false)

    // Render with only 1 active section ('speed') -> locked, clicking it does NOT dispatch RPC
    sandbox.TurnMetricsUI.render(buildState('custom', ['speed'], 'en', sessNoReas), { immediate: true })
    assert.equal(sectionButtons.get('speed').getAttribute('aria-disabled'), 'true')
    const countBefore = rpcCalls.length
    await sectionCtrl.dispatch('click', { target: sectionButtons.get('speed') })
    assert.equal(rpcCalls.length, countBefore)

    // Item #7 partial write failure shows distinct notice (not "Previous values restored") in EN & ZH
    serverFailPartial = true
    await sectionCtrl.dispatch('click', { target: sectionButtons.get('tokens') })
    await new Promise((r) => setTimeout(r, 15))
    assert.equal(getEl('settingsNotice').style.display, 'block')
    assert.match(getEl('settingsNotice').textContent, /rollback failed/)
    assert.doesNotMatch(getEl('settingsNotice').textContent, /Previous values restored/)

    sandbox.TurnMetricsUI.applyPanelLanguage('zh', 'zh')
    assert.match(getEl('settingsNotice').textContent, /回滚失败/)
    assert.doesNotMatch(getEl('settingsNotice').textContent, /已恢复原设置/)
  } finally {
    sandbox.TurnMetricsUI.disposePanel()
  }
})

test('Item #4 (Nit): Chinese running cache freshness tooltip includes 预计复用', () => {
  const now = Date.now()
  const base = makeSession()
  const s = makeSession({
    running: true,
    updatedAt: now,
    latestTurn: { ...base.latestTurn!, startedAt: now - 2000, endedAt: now, live: true }
  })
  const health = computeCacheHealth(s, { nowMs: now, cacheTtlMinutes: 5, compactRecommendK: 120 })
  assert.equal(health.status, 'running')
  const tipZh = buildStatusBarTooltip(s, 'session', 'workspace-active', 'sidebar', 'repo', 'zh', health)
  assert.match(tipZh, /预计复用/)
})

test('Item #5 (P2): stale in-flight syncSettings() resolving after newer setStatusBarPreset + onDidChange is discarded', async () => {
  const settingsStore: Record<string, unknown> = {
    language: 'en',
    statusBarPreset: 'full',
    enableAntigravity: false,
    enableClaude: false,
    enableCodex: false,
    enableOpenCode: false,
    enableGemini: false,
    enablePi: false,
    enableHermes: false,
    enableDsh: false,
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
  }
  const rpcHandlers = new Map<string, (input: unknown) => Promise<unknown>>()
  const settingsListeners: Array<() => void> = []
  let getCallCount = 0
  let releaseSlowGet: ((val: Record<string, unknown>) => void) | null = null

  const mockOrca: any = {
    api: { major: 1, minor: 10 },
    settings: {
      get: () => {
        getCallCount++
        if (getCallCount === 2) {
          // 2nd call (triggered by first onDidChange) resolves late with stale 'full'
          return new Promise<Record<string, unknown>>((resolve) => {
            releaseSlowGet = resolve
          })
        }
        return Promise.resolve({ ...settingsStore })
      },
      set: async (k: string, v: unknown) => {
        settingsStore[k] = v
      },
      onDidChange: (fn: () => void) => {
        settingsListeners.push(fn)
        return { dispose() {} }
      }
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
    host: { has: () => false, call: async () => ({}) },
    log: () => undefined
  }

  activate(mockOrca)
  try {
    const getState = rpcHandlers.get('getState')!
    const setPreset = rpcHandlers.get('setStatusBarPreset')!
    await getState(undefined)

    // Start slow onDidChange read (call #2) while store still has 'full'
    for (const fn of settingsListeners) fn()
    assert.ok(releaseSlowGet, 'expected slow settings.get() to be in flight')

    // Meanwhile user switches preset to 'standard' and persists it
    const updated = (await setPreset({ preset: 'standard' })) as MetricsStatePayload
    assert.equal(updated.config.statusBarPreset, 'standard')

    // Now the stale earlier settings.get() resolves with old 'full'
    releaseSlowGet!({ ...settingsStore, statusBarPreset: 'full' })
    await new Promise((r) => setTimeout(r, 30))

    // Must remain 'standard', NOT overwritten by stale 'full'
    const after = (await getState(undefined)) as MetricsStatePayload
    assert.equal(after.config.statusBarPreset, 'standard')
  } finally {
    deactivate()
  }
})

test('Item #6 (P2): concurrent partial setCacheExpiryConfig patches evaluate against latest config and preserve both fields', async () => {
  const settingsStore: Record<string, unknown> = {
    language: 'en',
    cacheTtlMinutes: 15,
    compactRecommendK: 120,
    enableAntigravity: false,
    enableClaude: false,
    enableCodex: false,
    enableOpenCode: false,
    enableGemini: false,
    enablePi: false,
    enableHermes: false,
    enableDsh: false,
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
  }
  const rpcHandlers = new Map<string, (input: unknown) => Promise<unknown>>()
  const writeLog: Array<[string, unknown]> = []

  const mockOrca: any = {
    api: { major: 1, minor: 10 },
    settings: {
      get: async () => ({ ...settingsStore }),
      set: async (k: string, v: unknown) => {
        await new Promise((r) => setTimeout(r, 15))
        writeLog.push([k, v])
        settingsStore[k] = v
      },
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
    host: { has: () => false, call: async () => ({}) },
    log: () => undefined
  }

  activate(mockOrca)
  try {
    const getState = rpcHandlers.get('getState')!
    const setCache = rpcHandlers.get('setCacheExpiryConfig')!
    const initial = (await getState(undefined)) as MetricsStatePayload
    assert.equal(initial.config.cacheTtlMinutes, 15)
    assert.equal(initial.config.compactRecommendK, 120)

    // Fire two concurrent partial patches: TTL=20 and compactRecommendK=130
    const p1 = setCache({ cacheTtlMinutes: 20 }) as Promise<MetricsStatePayload>
    const p2 = setCache({ compactRecommendK: 130 }) as Promise<MetricsStatePayload>
    const [r1, r2] = await Promise.all([p1, p2])

    assert.equal(r1.config.cacheTtlMinutes, 20)
    assert.equal(r1.config.compactRecommendK, 120)
    assert.equal(r2.config.cacheTtlMinutes, 20)
    assert.equal(r2.config.compactRecommendK, 130)
    assert.equal(settingsStore.cacheTtlMinutes, 20)
    assert.equal(settingsStore.compactRecommendK, 130)
    // Only the requested keys were written (2 writes total, not 4!)
    assert.deepEqual(writeLog, [
      ['cacheTtlMinutes', 20],
      ['compactRecommendK', 130]
    ])
  } finally {
    deactivate()
  }
})

test('Item #7 (P2): multi-key write 2nd-key failure rolls back cleanly when rollback succeeds, and surfaces PARTIAL_SETTINGS_WRITE when rollback fails', async () => {
  // Case A: 2nd key fails, rollback of 1st key succeeds
  {
    const settingsStore: Record<string, unknown> = {
      language: 'en',
      cacheTtlMinutes: 15,
      compactRecommendK: 120,
      enableAntigravity: false,
      enableClaude: false,
      enableCodex: false,
      enableOpenCode: false,
      enableGemini: false,
      enablePi: false,
      enableHermes: false,
    enableDsh: false,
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
    }
    const rpcHandlers = new Map<string, (input: unknown) => Promise<unknown>>()
    const mockOrca: any = {
      api: { major: 1, minor: 10 },
      settings: {
        get: async () => ({ ...settingsStore }),
        set: async (k: string, v: unknown) => {
          if (k === 'compactRecommendK') throw new Error('second_key_fail')
          settingsStore[k] = v
        },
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
      host: { has: () => false, call: async () => ({}) },
      log: () => undefined
    }

    activate(mockOrca)
    try {
      const getState = rpcHandlers.get('getState')!
      const setCache = rpcHandlers.get('setCacheExpiryConfig')!
      await getState(undefined)

      await assert.rejects(
        () => setCache({ cacheTtlMinutes: 30, compactRecommendK: 200 }),
        (err: any) => {
          assert.match(String(err.message), /second_key_fail/)
          assert.notEqual(err.code, 'PARTIAL_SETTINGS_WRITE')
          return true
        }
      )
      assert.equal(settingsStore.cacheTtlMinutes, 15, '1st key must be rolled back to 15')
      const stateAfter = (await getState(undefined)) as MetricsStatePayload
      assert.equal(stateAfter.config.cacheTtlMinutes, 15)
      assert.equal(stateAfter.config.compactRecommendK, 120)
    } finally {
      deactivate()
    }
  }

  // Case B: 2nd key fails AND rollback of 1st key ALSO fails
  {
    const settingsStore: Record<string, unknown> = {
      language: 'en',
      statusBarPreset: 'full',
      statusBarSections: 'tokens,cache,reasoning,turns,ttft,speed',
      enableAntigravity: false,
      enableClaude: false,
      enableCodex: false,
      enableOpenCode: false,
      enableGemini: false,
      enablePi: false,
      enableHermes: false,
    enableDsh: false,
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
    }
    const rpcHandlers = new Map<string, (input: unknown) => Promise<unknown>>()
    let presetSetCount = 0
    const mockOrca: any = {
      api: { major: 1, minor: 10 },
      settings: {
        get: async () => ({ ...settingsStore }),
        set: async (k: string, v: unknown) => {
          if (k === 'statusBarPreset') {
            presetSetCount++
            if (presetSetCount === 2) throw new Error('rollback_fail')
            settingsStore[k] = v
            return
          }
          if (k === 'statusBarSections') throw new Error('second_key_fail')
          settingsStore[k] = v
        },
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
      host: { has: () => false, call: async () => ({}) },
      log: () => undefined
    }

    activate(mockOrca)
    try {
      const getState = rpcHandlers.get('getState')!
      const setSections = rpcHandlers.get('setStatusBarSections')!
      await getState(undefined)

      await assert.rejects(
        () => setSections({ preset: 'custom', sections: ['tokens', 'speed'] }),
        (err: any) => {
          assert.equal(err.code, 'PARTIAL_SETTINGS_WRITE')
          assert.match(String(err.message), /PARTIAL_SETTINGS_WRITE/)
          return true
        }
      )
      // Worker config must reflect what ACTUALLY persisted: preset='custom', sections=original 6
      const stateAfter = (await getState(undefined)) as MetricsStatePayload
      assert.equal(stateAfter.config.statusBarPreset, 'custom')
      assert.deepEqual(stateAfter.config.statusBarSections, [...ALL_STATUS_BAR_SECTIONS])
    } finally {
      deactivate()
    }
  }
})

test('Item #8 (P2): deactivate() while writes are queued stops follow-up settings.set calls and post-deactivate broadcasts', async () => {
  const settingsStore: Record<string, unknown> = {
    language: 'en',
    statusBarPreset: 'full',
    enableAntigravity: false,
    enableClaude: false,
    enableCodex: false,
    enableOpenCode: false,
    enableGemini: false,
    enablePi: false,
    enableHermes: false,
    enableDsh: false,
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
  }
  const rpcHandlers = new Map<string, (input: unknown) => Promise<unknown>>()
  const writeLog: Array<[string, unknown]> = []
  let broadcastsAfterDeactivate = 0
  let statusUpdatesAfterDeactivate = 0
  let deactivated = false
  let releaseFirstWrite: (() => void) | null = null

  const mockOrca: any = {
    api: { major: 1, minor: 10 },
    settings: {
      get: async () => ({ ...settingsStore }),
      set: async (k: string, v: unknown) => {
        writeLog.push([k, v])
        if (writeLog.length === 1) {
          await new Promise<void>((resolve) => {
            releaseFirstWrite = resolve
          })
        }
        settingsStore[k] = v
      },
      onDidChange: () => ({ dispose() {} })
    },
    panels: {
      handle: (name: string, fn: (input: unknown) => Promise<unknown>) => {
        rpcHandlers.set(name, fn)
        return { dispose() {} }
      },
      post: () => {
        if (deactivated) broadcastsAfterDeactivate++
      }
    },
    commands: { register: () => ({ dispose() {} }) },
    events: { on: () => ({ dispose() {} }) },
    host: {
      has: (m: string) => m === 'statusBar.update',
      call: async (m: string) => {
        if (m === 'statusBar.update' && deactivated) statusUpdatesAfterDeactivate++
        return { ok: true }
      }
    },
    log: () => undefined
  }

  activate(mockOrca)
  try {
    const getState = rpcHandlers.get('getState')!
    const setPreset = rpcHandlers.get('setStatusBarPreset')!
    const setSections = rpcHandlers.get('setStatusBarSections')!
    await getState(undefined)

    // Queue write #1 (blocks on first key) and write #2 (queued behind #1)
    const p1 = setSections({ preset: 'custom', sections: ['tokens', 'speed'] })
    const p2 = setPreset({ preset: 'minimal' })

    // Wait until write #1 enters settings.set for key #1
    await new Promise((r) => setTimeout(r, 15))
    assert.equal(writeLog.length, 1)
    assert.ok(releaseFirstWrite)

    // Deactivate while write #1 is mid-flight and write #2 is queued
    deactivated = true
    deactivate()
    releaseFirstWrite!()

    await assert.rejects(() => p1, /Plugin deactivated/)
    await assert.rejects(() => p2, /Plugin deactivated/)
    await new Promise((r) => setTimeout(r, 20))

    // Neither key #2 of p1 nor p2 should have called settings.set, and zero post-deactivate broadcasts/status updates
    assert.equal(writeLog.length, 1)
    assert.equal(broadcastsAfterDeactivate, 0)
    assert.equal(statusUpdatesAfterDeactivate, 0)
  } finally {
    deactivate()
  }
})

// ========== Live-Caught P1 (antigravity mtime hijack) + Final 2 P2s + 2 Nits ==========

test('Live-caught P1: Antigravity (and other file adapters) ignore background file/DB mtime touch on finished sessions and do not hijack pickActiveSession', () => {
  withTempDir((dir) => {
    clearAntigravityCache()
    clearCodexCache()
    const { DatabaseSync } = req('node:sqlite') as { DatabaseSync: new (p: string) => any }

    const now = Date.now()
    const agyTurnStart = now - 2 * 3_600_000 - 5000 // 2h ago
    const agyTurnEnd = now - 2 * 3_600_000 // 2h ago (older!)
    const codexTurnStart = now - 110 * 60_000 - 5000 // 1h50m ago
    const codexTurnEnd = now - 110 * 60_000 // 1h50m ago (newer!)
    const wsPath = 'C:/Users/ASUS/orca/workspaces/测试111/ningyo'

    // Build Antigravity session structure: <root>/brain/<convId>/.system_generated/logs/transcript_full.jsonl
    // + <root>/conversations/<convId>.db
    const convId = 'agy-old-11111111-2222-3333-4444-555555555555'
    const logsDir = path.join(dir, 'brain', convId, '.system_generated', 'logs')
    const convDir = path.join(dir, 'conversations')
    fs.mkdirSync(logsDir, { recursive: true })
    fs.mkdirSync(convDir, { recursive: true })

    const transcriptPath = path.join(logsDir, 'transcript_full.jsonl')
    fs.writeFileSync(
      transcriptPath,
      [
        JSON.stringify({
          step_index: 0,
          type: 'USER_INPUT',
          created_at: new Date(agyTurnStart).toISOString(),
          text: `Command Working Directory: ${wsPath}\n<USER_REQUEST>\nShared title\n</USER_REQUEST>`
        }),
        JSON.stringify({
          step_index: 1,
          type: 'PLANNER_RESPONSE',
          model: 'gemini-4-neon-high',
          input_tokens: 5500,
          cache_read_tokens: 19500,
          output_tokens: 500,
          created_at: new Date(agyTurnEnd).toISOString()
        })
      ].join('\n') + '\n',
      'utf8'
    )

    const dbPath = path.join(convDir, `${convId}.db`)
    const db = new DatabaseSync(dbPath)
    db.exec(`
      CREATE TABLE trajectory_metadata_blob (id TEXT PRIMARY KEY, data BLOB);
      CREATE TABLE steps (idx INTEGER PRIMARY KEY, metadata BLOB);
    `)
    db.prepare('INSERT INTO trajectory_metadata_blob VALUES (?, ?)').run(
      'main',
      Buffer.from(`file:///${wsPath}`, 'utf8')
    )
    db.close()

    // Background touch: BOTH transcript and .db mtime bumped to `now` (2h after last turn ended!)
    fs.utimesSync(transcriptPath, now / 1000, now / 1000)
    fs.utimesSync(dbPath, now / 1000, now / 1000)

    const agy1 = parseAntigravityFile(transcriptPath, now)!
    assert.ok(agy1)
    assert.equal(agy1.updatedAt, agyTurnEnd, 'updatedAt must come from last turn/event timestamp, not background file/DB mtime')
    assert.equal(agy1.running, false, 'finished 2h-old session must NOT flip running=true on mtime touch')

    // Cache hit must also preserve updatedAt and running=false
    const agy2 = parseAntigravityFile(transcriptPath, now)!
    assert.equal(agy2.updatedAt, agyTurnEnd)
    assert.equal(agy2.running, false)

    // Cache card idle time matches updatedAt age (no "3m ago" vs "Idle 2h" contradiction!)
    const agyHealth = computeCacheHealth(agy1, { nowMs: now, cacheTtlMinutes: 10, compactRecommendK: 120 })
    assert.equal(agyHealth.status, 'cold')
    assert.equal(agyHealth.idleMs, now - agy1.updatedAt)

    // Build newer Codex session in the same workspace (endedAt = now - 1h50m)
    const codexFile = path.join(dir, 'rollout-cccccccc-1111-2222-3333-444444444444.jsonl')
    fs.writeFileSync(
      codexFile,
      [
        JSON.stringify({
          type: 'session_meta',
          timestamp: new Date(codexTurnStart - 1000).toISOString(),
          payload: { id: 'cccccccc-1111-2222-3333-444444444444', cwd: wsPath }
        }),
        JSON.stringify({
          type: 'event_msg',
          timestamp: new Date(codexTurnStart).toISOString(),
          payload: { type: 'task_started' }
        }),
        JSON.stringify({
          type: 'turn_context',
          timestamp: new Date(codexTurnStart).toISOString(),
          payload: { model: 'gpt-6.3-astra' }
        }),
        JSON.stringify({
          type: 'event_msg',
          timestamp: new Date(codexTurnStart + 1000).toISOString(),
          payload: { type: 'agent_message', message: 'Hello' }
        }),
        JSON.stringify({
          type: 'event_msg',
          timestamp: new Date(codexTurnEnd).toISOString(),
          payload: {
            type: 'token_count',
            info: {
              last_token_usage: {
                input_tokens: 148000,
                cached_input_tokens: 140000,
                output_tokens: 300,
                reasoning_output_tokens: 33
              },
              total_token_usage: { total_tokens: 148300 }
            }
          }
        })
      ].join('\n') + '\n',
      'utf8'
    )
    // Even if Codex file mtime is older (codexTurnEnd) while Antigravity file mtime is `now`:
    fs.utimesSync(codexFile, codexTurnEnd / 1000, codexTurnEnd / 1000)
    const cdx = parseCodexFile(codexFile, codexTurnEnd)!
    assert.ok(cdx)
    assert.equal(cdx.updatedAt, codexTurnEnd)
    assert.equal(cdx.running, false)

    // Codex must win pickActiveSession over older Antigravity even if Antigravity appears first in array!
    const picked = pickActiveSession([agy1, cdx], {
      pinnedKey: null,
      focusedPath: wsPath,
      hasFocusedWorkspace: true,
      workspaceSessionPrefixes: new Set()
    })
    assert.equal(picked.session?.key, cdx.key)
    assert.equal(picked.followMode, 'workspace-recent')
  })
})

test('P2 #1: rapid multi-section pill toggles (turns off -> cache off -> intermediate broadcast -> speed off) never re-enable cache', async () => {
  const repoDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
  const i18nCode = fs.readFileSync(path.join(repoDir, 'panel', 'i18n.js'), 'utf8')
  const appCode = fs.readFileSync(path.join(repoDir, 'panel', 'app.js'), 'utf8')

  const makeNode = (id = '') => {
    const classes = new Set<string>()
    const attrs = new Map<string, string>()
    const listeners = new Map<string, Array<(ev: any) => void>>()
    const node: any = {
      id,
      textContent: '',
      innerHTML: '',
      title: '',
      value: '',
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
      addEventListener: (ev: string, fn: (e: any) => void) => {
        const list = listeners.get(ev) || []
        list.push(fn)
        listeners.set(ev, list)
      },
      dispatch: async (ev: string, payload: any = {}) => {
        for (const fn of [...(listeners.get(ev) || [])]) await fn(payload)
      },
      querySelectorAll: () => node.children,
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
      remove: () => {
        if (!node.parentNode) return
        const idx = node.parentNode.children.indexOf(node)
        if (idx >= 0) node.parentNode.children.splice(idx, 1)
        node.parentNode = null
      }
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

  const presetCtrl = getEl('presetCtrl')
  for (const p of ['minimal', 'standard', 'full', 'custom']) {
    const b = makeNode(`preset-${p}`)
    b.dataset.preset = p
    b.closest = () => b
    presetCtrl.appendChild(b)
  }

  const sectionCtrl = getEl('sectionCtrl')
  const sectionButtons = new Map<string, any>()
  for (const sec of ALL_STATUS_BAR_SECTIONS) {
    const b = makeNode(`sec-${sec}`)
    b.dataset.section = sec
    b.closest = () => b
    sectionCtrl.appendChild(b)
    sectionButtons.set(sec, b)
  }

  const sess = makeSession()
  let stateSeq = 1
  const makeState = (preset: StatusBarPreset, sections: StatusBarSection[]) => ({
    updatedAt: Date.now(),
    stateSeq: stateSeq++,
    focusedWorkspace: null,
    config: {
      clickOpenMode: 'sidebar',
      defaultPanelTab: 'live',
      popoverAutoClose: true,
      tokenScope: 'session',
      statusBarPreset: preset,
      statusBarSections: [...sections],
      panelTheme: 'dark',
      language: 'en',
      showAgentPrefix: false,
      enableCacheExpiryWarning: true
    },
    resolvedLanguage: 'en',
    selectedKey: sess.key,
    pinnedKey: null,
    followMode: 'workspace-recent',
    active: sess,
    cacheHealth: null,
    sessions: [sess],
    statusBarText: formatStatusBarText(sess, 'session', false, 'en', null, preset, sections),
    statusBarTone: 'accent'
  })

  const submittedSections: StatusBarSection[][] = []
  const resolvers: Array<() => void> = []
  const eventHandlers = new Map<string, Array<(p: any) => void>>()
  const docEl = makeNode('html')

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
    localStorage: { getItem: () => null, setItem: () => undefined },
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
    orca: {
      locale: 'en-US',
      on: () => ({ dispose() {} }),
      plugin: {
        on: (ev: string, fn: (p: any) => void) => {
          const list = eventHandlers.get(ev) || []
          list.push(fn)
          eventHandlers.set(ev, list)
          return { dispose() {} }
        },
        request: (name: string, input: any) => {
          if (name === 'getState') return Promise.resolve(makeState('full', [...ALL_STATUS_BAR_SECTIONS]))
          if (name === 'setStatusBarSections') {
            const copy = Array.from(input.sections as StatusBarSection[])
            submittedSections.push(copy)
            return new Promise((resolve) => {
              resolvers.push(() => resolve(makeState('custom', copy)))
            })
          }
          return Promise.resolve(makeState('full', [...ALL_STATUS_BAR_SECTIONS]))
        }
      }
    },
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
    location: { search: '' },
    innerWidth: 360,
    innerHeight: 600
  }
  sandbox.window = sandbox
  sandbox.globalThis = sandbox

  vm.runInNewContext(i18nCode, sandbox, { filename: 'panel/i18n.js' })
  vm.runInNewContext(appCode, sandbox, { filename: 'panel/app.js' })
  try {
    await new Promise((r) => setTimeout(r, 20))

    // 1. Click 'turns' OFF (RPC #1 stays pending)
    const p1 = sectionCtrl.dispatch('click', { target: sectionButtons.get('turns') })
    // 2. Click 'cache' OFF (RPC #2 stays pending)
    const p2 = sectionCtrl.dispatch('click', { target: sectionButtons.get('cache') })

    // 3. Intermediate broadcast from RPC #1 arrives while RPC #2 is still in flight (cache still ON in broadcast!)
    const broadcastFromClick1 = makeState('custom', ['tokens', 'cache', 'reasoning', 'ttft', 'speed'])
    for (const fn of eventHandlers.get('metrics.updated') || []) fn(broadcastFromClick1)
    // Cache pill MUST stay OFF despite intermediate broadcast
    assert.equal(sectionButtons.get('cache').classList.contains('on'), false)

    // Resolve RPC #1 while RPC #2 is still pending
    resolvers[0]()
    await p1
    assert.equal(sectionButtons.get('cache').classList.contains('on'), false)

    // 4. Click 'speed' OFF -> must submit ['tokens', 'reasoning', 'ttft'] (cache STILL OFF!)
    const p3 = sectionCtrl.dispatch('click', { target: sectionButtons.get('speed') })

    assert.equal(submittedSections.length, 3)
    assert.deepEqual(submittedSections[0], ['tokens', 'cache', 'reasoning', 'ttft', 'speed'])
    assert.deepEqual(submittedSections[1], ['tokens', 'reasoning', 'ttft', 'speed'])
    assert.deepEqual(submittedSections[2], ['tokens', 'reasoning', 'ttft'])

    // Settle RPC #2 and RPC #3
    resolvers[1]()
    await p2
    resolvers[2]()
    await p3

    assert.equal(sectionButtons.get('tokens').classList.contains('on'), true)
    assert.equal(sectionButtons.get('cache').classList.contains('on'), false)
    assert.equal(sectionButtons.get('reasoning').classList.contains('on'), true)
    assert.equal(sectionButtons.get('turns').classList.contains('on'), false)
    assert.equal(sectionButtons.get('ttft').classList.contains('on'), true)
    assert.equal(sectionButtons.get('speed').classList.contains('on'), false)
  } finally {
    sandbox.TurnMetricsUI.disposePanel()
  }
})

test('P2 #2: status bar tooltip explicitly labels session cumulative totals when tokenScope is turn or context', () => {
  const s = makeSession({
    source: 'codex',
    totals: {
      input: 1000,
      cached: 9000,
      output: 500,
      reasoning: 250, // 50% session cumulative
      totalTokens: 10500,
      cachePct: 90
    },
    latestTurn: {
      index: 4,
      startedAt: 1_700_000_000_000,
      endedAt: 1_700_000_004_000,
      durationMs: 4000,
      ttftMs: 1200,
      tps: 126.8,
      input: 300,
      cached: 2700,
      cacheWrite: 0,
      output: 200,
      reasoning: 150, // 75% in turn scope
      totalTokens: 3200
    }
  })

  for (const scope of ['turn', 'context'] as const) {
    const enTip = buildStatusBarTooltip(s, scope, 'workspace-recent', 'sidebar', 'repo', 'en')
    const zhTip = buildStatusBarTooltip(s, scope, 'workspace-recent', 'sidebar', 'repo', 'zh')
    assert.match(enTip, /Session( total)?: In 1\.0k \/ Cache 9\.0k \/ Out 500 \(Reasoning 250, 50%\)/)
    assert.doesNotMatch(enTip, CJK_RE)
    assert.ok(enTip.length <= STATUS_BAR_TOOLTIP_MAX_LEN)
    assert.match(zhTip, /会话累计：入 1\.0k \/ 缓 9\.0k \/ 出 500（思考 250，50%）/)
    assert.ok(zhTip.length <= STATUS_BAR_TOOLTIP_MAX_LEN)
  }

  // Session scope keeps concise breakdown without redundant prefix
  const enSessTip = buildStatusBarTooltip(s, 'session', 'workspace-recent', 'sidebar', 'repo', 'en')
  assert.doesNotMatch(enSessTip, /Session total:/)
  assert.match(enSessTip, /In 1\.0k \/ Cache 9\.0k \/ Out 500 \(Reasoning 250, 50%\)/)
})

test('Nit #1 & #2: orca-plugin.json names all 4 presets consistently and panel unreported reasoning tooltip uses honest non-definitive wording', () => {
  const repoDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
  const manifest = JSON.parse(fs.readFileSync(path.join(repoDir, 'orca-plugin.json'), 'utf8'))
  assert.match(manifest.description, /Minimal\/Standard\/Full\/Custom/)
  assert.match(manifest.description, /极简\/日常\/完整\/自定义/)
  assert.doesNotMatch(manifest.description, /极简\/标准\/完整/)

  const i18nCode = fs.readFileSync(path.join(repoDir, 'panel', 'i18n.js'), 'utf8')
  const sandbox: any = { window: {} }
  sandbox.globalThis = sandbox
  vm.runInNewContext(i18nCode, sandbox, { filename: 'panel/i18n.js' })
  const { DICT } = sandbox.TurnMetricsI18n
  assert.match(DICT.zh.reasoningNotLoggedTitle, /未记录到独立的非零思考 Token/)
  assert.match(DICT.zh.reasoningNotLoggedTitle, /可能本次思考为 0/)
  assert.match(DICT.en.reasoningNotLoggedTitle, /No separate non-zero reasoning tokens logged/)
  assert.match(DICT.en.reasoningNotLoggedTitle, /may be 0 or not reported separately/)
  assert.doesNotMatch(DICT.en.reasoningNotLoggedTitle, CJK_RE)
})

// ========== Final Astra Round Fixes (1 P1 + 4 P2) ==========

function encodeVarint(n: number): number[] {
  const out: number[] = []
  let v = BigInt(Math.max(0, Math.floor(n)))
  do {
    let b = Number(v & 0x7fn)
    v >>= 7n
    if (v > 0n) b |= 0x80
    out.push(b)
  } while (v > 0n)
  return out
}

function encodeTimestampMsg(ms: number): Buffer {
  const sec = Math.floor(ms / 1000)
  const nanos = Math.round((ms - sec * 1000) * 1e6)
  const bytes: number[] = [
    (1 << 3) | 0,
    ...encodeVarint(sec),
    ...(nanos > 0 ? [(2 << 3) | 0, ...encodeVarint(nanos)] : [])
  ]
  return Buffer.from(bytes)
}

function encodeAgyStepMeta(fields: { startMs?: number; firstMs?: number; endMs?: number }): Buffer {
  const chunks: Buffer[] = []
  const addTs = (fieldNum: number, ms?: number) => {
    if (!ms) return
    const sub = encodeTimestampMsg(ms)
    chunks.push(Buffer.from([(fieldNum << 3) | 2, ...encodeVarint(sub.length)]), sub)
  }
  addTs(1, fields.startMs)
  addTs(6, fields.firstMs)
  addTs(7, fields.endMs)
  return Buffer.concat(chunks)
}

test('Final P1 #1: pickActiveSession uses trusted updatedAt (not just latestTurn) when a session starts a new turn before token_count', () => {
  const now = Date.now()
  const wsPath = 'E:/workspace/active-task'
  const sessionA = makeSession({
    key: 'codex:sess-a',
    source: 'codex',
    sessionId: 'sess-a',
    cwd: wsPath,
    updatedAt: now, // new task_started just arrived
    running: true,
    latestTurn: {
      index: 1,
      startedAt: now - 2 * 3_600_000 - 3000,
      endedAt: now - 2 * 3_600_000,
      durationMs: 3000,
      ttftMs: 500,
      tps: 100,
      input: 1000,
      cached: 0,
      cacheWrite: 0,
      output: 200,
      reasoning: 0,
      totalTokens: 1200
    }
  })
  const sessionB = makeSession({
    key: 'codex:sess-b',
    source: 'codex',
    sessionId: 'sess-b',
    cwd: wsPath,
    updatedAt: now - 5000,
    running: true,
    latestTurn: {
      index: 1,
      startedAt: now - 8000,
      endedAt: now - 5000,
      durationMs: 3000,
      ttftMs: 500,
      tps: 100,
      input: 1000,
      cached: 0,
      cacheWrite: 0,
      output: 200,
      reasoning: 0,
      totalTokens: 1200
    }
  })

  // While running: B listed first, A still wins because A.updatedAt (now) > B.updatedAt (now - 5s)
  const pickedRunning = pickActiveSession([sessionB, sessionA], {
    pinnedKey: null,
    focusedPath: wsPath,
    hasFocusedWorkspace: true,
    workspaceSessionPrefixes: new Set()
  })
  assert.equal(pickedRunning.session?.key, sessionA.key)
  assert.equal(pickedRunning.followMode, 'workspace-active')

  // After both leave the running window: A STILL wins because A.updatedAt > B.updatedAt
  const pickedIdle = pickActiveSession(
    [
      { ...sessionB, running: false },
      { ...sessionA, running: false }
    ],
    {
      pinnedKey: null,
      focusedPath: wsPath,
      hasFocusedWorkspace: true,
      workspaceSessionPrefixes: new Set()
    }
  )
  assert.equal(pickedIdle.session?.key, sessionA.key)
  assert.equal(pickedIdle.followMode, 'workspace-recent')
})

test('Final P2 #2 & #3: Antigravity supersedes earlier start-only DB steps and never uses pre-request gap as durMs/tok/s when end is missing', () => {
  withTempDir((dir) => {
    clearAntigravityCache()
    const { DatabaseSync } = req('node:sqlite') as { DatabaseSync: new (p: string) => any }
    const now = Date.now()

    // Case A (P2 #2): Step 1 has start = now - 60s (no end), Step 2 has start = now - 40s, end = now - 30s -> running must be false
    {
      const convId = 'agy-superseded-11111111'
      const logsDir = path.join(dir, 'brain', convId, '.system_generated', 'logs')
      const convDir = path.join(dir, 'conversations')
      fs.mkdirSync(logsDir, { recursive: true })
      fs.mkdirSync(convDir, { recursive: true })

      const transcriptPath = path.join(logsDir, 'transcript_full.jsonl')
      fs.writeFileSync(
        transcriptPath,
        [
          JSON.stringify({ step_index: 0, type: 'USER_INPUT', created_at: new Date(now - 65_000).toISOString() }),
          JSON.stringify({
            step_index: 2,
            type: 'PLANNER_RESPONSE',
            model: 'gemini-4-neon-high',
            input_tokens: 1000,
            cache_read_tokens: 0,
            output_tokens: 300,
            created_at: new Date(now - 30_000).toISOString()
          })
        ].join('\n') + '\n',
        'utf8'
      )

      const dbPath = path.join(convDir, `${convId}.db`)
      const db = new DatabaseSync(dbPath)
      db.exec(`
        CREATE TABLE trajectory_metadata_blob (id TEXT PRIMARY KEY, data BLOB);
        CREATE TABLE steps (idx INTEGER PRIMARY KEY, metadata BLOB);
      `)
      db.prepare('INSERT INTO steps VALUES (?, ?)').run(1, encodeAgyStepMeta({ startMs: now - 60_000 }))
      db.prepare('INSERT INTO steps VALUES (?, ?)').run(
        2,
        encodeAgyStepMeta({ startMs: now - 40_000, firstMs: now - 38_000, endMs: now - 30_000 })
      )
      db.close()

      const parsed = parseAntigravityFile(transcriptPath, now)!
      assert.ok(parsed)
      assert.equal(parsed.running, false, 'superseded start-only step 1 must not keep session running=true')
      assert.equal(parsed.updatedAt, now - 30_000)
    }

    // Case B (P2 #3): prev = 0s, DB start = 4s (no end), output = 120 -> durMs and tps must be null (NOT 30 tok/s!)
    {
      const convId = 'agy-noend-22222222'
      const logsDir = path.join(dir, 'brain', convId, '.system_generated', 'logs')
      const convDir = path.join(dir, 'conversations')
      fs.mkdirSync(logsDir, { recursive: true })
      fs.mkdirSync(convDir, { recursive: true })

      const t0 = now - 60_000
      const transcriptPath = path.join(logsDir, 'transcript_full.jsonl')
      fs.writeFileSync(
        transcriptPath,
        [
          JSON.stringify({ step_index: 0, type: 'USER_INPUT', created_at: new Date(t0).toISOString() }),
          JSON.stringify({
            step_index: 1,
            type: 'PLANNER_RESPONSE',
            model: 'gemini-4-neon-high',
            input_tokens: 1000,
            cache_read_tokens: 0,
            output_tokens: 120,
            created_at: new Date(t0 + 4000).toISOString()
          })
        ].join('\n') + '\n',
        'utf8'
      )

      const dbPath = path.join(convDir, `${convId}.db`)
      const db = new DatabaseSync(dbPath)
      db.exec(`
        CREATE TABLE trajectory_metadata_blob (id TEXT PRIMARY KEY, data BLOB);
        CREATE TABLE steps (idx INTEGER PRIMARY KEY, metadata BLOB);
      `)
      db.prepare('INSERT INTO steps VALUES (?, ?)').run(1, encodeAgyStepMeta({ startMs: t0 + 4000 }))
      db.close()

      const parsed = parseAntigravityFile(transcriptPath, t0 + 4000)!
      assert.ok(parsed)
      assert.equal(parsed.latestTurn?.durMs, null, 'explicit start without end must not use pre-request gap as durMs')
      assert.equal(parsed.latestTurn?.tps, null, 'explicit start without end must not fabricate 30 tok/s from pre-request gap')
    }
  })
})

test('Final P2 #4: Codex rate-limit-only token_count (info: null) and Claude metadata lines at now do not bump updatedAt or running', () => {
  withTempDir((dir) => {
    clearCodexCache()
    clearClaudeCache()
    const now = Date.now()
    const oldStart = now - 2 * 3_600_000 - 4000
    const oldEnd = now - 2 * 3_600_000

    // Codex: 2h-old finished turn + rate-limit-only token_count (info: null) & metadata appended at `now`
    const codexFile = path.join(dir, 'rollout-dddddddd-1111-2222-3333-444444444444.jsonl')
    fs.writeFileSync(
      codexFile,
      [
        JSON.stringify({
          type: 'session_meta',
          timestamp: new Date(oldStart - 1000).toISOString(),
          payload: { id: 'dddddddd-1111-2222-3333-444444444444', cwd: 'E:/repo' }
        }),
        JSON.stringify({
          type: 'event_msg',
          timestamp: new Date(oldStart).toISOString(),
          payload: { type: 'task_started' }
        }),
        JSON.stringify({
          type: 'event_msg',
          timestamp: new Date(oldEnd).toISOString(),
          payload: {
            type: 'token_count',
            info: {
              last_token_usage: { input_tokens: 1000, cached_input_tokens: 500, output_tokens: 200 },
              total_token_usage: { total_tokens: 1200 }
            }
          }
        }),
        // Non-conversation / rate-limit-only events at `now`
        JSON.stringify({
          type: 'event_msg',
          timestamp: new Date(now).toISOString(),
          payload: { type: 'token_count', info: null, rate_limits: { primary: { used_percent: 12 } } }
        }),
        JSON.stringify({
          type: 'session_meta',
          timestamp: new Date(now).toISOString(),
          payload: { id: 'dddddddd-1111-2222-3333-444444444444', cwd: 'E:/repo' }
        })
      ].join('\n') + '\n',
      'utf8'
    )
    const cdx = parseCodexFile(codexFile, now)!
    assert.ok(cdx)
    assert.equal(cdx.updatedAt, oldEnd)
    assert.equal(cdx.running, false)

    // Claude: 2h-old finished turn + metadata / file-history-snapshot / isMeta user line appended at `now`
    const claudeFile = path.join(dir, 'claude-meta-old.jsonl')
    fs.writeFileSync(
      claudeFile,
      [
        JSON.stringify({
          type: 'user',
          timestamp: new Date(oldStart).toISOString(),
          cwd: 'E:/repo',
          message: { content: 'Fix bug' }
        }),
        JSON.stringify({
          type: 'assistant',
          timestamp: new Date(oldEnd).toISOString(),
          message: {
            id: 'msg-1',
            model: 'claude-sonnet-4-5',
            usage: { input_tokens: 1000, cache_read_input_tokens: 2000, output_tokens: 300 }
          }
        }),
        // Non-conversation metadata appended at `now`
        JSON.stringify({
          type: 'file-history-snapshot',
          timestamp: new Date(now).toISOString(),
          snapshot: {}
        }),
        JSON.stringify({
          type: 'user',
          isMeta: true,
          timestamp: new Date(now).toISOString(),
          message: { content: 'system meta note' }
        })
      ].join('\n') + '\n',
      'utf8'
    )
    const cld = parseClaudeFile(claudeFile, now)!
    assert.ok(cld)
    assert.equal(cld.updatedAt, oldEnd)
    assert.equal(cld.running, false)
  })
})

test('Final P2 #5: panel preserves pending custom section edits across Custom -> Minimal -> Custom -> toggle speed before first RPC settles', async () => {
  const repoDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
  const i18nCode = fs.readFileSync(path.join(repoDir, 'panel', 'i18n.js'), 'utf8')
  const appCode = fs.readFileSync(path.join(repoDir, 'panel', 'app.js'), 'utf8')

  const makeNode = (id = '') => {
    const classes = new Set<string>()
    const attrs = new Map<string, string>()
    const listeners = new Map<string, Array<(ev: any) => void>>()
    const node: any = {
      id,
      textContent: '',
      innerHTML: '',
      title: '',
      value: '',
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
      addEventListener: (ev: string, fn: (e: any) => void) => {
        const list = listeners.get(ev) || []
        list.push(fn)
        listeners.set(ev, list)
      },
      dispatch: async (ev: string, payload: any = {}) => {
        for (const fn of [...(listeners.get(ev) || [])]) await fn(payload)
      },
      querySelectorAll: () => node.children,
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
      remove: () => {
        if (!node.parentNode) return
        const idx = node.parentNode.children.indexOf(node)
        if (idx >= 0) node.parentNode.children.splice(idx, 1)
        node.parentNode = null
      }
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

  const presetCtrl = getEl('presetCtrl')
  const presetButtons = new Map<string, any>()
  for (const p of ['minimal', 'standard', 'full', 'custom']) {
    const b = makeNode(`preset-${p}`)
    b.dataset.preset = p
    b.closest = () => b
    presetCtrl.appendChild(b)
    presetButtons.set(p, b)
  }

  const sectionCtrl = getEl('sectionCtrl')
  const sectionButtons = new Map<string, any>()
  for (const sec of ALL_STATUS_BAR_SECTIONS) {
    const b = makeNode(`sec-${sec}`)
    b.dataset.section = sec
    b.closest = () => b
    sectionCtrl.appendChild(b)
    sectionButtons.set(sec, b)
  }

  const sess = makeSession()
  let stateSeq = 1
  let serverPreset: StatusBarPreset = 'full'
  let serverSections: StatusBarSection[] = [...ALL_STATUS_BAR_SECTIONS]
  const makeState = (preset: StatusBarPreset, sections: StatusBarSection[]) => ({
    updatedAt: Date.now(),
    stateSeq: stateSeq++,
    focusedWorkspace: null,
    config: {
      clickOpenMode: 'sidebar',
      defaultPanelTab: 'live',
      popoverAutoClose: true,
      tokenScope: 'session',
      statusBarPreset: preset,
      statusBarSections: [...sections],
      panelTheme: 'dark',
      language: 'en',
      showAgentPrefix: false,
      enableCacheExpiryWarning: true
    },
    resolvedLanguage: 'en',
    selectedKey: sess.key,
    pinnedKey: null,
    followMode: 'workspace-recent',
    active: sess,
    cacheHealth: null,
    sessions: [sess],
    statusBarText: formatStatusBarText(sess, 'session', false, 'en', null, preset, sections),
    statusBarTone: 'accent'
  })

  const sectionSubmissions: StatusBarSection[][] = []
  const resolvers: Array<() => void> = []
  const docEl = makeNode('html')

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
    localStorage: { getItem: () => null, setItem: () => undefined },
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
    orca: {
      locale: 'en-US',
      on: () => ({ dispose() {} }),
      plugin: {
        on: () => ({ dispose() {} }),
        request: (name: string, input: any) => {
          if (name === 'getState') return Promise.resolve(makeState(serverPreset, serverSections))
          if (name === 'setStatusBarSections') {
            const copy = Array.from(input.sections as StatusBarSection[])
            sectionSubmissions.push(copy)
            return new Promise((resolve) => {
              resolvers.push(() => {
                serverPreset = 'custom'
                serverSections = copy
                resolve(makeState(serverPreset, serverSections))
              })
            })
          }
          if (name === 'setStatusBarPreset') {
            const p = input.preset as StatusBarPreset
            return new Promise((resolve) => {
              resolvers.push(() => {
                serverPreset = p
                resolve(makeState(serverPreset, serverSections))
              })
            })
          }
          return Promise.resolve(makeState(serverPreset, serverSections))
        }
      }
    },
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
    location: { search: '' },
    innerWidth: 360,
    innerHeight: 600
  }
  sandbox.window = sandbox
  sandbox.globalThis = sandbox

  vm.runInNewContext(i18nCode, sandbox, { filename: 'panel/i18n.js' })
  vm.runInNewContext(appCode, sandbox, { filename: 'panel/app.js' })
  try {
    await new Promise((r) => setTimeout(r, 20))

    // Before first RPC returns: toggle cache OFF -> Minimal -> Custom -> toggle speed OFF
    const p1 = sectionCtrl.dispatch('click', { target: sectionButtons.get('cache') })
    const p2 = presetCtrl.dispatch('click', { target: presetButtons.get('minimal') })
    const p3 = presetCtrl.dispatch('click', { target: presetButtons.get('custom') })
    assert.equal(sectionButtons.get('cache').classList.contains('on'), false, 'cache must remain OFF after Minimal -> Custom')
    const p4 = sectionCtrl.dispatch('click', { target: sectionButtons.get('speed') })

    assert.equal(sectionSubmissions.length, 2)
    assert.deepEqual(sectionSubmissions[0], ['tokens', 'reasoning', 'turns', 'ttft', 'speed'])
    assert.deepEqual(sectionSubmissions[1], ['tokens', 'reasoning', 'turns', 'ttft'])

    // Settle all 4 RPCs in order
    for (const r of resolvers) r()
    await Promise.all([p1, p2, p3, p4])

    assert.equal(sectionButtons.get('cache').classList.contains('on'), false)
    assert.equal(sectionButtons.get('speed').classList.contains('on'), false)
    assert.equal(sectionButtons.get('tokens').classList.contains('on'), true)
    assert.equal(presetButtons.get('custom').classList.contains('on'), true)
  } finally {
    sandbox.TurnMetricsUI.disposePanel()
  }
})
