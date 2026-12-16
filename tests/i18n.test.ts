import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import vm from 'node:vm'
import {
  buildStatusBarTooltip,
  detectLanguageFromLocale,
  detectSystemLocale,
  formatRelativeTime,
  nextLanguagePreference,
  normalizeLanguage,
  resolveEffectiveHostLocale,
  resolveLanguage
} from '../src/i18n.ts'
import { createPopoverController } from '../src/popover.ts'
import {
  ALL_SOURCES,
  STATUS_BAR_TEXT_MAX_LEN,
  STATUS_BAR_TOOLTIP_MAX_LEN,
  formatStatusBarText,
  type MetricsStatePayload,
  type SessionMetrics
} from '../src/protocol.ts'
import activate, { deactivate } from '../src/worker.ts'

const CJK_RE = /[\u4e00-\u9fff\u3000-\u303f\uff00-\uffef]/

function makeSession(overrides: Partial<SessionMetrics> = {}): SessionMetrics {
  return {
    key: 'claude:s1',
    source: 'claude',
    sessionId: 'sess-1',
    title: 'Fix login redirect',
    model: 'claude-sonnet-4-5',
    updatedAt: Date.now(),
    running: false,
    turnCount: 5,
    totals: {
      input: 2200,
      cached: 10000,
      cacheWrite: 0,
      output: 200,
      reasoning: 0,
      totalTokens: 12400,
      cachePct: 82
    },
    latestTurn: {
      turnIndex: 5,
      startedAt: 1000,
      endedAt: 5000,
      input: 500,
      cached: 2000,
      cacheWrite: 0,
      output: 200,
      reasoning: 0,
      ttftMs: 1200,
      genMs: 2941,
      durMs: 4141,
      tps: 68,
      live: false
    },
    latestContext: null,
    avgTps: 68,
    avgTtftMs: 1200,
    turns: [],
    ...overrides
  }
}

function loadPanelI18n(): any {
  const filePath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'panel', 'i18n.js')
  const code = fs.readFileSync(filePath, 'utf8')
  const sandbox: Record<string, unknown> = { globalThis: {} }
  sandbox.globalThis = sandbox
  sandbox.window = sandbox
  vm.runInNewContext(code, sandbox, { filename: 'panel/i18n.js' })
  return sandbox.TurnMetricsI18n
}

test('language normalization, locale detection, and cycling work accurately', () => {
  assert.equal(normalizeLanguage('auto'), 'auto')
  assert.equal(normalizeLanguage('zh'), 'zh')
  assert.equal(normalizeLanguage('en'), 'en')
  assert.equal(normalizeLanguage('fr'), 'auto')
  assert.equal(normalizeLanguage(null), 'auto')

  assert.equal(detectLanguageFromLocale('zh'), 'zh')
  assert.equal(detectLanguageFromLocale('zh-CN'), 'zh')
  assert.equal(detectLanguageFromLocale('zh-Hans-CN'), 'zh')
  assert.equal(detectLanguageFromLocale('zh-Hant-TW'), 'zh')
  assert.equal(detectLanguageFromLocale('zh_CN.UTF-8'), 'zh')
  assert.equal(detectLanguageFromLocale('en-US'), 'en')
  assert.equal(detectLanguageFromLocale('en-GB'), 'en')
  assert.equal(detectLanguageFromLocale('ja-JP'), 'en')
  assert.equal(detectLanguageFromLocale(''), 'en')

  assert.equal(resolveLanguage('en', 'zh-CN'), 'en')
  assert.equal(resolveLanguage('zh', 'en-US'), 'zh')
  assert.equal(resolveLanguage('auto', 'zh-CN', 'en-US'), 'zh')
  assert.equal(resolveLanguage('auto', 'en-US', 'zh-CN'), 'en')
  assert.equal(resolveLanguage('auto', '', 'zh-TW'), 'zh')
  assert.equal(resolveLanguage('auto', null, 'fr-FR'), 'en')

  // First click from auto always switches immediately to the opposite language
  assert.equal(nextLanguagePreference('auto', 'zh'), 'en')
  assert.equal(nextLanguagePreference('en', 'zh'), 'zh')
  assert.equal(nextLanguagePreference('zh', 'zh'), 'auto')

  assert.equal(nextLanguagePreference('auto', 'en'), 'zh')
  assert.equal(nextLanguagePreference('zh', 'en'), 'en')
  assert.equal(nextLanguagePreference('en', 'en'), 'auto')
})

