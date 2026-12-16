import assert from 'node:assert/strict'
import fs from 'node:fs'
import { createRequire } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import vm from 'node:vm'
import { clearClaudeCache, getClaudeCacheStats, parseClaudeFile } from '../src/adapters/claude.ts'
import { buildSessionMetrics, type RawStep } from '../src/adapters/common.ts'
import { clearHermesFileCaches, parseHermesFile, scanHermesDb } from '../src/adapters/hermes.ts'
import { clearOpenCodeCache, scanOpenCodeSessions } from '../src/adapters/opencode.ts'
import { parsePiFile } from '../src/adapters/pi.ts'
import {
  HISTORY_PER_SOURCE_SESSION_CAP,
  HISTORY_SCAN_WINDOW_DAYS,
  buildUsageHistory,
  normalizeHistoryRange,
  toLocalDateKey
} from '../src/history.ts'
import { buildStatusBarTooltip } from '../src/i18n.ts'
import { computePricingCoverage, lookupModelPrice } from '../src/pricing.ts'
import {
  STATUS_BAR_TEXT_MAX_LEN,
  STATUS_BAR_TOOLTIP_MAX_LEN,
  formatStatusBarText,
  normalizeModelName,
  normalizeValueDisplayMode,
  type MetricsStatePayload,
  type SessionMetrics
} from '../src/protocol.ts'
import activate, { deactivate } from '../src/worker.ts'

const req = createRequire(import.meta.url)
const CJK_RE = /[\u4e00-\u9fff\u3000-\u303f\uff00-\uffef]/
const DAY_MS = 86_400_000

function withTempDir(fn: (dir: string) => void | Promise<void>): Promise<void> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'orca-turn-metrics-v19-'))
  return Promise.resolve()
    .then(() => fn(dir))
    .finally(() => {
      fs.rmSync(dir, { recursive: true, force: true })
    })
}

function createPanelHarness(opts: {
  isPopover?: boolean
  lang?: 'en' | 'zh'
  saveAs?: (params: any) => Promise<any>
  rpcHandler?: (name: string, input: any) => Promise<any>
} = {}) {
  const repoDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
  const i18nCode = fs.readFileSync(path.join(repoDir, 'panel', 'i18n.js'), 'utf8')
  const appCode = fs.readFileSync(path.join(repoDir, 'panel', 'app.js'), 'utf8')

  const makeNode = (id = '', tag = 'div') => {
    const attrs = new Map<string, string>()
    const listeners = new Map<string, Array<(ev: any) => unknown>>()
    const classes = new Set<string>()
    const node: any = {
      id,
      tagName: tag.toUpperCase(),
      textContent: '',
      innerHTML: '',
      title: '',
      href: '',
      download: '',
      disabled: false,
      checked: false,
      clicked: false,
      style: {},
      dataset: {},
      children: [],
      className: '',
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
      setAttribute: (k: string, v: string) => {
        attrs.set(k, String(v))
        if (k === 'lang') node.lang = String(v)
      },
      getAttribute: (k: string) => attrs.get(k) ?? null,
      removeAttribute: (k: string) => attrs.delete(k),
      addEventListener: (ev: string, fn: (e: any) => unknown) => {
        const list = listeners.get(ev) || []
        list.push(fn)
        listeners.set(ev, list)
      },
      dispatch: async (ev: string, payload: any = {}) => {
        for (const fn of listeners.get(ev) || []) {
          await fn(payload)
        }
      },
      click: () => {
        node.clicked = true
      },
      querySelectorAll: () => [],
      querySelector: () => makeNode(),
      appendChild: (c: any) => {
        node.children.push(c)
        return c
      },
      insertBefore: (c: any, ref: any) => {
        const idx = node.children.indexOf(c)
        if (idx >= 0) node.children.splice(idx, 1)
        const refIdx = ref ? node.children.indexOf(ref) : -1
        if (refIdx >= 0) node.children.splice(refIdx, 0, c)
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
  const docEl = makeNode('html', 'html')
  docEl.lang = opts.lang || 'en'
  const createdAnchors: any[] = []
  const blobDownloads: Array<{ text: string; type: string; filename: string }> = []
  const storage = new Map<string, string>()

  class MockBlob {
    parts: any[]
    type: string
    constructor(parts: any[], options: { type?: string } = {}) {
      this.parts = parts
      this.type = options.type || ''
    }
  }

  const urlMap = new Map<string, MockBlob>()
  let urlSeq = 0

  const sandbox: any = {
    URLSearchParams,
    Blob: MockBlob,
    URL: {
      createObjectURL: (blob: MockBlob) => {
        const u = `blob:mock-${++urlSeq}`
        urlMap.set(u, blob)
        return u
      },
      revokeObjectURL: (u: string) => {
        urlMap.delete(u)
      }
    },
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
    requestAnimationFrame: (fn: () => void) => fn(),
    cancelAnimationFrame: () => undefined,
    EventSource: class {
      addEventListener() {}
      close() {}
    },
    navigator: {
      language: opts.lang === 'zh' ? 'zh-CN' : 'en-US',
      languages: [opts.lang === 'zh' ? 'zh-CN' : 'en-US'],
      sendBeacon: () => true
    },
    localStorage: {
      getItem: (k: string) => storage.get(k) ?? null,
      setItem: (k: string, v: string) => storage.set(k, String(v))
    },
    getComputedStyle: () => ({ getPropertyValue: () => '', visibility: 'visible', color: 'rgb(0,0,0)' }),
    document: {
      documentElement: docEl,
      title: '',
      hidden: false,
      visibilityState: 'visible',
      body: makeNode('body', 'body'),
      getElementById: getEl,
      querySelectorAll: () => [],
      createElement: (tag: string) => {
        const node = makeNode('', tag)
        if (tag === 'a') {
          createdAnchors.push(node)
          const origClick = node.click
          node.click = () => {
            origClick()
            const blob = urlMap.get(node.href)
            if (blob) {
              blobDownloads.push({
                text: blob.parts.join(''),
                type: blob.type,
                filename: node.download
              })
            }
          }
        }
        return node
      }
    },
    fetch: async (_url: string, init: any) => {
      const body = JSON.parse(init.body)
      const output = opts.rpcHandler ? await opts.rpcHandler(body.name, body.input) : {}
      return { json: async () => ({ ok: true, output }) }
    },
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
    location: { search: opts.isPopover ? '?mode=popover&token=tok' : '' },
    innerWidth: opts.isPopover ? 860 : 320,
    innerHeight: 600,
    close: () => undefined
  }

  if (!opts.isPopover) {
    sandbox.orca = {
      locale: opts.lang === 'zh' ? 'zh-CN' : 'en-US',
      on: () => ({ dispose() {} }),
      files: opts.saveAs ? { saveAs: opts.saveAs } : undefined,
      plugin: {
        on: () => ({ dispose() {} }),
        request: (name: string, input: any) =>
          opts.rpcHandler ? opts.rpcHandler(name, input) : Promise.resolve({})
      }
    }
  }

  sandbox.window = sandbox
  sandbox.globalThis = sandbox

  vm.runInNewContext(i18nCode, sandbox, { filename: 'panel/i18n.js' })
  vm.runInNewContext(appCode, sandbox, { filename: 'panel/app.js' })

  return {
    sandbox,
    ui: sandbox.TurnMetricsUI,
    i18n: sandbox.TurnMetricsI18n,
    getEl,
    blobDownloads,
    createdAnchors
  }
}

/** Minimal RFC 4180 CSV parser for verification. */
function parseCsvRows(csvWithBom: string): string[][] {
  const text = csvWithBom.startsWith('\uFEFF') ? csvWithBom.slice(1) : csvWithBom
  const rows: string[][] = []
  let row: string[] = []
  let field = ''
  let inQuotes = false
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          field += '"'
          i++
        } else {
          inQuotes = false
        }
      } else {
        field += ch
      }
    } else if (ch === '"') {
      inQuotes = true
    } else if (ch === ',') {
      row.push(field)
      field = ''
    } else if (ch === '\r' && text[i + 1] === '\n') {
      row.push(field)
      rows.push(row)
      row = []
      field = ''
      i++
    } else if (ch === '\n') {
      row.push(field)
      rows.push(row)
      row = []
      field = ''
    } else {
      field += ch
    }
  }
  if (field.length > 0 || row.length > 0) {
    row.push(field)
    rows.push(row)
  }
  return rows
}

