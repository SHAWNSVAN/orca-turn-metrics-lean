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
import {
  HISTORY_PER_SOURCE_SESSION_CAP,
  HISTORY_SCAN_WINDOW_DAYS,
  buildUsageHistory,
  normalizeHistoryRange,
  toLocalDateKey
} from '../src/history.ts'
import { buildStatusBarTooltip } from '../src/i18n.ts'
import { computePricingCoverage } from '../src/pricing.ts'
import {
  STATUS_BAR_TEXT_MAX_LEN,
  STATUS_BAR_TOOLTIP_MAX_LEN,
  formatStatusBarText,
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
  const csv7d = h.ui.buildHistoryCsv(hist7d, { valueDisplayMode: 'api-value', lang: 'en' })
  assert.ok(csv7d.startsWith('\uFEFF'))
  const rows7d = parseCsvRows(csv7d)
  const header = rows7d[0]
  const typeIdx = header.indexOf('row_type')
  const nameIdx = header.indexOf('name')
  const tokIdx = header.indexOf('total_tokens')
  const dailyRows = rows7d.slice(1).filter((r) => r[typeIdx] === 'daily')
  const modelRows = rows7d.slice(1).filter((r) => r[typeIdx] === 'model')
  const summaryRow = rows7d.slice(1).find((r) => r[typeIdx] === 'summary')!
  assert.equal(dailyRows.length, 7)
  assert.equal(
    dailyRows.reduce((s, r) => s + Number(r[tokIdx]), 0),
    1_000
  )
  assert.equal(modelRows.length, 1)
  assert.equal(modelRows[0][nameIdx], 'claude-sonnet-4-5')
  assert.equal(Number(modelRows[0][tokIdx]), 1_000)
  assert.equal(Number(summaryRow[tokIdx]), 1_000)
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
  const rows7d = parseCsvRows(h.ui.buildHistoryCsv(hist7d, { valueDisplayMode: 'tokens-only' }))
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
  assert.equal(h.getEl('hCostSub').textContent, 'No public rates')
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

  // Models list displays "— Unpriced" for the custom model
  const modelCards = h.getEl('modelList').children
  const customCard = modelCards.find((c: any) => c._refs?.title?.textContent === 'my-local-llama-custom')
  assert.ok(customCard)
  const visibleCustomCardText = customCard._refs.statsWrap.innerHTML.replace(/<[^>]+>/g, '')
  assert.match(visibleCustomCardText, /— Unpriced/)
  assert.doesNotMatch(visibleCustomCardText, /\$0\.00/)

  // ZH check
  h.ui.applyPanelLanguage('zh', 'zh')
  h.ui.renderHistory(histPartial, { immediate: true })
  assert.equal(h.getEl('hCostSub').textContent, '覆盖 80% 用量 · 1 个模型无单价')
  assert.match(customCard._refs.statsWrap.innerHTML, /— 无公开单价/)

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

  const resSaved = await sidebar.ui.exportHistoryCsv()
  assert.equal(resSaved.status, 'saved')
  assert.equal(resSaved.method, 'files.saveAs')
  assert.equal(saveAsCalls.length, 1)
  assert.equal(saveAsCalls[0].mimeType, 'text/csv;charset=utf-8')
  assert.match(saveAsCalls[0].suggestedName, /^orca-turn-metrics-7d-\d{4}-\d{2}-\d{2}\.csv$/)
  assert.ok(saveAsCalls[0].data.startsWith('\uFEFF'))
  assert.equal(sidebar.getEl('exportFeedback').textContent, 'Exported CSV')

  const parsedApi = parseCsvRows(saveAsCalls[0].data)
  assert.ok(parsedApi[0].includes('est_api_value_usd'))
  assert.ok(parsedApi[0].includes('pricing_coverage_pct'))
  const modelRow = parsedApi.find((r) => r[0] === 'model')!
  const projectRow = parsedApi.find((r) => r[0] === 'project')!
  assert.equal(modelRow[2], "'+evil-model", 'formula prefix neutralized in model name')
  assert.equal(projectRow[2], `'=CMD("calc"),"quoted"`, 'formula prefix & quotes escaped cleanly')
  // Unpriced model leaves est_api_value_usd empty (never 0) and coverage 0
  const usdIdx = parsedApi[0].indexOf('est_api_value_usd')
  const covIdx = parsedApi[0].indexOf('pricing_coverage_pct')
  assert.equal(modelRow[usdIdx], '')
  assert.equal(modelRow[covIdx], '0')

  // Cancelled save dialog shows no error
  nextStatus = 'cancelled'
  const resCancel = await sidebar.ui.exportHistoryCsv()
  assert.equal(resCancel.status, 'cancelled')

  // 2. Popover path uses Blob download fallback & omits cost columns in Tokens Only mode
  const popover = createPanelHarness({ isPopover: true, lang: 'en' })
  popover.ui.renderHistory(hist, { immediate: true })
  await popover.ui.setValueDisplayMode('tokens-only')
  const resBlob = await popover.ui.exportHistoryCsv()
  assert.equal(resBlob.status, 'saved')
  assert.equal(resBlob.method, 'blob')
  assert.equal(popover.blobDownloads.length, 1)
  const parsedTokOnly = parseCsvRows(popover.blobDownloads[0].text)
  assert.ok(!parsedTokOnly[0].includes('est_api_value_usd'))
  assert.ok(!parsedTokOnly[0].includes('pricing_coverage_pct'))
})

test('v1.9.0 Deliverable 4: manifest version 1.9.0, zero new capabilities, honest 365d/400 cap, EN/ZH parity & 64/256 bounds', () => {
  const repoDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
  const manifest = JSON.parse(fs.readFileSync(path.join(repoDir, 'orca-plugin.json'), 'utf8'))
  const pkg = JSON.parse(fs.readFileSync(path.join(repoDir, 'package.json'), 'utf8'))

  assert.equal(manifest.version, '1.9.0')
  assert.equal(pkg.version, '1.9.0')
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

    // Verify CSV excludes them from daily/summary totals and lists unattributed row
    const h = createPanelHarness({ lang: 'en' })
    const hist7d = buildUsageHistory([sessA], '7d', now)
    const rows = parseCsvRows(h.ui.buildHistoryCsv(hist7d, { valueDisplayMode: 'api-value', lang: 'en' }))
    const tokIdx = rows[0].indexOf('total_tokens')
    const summaryRow = rows.find((r) => r[0] === 'summary')!
    const unattrRow = rows.find((r) => r[0] === 'unattributed')!
    assert.equal(Number(summaryRow[tokIdx]), 0)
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
    const rows = parseCsvRows(h.ui.buildHistoryCsv(histCombined, { valueDisplayMode: 'tokens-only' }))
    const turnsIdx = rows[0].indexOf('turns')
    const todayRow = rows.find((r) => r[0] === 'daily' && r[1] === todayKey)!
    const modelRow = rows.find((r) => r[0] === 'model')!
    const projectRow = rows.find((r) => r[0] === 'project')!
    const summaryRow = rows.find((r) => r[0] === 'summary')!
    assert.equal(Number(todayRow[turnsIdx]), 6)
    assert.equal(Number(modelRow[turnsIdx]), 6)
    assert.equal(Number(projectRow[turnsIdx]), 6)
    assert.equal(Number(summaryRow[turnsIdx]), 6)
  })
})