test('status bar and tooltip format cleanly in English and Chinese with zero CJK in English', () => {
  const s = makeSession()

  const enBar = formatStatusBarText(s, 'session', false, 'en')
  assert.equal(enBar, '12.4k tokens • 82% cache │ 5 turns │ TTFT 1.2s │ 68.0 tok/s')
  assert.doesNotMatch(enBar, CJK_RE)

  const enBarSingle = formatStatusBarText(makeSession({ turnCount: 1 }), 'session', true, 'en')
  assert.equal(enBarSingle, '[CC] 12.4k tokens • 82% cache │ 1 turn │ TTFT 1.2s │ 68.0 tok/s')
  assert.doesNotMatch(enBarSingle, CJK_RE)

  const enIdle = formatStatusBarText(null, 'session', false, 'en')
  assert.equal(enIdle, '0 tokens • 0% cache │ 0 turns │ TTFT -- │ -- tok/s')
  assert.doesNotMatch(enIdle, CJK_RE)

  const zhBar = formatStatusBarText(s, 'session', false, 'zh')
  assert.equal(zhBar, '12.4k tokens • 82% 缓存 │ 5 回合 │ TTFT 1.2s │ 68.0 tok/s')

  const zhIdle = formatStatusBarText(null, 'session', false, 'zh')
  assert.equal(zhIdle, '0 tokens • 0% 缓存 │ 0 回合 │ TTFT -- │ -- tok/s')

  const enTipActive = buildStatusBarTooltip(s, 'session', 'workspace-recent', 'sidebar', 'demo', 'en')
  assert.match(enTipActive, /Claude Code · claude-sonnet-4-5 \| In 2\.2k \/ Cache 10\.0k \/ Out 200 · Avg 68\.0 tok\/s · Click to toggle panel/)
  assert.doesNotMatch(enTipActive, CJK_RE)

  const enTipPopover = buildStatusBarTooltip(null, 'session', 'workspace-empty', 'popover', 'my-ws', 'en')
  assert.equal(enTipPopover, 'No turns yet (my-ws) · Click to toggle popover')
  assert.doesNotMatch(enTipPopover, CJK_RE)

  const enTipEmptyChat = buildStatusBarTooltip(null, 'session', 'empty-chat', 'sidebar', 'osprey', 'en')
  assert.equal(enTipEmptyChat, 'New chat (osprey) — send a message to start tracking · Click to toggle panel')
  assert.doesNotMatch(enTipEmptyChat, CJK_RE)

  const zhTipEmptyChat = buildStatusBarTooltip(null, 'session', 'empty-chat', 'sidebar', 'osprey', 'zh')
  assert.match(zhTipEmptyChat, /新建对话（osprey），发送首条消息后开始统计/)

  const enTipNone = buildStatusBarTooltip(null, 'session', 'global-fallback', 'sidebar', undefined, 'en')
  assert.equal(enTipNone, 'No recent session detected · Click to toggle panel')
  assert.doesNotMatch(enTipNone, CJK_RE)

  const zhTipActive = buildStatusBarTooltip(s, 'session', 'workspace-recent', 'popover', 'demo', 'zh')
  assert.match(zhTipActive, /入 2\.2k \/ 缓 10\.0k \/ 出 200/)
  assert.match(zhTipActive, /点击展开\/收起上方浮窗/)
})

test('relative time formatting works in English and Chinese', () => {
  const now = 1_700_000_000_000
  assert.equal(formatRelativeTime(null, 'en', now), '--')
  assert.equal(formatRelativeTime(now - 3_000, 'en', now), 'just now')
  assert.equal(formatRelativeTime(now - 25_000, 'en', now), '25s ago')
  assert.equal(formatRelativeTime(now - 5 * 60_000, 'en', now), '5m ago')
  assert.equal(formatRelativeTime(now - 3 * 3_600_000, 'en', now), '3h ago')
  assert.equal(formatRelativeTime(now - 2 * 86_400_000, 'en', now), '2d ago')

  assert.equal(formatRelativeTime(now - 3_000, 'zh', now), '刚刚')
  assert.equal(formatRelativeTime(now - 25_000, 'zh', now), '25秒前')
  assert.equal(formatRelativeTime(now - 5 * 60_000, 'zh', now), '5分钟前')
  assert.equal(formatRelativeTime(now - 3 * 3_600_000, 'zh', now), '3小时前')
  assert.equal(formatRelativeTime(now - 2 * 86_400_000, 'zh', now), '2天前')
})