test('v1.9.0 Deliverable 1a: cross-day, cross-model session reconciles across 7d, 365d, Overview, Heatmap, Projects, Models & CSV', () => {
  const now = new Date(2026, 11, 15, 14, 0, 0).getTime()
  const day20Ago = now - 20 * DAY_MS
  const day2Ago = now - 2 * DAY_MS
  const date20Ago = toLocalDateKey(day20Ago)
  const date2Ago = toLocalDateKey(day2Ago)

  const session = buildSessionMetrics({
    source: 'claude',
    sessionId: 'cross-day-model-1',
    title: 'Long-running architecture thread',
    cwd: 'E:/repos/alpha-app',
    updatedAt: day2Ago,
    turnCount: 2,
    steps: [
      {
        turnIndex: 1,
        startedAt: day20Ago - 2000,
        endedAt: day20Ago,
        model: 'claude-opus-4-5',
        input: 1000,
        cached: 7000,
        cacheWrite: 0,
        output: 1000,
        reasoning: 200,
        ttftMs: 1200,
        durMs: 3000,
        genMs: 1800
      },
      {
        turnIndex: 2,
        startedAt: day2Ago - 1500,
        endedAt: day2Ago,
        model: 'claude-sonnet-4-5',
        input: 200,
        cached: 600,
        cacheWrite: 0,
        output: 200,
        reasoning: 50,
        ttftMs: 600,
        durMs: 2000,
        genMs: 1400
      }
    ]
  })!

  assert.ok(session)
  assert.equal(session.totals.totalTokens, 10_000)
  assert.equal(session.usageBuckets?.length, 2)

  // 7d: ONLY Turn 2 (1,000 tokens on claude-sonnet-4-5)
  const hist7d = buildUsageHistory([session], '7d', now)
  assert.equal(hist7d.range, '7d')
  assert.equal(hist7d.sessionCount, 1)
  assert.equal(hist7d.turnCount, 1)
  assert.equal(hist7d.totalTokens, 1_000)
  assert.equal(hist7d.models.length, 1)
  assert.equal(hist7d.models[0].model, 'claude-sonnet-4-5')
  assert.equal(hist7d.models[0].totalTokens, 1_000)
  assert.equal(hist7d.projects.length, 1)
  assert.equal(hist7d.projects[0].totalTokens, 1_000)
  assert.deepEqual(hist7d.projects[0].models, ['claude-sonnet-4-5'])
  const hm7dSum = hist7d.heatmapDays.reduce((s, d) => s + d.totalTokens, 0)
  assert.equal(hm7dSum, 1_000)
  assert.equal(hist7d.heatmapDays.find((d) => d.date === date2Ago)?.totalTokens, 1_000)
  assert.equal(hist7d.heatmapDays.find((d) => d.date === date20Ago)?.totalTokens, 0)

  // 365d (and backward-compat 'all'): splits 9,000 to claude-opus-4-5 (20d ago) & 1,000 to claude-sonnet-4-5 (2d ago)
  const hist365 = buildUsageHistory([session], 'all', now)
  assert.equal(hist365.range, '365d')
  assert.equal(hist365.sessionCount, 1)
  assert.equal(hist365.turnCount, 2)
  assert.equal(hist365.totalTokens, 10_000)
  assert.equal(hist365.models.length, 2)
  assert.equal(hist365.models[0].model, 'claude-opus-4-5')
  assert.equal(hist365.models[0].totalTokens, 9_000)
  assert.equal(hist365.models[1].model, 'claude-sonnet-4-5')
  assert.equal(hist365.models[1].totalTokens, 1_000)
  assert.equal(hist365.projects[0].totalTokens, 10_000)
  assert.equal(hist365.heatmapDays.find((d) => d.date === date20Ago)?.totalTokens, 9_000)
  assert.equal(hist365.heatmapDays.find((d) => d.date === date2Ago)?.totalTokens, 1_000)

  // Verify CSV reconciles 100% with 7d (1,000 to claude-sonnet-4-5, NOT 10,000)
  const h = createPanelHarness({ lang: 'en' })
  const dailyCsv7d = h.ui.buildHistoryCsv(hist7d, { scope: 'daily', valueDisplayMode: 'api-value', lang: 'en' })
  assert.ok(dailyCsv7d.startsWith('\uFEFF'))
  const dailyRows7d = parseCsvRows(dailyCsv7d)
  const dailyTokIdx = dailyRows7d[0].indexOf('total_tokens')
  const dailyEntries = dailyRows7d.slice(1).filter((r) => r[0] === 'daily')
  assert.equal(dailyEntries.length, 7)
  assert.equal(
    dailyEntries.reduce((s, r) => s + Number(r[dailyTokIdx]), 0),
    1_000
  )

  const modelsRows7d = parseCsvRows(h.ui.buildHistoryCsv(hist7d, { scope: 'models', valueDisplayMode: 'api-value', lang: 'en' }))
  const modelNameIdx = modelsRows7d[0].indexOf('model')
  const modelTokIdx = modelsRows7d[0].indexOf('total_tokens')
  const modelEntries = modelsRows7d.slice(1).filter((r) => r[0] === 'model')
  assert.equal(modelEntries.length, 1)
  assert.equal(modelEntries[0][modelNameIdx], 'claude-sonnet-4-5')
  assert.equal(Number(modelEntries[0][modelTokIdx]), 1_000)

  const overviewRows7d = parseCsvRows(h.ui.buildHistoryCsv(hist7d, { scope: 'overview', valueDisplayMode: 'api-value', lang: 'en' }))
  assert.equal(Number(overviewRows7d[1][overviewRows7d[0].indexOf('total_tokens')]), 1_000)
})

test('v1.9.0 Deliverable 1b: >30-turn multi-day session attributes pre-truncation turns to real dates/models (no last-day dumping)', () => {
  const now = new Date(2026, 11, 15, 14, 0, 0).getTime()
  const day14Ago = now - 14 * DAY_MS
  const day1Ago = now - 1 * DAY_MS
  const date14Ago = toLocalDateKey(day14Ago)
  const date1Ago = toLocalDateKey(day1Ago)

  const steps: RawStep[] = []
  // 28 earlier turns (>7d ago) totaling 9,000 tokens (27 * 300 + 1 * 900 = 9,000)
  for (let i = 1; i <= 28; i++) {
    const isLastEarly = i === 28
    const inp = isLastEarly ? 200 : 50
    const cached = isLastEarly ? 600 : 200
    const out = isLastEarly ? 100 : 50
    steps.push({
      turnIndex: i,
      startedAt: day14Ago + i * 1000,
      endedAt: day14Ago + i * 1000 + 500,
      model: 'gpt-5-codex',
      input: inp,
      cached,
      cacheWrite: 0,
      output: out,
      reasoning: 0
    })
  }
  // 3 recent turns (within 7d) totaling 3,000 tokens (3 * 1,000)
  for (let i = 29; i <= 31; i++) {
    steps.push({
      turnIndex: i,
      startedAt: day1Ago + i * 1000,
      endedAt: day1Ago + i * 1000 + 500,
      model: 'claude-sonnet-4-5',
      input: 200,
      cached: 700,
      cacheWrite: 0,
      output: 100,
      reasoning: 0
    })
  }

  const session = buildSessionMetrics({
    source: 'codex',
    sessionId: 'long-31-turn-sess',
    title: '31 turn session',
    cwd: 'E:/repos/big-proj',
    updatedAt: day1Ago + 32_000,
    turnCount: 31,
    steps
  })!

  assert.equal(session.turns.length, 30, 'live turns list stays capped at 30')
  assert.equal(session.totals.totalTokens, 12_000)

  // 7d MUST report ONLY 3,000 tokens (NOT 12,000!)
  const hist7d = buildUsageHistory([session], '7d', now)
  assert.equal(hist7d.totalTokens, 3_000)
  assert.equal(hist7d.turnCount, 3)
  assert.equal(hist7d.models.length, 1)
  assert.equal(hist7d.models[0].model, 'claude-sonnet-4-5')
  assert.equal(hist7d.models[0].totalTokens, 3_000)
  assert.equal(hist7d.projects[0].totalTokens, 3_000)
  assert.equal(hist7d.heatmapDays.reduce((s, d) => s + d.totalTokens, 0), 3_000)

  // 365d MUST place 9,000 on date14Ago (gpt-5-codex) and 3,000 on date1Ago (claude-sonnet-4-5)
  const hist365 = buildUsageHistory([session], '365d', now)
  assert.equal(hist365.totalTokens, 12_000)
  assert.equal(hist365.turnCount, 31)
  assert.equal(hist365.heatmapDays.find((d) => d.date === date14Ago)?.totalTokens, 9_000)
  assert.equal(hist365.heatmapDays.find((d) => d.date === date1Ago)?.totalTokens, 3_000)
  assert.equal(hist365.models.find((m) => m.model === 'gpt-5-codex')?.totalTokens, 9_000)
  assert.equal(hist365.models.find((m) => m.model === 'claude-sonnet-4-5')?.totalTokens, 3_000)

  // CSV matches 7d = 3,000 exactly
  const h = createPanelHarness({ lang: 'en' })
  const rows7d = parseCsvRows(h.ui.buildHistoryCsv(hist7d, { scope: 'daily', valueDisplayMode: 'tokens-only' }))
  const tokIdx = rows7d[0].indexOf('total_tokens')
  const typeIdx = rows7d[0].indexOf('row_type')
  const dailySum = rows7d
    .slice(1)
    .filter((r) => r[typeIdx] === 'daily')
    .reduce((s, r) => s + Number(r[tokIdx]), 0)
  assert.equal(dailySum, 3_000)
})

test('v1.9.0 Deliverable 1c: incremental JSONL append updates usageBuckets cleanly across days and models', async () => {
  await withTempDir((dir) => {
    clearClaudeCache()
    const file = path.join(dir, 'inc-cross-day.jsonl')
    const now = new Date(2026, 11, 15, 12, 0, 0).getTime()
    const day20Ago = now - 20 * DAY_MS
    const day1Ago = now - 1 * DAY_MS

    const line1 = [
      JSON.stringify({
        type: 'user',
        timestamp: new Date(day20Ago - 1000).toISOString(),
        sessionId: 'inc-cross-day',
        cwd: 'E:/repos/inc',
        message: { role: 'user', content: 'Initial design' }
      }),
      JSON.stringify({
        type: 'assistant',
        timestamp: new Date(day20Ago).toISOString(),
        sessionId: 'inc-cross-day',
        cwd: 'E:/repos/inc',
        message: {
          id: 'm1',
          model: 'claude-opus-4-5',
          usage: { input_tokens: 1000, cache_read_input_tokens: 7000, output_tokens: 1000 }
        }
      })
    ].join('\n') + '\n'
    fs.writeFileSync(file, line1, 'utf8')

    const s1 = parseClaudeFile(file, day20Ago)!
    assert.equal(s1.totals.totalTokens, 9_000)
    assert.equal(s1.usageBuckets?.length, 1)

    // Append second turn on a recent day with a different model
    const line2 = [
      JSON.stringify({
        type: 'user',
        timestamp: new Date(day1Ago - 1000).toISOString(),
        sessionId: 'inc-cross-day',
        cwd: 'E:/repos/inc',
        message: { role: 'user', content: 'Follow-up tweak' }
      }),
      JSON.stringify({
        type: 'assistant',
        timestamp: new Date(day1Ago).toISOString(),
        sessionId: 'inc-cross-day',
        cwd: 'E:/repos/inc',
        message: {
          id: 'm2',
          model: 'claude-sonnet-4-5',
          usage: { input_tokens: 200, cache_read_input_tokens: 600, output_tokens: 200 }
        }
      })
    ].join('\n') + '\n'
    fs.appendFileSync(file, line2, 'utf8')

    const s2 = parseClaudeFile(file, day1Ago)!
    assert.equal(getClaudeCacheStats(file)?.lastReadMode, 'incremental')
    assert.equal(s2.totals.totalTokens, 10_000)
    assert.equal(s2.usageBuckets?.length, 2)

    const hist7d = buildUsageHistory([s2], '7d', now)
    assert.equal(hist7d.totalTokens, 1_000)
    assert.equal(hist7d.models[0].model, 'claude-sonnet-4-5')
  })
})