test('panel i18n dictionary has matching keys and zero CJK characters in English outputs', () => {
  const i18n = loadPanelI18n()
  assert.ok(i18n && i18n.DICT)

  const zhKeys = Object.keys(i18n.DICT.zh).sort()
  const enKeys = Object.keys(i18n.DICT.en).sort()
  assert.deepEqual(enKeys, zhKeys)

  const collectStrings = (obj: unknown, out: string[] = []): string[] => {
    if (typeof obj === 'string') {
      out.push(obj)
    } else if (Array.isArray(obj)) {
      for (const item of obj) collectStrings(item, out)
    } else if (obj && typeof obj === 'object') {
      for (const v of Object.values(obj)) collectStrings(v, out)
    }
    return out
  }

  for (const nestedKey of ['followMode', 'themeLabels', 'themeTitles']) {
    assert.deepEqual(
      Object.keys(i18n.DICT.en[nestedKey]).sort(),
      Object.keys(i18n.DICT.zh[nestedKey]).sort()
    )
  }

  const enStrings = collectStrings(i18n.DICT.en)
  assert.ok(enStrings.length > 50)
  for (const s of enStrings) {
    assert.doesNotMatch(s, CJK_RE, `Stray CJK found in English dictionary string: ${s}`)
  }

  // Test every dynamic English formatter for zero stray CJK
  const now = 1_700_000_000_000
  const dynamicOutputs = [
    i18n.formatRelativeTime(now - 2000, 'en', now),
    i18n.formatRelativeTime(now - 45_000, 'en', now),
    i18n.formatRelativeTime(now - 5 * 60_000, 'en', now),
    i18n.formatRelativeTime(now - 4 * 3_600_000, 'en', now),
    i18n.formatRelativeTime(now - 3 * 86_400_000, 'en', now),
    i18n.formatCacheShort(82, 'en'),
    i18n.formatTurnsShort(0, 'en'),
    i18n.formatTurnsShort(1, 'en'),
    i18n.formatTurnsShort(5, 'en'),
    i18n.formatSessionsTurns(1, 1, 'en'),
    i18n.formatSessionsTurns(4, 12, 'en'),
    i18n.formatStreakDays(7, 'en'),
    i18n.formatHeatmapSummary('all', '1.2M', 15, 'en'),
    i18n.formatHeatmapSummary('90d', '500k', 1, 'en'),
    i18n.formatHeatmapSummary('30d', '100k', 10, 'en'),
    i18n.formatHeatmapSummary('7d', '20k', 3, 'en'),
    i18n.formatHeatmapDayTip({ date: '2026-12-11', totalTokens: 5000, sessions: 1, turns: 3 }, '5.0k', 'en'),
    i18n.formatHeatmapDayTip({ date: '2026-12-11', totalTokens: 0, sessions: 0, turns: 0 }, '0', 'en'),
    i18n.formatHeatmapDayTitle({ date: '2026-12-11', totalTokens: 5000, sessions: 2, turns: 1 }, '5.0k', 'en'),
    i18n.formatOtherBucket(3, 'en'),
    i18n.formatTurnSummary(10, 24, 'en'),
    i18n.formatSessionCount(0, 'en'),
    i18n.formatSessionCount(1, 'en'),
    i18n.formatSessionCount(8, 'en'),
    i18n.formatEmptyWorkspaceTitle('alpha', 'en'),
    i18n.formatEmptyWorkspaceTitle('', 'en'),
    i18n.formatSessionMeta('12.4k', 82, 5, '68.0 tok/s', 'en'),
    i18n.formatLangButton('auto', 'en', 'en').label,
    i18n.formatLangButton('auto', 'en', 'en').title,
    i18n.formatLangButton('en', 'en', 'zh').label,
    i18n.formatLangButton('en', 'en', 'zh').title,
    i18n.formatLangButton('en', 'en', 'en').title,
    i18n.formatDurationShort(42_000, { includeSecondsUnderTenMin: true, roundUp: true, lang: 'en' }),
    i18n.formatDurationShort(192_000, { includeSecondsUnderTenMin: true, roundUp: true, lang: 'en' }),
    i18n.formatDurationShort(86_400_000, { lang: 'en' }),
    i18n.formatCacheStatusText('running', 300_000, 0, 'en'),
    i18n.formatCacheStatusText('warm', 192_000, 108_000, 'en'),
    i18n.formatCacheStatusText('expiring', 42_000, 258_000, 'en'),
    i18n.formatCacheStatusText('cold', 0, 720_000, 'en'),
    i18n.formatCacheStatusText('cold', 0, 86_400_000, 'en'),
    i18n.formatCacheTtlNote(10, true, 120, 'en'),
    i18n.formatCacheTtlNote(15, false, 0, 'en'),
    i18n.formatCacheConfigTitle(10, true, 120, 'en'),
    i18n.formatCacheConfigTitle(15, false, 0, 'en'),
    i18n.formatCacheAdviceCompact(120, 'en'),
    i18n.formatCacheResend('running', '61.7k', 'en'),
    i18n.formatCacheResend('warm', '61.7k', 'en'),
    i18n.formatCacheResend('expiring', '61.7k', 'en'),
    i18n.formatCacheResend('cold', '61.7k', 'en'),
    i18n.formatCacheCostCompare('running', '$0.18', '$0.02', 'en'),
    i18n.formatCacheCostCompare('warm', '$0.18', '$0.02', 'en'),
    i18n.formatCacheCostCompare('expiring', '$0.18', '$0.02', 'en'),
    i18n.formatCacheCostCompare('cold', '$0.18', '$0.02', 'en'),
    i18n.formatTurnColdBadge('58.4k', 'en'),
    i18n.formatTurnColdTitle('58.4k', 'en'),
    i18n.formatTurnMissSummary(1, '58.4k', 'en'),
    i18n.formatTurnMissSummary(2, '112.4k', 'en'),
    i18n.formatTurnMissSummaryTitle(2, '112.4k', 'en'),
    i18n.formatTurnDeltaTitle(38_500, '+38.5k', 'en'),
    i18n.formatTurnDeltaTitle(-48_200, '-48.2k', 'en'),
    i18n.formatContextWindowUsage('80.5k', '200.0k', 40),
    i18n.formatContextWindowTitle('80.5k', '200.0k', 40, 'en'),
    i18n.formatControlsSummary('session', 'full', 'en'),
    i18n.formatControlsSummary('context', 'custom', 'en'),
    i18n.formatReasoningSummary('3.2k', 64, 'en'),
    i18n.formatReasoningSummaryTitle('3.2k', '5.0k', 64, 'en'),
    i18n.formatTurnReasoningBadge('1.2k', 48, 'en'),
    i18n.formatTurnReasoningTitle('1.2k', '2.5k', 48, 'en'),
    i18n.translateProjectName('__unassigned__', '未归属项目', 'en'),
    i18n.translateModelName('未知模型', 'en'),
    i18n.translateSessionTitle('未命名会话', 'sess-1', 'en'),
    i18n.translateSessionTitle('用户消息', 'sess-1', 'en')
  ]

  for (const out of dynamicOutputs) {
    assert.doesNotMatch(out, CJK_RE, `Stray CJK found in English formatted output: ${out}`)
  }

  assert.equal(i18n.translateProjectName('__unassigned__', '未归属项目', 'en'), 'Unassigned')
  assert.equal(i18n.translateProjectName('__unassigned__', '未归属项目', 'zh'), '未归属项目')
  assert.equal(i18n.translateModelName('未知模型', 'en'), 'Unknown model')
  assert.equal(i18n.translateSessionTitle('未命名会话', 's1', 'en'), 'Untitled Session')
  assert.equal(i18n.translateSessionTitle('用户消息', 's1', 'en'), 'User message')
})

test('worker setLanguage and reportHostLocale RPCs sync settings, status bar, and panel state', async () => {
  const settingsStore: Record<string, unknown> = {
    language: 'auto',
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
  const postedEvents: Array<{ event: string; payload: any }> = []
  const statusUpdates: Array<{ text?: string; tooltip?: string }> = []

  const mockOrca: any = {
    api: { major: 1, minor: 10 },
    settings: {
      get: async () => ({ ...settingsStore }),
      set: async (k: string, v: unknown) => {
        settingsStore[k] = v
      },
      onDidChange: () => ({ dispose() {} })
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
    commands: {
      register: () => ({ dispose() {} })
    },
    events: {
      on: () => ({ dispose() {} })
    },
    host: {
      has: (method: string) => method === 'statusBar.update',
      call: async (method: string, params: any) => {
        if (method === 'statusBar.update') {
          statusUpdates.push({ text: params.text, tooltip: params.tooltip })
        }
        return { ok: true }
      }
    },
    log: () => undefined
  }

  activate(mockOrca)
  try {
    const getState = rpcHandlers.get('getState')!
    const setLanguage = rpcHandlers.get('setLanguage')!
    const reportHostLocale = rpcHandlers.get('reportHostLocale')!
    assert.ok(getState && setLanguage && reportHostLocale)

    const initial = (await getState(undefined)) as MetricsStatePayload
    assert.equal(initial.config.language, 'auto')
    assert.ok(initial.resolvedLanguage === 'en' || initial.resolvedLanguage === 'zh')

    // Host reports en-US -> auto resolves to en and updates status bar + broadcasts
    const hostEn = (await reportHostLocale({ locale: 'en-US' })) as { ok: boolean; resolvedLanguage: string }
    assert.equal(hostEn.ok, true)
    assert.equal(hostEn.resolvedLanguage, 'en')
    const afterEn = (await getState(undefined)) as MetricsStatePayload
    assert.equal(afterEn.resolvedLanguage, 'en')
    assert.match(afterEn.statusBarText, /0% cache │ 0 turns/)
    assert.doesNotMatch(afterEn.statusBarText, CJK_RE)

    // Explicit setLanguage -> zh persists to settings and updates status bar immediately
    const zhState = (await setLanguage({ language: 'zh' })) as MetricsStatePayload
    assert.equal(settingsStore.language, 'zh')
    assert.equal(zhState.config.language, 'zh')
    assert.equal(zhState.resolvedLanguage, 'zh')
    assert.match(zhState.statusBarText, /0% 缓存 │ 0 回合/)

    // Explicit setLanguage -> en persists to settings and updates status bar & tooltip with zero CJK
    const enState = (await setLanguage({ language: 'en' })) as MetricsStatePayload
    assert.equal(settingsStore.language, 'en')
    assert.equal(enState.config.language, 'en')
    assert.equal(enState.resolvedLanguage, 'en')
    assert.match(enState.statusBarText, /0% cache │ 0 turns/)
    assert.doesNotMatch(enState.statusBarText, CJK_RE)
    const lastBarUpdate = statusUpdates[statusUpdates.length - 1]
    assert.ok(lastBarUpdate?.text && lastBarUpdate?.tooltip)
    assert.doesNotMatch(lastBarUpdate.text, CJK_RE)
    assert.doesNotMatch(lastBarUpdate.tooltip, CJK_RE)

    // Reporting zh-CN while explicit language is 'en' must NOT override 'en'
    const hostZh = (await reportHostLocale({ locale: 'zh-CN' })) as { ok: boolean; resolvedLanguage: string }
    assert.equal(hostZh.resolvedLanguage, 'en')

    // Switching back to 'auto' immediately picks up the remembered zh-CN host locale
    const autoState = (await setLanguage({ language: 'auto' })) as MetricsStatePayload
    assert.equal(settingsStore.language, 'auto')
    assert.equal(autoState.config.language, 'auto')
    assert.equal(autoState.resolvedLanguage, 'zh')
    assert.match(autoState.statusBarText, /0% 缓存 │ 0 回合/)

    assert.ok(postedEvents.some((e) => e.event === 'metrics.updated' && e.payload?.resolvedLanguage === 'en'))
    assert.ok(postedEvents.some((e) => e.event === 'metrics.updated' && e.payload?.resolvedLanguage === 'zh'))
  } finally {
    deactivate()
  }
})

function createMockPanelRuntime(opts: {
  search: string
  navigatorLanguage: string
  orcaLocale?: string
  rpcHandler: (name: string, input: any) => Promise<any>
}) {
  const repoDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
  const i18nCode = fs.readFileSync(path.join(repoDir, 'panel', 'i18n.js'), 'utf8')
  const appCode = fs.readFileSync(path.join(repoDir, 'panel', 'app.js'), 'utf8')

  const makeNode = (id = '') => {
    const attrs = new Map<string, string>()
    const listeners = new Map<string, Array<(ev: any) => unknown>>()
    const classes = new Set<string>()
    const node: any = {
      id,
      textContent: '',
      innerHTML: '',
      title: '',
      checked: false,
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
      querySelectorAll: () => [],
      querySelector: () => makeNode(),
      appendChild: (c: any) => {
        node.children.push(c)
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
  docEl.lang = 'en'

  const sseEventListeners = new Map<string, Array<(ev: { data: string }) => void>>()
  class MockEventSource {
    url: string
    constructor(url: string) {
      this.url = url
    }
    addEventListener(name: string, fn: (ev: { data: string }) => void) {
      const list = sseEventListeners.get(name) || []
      list.push(fn)
      sseEventListeners.set(name, list)
    }
    close() {}
  }

  const windowListeners = new Map<string, Array<(ev: any) => void>>()
  const storage = new Map<string, string>()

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
    requestAnimationFrame: (fn: () => void) => fn(),
    EventSource: MockEventSource,
    navigator: {
      language: opts.navigatorLanguage,
      languages: [opts.navigatorLanguage],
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
      visibilityState: 'visible',
      body: makeNode('body'),
      getElementById: getEl,
      querySelectorAll: () => [],
      createElement: () => makeNode()
    },
    fetch: async (_url: string, init: any) => {
      const body = JSON.parse(init.body)
      const output = await opts.rpcHandler(body.name, body.input)
      return {
        json: async () => ({ ok: true, output })
      }
    },
    addEventListener: (ev: string, fn: (e: any) => void) => {
      const list = windowListeners.get(ev) || []
      list.push(fn)
      windowListeners.set(ev, list)
    },
    location: { search: opts.search },
    innerWidth: 860,
    innerHeight: 590,
    close: () => undefined
  }
  if (opts.orcaLocale !== undefined) {
    sandbox.orca = {
      locale: opts.orcaLocale,
      on: () => ({ dispose() {} }),
      plugin: {
        on: () => ({ dispose() {} }),
        request: (name: string, input: any) => opts.rpcHandler(name, input)
      }
    }
  }
  sandbox.window = sandbox
  sandbox.globalThis = sandbox

  vm.runInNewContext(i18nCode, sandbox, { filename: 'panel/i18n.js' })
  vm.runInNewContext(appCode, sandbox, { filename: 'panel/app.js' })

  return {
    sandbox,
    docEl,
    getEl,
    emitSse: (event: string, payload: unknown) => {
      for (const fn of sseEventListeners.get(event) || []) {
        fn({ data: JSON.stringify(payload) })
      }
    }
  }
}

test('resolveEffectiveHostLocale falls back to system locale and popover URL always includes hostLocale', async () => {
  assert.equal(resolveEffectiveHostLocale('en-US', { LC_ALL: 'zh_CN.UTF-8' }), 'en-US')
  assert.equal(resolveEffectiveHostLocale(null, { LC_ALL: 'en_US.UTF-8' }), 'en_US.UTF-8')
  assert.equal(resolveEffectiveHostLocale('', { LANG: 'zh_CN.UTF-8' }), 'zh_CN.UTF-8')
  assert.equal(resolveEffectiveHostLocale(null), detectSystemLocale())

  const panelDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'panel')
  let launchedUrl = ''
  const ctrl = createPopoverController({
    panelDir,
    getLocale: () => ({
      language: 'auto',
      hostLocale: resolveEffectiveHostLocale(null, { LC_ALL: 'en_US.UTF-8' })
    }),
    rpc: async () => ({}),
    launcher: ({ url }) => {
      launchedUrl = url
    }
  })
  try {
    const res = await ctrl.open()
    assert.equal(res.ok, true)
    const u = new URL(launchedUrl)
    assert.equal(u.searchParams.get('lang'), 'auto')
    assert.equal(u.searchParams.get('hostLocale'), 'en_US.UTF-8')
  } finally {
    await ctrl.dispose()
  }
})

test('popover auto mode mismatch uses worker resolvedLanguage for tooltip/first-click toggle and persists locale.host SSE updates', async () => {
  let langPref: 'auto' | 'zh' | 'en' = 'auto'
  let workerHostLocale = 'en-US'
  const rpcCalls: Array<{ name: string; input: any }> = []

  const makeState = () => {
    const resolvedLanguage = resolveLanguage(langPref, workerHostLocale)
    return {
      updatedAt: Date.now(),
      focusedWorkspace: null,
      config: {
        clickOpenMode: 'popover',
        defaultPanelTab: 'live',
        popoverAutoClose: true,
        tokenScope: 'session',
        panelTheme: 'dark',
        language: langPref,
        showAgentPrefix: false
      },
      resolvedLanguage,
      selectedKey: null,
      pinnedKey: null,
      followMode: 'global-fallback',
      active: null,
      sessions: [],
      statusBarText: formatStatusBarText(null, 'session', false, resolvedLanguage),
      statusBarTone: 'neutral'
    }
  }

  // Popover URL intentionally omits hostLocale while navigator.language is zh-CN and worker resolves en
  const rt = createMockPanelRuntime({
    search: '?mode=popover&token=tok&wtag=TM-1&lang=auto',
    navigatorLanguage: 'zh-CN',
    rpcHandler: async (name, input) => {
      rpcCalls.push({ name, input })
      if (name === 'getState') return makeState()
      if (name === 'setLanguage') {
        langPref = input.language
        return makeState()
      }
      return {}
    }
  })

  await new Promise((r) => setTimeout(r, 20))

  // 1. After getState, UI is English and tooltip must offer switching to Chinese (NOT English)
  assert.equal(rt.docEl.dataset.lang, 'en')
  assert.equal(rt.getEl('langLabel').textContent, 'Auto')
  assert.match(rt.getEl('langBtn').title, /Auto \(English\) — click to switch to Chinese/)

  // 2. First click from auto MUST switch immediately to zh (not no-op to en)
  await rt.getEl('langBtn').dispatch('click')
  assert.equal(rt.docEl.dataset.lang, 'zh')
  assert.equal(rt.getEl('langLabel').textContent, '中文')
  assert.equal(rpcCalls[rpcCalls.length - 1].name, 'setLanguage')
  assert.equal(rpcCalls[rpcCalls.length - 1].input.language, 'zh')

  // 3. Second click -> en, third click -> auto (resolving back to worker's en)
  await rt.getEl('langBtn').dispatch('click')
  assert.equal(rt.docEl.dataset.lang, 'en')
  assert.equal(rt.getEl('langLabel').textContent, 'EN')
  await rt.getEl('langBtn').dispatch('click')
  assert.equal(rt.docEl.dataset.lang, 'en')
  assert.equal(rt.getEl('langLabel').textContent, 'Auto')

  // 4. locale.host SSE arriving with zh-CN in auto mode must switch to zh and NOT revert via stale lastState
  workerHostLocale = 'zh-CN'
  rt.emitSse('locale.host', { locale: 'zh-CN' })
  assert.equal(rt.docEl.dataset.lang, 'zh')
  assert.equal(rt.getEl('langLabel').textContent, '自动')
  assert.match(rt.getEl('langBtn').title, /自动跟随（中文）/)

  // 5. Switch to explicit 'en', then receive locale.host SSE with en-US -> stays 'en' and updates langBtn tooltip
  await rt.getEl('langBtn').dispatch('click')
  assert.equal(rt.docEl.dataset.lang, 'en')
  assert.equal(rt.getEl('langLabel').textContent, 'EN')
  assert.match(rt.getEl('langBtn').title, /click to switch to Chinese/)

  workerHostLocale = 'en-US'
  rt.emitSse('locale.host', { locale: 'en-US' })
  assert.equal(rt.docEl.dataset.lang, 'en')
  assert.match(rt.getEl('langBtn').title, /click to switch to Auto/)
})

test('sidebar startup awaits reportHostLocale before requesting initial getState', async () => {
  const order: string[] = []
  let hostLocale: string | null = null

  const rt = createMockPanelRuntime({
    search: '',
    navigatorLanguage: 'zh-CN',
    orcaLocale: 'en-US',
    rpcHandler: async (name, input) => {
      if (name === 'reportHostLocale') {
        order.push('reportHostLocale:start')
        await new Promise((r) => setTimeout(r, 25))
        hostLocale = input.locale
        order.push('reportHostLocale:done')
        return { ok: true, resolvedLanguage: resolveLanguage('auto', hostLocale) }
      }
      if (name === 'getState') {
        order.push(`getState:hostLocale=${hostLocale}`)
        const resolvedLanguage = resolveLanguage('auto', hostLocale, 'zh-CN')
        return {
          updatedAt: Date.now(),
          focusedWorkspace: null,
          config: {
            clickOpenMode: 'sidebar',
            defaultPanelTab: 'live',
            popoverAutoClose: true,
            tokenScope: 'session',
            panelTheme: 'dark',
            language: 'auto',
            showAgentPrefix: false
          },
          resolvedLanguage,
          selectedKey: null,
          pinnedKey: null,
          followMode: 'global-fallback',
          active: null,
          sessions: [],
          statusBarText: formatStatusBarText(null, 'session', false, resolvedLanguage),
          statusBarTone: 'neutral'
        }
      }
      return { ok: true }
    }
  })

  await new Promise((r) => setTimeout(r, 60))

  assert.deepEqual(order, [
    'reportHostLocale:start',
    'reportHostLocale:done',
    'getState:hostLocale=en-US'
  ])
  assert.equal(rt.docEl.dataset.lang, 'en')
})

test('status bar text strictly stays within Orca 64-char limit across English/Chinese with prefix and large metrics', () => {
  // Exact regression case: [AGY] + 233.8k + 99% cache + 31 turns + TTFT 5.5s + 302.6 tok/s
  // Previously produced 68 chars in English, causing Orca statusBar.update to reject with invalid_params
  // and leaving the green status bar frozen on the previous 62-char Chinese text.
  const agyLive = makeSession({
    key: 'antigravity:agy-live',
    source: 'antigravity',
    running: true,
    turnCount: 31,
    totals: {
      input: 1_440_000,
      cached: 17_500_000,
      cacheWrite: 0,
      output: 77_100,
      reasoning: 0,
      totalTokens: 19_017_100,
      cachePct: 92
    },
    latestContext: {
      input: 2300,
      cached: 231_000,
      cacheWrite: 0,
      output: 500,
      reasoning: 0,
      totalTokens: 233_800,
      cachePct: 99
    },
    latestTurn: {
      turnIndex: 31,
      startedAt: 1000,
      endedAt: 8000,
      input: 2300,
      cached: 231_000,
      cacheWrite: 0,
      output: 500,
      reasoning: 0,
      ttftMs: 5500,
      genMs: 1652,
      durMs: 7152,
      tps: 302.6,
      live: false
    },
    avgTtftMs: 6400,
    avgTps: 172.1
  })

  const enAgy = formatStatusBarText(agyLive, 'context', true, 'en')
  assert.ok(
    enAgy.length <= STATUS_BAR_TEXT_MAX_LEN,
    `Expected <= ${STATUS_BAR_TEXT_MAX_LEN} chars, got ${enAgy.length}: ${enAgy}`
  )
  assert.equal(enAgy, '[AGY] 233.8k tok • 99% cache │ 31 turns │ TTFT 5.5s │ 302.6 t/s')
  assert.doesNotMatch(enAgy, CJK_RE)

  const zhAgy = formatStatusBarText(agyLive, 'context', true, 'zh')
  assert.ok(zhAgy.length <= STATUS_BAR_TEXT_MAX_LEN, `Got ${zhAgy.length}: ${zhAgy}`)

  // Exhaustive matrix across all 7 agents, scopes, prefixes, languages, and extreme values
  const extremeSession = makeSession({
    turnCount: 9999,
    totals: {
      input: 500_000_000,
      cached: 750_000_000,
      cacheWrite: 0,
      output: 25_000_000,
      reasoning: 0,
      totalTokens: 1_275_000_000,
      cachePct: 100
    },
    latestContext: {
      input: 0,
      cached: 999_900_000,
      cacheWrite: 0,
      output: 0,
      reasoning: 0,
      totalTokens: 999_900_000,
      cachePct: 100
    },
    latestTurn: {
      turnIndex: 9999,
      startedAt: 1000,
      endedAt: 130_000,
      input: 1000,
      cached: 999_000,
      cacheWrite: 0,
      output: 5000,
      reasoning: 0,
      ttftMs: 125_400,
      genMs: 3665,
      durMs: 129_065,
      tps: 1364.1,
      live: true
    },
    avgTtftMs: 125_400,
    avgTps: 1364.1
  })

  for (const source of ALL_SOURCES) {
    const s = { ...extremeSession, source }
    for (const scope of ['session', 'turn', 'context'] as const) {
      for (const prefix of [false, true]) {
        for (const lang of ['en', 'zh'] as const) {
          const out = formatStatusBarText(s, scope, prefix, lang)
          assert.ok(
            out.length <= STATUS_BAR_TEXT_MAX_LEN,
            `Overflow (${out.length} > ${STATUS_BAR_TEXT_MAX_LEN}) for ${source}/${scope}/prefix=${prefix}/${lang}: ${out}`
          )
          assert.doesNotMatch(out, /[\r\n]/)
          if (lang === 'en') {
            assert.doesNotMatch(out, CJK_RE, `Stray CJK in English status bar: ${out}`)
          }
        }
      }
    }
  }
})

test('status bar tooltip strictly stays within Orca 256-char limit even with huge model/workspace names', () => {
  const longModel = 'claude-ultra-super-long-model-name-'.repeat(10)
  const longWorkspace = 'very-long-workspace-display-name-'.repeat(10)
  const s = makeSession({ model: `${longModel}\nsecond-line` })

  for (const lang of ['en', 'zh'] as const) {
    const activeTip = buildStatusBarTooltip(s, 'session', 'workspace-active', 'sidebar', longWorkspace, lang)
    assert.ok(
      activeTip.length <= STATUS_BAR_TOOLTIP_MAX_LEN,
      `Active tooltip too long (${activeTip.length}): ${activeTip}`
    )
    assert.doesNotMatch(activeTip, /[\r\n]/)
    if (lang === 'en') {
      assert.doesNotMatch(activeTip, CJK_RE)
      assert.match(activeTip, /Click to toggle panel$/)
    }

    const emptyTip = buildStatusBarTooltip(null, 'session', 'workspace-empty', 'popover', `${longWorkspace}\nline2`, lang)
    assert.ok(
      emptyTip.length <= STATUS_BAR_TOOLTIP_MAX_LEN,
      `Empty tooltip too long (${emptyTip.length}): ${emptyTip}`
    )
    assert.doesNotMatch(emptyTip, /[\r\n]/)
    if (lang === 'en') {
      assert.doesNotMatch(emptyTip, CJK_RE)
      assert.match(emptyTip, /Click to toggle popover$/)
    }
  }
})

test('worker statusBar.update enforces Orca 64/256 host limits, switches to English immediately with prefix, and survives settings.onDidChange', async () => {
  const settingsStore: Record<string, unknown> = {
    language: 'zh',
    showAgentPrefix: true,
    tokenScope: 'context',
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
  const statusUpdates: Array<{ text: string; tooltip: string }> = []
  const logs: string[] = []

  const mockOrca: any = {
    api: { major: 1, minor: 10 },
    settings: {
      get: async () => ({ ...settingsStore }),
      set: async (k: string, v: unknown) => {
        settingsStore[k] = v
        for (const fn of settingsListeners) fn()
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
      has: (method: string) => method === 'statusBar.update',
      call: async (method: string, params: any) => {
        if (method === 'statusBar.update') {
          if (typeof params.text === 'string' && params.text.length > STATUS_BAR_TEXT_MAX_LEN) {
            throw new Error(`invalid_params: text exceeds ${STATUS_BAR_TEXT_MAX_LEN} chars (${params.text.length})`)
          }
          if (typeof params.tooltip === 'string' && params.tooltip.length > STATUS_BAR_TOOLTIP_MAX_LEN) {
            throw new Error(`invalid_params: tooltip exceeds ${STATUS_BAR_TOOLTIP_MAX_LEN} chars`)
          }
          statusUpdates.push({ text: params.text, tooltip: params.tooltip })
        }
        return { ok: true }
      }
    },
    log: (msg: string) => logs.push(msg)
  }

  activate(mockOrca)
  try {
    const getState = rpcHandlers.get('getState')!
    const setLanguage = rpcHandlers.get('setLanguage')!
    const refreshRpc = rpcHandlers.get('refresh')!

    const initial = (await getState(undefined)) as MetricsStatePayload
    assert.equal(initial.resolvedLanguage, 'zh')
    assert.match(initial.statusBarText, /0% 缓存/)

    // Switch to English: must update status bar immediately within 64 chars and stay English after onDidChange + refresh
    const enState = (await setLanguage({ language: 'en' })) as MetricsStatePayload
    assert.equal(enState.resolvedLanguage, 'en')
    assert.ok(enState.statusBarText.length <= STATUS_BAR_TEXT_MAX_LEN)
    assert.doesNotMatch(enState.statusBarText, CJK_RE)

    await new Promise((r) => setTimeout(r, 30))
    const afterRefresh = (await refreshRpc(undefined)) as MetricsStatePayload
    assert.equal(afterRefresh.resolvedLanguage, 'en')
    assert.doesNotMatch(afterRefresh.statusBarText, CJK_RE)

    const lastBar = statusUpdates[statusUpdates.length - 1]
    assert.ok(lastBar)
    assert.ok(lastBar.text.length <= STATUS_BAR_TEXT_MAX_LEN)
    assert.ok(lastBar.tooltip.length <= STATUS_BAR_TOOLTIP_MAX_LEN)
    assert.doesNotMatch(lastBar.text, CJK_RE)
    assert.doesNotMatch(lastBar.tooltip, CJK_RE)
    assert.equal(logs.length, 0, `Unexpected worker error logs: ${logs.join('; ')}`)

    // External settings change (e.g. from Orca Settings UI) updates status bar immediately
    settingsStore.language = 'zh'
    for (const fn of settingsListeners) fn()
    await new Promise((r) => setTimeout(r, 30))
    assert.match(statusUpdates[statusUpdates.length - 1].text, /0% 缓存/)

    settingsStore.language = 'en'
    for (const fn of settingsListeners) fn()
    await new Promise((r) => setTimeout(r, 30))
    assert.match(statusUpdates[statusUpdates.length - 1].text, /0% cache/)
    assert.doesNotMatch(statusUpdates[statusUpdates.length - 1].text, CJK_RE)
  } finally {
    deactivate()
  }
})