test('v1.9.0 Deliverable 1d: unattributable residuals (extraSessionTotals, dateless turns, multi-day Hermes aggregate) never inflate narrow windows', async () => {
  await withTempDir((dir) => {
    clearHermesFileCaches()
    const { DatabaseSync } = req('node:sqlite') as { DatabaseSync: new (p: string) => any }
    const now = new Date(2026, 11, 15, 12, 0, 0).getTime()
    const nowSec = Math.floor(now / 1000)
    const dbPath = path.join(dir, 'state.db')
    const db = new DatabaseSync(dbPath)
    db.exec(`
      CREATE TABLE sessions (
        id TEXT PRIMARY KEY,
        title TEXT,
        model TEXT,
        cwd TEXT,
        started_at REAL,
        ended_at REAL,
        message_count INTEGER DEFAULT 0,
        input_tokens INTEGER DEFAULT 0,
        output_tokens INTEGER DEFAULT 0,
        cache_read_tokens INTEGER DEFAULT 0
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
    // 1. Session with per-message 1,000 tokens today + 5,000 unattributed extraSessionTotals
    db.prepare(
      `INSERT INTO sessions (id, title, model, cwd, started_at, ended_at, message_count, input_tokens, output_tokens, cache_read_tokens)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run('h-residual', 'Residual session', 'gpt-5', 'E:/repos/h', nowSec - 600, nowSec - 60, 2, 4000, 1000, 1000)
    db.prepare(
      `INSERT INTO messages (session_id, role, content, timestamp, usage) VALUES (?, ?, ?, ?, ?)`
    ).run('h-residual', 'user', 'Hello', nowSec - 120, null)
    db.prepare(
      `INSERT INTO messages (session_id, role, content, timestamp, usage) VALUES (?, ?, ?, ?, ?)`
    ).run('h-residual', 'assistant', 'Hi', nowSec - 60, JSON.stringify({ input_tokens: 500, cache_read_tokens: 300, output_tokens: 200 }))

    // 2. Multi-day session-only aggregate (started 20 days ago, ended today, NO per-message usage) -> MUST NOT dump 8,000 onto today!
    db.prepare(
      `INSERT INTO sessions (id, title, model, cwd, started_at, ended_at, message_count, input_tokens, output_tokens, cache_read_tokens)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run('h-multiday-agg', 'Multi-day aggregate', 'gpt-5', 'E:/repos/h', nowSec - 20 * 86400, nowSec - 30, 4, 5000, 1000, 2000)
    db.close()

    const hermesSessions = scanHermesDb(dbPath, 10, 365 * DAY_MS)
    const malformedDateless = buildSessionMetrics({
      source: 'codex',
      sessionId: 'malformed-no-ts',
      title: 'Dateless turn',
      model: 'gpt-5',
      updatedAt: now - 1000,
      turnCount: 1,
      steps: [
        {
          turnIndex: 1,
          startedAt: 0,
          endedAt: 0,
          model: 'gpt-5',
          input: 1500,
          cached: 0,
          cacheWrite: 0,
          output: 500,
          reasoning: 0
        }
      ]
    })!

    const hist7d = buildUsageHistory([...hermesSessions, malformedDateless], '7d', now)
    // Only the real dated 1,000-token message from h-residual belongs in 7d!
    assert.equal(hist7d.totalTokens, 1_000)
    // Unattributed: 5,000 (h-residual extra) + 8,000 (h-multiday-agg) + 2,000 (malformed-no-ts) = 15,000
    assert.equal(hist7d.unattributedTokens, 15_000)
    assert.equal(hist7d.unattributedSessions, 3)

    // UI renders honest unattributed disclosure notice in EN & ZH
    const h = createPanelHarness({ lang: 'en' })
    h.ui.renderHistory(hist7d, { immediate: true })
    assert.equal(h.getEl('historyUnattrNotice').style.display, 'block')
    assert.match(h.getEl('historyUnattrNotice').textContent, /15\.0k unattributed tokens.*3 sessions/)
    assert.doesNotMatch(h.getEl('historyUnattrNotice').textContent, CJK_RE)

    h.ui.applyPanelLanguage('zh', 'zh')
    h.ui.renderHistory(hist7d, { immediate: true })
    assert.match(h.getEl('historyUnattrNotice').textContent, /15\.0k Token 无法按日期归属/)
  })
})

test('v1.9.0 Deliverable 2a: pricing coverage handles 0%, partial (<100%), and 100% honestly without $0.00', () => {
  const now = new Date(2026, 11, 15, 12, 0, 0).getTime()

  // Coverage edge clamping: never falsely 100% or 0% when both priced & unpriced > 0
  assert.equal(computePricingCoverage(999_999, 1, 1).coveragePct, 99)
  assert.equal(computePricingCoverage(1, 999_999, 1).coveragePct, 1)
  assert.equal(computePricingCoverage(0, 5000, 1).coveragePct, 0)
  assert.equal(computePricingCoverage(5000, 0, 0).coveragePct, 100)

  const unpricedSess = buildSessionMetrics({
    source: 'pi',
    sessionId: 'unpriced-only',
    title: 'Local custom model',
    cwd: 'E:/repos/local-ai',
    updatedAt: now,
    turnCount: 1,
    steps: [
      {
        turnIndex: 1,
        startedAt: now - 1000,
        endedAt: now,
        model: 'my-local-llama-custom',
        input: 8000,
        cached: 0,
        cacheWrite: 0,
        output: 2000,
        reasoning: 0
      }
    ]
  })!

  const pricedSess = buildSessionMetrics({
    source: 'claude',
    sessionId: 'priced-only',
    title: 'Cloud model',
    cwd: 'E:/repos/local-ai',
    updatedAt: now,
    turnCount: 1,
    steps: [
      {
        turnIndex: 1,
        startedAt: now - 1000,
        endedAt: now,
        model: 'claude-sonnet-4-5',
        input: 30_000,
        cached: 0,
        cacheWrite: 0,
        output: 10_000,
        reasoning: 0
      }
    ]
  })!

  // Case 1: 0% priced -> estimatedCostUsd is null, UI shows '—' + 'No public rates' (never $0.00)
  const hist0 = buildUsageHistory([unpricedSess], '365d', now)
  assert.equal(hist0.estimatedCostUsd, null)
  assert.equal(hist0.pricingCoverage.coveragePct, 0)
  assert.equal(hist0.pricingCoverage.pricedTokens, 0)
  assert.equal(hist0.pricingCoverage.unpricedTokens, 10_000)
  assert.equal(hist0.pricingCoverage.unpricedModelCount, 1)
  assert.equal(hist0.models[0].estimatedCostUsd, null)
  assert.equal(hist0.models[0].hasPublicRate, false)

  const h = createPanelHarness({ lang: 'en' })
  h.ui.renderHistory(hist0, { immediate: true })
  assert.equal(h.getEl('hCost').textContent, '—')
  assert.equal(h.getEl('hCostSub').textContent, 'No official API rate')
  assert.equal(h.getEl('hCostSub').style.display, 'block')
  assert.doesNotMatch(h.getEl('hCost').textContent, /\$0/)

  // Case 2: 80% priced (40k priced + 10k unpriced = 50k)
  const histPartial = buildUsageHistory([pricedSess, unpricedSess], '365d', now)
  assert.ok(histPartial.estimatedCostUsd != null && histPartial.estimatedCostUsd > 0)
  assert.equal(histPartial.pricingCoverage.coveragePct, 80)
  assert.equal(histPartial.pricingCoverage.unpricedModelCount, 1)
  assert.equal(histPartial.projects[0].pricingCoverage.coveragePct, 80)

  h.ui.renderHistory(histPartial, { immediate: true })
  assert.match(h.getEl('hCost').textContent, /^\$\d/)
  assert.equal(h.getEl('hCostSub').textContent, '80% priced · 1 unpriced model')
  assert.match(h.getEl('kpiCostTile').title, /80% of usage/)
  assert.doesNotMatch(h.getEl('hCostSub').textContent, CJK_RE)

  // Models list displays "— No official API rate" for custom model & official API unit rate for priced model
  const modelCards = h.getEl('modelList').children
  const customCard = modelCards.find((c: any) => c._refs?.title?.textContent === 'my-local-llama-custom')
  const pricedCard = modelCards.find((c: any) => c._refs?.title?.textContent === 'claude-sonnet-4-5')
  assert.ok(customCard && pricedCard)
  const visibleCustomCardText = customCard._refs.statsWrap.innerHTML.replace(/<[^>]+>/g, '')
  assert.match(visibleCustomCardText, /— No official API rate/)
  assert.doesNotMatch(visibleCustomCardText, /\$0\.00/)
  assert.match(pricedCard._refs.statsWrap.innerHTML, /Official API rate \(per 1M tokens\): \$3 in · \$0\.3 cache read · \$3\.75 cache write · \$15 out/)
  assert.match(pricedCard._refs.statsWrap.innerHTML, /API \$3\/\$0\.3\/\$15 per 1M/)

  // ZH check
  h.ui.applyPanelLanguage('zh', 'zh')
  h.ui.renderHistory(histPartial, { immediate: true })
  assert.equal(h.getEl('hCostSub').textContent, '覆盖 80% 用量 · 1 个模型无官方单价')
  assert.match(customCard._refs.statsWrap.innerHTML, /— 无官方 API 单价/)
  assert.match(pricedCard._refs.statsWrap.innerHTML, /原始官方 API 单价（每百万 Token）：输入 \$3 · 缓存读 \$0\.3 · 缓存写 \$3\.75 · 输出 \$15/)

  // Case 3: 100% priced -> clean cost, no partial subtext
  const histFull = buildUsageHistory([pricedSess], '365d', now)
  assert.equal(histFull.pricingCoverage.coveragePct, 100)
  assert.equal(histFull.pricingCoverage.unpricedModelCount, 0)
  h.ui.renderHistory(histFull, { immediate: true })
  assert.equal(h.getEl('hCostSub').style.display, 'none')
})

test('v1.9.0 Deliverable 2b: Tokens Only vs Est. API Value persists via orca.storage, syncs via onDidChange, and hides cost in History, Live & Tooltip', async () => {
  const storageMap = new Map<string, unknown>()
  let storageChangeCb: ((change: { key: string; value?: unknown }) => void) | null = null
  const rpcHandlers = new Map<string, (input: unknown) => Promise<unknown>>()
  const postedEvents: Array<{ event: string; payload: any }> = []

  const mockOrca: any = {
    api: { major: 1, minor: 10 },
    settings: {
      get: async () => ({
        language: 'en',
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
      get: async (k: string) => (storageMap.has(k) ? storageMap.get(k) : null),
      set: async (k: string, v: unknown) => {
        storageMap.set(k, v)
      },
      onDidChange: (cb: (change: { key: string; value?: unknown }) => void) => {
        storageChangeCb = cb
        return { dispose() {} }
      }
    },
    panels: {
      handle: (name: string, fn: (input: unknown) => Promise<unknown>) => {
        rpcHandlers.set(name, fn)
        return { dispose() {} }
      },
      post: (event: string, payload: unknown) => {
        postedEvents.push({ event, payload })
      }
    },
    commands: { register: () => ({ dispose() {} }) },
    events: { on: () => ({ dispose() {} }) },
    host: {
      has: () => false,
      call: async () => ({ ok: true })
    },
    log: () => undefined
  }

  activate(mockOrca)
  try {
    const getState = rpcHandlers.get('getState')!
    const setValueDisplayMode = rpcHandlers.get('setValueDisplayMode')!
    assert.ok(setValueDisplayMode)

    const initial = (await getState(undefined)) as MetricsStatePayload
    assert.equal(initial.valueDisplayMode, 'api-value')

    const updated = (await setValueDisplayMode({ mode: 'tokens-only' })) as MetricsStatePayload
    assert.equal(storageMap.get('ui.valueDisplayMode'), 'tokens-only')
    assert.equal(updated.valueDisplayMode, 'tokens-only')
    assert.ok(postedEvents.some((e) => e.event === 'metrics.updated' && e.payload?.valueDisplayMode === 'tokens-only'))

    // Simulate external storage sync back to api-value
    storageMap.set('ui.valueDisplayMode', 'api-value')
    storageChangeCb?.({ key: 'ui.valueDisplayMode', value: 'api-value' })
    await new Promise((r) => setTimeout(r, 20))
    const synced = (await getState(undefined)) as MetricsStatePayload
    assert.equal(synced.valueDisplayMode, 'api-value')
  } finally {
    deactivate()
  }

  // UI hides cost KPI tile, project/model cost, and Live Cache Freshness #chCostText in Tokens Only mode
  const now = new Date(2026, 11, 15, 12, 0, 0).getTime()
  const sess = buildSessionMetrics({
    source: 'claude',
    sessionId: 'tok-only-ui',
    title: 'UI test',
    cwd: 'E:/repos/ui-test',
    updatedAt: now - 600_000,
    turnCount: 1,
    steps: [
      {
        turnIndex: 1,
        startedAt: now - 602_000,
        endedAt: now - 600_000,
        model: 'claude-sonnet-4-5',
        input: 50_000,
        cached: 100_000,
        cacheWrite: 0,
        output: 2_000,
        reasoning: 0
      }
    ]
  })!
  const hist = buildUsageHistory([sess], '365d', now)

  const h = createPanelHarness({ lang: 'en' })
  h.ui.renderHistory(hist, { immediate: true })
  const baseHealth = {
    enabled: true,
    status: 'cold',
    coldResendTokens: 150_000,
    lastActivityAt: now - 600_000,
    idleMs: 600_000,
    ttlMs: 300_000,
    remainingMs: 0,
    cacheTtlMinutes: 0,
    effectiveTtlMinutes: 5,
    isAutoTtl: true,
    compactRecommendK: 120,
    coldCostUsd: 0.45,
    warmCostUsd: 0.045,
    extraCostUsd: 0.405,
    suggestCompact: true,
    model: 'claude-sonnet-4-5'
  }
  h.ui.renderCacheHealth(baseHealth, now)
  assert.equal(h.getEl('kpiCostTile').style.display, 'flex')
  assert.equal(h.getEl('chCostText').style.display, 'inline')

  await h.ui.setValueDisplayMode('tokens-only')
  assert.equal(h.ui.getValueDisplayMode(), 'tokens-only')
  assert.equal(h.getEl('kpiCostTile').style.display, 'none')
  h.ui.renderCacheHealth(baseHealth, now)
  assert.equal(h.getEl('chCostText').style.display, 'none')
  assert.doesNotMatch(h.getEl('modelList').children[0]._refs.statsWrap.innerHTML, /\$/)
  assert.doesNotMatch(h.getEl('projectList').children[0]._refs.statsWrap.innerHTML, /\$/)

  // Tooltip also omits ~$0.45 when hideCostEstimates=true
  const tipWithCost = buildStatusBarTooltip(sess, 'session', 'workspace-recent', 'sidebar', 'ws', 'en', baseHealth as any, false)
  const tipTokensOnly = buildStatusBarTooltip(sess, 'session', 'workspace-recent', 'sidebar', 'ws', 'en', baseHealth as any, true)
  assert.match(tipWithCost, /~\$0\.45/)
  assert.doesNotMatch(tipTokensOnly, /\$/)
})

test('v1.9.0 Deliverable 3: CSV export escapes RFC 4180, neutralizes formula injection, honors Tokens Only, and supports saveAs + popover Blob fallback', async () => {
  const now = new Date(2026, 11, 15, 12, 0, 0).getTime()
  const dangerousSess = buildSessionMetrics({
    source: 'claude',
    sessionId: 'csv-sec-1',
    title: 'Dangerous names',
    cwd: 'E:/repos/=CMD("calc"),"quoted"',
    updatedAt: now,
    turnCount: 1,
    steps: [
      {
        turnIndex: 1,
        startedAt: now - 1000,
        endedAt: now,
        model: '+evil-model',
        input: 1000,
        cached: 2000,
        cacheWrite: 0,
        output: 500,
        reasoning: 100
      }
    ]
  })!

  const hist = buildUsageHistory([dangerousSess], '7d', now)

  // 1. Sidebar path uses window.orca.files.saveAs and handles both saved and cancelled cleanly
  const saveAsCalls: any[] = []
  let nextStatus: 'saved' | 'cancelled' = 'saved'
  const sidebar = createPanelHarness({
    isPopover: false,
    lang: 'en',
    saveAs: async (params) => {
      saveAsCalls.push(params)
      return { status: nextStatus }
    }
  })
  sidebar.ui.renderHistory(hist, { immediate: true })

  // Check formula neutralization directly for =, +, -, @, \t, \r
  assert.equal(sidebar.ui.neutralizeCsvFormula('=SUM(A1:A2)'), "'=SUM(A1:A2)")
  assert.equal(sidebar.ui.neutralizeCsvFormula('+1+1'), "'+1+1")
  assert.equal(sidebar.ui.neutralizeCsvFormula('-2+3'), "'-2+3")
  assert.equal(sidebar.ui.neutralizeCsvFormula('@cmd'), "'@cmd")
  assert.equal(sidebar.ui.neutralizeCsvFormula('\t=1'), "'\t=1")
  assert.equal(sidebar.ui.neutralizeCsvFormula('\r=1'), "'\r=1")
  assert.equal(sidebar.ui.neutralizeCsvFormula('normal-project'), 'normal-project')

  const resSaved = await sidebar.ui.exportHistoryCsv('all')
  assert.equal(resSaved.status, 'saved')
  assert.equal(resSaved.method, 'files.saveAs')
  assert.equal(saveAsCalls.length, 1)
  assert.equal(saveAsCalls[0].mimeType, 'text/csv;charset=utf-8')
  assert.match(saveAsCalls[0].suggestedName, /^turn-metrics-7d-all-\d{4}-\d{2}-\d{2}\.csv$/)
  assert.ok(saveAsCalls[0].data.startsWith('\uFEFF'))
  assert.equal(sidebar.getEl('exportFeedback').textContent, 'Exported CSV')

  const parsedModels = parseCsvRows(
    sidebar.ui.buildHistoryCsv(hist, { scope: 'models', valueDisplayMode: 'api-value', lang: 'en' })
  )
  const parsedProjects = parseCsvRows(
    sidebar.ui.buildHistoryCsv(hist, { scope: 'projects', valueDisplayMode: 'api-value', lang: 'en' })
  )
  assert.ok(parsedModels[0].includes('est_api_value_usd'))
  assert.ok(parsedModels[0].includes('pricing_status'))
  const modelRow = parsedModels.find((r) => r[0] === 'model')!
  const projectRow = parsedProjects.find((r) => r[0] === 'project')!
  assert.equal(modelRow[parsedModels[0].indexOf('model')], "'+evil-model", 'formula prefix neutralized in model name')
  assert.equal(projectRow[parsedProjects[0].indexOf('project_name')], `'=CMD("calc"),"quoted"`, 'formula prefix & quotes escaped cleanly')
  // Unpriced model leaves est_api_value_usd & official rates empty (never 0.00) and pricing_status = unpriced
  assert.equal(modelRow[parsedModels[0].indexOf('est_api_value_usd')], '')
  assert.equal(modelRow[parsedModels[0].indexOf('official_input_usd_per_1m')], '')
  assert.equal(modelRow[parsedModels[0].indexOf('pricing_status')], 'unpriced')

  // Cancelled save dialog shows no error
  nextStatus = 'cancelled'
  const resCancel = await sidebar.ui.exportHistoryCsv('daily')
  assert.equal(resCancel.status, 'cancelled')

  // 2. Popover path uses Blob download fallback & omits cost columns in Tokens Only mode
  const popover = createPanelHarness({ isPopover: true, lang: 'en' })
  popover.ui.renderHistory(hist, { immediate: true })
  await popover.ui.setValueDisplayMode('tokens-only')
  const resBlob = await popover.ui.exportHistoryCsv('models')
  assert.equal(resBlob.status, 'saved')
  assert.equal(resBlob.method, 'blob')
  assert.equal(popover.blobDownloads.length, 1)
  assert.match(popover.blobDownloads[0].filename, /^turn-metrics-7d-models-\d{4}-\d{2}-\d{2}\.csv$/)
  const parsedTokOnly = parseCsvRows(popover.blobDownloads[0].text)
  assert.ok(!parsedTokOnly[0].includes('est_api_value_usd'))
  assert.ok(!parsedTokOnly[0].includes('official_input_usd_per_1m'))
  assert.ok(!parsedTokOnly[0].includes('pricing_status'))
})

test('v1.9.0 Deliverable 4: manifest version 1.9.0, zero new capabilities, honest 365d/400 cap, EN/ZH parity & 64/256 bounds', () => {
  const repoDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
  const manifest = JSON.parse(fs.readFileSync(path.join(repoDir, 'orca-plugin.json'), 'utf8'))
  const pkg = JSON.parse(fs.readFileSync(path.join(repoDir, 'package.json'), 'utf8'))

  assert.match(manifest.version, /^1\.(?:9|10)\.\d+$/)
  assert.equal(pkg.version, manifest.version)
  assert.deepEqual(
    (manifest.capabilities || []).map((c: any) => c.kind),
    ['storage:own', 'settings:own', 'workspace:read', 'agent:read', 'history:read']
  )

  // Backward compatibility: 'all' maps cleanly to '365d'
  assert.equal(normalizeHistoryRange('all'), '365d')
  assert.equal(normalizeHistoryRange('365d'), '365d')
  assert.equal(normalizeHistoryRange('7d'), '7d')
  assert.equal(normalizeValueDisplayMode('tokens-only'), 'tokens-only')
  assert.equal(normalizeValueDisplayMode('anything'), 'api-value')
  assert.equal(HISTORY_SCAN_WINDOW_DAYS, 365)
  assert.equal(HISTORY_PER_SOURCE_SESSION_CAP, 400)

  // EN/ZH parity & 0 stray CJK in all new EN strings/formatters
  const h = createPanelHarness({ lang: 'en' })
  assert.equal(h.i18n.DICT.en.rangeAll, '365d')
  assert.equal(h.i18n.DICT.zh.rangeAll, '近 365 天')

  const enFormatted = [
    h.i18n.formatHistoryScopeNote(365, 400, 'en'),
    h.i18n.formatUnattributedNotice('12.5k', 2, 'en'),
    h.i18n.formatPricingCoverageSub(85, 2, 'en'),
    h.i18n.formatPricingCoverageTitle(85, '85k', '100k', 2, 'en'),
    h.i18n.formatOfficialModelRateShort({ input: 3, cached: 0.3, cacheWrite: 3.75, output: 15 }, 'en'),
    h.i18n.formatOfficialModelRateTitle({ input: 3, cached: 0.3, cacheWrite: 3.75, output: 15 }, 'en'),
    h.i18n.formatProjectPartialCoverage(85, 'en')
  ]
  for (const s of enFormatted) {
    assert.doesNotMatch(s, CJK_RE, `Stray CJK in EN formatter: ${s}`)
  }

  // Status bar <= 64 and tooltip <= 256 across modes
  const sample: SessionMetrics = {
    key: 'claude:bounds',
    source: 'claude',
    sessionId: 'bounds',
    title: 'Bounds',
    model: 'claude-opus-4-5-extended-thinking-very-long-model-identifier',
    updatedAt: Date.now(),
    running: false,
    turnCount: 42,
    totals: { input: 50_000, cached: 450_000, cacheWrite: 0, output: 12_000, reasoning: 6_000, totalTokens: 512_000, cachePct: 90 },
    latestTurn: {
      turnIndex: 42,
      startedAt: Date.now() - 4000,
      endedAt: Date.now(),
      input: 1000,
      cached: 90_000,
      cacheWrite: 0,
      output: 1200,
      reasoning: 600,
      ttftMs: 1400,
      genMs: 2000,
      durMs: 3400,
      tps: 112.5,
      live: false
    },
    latestContext: null,
    avgTps: 112.5,
    avgTtftMs: 1400,
    turns: []
  }
  for (const lang of ['en', 'zh'] as const) {
    for (const preset of ['minimal', 'standard', 'full', 'custom'] as const) {
      const bar = formatStatusBarText(sample, 'session', true, lang, null, preset)
      assert.ok(bar.length <= STATUS_BAR_TEXT_MAX_LEN, `Status bar too long (${bar.length}): ${bar}`)
      if (lang === 'en') assert.doesNotMatch(bar, CJK_RE)
    }
    for (const hideCost of [false, true]) {
      const tip = buildStatusBarTooltip(sample, 'session', 'workspace-recent', 'sidebar', 'my-long-workspace-name', lang, null, hideCost)
      assert.ok(tip.length <= STATUS_BAR_TOOLTIP_MAX_LEN, `Tooltip too long (${tip.length}): ${tip}`)
      if (lang === 'en') assert.doesNotMatch(tip, CJK_RE)
    }
  }
})

test('v1.9.0 Hermes regression #1: cross-day session-only Hermes JSON marks totals unattributed and excludes them from 7d & 30d', async () => {
  await withTempDir((dir) => {
    clearHermesFileCaches()
    const now = new Date(2026, 11, 15, 14, 0, 0).getTime()
    const day40Ago = now - 40 * DAY_MS
    const day1Ago = now - 1 * DAY_MS

    // Case A: session-only JSON with messages 40 days apart (and started_at set)
    const crossJsonA = path.join(dir, 'hermes-cross-day-a.json')
    fs.writeFileSync(
      crossJsonA,
      JSON.stringify({
        session_id: 'hermes-cross-json-a',
        title: 'Cross-day Hermes JSON',
        cwd: 'E:/repos/hermes-app',
        model: 'claude-sonnet-4-5',
        started_at: new Date(day40Ago).toISOString(),
        messages: [
          { role: 'user', content: 'Turn 1 old', timestamp: new Date(day40Ago).toISOString() },
          { role: 'assistant', content: 'Reply 1 old', timestamp: new Date(day40Ago + 2000).toISOString() },
          { role: 'user', content: 'Turn 2 recent', timestamp: new Date(day1Ago).toISOString() },
          { role: 'assistant', content: 'Reply 2 recent', timestamp: new Date(day1Ago + 2000).toISOString() }
        ],
        usage: {
          input_tokens: 2000,
          cache_read_tokens: 8000,
          output_tokens: 1000
        }
      }),
      'utf8'
    )

    // Case B: session-only JSON WITHOUT started_at (only messages carry timestamps 40 days apart)
    const crossJsonB = path.join(dir, 'hermes-cross-day-b.json')
    fs.writeFileSync(
      crossJsonB,
      JSON.stringify({
        session_id: 'hermes-cross-json-b',
        cwd: 'E:/repos/hermes-app',
        model: 'gpt-5',
        messages: [
          { role: 'user', content: 'Old prompt', timestamp: new Date(day40Ago).toISOString() },
          { role: 'assistant', content: 'Old answer', timestamp: new Date(day40Ago + 1500).toISOString() },
          { role: 'user', content: 'New prompt', timestamp: new Date(day1Ago).toISOString() },
          { role: 'assistant', content: 'New answer', timestamp: new Date(day1Ago + 1500).toISOString() }
        ],
        usage: {
          input_tokens: 3000,
          cache_read_tokens: 6000,
          output_tokens: 2000
        }
      }),
      'utf8'
    )

    const sessA = parseHermesFile(crossJsonA, day1Ago + 2000)!
    const sessB = parseHermesFile(crossJsonB, day1Ago + 1500)!
    assert.ok(sessA && sessB)
    assert.equal(sessA.totals.totalTokens, 11_000)
    assert.equal(sessA.usageBuckets?.length, 0, 'cross-day session-only JSON must emit no dated buckets')
    assert.equal(sessA.unattributedUsage?.totalTokens, 11_000)
    assert.equal(sessB.usageBuckets?.length, 0)
    assert.equal(sessB.unattributedUsage?.totalTokens, 11_000)

    for (const range of ['7d', '30d'] as const) {
      const hist = buildUsageHistory([sessA, sessB], range, now)
      assert.equal(hist.totalTokens, 0, `${range} must not include cross-day session-only Hermes JSON tokens`)
      assert.equal(hist.turnCount, 0)
      assert.equal(hist.models.length, 0)
      assert.equal(hist.projects.length, 0)
      assert.equal(hist.heatmapDays.reduce((s, d) => s + d.totalTokens, 0), 0)
      assert.equal(hist.unattributedTokens, 22_000)
      assert.equal(hist.unattributedSessions, 2)
    }

    // Verify CSV excludes them from daily/overview totals and lists unattributed_excluded row
    const h = createPanelHarness({ lang: 'en' })
    const hist7d = buildUsageHistory([sessA], '7d', now)
    const ovRows = parseCsvRows(h.ui.buildHistoryCsv(hist7d, { scope: 'overview', valueDisplayMode: 'api-value', lang: 'en' }))
    assert.equal(Number(ovRows[1][ovRows[0].indexOf('total_tokens')]), 0)
    assert.equal(Number(ovRows[1][ovRows[0].indexOf('unattributed_tokens')]), 11_000)

    const dailyRows = parseCsvRows(h.ui.buildHistoryCsv(hist7d, { scope: 'daily', valueDisplayMode: 'api-value', lang: 'en' }))
    const tokIdx = dailyRows[0].indexOf('total_tokens')
    const unattrRow = dailyRows.find((r) => r[0] === 'unattributed_excluded')!
    assert.ok(unattrRow)
    assert.equal(Number(unattrRow[tokIdx]), 11_000)
  })
})

test('v1.9.0 Hermes regression #2: single-day multi-turn synthetic SQLite & JSON sessions preserve exact turn counts across Live, History & CSV', async () => {
  await withTempDir((dir) => {
    clearHermesFileCaches()
    const { DatabaseSync } = req('node:sqlite') as { DatabaseSync: new (p: string) => any }
    const now = new Date(2026, 11, 15, 14, 0, 0).getTime()
    const nowSec = Math.floor(now / 1000)
    const todayKey = toLocalDateKey(now)

    // 1. SQLite: (a) 4-message session without messages rows (effectiveTurnCount = 2)
    //            (b) 4-message session with 2 user + 2 unweighted assistant rows on same day (effectiveTurnCount = 2)
    const dbPath = path.join(dir, 'state.db')
    const db = new DatabaseSync(dbPath)
    db.exec(`
      CREATE TABLE sessions (
        id TEXT PRIMARY KEY,
        title TEXT,
        model TEXT,
        cwd TEXT,
        started_at REAL,
        ended_at REAL,
        message_count INTEGER DEFAULT 0,
        input_tokens INTEGER DEFAULT 0,
        output_tokens INTEGER DEFAULT 0,
        cache_read_tokens INTEGER DEFAULT 0
      );
      CREATE TABLE messages (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        session_id TEXT NOT NULL,
        role TEXT NOT NULL,
        content TEXT,
        timestamp REAL
      );
    `)
    db.prepare(
      `INSERT INTO sessions (id, title, model, cwd, started_at, ended_at, message_count, input_tokens, output_tokens, cache_read_tokens)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run('h-sql-4msg', 'SQLite 4-msg session', 'claude-sonnet-4-5', 'E:/repos/h-turn', nowSec - 120, nowSec - 20, 4, 1500, 500, 3000)

    db.prepare(
      `INSERT INTO sessions (id, title, model, cwd, started_at, ended_at, message_count, input_tokens, output_tokens, cache_read_tokens)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run('h-sql-2turn-msgs', 'SQLite 2-turn unweighted msgs', 'claude-sonnet-4-5', 'E:/repos/h-turn', nowSec - 180, nowSec - 30, 4, 1000, 400, 2600)
    const insMsg = db.prepare(`INSERT INTO messages (session_id, role, content, timestamp) VALUES (?, ?, ?, ?)`)
    insMsg.run('h-sql-2turn-msgs', 'user', 'First question', nowSec - 170)
    insMsg.run('h-sql-2turn-msgs', 'assistant', 'First reply', nowSec - 160)
    insMsg.run('h-sql-2turn-msgs', 'user', 'Second question', nowSec - 60)
    insMsg.run('h-sql-2turn-msgs', 'assistant', 'Second reply', nowSec - 50)
    db.close()

    const sqlSessions = scanHermesDb(dbPath, 10, 365 * DAY_MS)
    const sqlNoMsgs = sqlSessions.find((s) => s.sessionId === 'h-sql-4msg')!
    const sqlWithMsgs = sqlSessions.find((s) => s.sessionId === 'h-sql-2turn-msgs')!
    assert.ok(sqlNoMsgs && sqlWithMsgs)
    assert.equal(sqlNoMsgs.turnCount, 2, 'Live turnCount for 4-message SQLite session')
    assert.equal(sqlNoMsgs.usageBuckets?.length, 1)
    assert.equal(sqlNoMsgs.usageBuckets![0].turns, 2, 'SQLite bucket turns must match Live turnCount')
    assert.equal(sqlWithMsgs.turnCount, 2, 'Live turnCount for 2-turn unweighted SQLite session')
    assert.equal(sqlWithMsgs.usageBuckets?.length, 1)
    assert.equal(sqlWithMsgs.usageBuckets![0].turns, 2, 'SQLite unweighted bucket turns must match Live turnCount')

    // 2. JSON: single-day 2-turn session-only JSON
    const jsonPath = path.join(dir, 'hermes-single-day-2turn.json')
    fs.writeFileSync(
      jsonPath,
      JSON.stringify({
        session_id: 'h-json-2turn',
        title: 'JSON 2-turn single day',
        cwd: 'E:/repos/h-turn',
        model: 'claude-sonnet-4-5',
        started_at: new Date(now - 120_000).toISOString(),
        ended_at: new Date(now - 10_000).toISOString(),
        messages: [
          { role: 'user', content: 'Turn 1', timestamp: new Date(now - 110_000).toISOString() },
          { role: 'assistant', content: 'Ans 1', timestamp: new Date(now - 100_000).toISOString() },
          { role: 'user', content: 'Turn 2', timestamp: new Date(now - 40_000).toISOString() },
          { role: 'assistant', content: 'Ans 2', timestamp: new Date(now - 30_000).toISOString() }
        ],
        usage: { input_tokens: 800, cache_read_tokens: 2000, output_tokens: 200 }
      }),
      'utf8'
    )
    const jsonSess = parseHermesFile(jsonPath, now - 10_000)!
    assert.ok(jsonSess)
    assert.equal(jsonSess.turnCount, 2, 'Live turnCount for 2-turn Hermes JSON')
    assert.equal(jsonSess.usageBuckets?.length, 1)
    assert.equal(jsonSess.usageBuckets![0].turns, 2, 'JSON bucket turns must match Live turnCount')

    // Verify History + CSV turn counts match Live for each individual session AND combined (2 + 2 + 2 = 6)
    const histCombined = buildUsageHistory([sqlNoMsgs, sqlWithMsgs, jsonSess], '7d', now)
    assert.equal(histCombined.turnCount, 6)
    assert.equal(histCombined.unattributedTokens, 0)
    assert.equal(histCombined.heatmapDays.find((d) => d.date === todayKey)?.turns, 6)
    assert.equal(histCombined.models[0].turnCount, 6)
    assert.equal(histCombined.projects[0].turnCount, 6)

    const h = createPanelHarness({ lang: 'en' })
    const ovRows = parseCsvRows(h.ui.buildHistoryCsv(histCombined, { scope: 'overview', valueDisplayMode: 'tokens-only' }))
    const dailyRows = parseCsvRows(h.ui.buildHistoryCsv(histCombined, { scope: 'daily', valueDisplayMode: 'tokens-only' }))
    const projRows = parseCsvRows(h.ui.buildHistoryCsv(histCombined, { scope: 'projects', valueDisplayMode: 'tokens-only' }))
    const modRows = parseCsvRows(h.ui.buildHistoryCsv(histCombined, { scope: 'models', valueDisplayMode: 'tokens-only' }))
    assert.equal(Number(ovRows[1][ovRows[0].indexOf('turns')]), 6)
    const todayRow = dailyRows.find((r) => r[0] === 'daily' && r[1] === todayKey)!
    assert.equal(Number(todayRow[dailyRows[0].indexOf('turns')]), 6)
    assert.equal(Number(projRows[1][projRows[0].indexOf('turns')]), 6)
    assert.equal(Number(modRows[1][modRows[0].indexOf('turns')]), 6)
  })
})

test('v1.9.0 Official API Pricing: verified vendor list prices, router prefixes, and honest null for non-public aliases', () => {
  // Official published vendor API list prices (strictly verified per 1M tokens)
  assert.deepEqual(lookupModelPrice('claude-opus-5-5'), { input: 4, cached: 0.2, cacheWrite: 5, output: 20 })
  assert.deepEqual(lookupModelPrice('claude-opus-5-5-fast'), { input: 8, cached: 0.4, cacheWrite: 10, output: 40 })
  assert.deepEqual(lookupModelPrice('openrouter/anthropic/claude-sonnet-4-5'), { input: 3, cached: 0.3, cacheWrite: 3.75, output: 15 })
  assert.deepEqual(lookupModelPrice('us.anthropic.claude-opus-4-6-v1:0'), { input: 5, cached: 0.5, cacheWrite: 6.25, output: 25 })
  assert.deepEqual(lookupModelPrice('openai/gpt-5.4'), { input: 2.5, cached: 0.25, cacheWrite: 2.5, output: 15 })
  assert.deepEqual(lookupModelPrice('gpt-5.4-mini'), { input: 0.75, cached: 0.075, cacheWrite: 0.75, output: 4.5 })
  assert.deepEqual(lookupModelPrice('gpt-5.3-codex'), { input: 1.75, cached: 0.175, cacheWrite: 1.75, output: 14 })
  assert.deepEqual(lookupModelPrice('gpt-6.3-astra'), { input: 8, cached: 0.4, cacheWrite: 10, output: 40 })
  assert.deepEqual(lookupModelPrice('gpt-6.2-sol'), { input: 2, cached: 0.1, cacheWrite: 2.5, output: 10 })
  assert.deepEqual(lookupModelPrice('google/gemini-4-neon-high'), { input: 3, cached: 0.15, cacheWrite: 3, output: 15 })
  assert.deepEqual(lookupModelPrice('gemini-4-hydrogen-medium'), { input: 1.5, cached: 0.075, cacheWrite: 1.5, output: 7.5 })
  assert.deepEqual(lookupModelPrice('gemini-3.8-flash-medium'), { input: 0.75, cached: 0.075, cacheWrite: 0.75, output: 3.75 })
  assert.deepEqual(lookupModelPrice('gemini-3.1-pro-preview'), { input: 2, cached: 0.2, cacheWrite: 2, output: 12 })
  assert.deepEqual(lookupModelPrice('deepseek/deepseek-v4.1-flash'), { input: 0.3, cached: 0.006, cacheWrite: 0.3, output: 1.2 })
  assert.deepEqual(lookupModelPrice('zhipu/glm-5.3'), { input: 1.4, cached: 0.26, cacheWrite: 1.4, output: 4.4 })
  assert.deepEqual(lookupModelPrice('moonshot/kimi-k2.6'), { input: 0.95, cached: 0.19, cacheWrite: 0.95, output: 4 })
  assert.deepEqual(lookupModelPrice('qwen/qwen3-coder'), { input: 0.3, cached: 0.06, cacheWrite: 0.3, output: 1.2 })
  assert.deepEqual(lookupModelPrice('x-ai/grok-4.7'), { input: 2, cached: 0.5, cacheWrite: 2, output: 6 })

  // Strictly null for internal component IDs, private proxy aliases, free/promo aliases & local models
  const mustBeNull = [
    'gemini-flash-worker-agy',
    'gemini-pro-orchestrator-neon',
    'group/nyro-gpt',
    'nyro-gpt',
    'opencode-go',
    'hungerg-free',
    'seaglass-alpha-free',
    'deepseek-v4-flash-promo',
    'ollama/qwen3',
    'lmstudio/llama-3.3',
    'local/my-finetune',
    'private/claude-sonnet-4-5',
    '未知模型',
    '<synthetic>'
  ]
  for (const id of mustBeNull) {
    assert.equal(lookupModelPrice(id), null, `Expected ${id} to be honestly unpriced (null)`)
  }
})

test('v1.9.0 Selectable 5-Scope CSV Export: strict reconciliation invariants across Overview, Daily, Projects, Models & All', async () => {
  const now = new Date(2026, 11, 15, 15, 0, 0).getTime()
  const day3Ago = now - 3 * DAY_MS
  const day1Ago = now - 1 * DAY_MS

  const s1 = buildSessionMetrics({
    source: 'claude',
    sessionId: 'csv-rec-1',
    title: 'Project Alpha work',
    cwd: 'E:/repos/alpha',
    updatedAt: day1Ago,
    turnCount: 2,
    steps: [
      {
        turnIndex: 1,
        startedAt: day3Ago - 1000,
        endedAt: day3Ago,
        model: 'claude-sonnet-4-5',
        input: 100_000,
        cached: 400_000,
        cacheWrite: 50_000,
        output: 20_000,
        reasoning: 5_000
      },
      {
        turnIndex: 2,
        startedAt: day1Ago - 1000,
        endedAt: day1Ago,
        model: 'gpt-5.4',
        input: 200_000,
        cached: 300_000,
        cacheWrite: 0,
        output: 30_000,
        reasoning: 0
      }
    ]
  })!

  const s2 = buildSessionMetrics({
    source: 'antigravity',
    sessionId: 'csv-rec-2',
    title: 'Project Beta mixed',
    cwd: 'E:/repos/beta',
    updatedAt: now,
    turnCount: 2,
    steps: [
      {
        turnIndex: 1,
        startedAt: now - 2000,
        endedAt: now - 1000,
        model: 'gemini-4-neon-high',
        input: 50_000,
        cached: 150_000,
        cacheWrite: 0,
        output: 10_000,
        reasoning: 2_000
      },
      {
        turnIndex: 2,
        startedAt: now - 500,
        endedAt: now,
        model: 'gemini-flash-worker-agy',
        input: 80_000,
        cached: 20_000,
        cacheWrite: 0,
        output: 10_000,
        reasoning: 0
      }
    ],
    extraSessionTotals: {
      input: 4_000,
      cached: 5_000,
      cacheWrite: 0,
      output: 1_000,
      reasoning: 0
    }
  })!

  const hist = buildUsageHistory([s1, s2], '7d', now)
  const saveAsCalls: any[] = []
  const h = createPanelHarness({
    isPopover: false,
    lang: 'en',
    rpcHandler: async (name) => (name === 'getHistory' ? hist : null),
    saveAs: async (params) => {
      saveAsCalls.push(params)
      return { status: 'saved' }
    }
  })
  h.ui.renderHistory(hist, { immediate: true })

  // Verify dropdown menu toggle state
  h.ui.setExportMenuOpen(true)
  assert.equal(h.getEl('exportCsvBtn').getAttribute('aria-expanded'), 'true')
  assert.equal(h.getEl('exportCsvMenu').hidden, false)
  h.ui.setExportMenuOpen(false)
  assert.equal(h.getEl('exportCsvBtn').getAttribute('aria-expanded'), 'false')
  assert.equal(h.getEl('exportCsvMenu').hidden, true)

  // Export all 5 scopes and verify descriptive filenames + UTF-8 BOM
  for (const scope of ['all', 'overview', 'daily', 'projects', 'models'] as const) {
    const res = await h.ui.exportHistoryCsv(scope)
    assert.equal(res.status, 'saved')
    assert.equal(res.scope, scope)
    assert.match(res.suggestedName, new RegExp(`^turn-metrics-7d-${scope}-\\d{4}-\\d{2}-\\d{2}\\.csv$`))
  }
  assert.equal(saveAsCalls.length, 5)

  // Parse each single-section CSV
  const ovRows = parseCsvRows(saveAsCalls[1].data)
  const dailyRows = parseCsvRows(saveAsCalls[2].data)
  const projRows = parseCsvRows(saveAsCalls[3].data)
  const modRows = parseCsvRows(saveAsCalls[4].data)

  const ovTotalTokens = Number(ovRows[1][ovRows[0].indexOf('total_tokens')])
  const ovUnattrTokens = Number(ovRows[1][ovRows[0].indexOf('unattributed_tokens')])
  const ovUsd = Number(ovRows[1][ovRows[0].indexOf('est_api_value_usd')])
  assert.equal(ovTotalTokens, hist.totalTokens)
  assert.equal(ovUnattrTokens, 10_000)
  assert.ok(Math.abs(ovUsd - (hist.estimatedCostUsd || 0)) < 0.0002)

  // Invariant 1: Sum of daily rows === Overview totalTokens, plus unattributed_excluded === unattributedTokens
  const dTokIdx = dailyRows[0].indexOf('total_tokens')
  const dUsdIdx = dailyRows[0].indexOf('est_api_value_usd')
  const dailyEntries = dailyRows.slice(1).filter((r) => r[0] === 'daily')
  const dailyUnattr = dailyRows.slice(1).find((r) => r[0] === 'unattributed_excluded')!
  assert.equal(dailyEntries.length, 7)
  assert.equal(
    dailyEntries.reduce((s, r) => s + Number(r[dTokIdx]), 0),
    ovTotalTokens
  )
  assert.equal(Number(dailyUnattr[dTokIdx]), ovUnattrTokens)
  const dailyUsdSum = dailyEntries.reduce((s, r) => s + (r[dUsdIdx] ? Number(r[dUsdIdx]) : 0), 0)
  assert.ok(Math.abs(dailyUsdSum - ovUsd) < 0.001)

  // Invariant 2: Sum of projects rows === Overview totalTokens & USD
  const pTokIdx = projRows[0].indexOf('total_tokens')
  const pUsdIdx = projRows[0].indexOf('est_api_value_usd')
  const projEntries = projRows.slice(1).filter((r) => r[0] === 'project')
  assert.equal(projEntries.length, 2)
  assert.equal(
    projEntries.reduce((s, r) => s + Number(r[pTokIdx]), 0),
    ovTotalTokens
  )
  const projUsdSum = projEntries.reduce((s, r) => s + (r[pUsdIdx] ? Number(r[pUsdIdx]) : 0), 0)
  assert.ok(Math.abs(projUsdSum - ovUsd) < 0.001)

  // Invariant 3: Sum of models rows === Overview totalTokens & priced USD sum === Overview USD
  const mNameIdx = modRows[0].indexOf('model')
  const mTokIdx = modRows[0].indexOf('total_tokens')
  const mInRateIdx = modRows[0].indexOf('official_input_usd_per_1m')
  const mCacheRateIdx = modRows[0].indexOf('official_cached_usd_per_1m')
  const mWriteRateIdx = modRows[0].indexOf('official_cache_write_usd_per_1m')
  const mOutRateIdx = modRows[0].indexOf('official_output_usd_per_1m')
  const mUsdIdx = modRows[0].indexOf('est_api_value_usd')
  const mStatusIdx = modRows[0].indexOf('pricing_status')

  const modelEntries = modRows.slice(1).filter((r) => r[0] === 'model')
  const modelUnattr = modRows.slice(1).find((r) => r[0] === 'unattributed_excluded')!
  assert.equal(modelEntries.length, 4)
  assert.equal(
    modelEntries.reduce((s, r) => s + Number(r[mTokIdx]), 0),
    ovTotalTokens
  )
  assert.equal(Number(modelUnattr[mTokIdx]), ovUnattrTokens)

  const pricedUsdSum = modelEntries
    .filter((r) => r[mStatusIdx] === 'priced')
    .reduce((s, r) => s + Number(r[mUsdIdx]), 0)
  assert.ok(Math.abs(pricedUsdSum - ovUsd) < 0.001)

  // Priced model shows exact official unit rates; unpriced model shows empty rates/USD + 'unpriced'
  const claudeRow = modelEntries.find((r) => r[mNameIdx] === 'claude-sonnet-4-5')!
  assert.equal(claudeRow[mInRateIdx], '3')
  assert.equal(claudeRow[mCacheRateIdx], '0.3')
  assert.equal(claudeRow[mWriteRateIdx], '3.75')
  assert.equal(claudeRow[mOutRateIdx], '15')
  assert.equal(claudeRow[mStatusIdx], 'priced')

  const workerRow = modelEntries.find((r) => r[mNameIdx] === 'gemini-flash-worker-agy')!
  assert.equal(workerRow[mInRateIdx], '')
  assert.equal(workerRow[mCacheRateIdx], '')
  assert.equal(workerRow[mWriteRateIdx], '')
  assert.equal(workerRow[mOutRateIdx], '')
  assert.equal(workerRow[mUsdIdx], '')
  assert.equal(workerRow[mStatusIdx], 'unpriced')

  // Invariant 4: 'all' CSV contains all 4 sections with exact section markers & identical content
  const allCsv = saveAsCalls[0].data as string
  assert.ok(allCsv.includes('section,Overview,range,7d,value_mode,api-value'))
  assert.ok(allCsv.includes('\r\nsection,Daily\r\n'))
  assert.ok(allCsv.includes('\r\nsection,Projects\r\n'))
  assert.ok(allCsv.includes('\r\nsection,Models\r\n'))

  // Invariant 5: Tokens Only omits USD & pricing columns across ALL 5 scopes
  for (const scope of ['all', 'overview', 'daily', 'projects', 'models'] as const) {
    const csvTok = h.ui.buildHistoryCsv(hist, { scope, valueDisplayMode: 'tokens-only', lang: 'en' })
    assert.ok(!csvTok.includes('est_api_value_usd'), `Scope ${scope} must omit est_api_value_usd in tokens-only mode`)
    assert.ok(!csvTok.includes('official_input_usd_per_1m'), `Scope ${scope} must omit official rates in tokens-only mode`)
    assert.ok(!csvTok.includes('pricing_status'), `Scope ${scope} must omit pricing_status in tokens-only mode`)
  }
})

test('v1.9.0 Pricing regression #1: :free and local/private prefixes survive normalizeModelName -> adapter -> history -> CSV as unpriced', async () => {
  // Direct normalization checks
  assert.equal(normalizeModelName('openrouter/qwen/qwen3-coder:free'), 'qwen3-coder:free')
  assert.equal(normalizeModelName('openrouter/qwen/qwen3-coder-2025-07-01:free'), 'qwen3-coder:free')
  assert.equal(normalizeModelName('ollama/qwen3'), 'ollama/qwen3')
  assert.equal(normalizeModelName('ollama/library/qwen3:latest'), 'ollama/qwen3')
  assert.equal(normalizeModelName('lmstudio/qwen2.5-coder'), 'lmstudio/qwen2.5-coder')
  assert.equal(normalizeModelName('vllm/deepseek-v3'), 'vllm/deepseek-v3')
  assert.equal(normalizeModelName('Qwen/Qwen3-8B', 'vllm'), 'vllm/Qwen3-8B')
  assert.equal(normalizeModelName('vllm/Qwen/Qwen3-8B', 'vllm'), 'vllm/Qwen3-8B')
  assert.equal(normalizeModelName('Qwen/Qwen3-8B', 'lmstudio'), 'lmstudio/Qwen3-8B')
  assert.equal(normalizeModelName('group/nyro-gpt'), 'group/nyro-gpt')
  assert.equal(normalizeModelName('private/claude-sonnet-4-5'), 'private/claude-sonnet-4-5')
  // Paid router prefixes still resolve cleanly to canonical vendor model name
  assert.equal(normalizeModelName('openrouter/openai/gpt-5'), 'gpt-5')
  assert.equal(normalizeModelName('openai/gpt-5', 'openrouter'), 'gpt-5')
  assert.equal(normalizeModelName('openrouter/anthropic/claude-sonnet-4-5-20250929'), 'claude-sonnet-4-5')

  assert.equal(lookupModelPrice(normalizeModelName('openrouter/qwen/qwen3-coder:free')), null)
  assert.equal(lookupModelPrice(normalizeModelName('ollama/qwen3')), null)
  assert.equal(lookupModelPrice(normalizeModelName('lmstudio/qwen2.5-coder')), null)
  assert.equal(lookupModelPrice(normalizeModelName('vllm/deepseek-v3')), null)
  assert.equal(lookupModelPrice(normalizeModelName('Qwen/Qwen3-8B', 'vllm')), null)
  assert.deepEqual(lookupModelPrice(normalizeModelName('openrouter/openai/gpt-5')), {
    input: 1.25,
    cached: 0.125,
    cacheWrite: 1.25,
    output: 10
  })

  // End-to-end through real pi JSONL adapter -> buildUsageHistory -> UI -> Models CSV
  await withTempDir((dir) => {
    const now = new Date(2026, 11, 15, 16, 0, 0).getTime()
    const file = path.join(dir, 'free-and-local.jsonl')
    const lines = [
      JSON.stringify({ type: 'session', id: 'free-local-1', cwd: 'E:/repos/local-check' }),
      JSON.stringify({ type: 'message', timestamp: new Date(now - 30_000).toISOString(), message: { role: 'user', content: 'Run free model' } }),
      JSON.stringify({
        type: 'message',
        timestamp: new Date(now - 25_000).toISOString(),
        message: {
          role: 'assistant',
          model: 'openrouter/qwen/qwen3-coder:free',
          usage: { input: 20_000, cacheRead: 10_000, output: 5_000 }
        }
      }),
      JSON.stringify({ type: 'message', timestamp: new Date(now - 20_000).toISOString(), message: { role: 'user', content: 'Run ollama model' } }),
      JSON.stringify({
        type: 'message',
        timestamp: new Date(now - 15_000).toISOString(),
        message: {
          role: 'assistant',
          model: 'ollama/qwen3',
          usage: { input: 15_000, cacheRead: 5_000, output: 5_000 }
        }
      }),
      JSON.stringify({ type: 'message', timestamp: new Date(now - 10_000).toISOString(), message: { role: 'user', content: 'Run vllm namespaced model' } }),
      JSON.stringify({
        type: 'message',
        timestamp: new Date(now - 8_000).toISOString(),
        message: {
          role: 'assistant',
          provider: 'vllm',
          model: 'Qwen/Qwen3-8B',
          usage: { input: 10_000, cacheRead: 0, output: 5_000 }
        }
      }),
      JSON.stringify({ type: 'message', timestamp: new Date(now - 6_000).toISOString(), message: { role: 'user', content: 'Run paid router model' } }),
      JSON.stringify({
        type: 'message',
        timestamp: new Date(now - 5_000).toISOString(),
        message: {
          role: 'assistant',
          provider: 'openrouter',
          model: 'openai/gpt-5',
          usage: { input: 30_000, cacheRead: 0, output: 10_000 }
        }
      })
    ].join('\n') + '\n'
    fs.writeFileSync(file, lines, 'utf8')

    // Also verify OpenCode SQLite adapter preserves separate local provider='vllm' with namespaced modelID='Qwen/Qwen3-8B'
    clearOpenCodeCache()
    const { DatabaseSync } = req('node:sqlite') as { DatabaseSync: new (p: string) => any }
    const ocDbPath = path.join(dir, 'opencode.db')
    const ocDb = new DatabaseSync(ocDbPath)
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
        session_id TEXT NOT NULL,
        type TEXT,
        time_created INTEGER,
        time_updated INTEGER,
        data TEXT
      );
    `)
    ocDb
      .prepare(`INSERT INTO session (id, directory, title, model, time_updated, time_busy, time_idle) VALUES (?, ?, ?, ?, ?, ?, ?)`)
      .run('oc-vllm-1', 'E:/repos/local-check', 'vLLM local run', null, now, 0, now)
    ocDb
      .prepare(`INSERT INTO message (id, session_id, type, time_created, time_updated, data) VALUES (?, ?, ?, ?, ?, ?)`)
      .run('m-u1', 'oc-vllm-1', 'user', now - 12_000, now - 12_000, JSON.stringify({ role: 'user', content: 'Hello vllm' }))
    ocDb
      .prepare(`INSERT INTO message (id, session_id, type, time_created, time_updated, data) VALUES (?, ?, ?, ?, ?, ?)`)
      .run(
        'm-a1',
        'oc-vllm-1',
        'assistant',
        now - 11_000,
        now - 10_000,
        JSON.stringify({
          role: 'assistant',
          providerID: 'vllm',
          modelID: 'Qwen/Qwen3-8B',
          tokens: { input: 8_000, output: 2_000, cache: { read: 0, write: 0 } }
        })
      )
    ocDb.close()

    const piSess = parsePiFile(file, now)!
    const ocSessions = scanOpenCodeSessions(dir, ocDbPath, 10, 365 * DAY_MS)
    assert.ok(piSess && ocSessions.length === 1)
    assert.equal(ocSessions[0].model, 'vllm/Qwen3-8B')

    const hist = buildUsageHistory([piSess, ocSessions[0]], '7d', now)
    assert.equal(hist.totalTokens, 125_000)
    // Only gpt-5 (40,000 / 125,000 = 32%) is priced; free, ollama, and vllm/Qwen3-8B (85,000) MUST stay unpriced!
    assert.equal(hist.pricingCoverage.pricedTokens, 40_000)
    assert.equal(hist.pricingCoverage.unpricedTokens, 85_000)
    assert.equal(hist.pricingCoverage.unpricedModelCount, 3)
    assert.equal(hist.pricingCoverage.coveragePct, 32)

    const freeModel = hist.models.find((m) => m.model === 'qwen3-coder:free')!
    const ollamaModel = hist.models.find((m) => m.model === 'ollama/qwen3')!
    const vllmModel = hist.models.find((m) => m.model === 'vllm/Qwen3-8B')!
    const paidModel = hist.models.find((m) => m.model === 'gpt-5')!
    assert.ok(freeModel && ollamaModel && vllmModel && paidModel)
    assert.equal(freeModel.hasPublicRate, false)
    assert.equal(freeModel.officialRate, null)
    assert.equal(freeModel.estimatedCostUsd, null)
    assert.equal(ollamaModel.hasPublicRate, false)
    assert.equal(ollamaModel.officialRate, null)
    assert.equal(ollamaModel.estimatedCostUsd, null)
    assert.equal(vllmModel.hasPublicRate, false)
    assert.equal(vllmModel.officialRate, null)
    assert.equal(vllmModel.estimatedCostUsd, null)
    assert.equal(vllmModel.totalTokens, 25_000)
    assert.equal(paidModel.hasPublicRate, true)
    assert.ok(paidModel.estimatedCostUsd != null && paidModel.estimatedCostUsd > 0)

    const h = createPanelHarness({ lang: 'en' })
    const modRows = parseCsvRows(h.ui.buildHistoryCsv(hist, { scope: 'models', valueDisplayMode: 'api-value', lang: 'en' }))
    const nameIdx = modRows[0].indexOf('model')
    const usdIdx = modRows[0].indexOf('est_api_value_usd')
    const inRateIdx = modRows[0].indexOf('official_input_usd_per_1m')
    const statusIdx = modRows[0].indexOf('pricing_status')
    const csvFree = modRows.find((r) => r[nameIdx] === 'qwen3-coder:free')!
    const csvOllama = modRows.find((r) => r[nameIdx] === 'ollama/qwen3')!
    const csvVllm = modRows.find((r) => r[nameIdx] === 'vllm/Qwen3-8B')!
    const csvPaid = modRows.find((r) => r[nameIdx] === 'gpt-5')!
    assert.equal(csvFree[statusIdx], 'unpriced')
    assert.equal(csvFree[usdIdx], '')
    assert.equal(csvFree[inRateIdx], '')
    assert.equal(csvOllama[statusIdx], 'unpriced')
    assert.equal(csvOllama[usdIdx], '')
    assert.equal(csvOllama[inRateIdx], '')
    assert.equal(csvVllm[statusIdx], 'unpriced')
    assert.equal(csvVllm[usdIdx], '')
    assert.equal(csvVllm[inRateIdx], '')
    assert.equal(csvPaid[statusIdx], 'priced')
    assert.equal(csvPaid[inRateIdx], '1.25')
  })
})

test('v1.9.0 Pricing regression #2: no rule shadowing across Claude Opus 4.7/4.8, Fable 5.2, GPT Pro/Mini/Luna, o4-mini, GLM-5.3-FlashX & MiniMax-M3.1-Flash', () => {
  // Claude Opus 4.7 / 4.8 vs Opus 4 / 4.1, plus Fable 5.2
  assert.deepEqual(lookupModelPrice('claude-opus-4-7'), { input: 5, cached: 0.5, cacheWrite: 6.25, output: 25 })
  assert.deepEqual(lookupModelPrice('claude-opus-4-8'), { input: 5, cached: 0.5, cacheWrite: 6.25, output: 25 })
  assert.deepEqual(lookupModelPrice('claude-opus-4-1'), { input: 15, cached: 1.5, cacheWrite: 18.75, output: 75 })
  assert.deepEqual(lookupModelPrice('claude-opus-4'), { input: 15, cached: 1.5, cacheWrite: 18.75, output: 75 })
  assert.deepEqual(lookupModelPrice('claude-fable-5-2'), { input: 8, cached: 0.2, cacheWrite: 10, output: 40 })

  // OpenAI Pro tiers (not shadowed by base gpt-5.* rules) + gpt-6-luna
  assert.deepEqual(lookupModelPrice('gpt-5.5-pro'), { input: 30, cached: 30, cacheWrite: 30, output: 180 })
  assert.deepEqual(lookupModelPrice('gpt-5.4-pro'), { input: 30, cached: 30, cacheWrite: 30, output: 180 })
  assert.deepEqual(lookupModelPrice('gpt-5.2-pro'), { input: 21, cached: 21, cacheWrite: 21, output: 168 })
  assert.deepEqual(lookupModelPrice('gpt-5-pro'), { input: 15, cached: 15, cacheWrite: 15, output: 120 })
  assert.deepEqual(lookupModelPrice('gpt-5.5'), { input: 5, cached: 0.5, cacheWrite: 5, output: 30 })
  assert.deepEqual(lookupModelPrice('gpt-6-luna'), { input: 0.1, cached: 0.01, cacheWrite: 0.125, output: 0.5 })

  // o4-mini, o3-mini, and gpt-5.1-codex-mini (not shadowed by gpt-5.1 or gpt-5-mini)
  assert.deepEqual(lookupModelPrice('o4-mini'), { input: 1.1, cached: 0.275, cacheWrite: 1.1, output: 4.4 })
  assert.deepEqual(lookupModelPrice('o3-mini'), { input: 1.1, cached: 0.55, cacheWrite: 1.1, output: 4.4 })
  assert.deepEqual(lookupModelPrice('gpt-5.1-codex-mini'), { input: 0.25, cached: 0.025, cacheWrite: 0.25, output: 2 })
  assert.deepEqual(lookupModelPrice('gpt-5-codex-mini'), { input: 0.25, cached: 0.025, cacheWrite: 0.25, output: 2 })
  assert.deepEqual(lookupModelPrice('gpt-5.1-codex'), { input: 1.25, cached: 0.125, cacheWrite: 1.25, output: 10 })

  // GLM-5.3-FlashX & MiniMax-M3.1-Flash (not shadowed by base glm-5.3 or minimax-m3.1)
  assert.deepEqual(lookupModelPrice('glm-5.3-flashx'), { input: 0.37, cached: 0.075, cacheWrite: 0.37, output: 1.25 })
  assert.deepEqual(lookupModelPrice('GLM-5.3-FlashX'), { input: 0.37, cached: 0.075, cacheWrite: 0.37, output: 1.25 })
  assert.deepEqual(lookupModelPrice('glm-5.3-flash'), { input: 0.15, cached: 0.03, cacheWrite: 0.15, output: 0.5 })
  assert.deepEqual(lookupModelPrice('glm-5.3'), { input: 1.4, cached: 0.26, cacheWrite: 1.4, output: 4.4 })
  assert.deepEqual(lookupModelPrice('minimax-m3.1-flash'), { input: 0.15, cached: 0.015, cacheWrite: 0.15, output: 0.6 })
  assert.deepEqual(lookupModelPrice('MiniMax-M3.1-Flash'), { input: 0.15, cached: 0.015, cacheWrite: 0.15, output: 0.6 })
  assert.deepEqual(lookupModelPrice('minimax-m3.1'), { input: 0.3, cached: 0.03, cacheWrite: 0.3, output: 1.2 })
})
