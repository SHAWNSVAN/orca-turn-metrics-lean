const I18N = window.TurnMetricsI18n

const urlParams = new URLSearchParams(window.location.search)
const IS_POPOVER = urlParams.get('mode') === 'popover'
const POPOVER_TOKEN = urlParams.get('token') || ''
const WINDOW_TAG = urlParams.get('wtag') || ''
const URL_THEME = urlParams.get('theme') || ''
const URL_HOST_THEME = urlParams.get('hostTheme') || ''
const URL_LANG = urlParams.get('lang') || ''
const URL_HOST_LOCALE = urlParams.get('hostLocale') || ''

const SOURCE_LABELS = {
  antigravity: { name: 'Antigravity', cls: 'src-antigravity', segCls: 'src-seg-antigravity' },
  claude: { name: 'Claude Code', cls: 'src-claude', segCls: 'src-seg-claude' },
  codex: { name: 'Codex', cls: 'src-codex', segCls: 'src-seg-codex' },
  opencode: { name: 'OpenCode', cls: 'src-opencode', segCls: 'src-seg-opencode' },
  gemini: { name: 'Gemini CLI', cls: 'src-gemini', segCls: 'src-seg-gemini' },
  pi: { name: 'pi', cls: 'src-pi', segCls: 'src-seg-pi' },
  hermes: { name: 'Hermes', cls: 'src-hermes', segCls: 'src-seg-hermes' },
  dsh: { name: 'DeepSeek Harness', cls: 'src-dsh', segCls: 'src-seg-dsh' },
  zcode: { name: 'ZCode', cls: 'src-zcode', segCls: 'src-seg-zcode' },
  copilot: { name: 'GitHub Copilot', cls: 'src-copilot', segCls: 'src-seg-copilot' },
  omp: { name: 'OMP', cls: 'src-omp', segCls: 'src-seg-omp' },
  'prime-agent': { name: 'Prime Agent', cls: 'src-prime-agent', segCls: 'src-seg-prime-agent' },
  openclaw: { name: 'OpenClaw', cls: 'src-openclaw', segCls: 'src-seg-openclaw' },
  qoder: { name: 'Qoder CLI', cls: 'src-qoder', segCls: 'src-seg-qoder' },
  kimi: { name: 'Kimi', cls: 'src-kimi', segCls: 'src-seg-kimi' },
  muse: { name: 'Muse', cls: 'src-muse', segCls: 'src-seg-muse' },
  devin: { name: 'Devin', cls: 'src-devin', segCls: 'src-seg-devin' },
  jcode: { name: 'Jcode', cls: 'src-jcode', segCls: 'src-seg-jcode' },
  droid: { name: 'Droid', cls: 'src-droid', segCls: 'src-seg-droid' },
  'qwen-code': { name: 'Qwen Code', cls: 'src-qwen-code', segCls: 'src-seg-qwen-code' }
}

const THEME_ORDER = ['auto', 'light', 'dark']
const STATUS_BAR_SECTIONS = ['tokens', 'cache', 'reasoning', 'turns', 'ttft', 'speed']
const COLLAPSIBLE_SECTIONS = ['controls', 'cacheHealth', 'turns', 'sessions']
const COLLAPSED_STORAGE_LOCAL_KEY = 'orca-turn-metrics:collapsedSections'
const VALUE_MODE_LOCAL_KEY = 'orca-turn-metrics:valueDisplayMode'

function normalizeHistoryRangeUi(v) {
  if (v === '7d' || v === '30d' || v === '90d' || v === '365d') return v
  return '365d'
}

function normalizeValueDisplayModeUi(v) {
  return v === 'tokens-only' ? 'tokens-only' : 'api-value'
}
const COLLAPSE_SECTION_DOM = {
  controls: { cardId: 'controlsSection', btnId: 'controlsCollapseBtn' },
  cacheHealth: { cardId: 'cacheHealthCard', btnId: 'cacheHealthCollapseBtn' },
  turns: { cardId: 'turnsSection', btnId: 'turnsCollapseBtn' },
  sessions: { cardId: 'sessionsSection', btnId: 'sessionsCollapseBtn' }
}
const PRESET_STATUS_BAR_SECTIONS = {
  minimal: ['speed'],
  standard: ['tokens', 'cache', 'ttft', 'speed'],
  full: ['tokens', 'cache', 'reasoning', 'turns', 'ttft', 'speed']
}

function normalizeCollapsedSectionsUi(raw) {
  if (!Array.isArray(raw)) return []
  const allowed = new Set(COLLAPSIBLE_SECTIONS)
  const picked = new Set()
  for (const item of raw) {
    if (typeof item === 'string' && allowed.has(item)) picked.add(item)
  }
  return COLLAPSIBLE_SECTIONS.filter((s) => picked.has(s))
}

function normalizeStatusBarPresetUi(preset) {
  if (preset === 'minimal' || preset === 'standard' || preset === 'full' || preset === 'custom') {
    return preset
  }
  return 'full'
}

function normalizeStatusBarSectionsUi(raw) {
  if (raw === undefined || raw === null) return [...STATUS_BAR_SECTIONS]
  const allowed = new Set(STATUS_BAR_SECTIONS)
  const picked = new Set()
  const list = Array.isArray(raw)
    ? raw.map((s) => String(s || '').trim().toLowerCase())
    : typeof raw === 'string'
      ? raw.split(/[,\s|]+/).map((s) => s.trim().toLowerCase())
      : []
  for (const item of list) {
    if (allowed.has(item)) picked.add(item)
  }
  const ordered = STATUS_BAR_SECTIONS.filter((s) => picked.has(s))
  return ordered.length > 0 ? ordered : ['tokens', 'speed']
}

function resolveEffectiveSectionsUi(preset, customSections) {
  if (preset === 'custom') return normalizeStatusBarSectionsUi(customSections)
  return [...(PRESET_STATUS_BAR_SECTIONS[preset] || PRESET_STATUS_BAR_SECTIONS.full)]
}

function isPartialSettingsWriteError(err) {
  if (!err) return false
  if (err.code === 'PARTIAL_SETTINGS_WRITE' || err.partialWrite === true) return true
  const msg = typeof err === 'string' ? err : err.message || String(err)
  return msg.includes('PARTIAL_SETTINGS_WRITE')
}
const THEME_SVGS = {
  auto: '<svg viewBox="0 0 16 16" width="12" height="12" fill="none" stroke="currentColor" stroke-width="1.5"><circle cx="8" cy="8" r="5.5"/><path d="M8 2.5v11a5.5 5.5 0 0 0 0-11z" fill="currentColor" stroke="none"/></svg>',
  light: '<svg viewBox="0 0 16 16" width="12" height="12" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"><circle cx="8" cy="8" r="3"/><path d="M8 1.5v1.5M8 13v1.5M1.5 8H3M13 8h1.5M3.4 3.4l1.1 1.1M11.5 11.5l1.1 1.1M12.6 3.4l-1.1 1.1M4.5 11.5l-1.1 1.1"/></svg>',
  dark: '<svg viewBox="0 0 16 16" width="12" height="12" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M13 9.8A5.5 5.5 0 0 1 6.2 3a5.5 5.5 0 1 0 6.8 6.8z"/></svg>'
}

const sseListeners = new Map()
let sseSource = null

function dispatchSseEvent(eventName, rawData) {
  try {
    const payload = JSON.parse(rawData)
    for (const fn of sseListeners.get(eventName) || []) fn(payload)
  } catch {
    /* ignore malformed SSE event */
  }
}

function closeSseSource() {
  if (sseSource) {
    try {
      sseSource.close()
    } catch {
      /* ignore */
    }
    sseSource = null
  }
}

function ensurePopoverEvents() {
  if (!IS_POPOVER || sseSource) return
  const src = new EventSource(`/api/events?token=${encodeURIComponent(POPOVER_TOKEN)}`)
  sseSource = src
  src.addEventListener('metrics.updated', (ev) => dispatchSseEvent('metrics.updated', ev.data))
  src.addEventListener('theme.host', (ev) => dispatchSseEvent('theme.host', ev.data))
  src.addEventListener('locale.host', (ev) => dispatchSseEvent('locale.host', ev.data))
  src.addEventListener('popover.close', () => {
    closeSseSource()
    window.close()
  })
}

const bridge = {
  canRequest() {
    return IS_POPOVER || Boolean(window.orca?.plugin?.request)
  },
  async request(name, input) {
    if (!IS_POPOVER && window.orca?.plugin?.request) {
      return window.orca.plugin.request(name, input)
    }
    const res = await fetch('/api/rpc', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-turn-metrics-token': POPOVER_TOKEN
      },
      body: JSON.stringify({ name, input })
    })
    const json = await res.json()
    if (!json?.ok) throw new Error(json?.error || 'rpc_failed')
    return json.output
  },
  on(event, handler) {
    if (!IS_POPOVER && window.orca?.plugin?.on) {
      return window.orca.plugin.on(event, handler)
    }
    if (!IS_POPOVER) {
      return { dispose() {} }
    }
    ensurePopoverEvents()
    let set = sseListeners.get(event)
    if (!set) {
      set = new Set()
      sseListeners.set(event, set)
    }
    set.add(handler)
    return {
      dispose() {
        set.delete(handler)
      }
    }
  },
  closePopover() {
    if (!IS_POPOVER) return
    closeSseSource()
    try {
      navigator.sendBeacon(`/api/close?token=${encodeURIComponent(POPOVER_TOKEN)}`)
    } catch {
      void fetch(`/api/close?token=${encodeURIComponent(POPOVER_TOKEN)}`, {
        method: 'POST',
        keepalive: true
      }).catch(() => undefined)
    }
    window.close()
  }
}

function getSourceMeta(source) {
  return (
    SOURCE_LABELS[source] || {
      name: String(source || '--'),
      cls: 'src-default',
      segCls: 'src-seg-default'
    }
  )
}

function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

function fmtTokens(n) {
  const v = Math.max(0, Number.isFinite(n) ? n : 0)
  if (v >= 1_000_000_000) return `${(v / 1_000_000_000).toFixed(2)}B`
  if (v >= 1_000_000) return `${(v / 1_000_000).toFixed(v >= 10_000_000 ? 1 : 2)}M`
  if (v >= 1_000) return `${(v / 1_000).toFixed(1)}k`
  return String(Math.round(v))
}

function fmtSignedTokens(delta) {
  if (!Number.isFinite(delta) || delta === 0) return '0'
  return `${delta > 0 ? '+' : '-'}${fmtTokens(Math.abs(delta))}`
}

function computeSessionUsedContextTokens(session) {
  if (!session) return 0
  if (session.hasMeasuredContext === false) return 0
  if (session.latestTurn?.endContextMeasured === false) return 0
  if (typeof session.latestTurn?.endContextTokens === 'number' && session.latestTurn.endContextTokens > 0) {
    return Math.round(session.latestTurn.endContextTokens)
  }
  const ctx = session.latestContext
  if (!ctx) return 0
  const promptTokens =
    Math.max(0, Number(ctx.input || 0)) +
    Math.max(0, Number(ctx.cached || 0)) +
    Math.max(0, Number(ctx.cacheWrite || 0))
  // Require real measured prompt tokens; never render an output-only row as full context usage.
  if (promptTokens <= 0) return 0
  const out = Math.max(0, Number(ctx.output || 0))
  const reas = Math.max(0, Number(ctx.reasoning || 0))
  const visibleOut = Math.max(0, out - Math.min(out, reas))
  return Math.round(promptTokens + visibleOut)
}

function fmtCost(usd) {
  if (usd == null || !Number.isFinite(usd) || usd <= 0) return '-'
  if (usd < 0.01) return '<$0.01'
  if (usd < 10) return `$${usd.toFixed(2)}`
  return `$${usd.toFixed(1)}`
}

function fmtLiveEstCost(usd) {
  if (usd == null || !Number.isFinite(usd) || usd <= 0) return '—'
  if (usd < 0.01) return '<$0.01'
  return `~${fmtCost(usd)}`
}

function fmtTtft(ms) {
  if (ms == null || !Number.isFinite(ms) || ms < 0) return 'TTFT --'
  if (ms < 1000) return `TTFT ${Math.round(ms)}ms`
  return `TTFT ${(ms / 1000).toFixed(1)}s`
}

function fmtTps(tps, live) {
  if (tps == null || !Number.isFinite(tps) || tps <= 0) return '-- tok/s'
  return `${live ? '~' : ''}${tps.toFixed(1)} tok/s`
}

function fmtRelTime(ts) {
  return I18N.formatRelativeTime(ts, activeLang)
}

function calcCachePct(input, cached, cacheWrite = 0) {
  const denom = Math.max(0, input) + Math.max(0, cached) + Math.max(0, cacheWrite)
  if (denom <= 0) return 0
  return Math.min(100, Math.max(0, Math.round((Math.max(0, cached) / denom) * 100)))
}

function calcReasoningPct(output, reasoning) {
  const r = Math.max(0, Number.isFinite(reasoning) ? reasoning : 0)
  if (r <= 0) return 0
  const o = Math.max(r, Number.isFinite(output) ? output : 0)
  if (o <= 0) return 0
  return Math.min(100, Math.max(0, Math.round((r / o) * 100)))
}

function pickScope(session, scope) {
  if (!session) return { tokens: 0, cachePct: 0 }
  if (scope === 'context' && session.latestContext) {
    return {
      tokens: session.latestContext.totalTokens,
      cachePct: session.latestContext.cachePct
    }
  }
  if (scope === 'turn' && session.latestTurn) {
    const t = session.latestTurn
    return {
      tokens: t.input + t.cached + t.cacheWrite + t.output,
      cachePct: calcCachePct(t.input, t.cached, t.cacheWrite)
    }
  }
  return {
    tokens: session.totals.totalTokens,
    cachePct: session.totals.cachePct
  }
}

/* ========== Smooth Streaming Motion & Incremental DOM Engine ========== */

function easeOutCubic(t) {
  const clamped = Math.min(1, Math.max(0, t))
  return 1 - Math.pow(1 - clamped, 3)
}

function setTextIfChanged(node, text) {
  if (!node) return
  const next = String(text ?? '')
  if (node.textContent !== next) {
    node.textContent = next
  }
}

function setAttrIfChanged(node, name, value) {
  if (!node) return
  const next = String(value ?? '')
  if (typeof node.getAttribute === 'function' && node.getAttribute(name) === next) return
  if (typeof node.setAttribute === 'function') node.setAttribute(name, next)
}

function setTitleIfChanged(node, title) {
  if (!node) return
  const next = String(title ?? '')
  if (node.title !== next) node.title = next
}

function setClassIfChanged(node, cls) {
  if (!node) return
  if (node.className !== cls) node.className = cls
}

function setStylePropIfChanged(node, prop, val) {
  if (!node || !node.style) return
  if (node.style[prop] !== val) node.style[prop] = val
}

function createMetricTweener(env = {}) {
  const getNow =
    env.now ||
    (() =>
      typeof performance !== 'undefined' && typeof performance.now === 'function'
        ? performance.now()
        : Date.now())
  const raf =
    env.requestAnimationFrame ||
    (typeof requestAnimationFrame === 'function' ? (cb) => requestAnimationFrame(cb) : null)
  const caf =
    env.cancelAnimationFrame ||
    (typeof cancelAnimationFrame === 'function' ? (id) => cancelAnimationFrame(id) : null)
  const isReduced = env.isReducedMotion || (() => reducedMotion)
  const isHidden =
    env.isHidden || (() => Boolean(document.hidden || document.visibilityState === 'hidden'))
  const hasRealRaf =
    env.hasRealRaf !== undefined
      ? Boolean(env.hasRealRaf)
      : Boolean(
          raf &&
            caf &&
            typeof performance !== 'undefined' &&
            typeof performance.now === 'function'
        )

  const entries = new Map()
  let rafId = null

  function stopLoop() {
    if (rafId !== null && caf) {
      try {
        caf(rafId)
      } catch {
        /* ignore */
      }
    }
    rafId = null
  }

  function tick(ts) {
    rafId = null
    const now = typeof ts === 'number' && Number.isFinite(ts) ? ts : getNow()
    const snapNow = isReduced() || isHidden()
    let anyActive = false

    for (const entry of entries.values()) {
      if (!entry.active) continue
      if (snapNow || entry.duration <= 0) {
        entry.current = entry.to
        entry.active = false
        setTextIfChanged(entry.el, entry.format(entry.to))
        continue
      }
      const elapsed = Math.max(0, now - entry.startTime)
      const progress = Math.min(1, elapsed / entry.duration)
      const val =
        progress >= 1
          ? entry.to
          : entry.from + (entry.to - entry.from) * easeOutCubic(progress)
      entry.current = val
      setTextIfChanged(entry.el, entry.format(val))
      if (progress >= 1) {
        entry.active = false
      } else {
        anyActive = true
      }
    }

    if (anyActive && raf && !isHidden() && !isReduced()) {
      rafId = raf(tick)
    }
  }

  function ensureLoop() {
    if (rafId !== null || !raf) return
    rafId = raf(tick)
  }

  function setNumber(key, node, target, formatFn, opts = {}) {
    if (!node) return
    if (target == null || !Number.isFinite(target)) {
      entries.delete(key)
      const fallback = typeof opts.fallback === 'function' ? opts.fallback() : opts.fallback ?? '--'
      setTextIfChanged(node, fallback)
      return
    }

    const prev = entries.get(key)
    const immediate = Boolean(
      opts.immediate ||
        isReduced() ||
        isHidden() ||
        !hasRealRaf ||
        (!prev && opts.snapOnFirst)
    )

    if (prev && Math.abs(prev.to - target) < 1e-9) {
      prev.el = node
      prev.format = formatFn
      if (!prev.active || immediate) {
        prev.current = target
        prev.active = false
        setTextIfChanged(node, formatFn(target))
      }
      return
    }

    const from = prev ? prev.current : opts.initialFrom !== undefined ? opts.initialFrom : 0
    if (immediate || Math.abs(from - target) < 1e-9) {
      entries.set(key, {
        el: node,
        from: target,
        to: target,
        current: target,
        startTime: 0,
        duration: 0,
        format: formatFn,
        active: false
      })
      setTextIfChanged(node, formatFn(target))
      return
    }

    const duration = typeof opts.duration === 'number' && opts.duration > 0 ? opts.duration : 280
    entries.set(key, {
      el: node,
      from,
      to: target,
      current: from,
      startTime: getNow(),
      duration,
      format: formatFn,
      active: true
    })
    ensureLoop()
  }

  function snapAll() {
    stopLoop()
    for (const entry of entries.values()) {
      if (entry.active) {
        entry.current = entry.to
        entry.active = false
        setTextIfChanged(entry.el, entry.format(entry.to))
      }
    }
  }

  function reset(key) {
    if (key === undefined) {
      stopLoop()
      entries.clear()
    } else {
      entries.delete(key)
    }
  }

  function getActiveCount() {
    let n = 0
    for (const e of entries.values()) {
      if (e.active) n++
    }
    return n
  }

  function getState(key) {
    return entries.get(key) || null
  }

  return {
    setNumber,
    snapAll,
    reset,
    dispose: stopLoop,
    getActiveCount,
    getState,
    _tick: tick
  }
}

/**
 * Reconciles keyed DOM children in place without detaching surviving nodes
 * whose order has not changed (preserving scroll position, hover, focus,
 * and CSS width/opacity transitions).
 */
function reconcileKeyedChildren(parent, items, getKey, createEl, updateEl) {
  if (!parent) return []

  const canInsertBefore = typeof parent.insertBefore === 'function'
  const existingChildren = Array.from(parent.children || [])
  const existingByKey = new Map()
  const nonKeyed = []

  for (const child of existingChildren) {
    const k = child?.dataset?.key
    if (k !== undefined && k !== '' && !existingByKey.has(String(k))) {
      existingByKey.set(String(k), child)
    } else {
      nonKeyed.push(child)
    }
  }

  for (const extra of nonKeyed) {
    if (typeof extra.remove === 'function') extra.remove()
  }

  const seenKeyCounts = new Map()
  const nextKeys = new Set()
  const ordered = []

  for (let i = 0; i < items.length; i++) {
    const item = items[i]
    const rawKey = getKey(item, i)
    const baseKey = rawKey == null || String(rawKey) === '' ? '__empty__' : String(rawKey)
    let count = seenKeyCounts.get(baseKey) || 0
    let key = count === 0 ? baseKey : `${baseKey}#${count}`
    while (nextKeys.has(key)) {
      count++
      key = `${baseKey}#${count}`
    }
    seenKeyCounts.set(baseKey, count + 1)
    nextKeys.add(key)

    let node = existingByKey.get(key)
    const isNew = !node
    if (isNew) {
      node = createEl(item, i)
      if (node.dataset) node.dataset.key = key
    }
    updateEl(node, item, i, isNew)
    ordered.push(node)
  }

  for (const [k, oldNode] of existingByKey.entries()) {
    if (!nextKeys.has(k) && typeof oldNode.remove === 'function') {
      oldNode.remove()
    }
  }

  if (canInsertBefore) {
    for (let i = 0; i < ordered.length; i++) {
      const node = ordered[i]
      const currentAtIndex = parent.children[i] || null
      if (currentAtIndex !== node) {
        parent.insertBefore(node, currentAtIndex)
      }
    }
  } else {
    // Minimal mock DOM fallback (used by lightweight Node VM tests)
    parent.children = []
    for (const node of ordered) {
      parent.appendChild(node)
    }
  }

  return ordered
}

function setEmptyState(container, text) {
  if (!container) return
  const children = container.children || []
  if (
    children.length === 1 &&
    children[0]?.classList?.contains('empty') &&
    children[0]?.dataset?.empty === '1'
  ) {
    setTextIfChanged(children[0], text)
    return
  }
  container.innerHTML = ''
  if (Array.isArray(container.children)) container.children.length = 0
  const emptyEl = document.createElement('div')
  emptyEl.className = 'empty muted'
  if (emptyEl.dataset) emptyEl.dataset.empty = '1'
  emptyEl.textContent = text
  container.appendChild(emptyEl)
}

function setSkeletonCards(container, count = 3) {
  if (!container) return
  const children = container.children || []
  if (children.length > 0 && children[0]?.dataset?.skeleton === '1') return
  container.innerHTML = ''
  if (Array.isArray(container.children)) container.children.length = 0
  for (let i = 0; i < count; i++) {
    const card = document.createElement('div')
    card.className = 'skeleton-card'
    if (card.dataset) card.dataset.skeleton = '1'
    card.innerHTML = `
      <div class="skeleton-bar w-40"></div>
      <div class="skeleton-bar sm w-100"></div>
      <div class="skeleton-bar w-65"></div>
    `
    container.appendChild(card)
  }
}

const el = (id) => document.getElementById(id)

let activeMainTab = 'history'
let activeHistSub = 'overview'
let activeRange = '365d'
let valueDisplayMode = 'api-value'
let valueModeMutationSeq = 0
let pendingValueMode = null
let exportFeedbackTimer = null
let exportFeedbackKey = ''
let exportFeedbackTone = 'ok'
let activeThemeMode = 'auto'
let activeLangPref = 'auto'
let activeLang = 'en'
let reducedMotion = false
let hostThemeHint =
  URL_HOST_THEME === 'light' || URL_HOST_THEME === 'dark' ? URL_HOST_THEME : null
let hostLocaleHint = URL_HOST_LOCALE ? URL_HOST_LOCALE.trim() : null
let workerAutoLang = hostLocaleHint ? I18N.detectLanguageFromLocale(hostLocaleHint) : null
let lastReportedHostTheme = null
let lastReportedHostLocale = null
let initialTabApplied = false
let popoverAutoClose = true
let popoverPinned = false
let currentClickMode = 'sidebar'
let currentCacheAlertEnabled = true
let lastState = null
let lastHistory = null
let selectedHeatmapDay = null
let selectedHeatmapCell = null
let lastHeatmapLayoutKey = ''
let heatmapCellMap = new Map()
let heatmapMonthSpans = []
let heatmapDidDrag = false
let historyReqSeq = 0
let langReqSeq = 0
let configMutationSeq = 0
let lastAppliedStateSeq = 0
let pendingLangPref = null
let settingsNoticeTimer = null
let settingsNoticeVisible = false
let settingsNoticeKey = 'settingsSaveFailed'
let chEditorErrorVisible = false
let chEditorErrorKey = 'settingsSaveFailed'
let currentEffectiveSections = [...STATUS_BAR_SECTIONS]
let sectionMutationSeq = 0
let pendingSectionMutations = 0
let optimisticPreset = null
let optimisticCustomSections = null
let launchNoBrowserActive = false
let colorCanvasCtx = null
let themeObserver = null
let launchFeedbackTimer = null
let revealCleanupTimer = null
let cacheHealthBase = null
let cacheHealthClockOffset = 0
let lastCacheHealthSyncAt = 0
let cacheHealthTimer = null
let chConfigOpen = false
let exportMenuOpen = false
let panelDisposed = false
let collapsedSections = new Set()
let collapseMutationSeq = 0
const pendingSectionCollapse = new Map()
const cleanupCallbacks = []
const pageMountedAt = Date.now()

const tweener = createMetricTweener()

function syncReducedMotion() {
  try {
    if (window.matchMedia) {
      reducedMotion = Boolean(window.matchMedia('(prefers-reduced-motion: reduce)').matches)
    }
  } catch {
    reducedMotion = false
  }
  if (reducedMotion) {
    tweener.snapAll()
  }
}

function triggerPaneEnter(node) {
  if (!node || reducedMotion) return
  node.classList.remove('pane-enter')
  // Force reflow only when supported in browser DOM so animation restarts cleanly
  if (typeof node.offsetWidth === 'number') {
    void node.offsetWidth
  }
  node.classList.add('pane-enter')
}

function scheduleBarWidth(fillEl, targetPct, isNew, immediate) {
  if (!fillEl || !fillEl.style) return
  if (fillEl._widthRafId != null && typeof cancelAnimationFrame === 'function') {
    try {
      cancelAnimationFrame(fillEl._widthRafId)
    } catch {
      /* ignore */
    }
    fillEl._widthRafId = null
  }
  const pctStr = `${targetPct}%`
  if (
    isNew &&
    !immediate &&
    !reducedMotion &&
    typeof requestAnimationFrame === 'function' &&
    typeof cancelAnimationFrame === 'function' &&
    !document.hidden
  ) {
    fillEl.style.width = '0%'
    fillEl._widthRafId = requestAnimationFrame(() => {
      fillEl._widthRafId = null
      fillEl.style.width = pctStr
    })
  } else {
    setStylePropIfChanged(fillEl, 'width', pctStr)
  }
}

function detectHostLocale() {
  if (!IS_POPOVER && window.orca && typeof window.orca.locale === 'string' && window.orca.locale.trim()) {
    return window.orca.locale.trim()
  }
  if (hostLocaleHint) return hostLocaleHint
  if (typeof navigator !== 'undefined') {
    if (typeof navigator.language === 'string' && navigator.language.trim()) {
      return navigator.language.trim()
    }
    if (Array.isArray(navigator.languages) && navigator.languages[0]) {
      return String(navigator.languages[0]).trim()
    }
  }
  try {
    const intlLoc = Intl.DateTimeFormat().resolvedOptions().locale
    if (intlLoc) return intlLoc
  } catch {
    /* ignore */
  }
  return 'en'
}

if (IS_POPOVER) {
  document.documentElement.classList.add('popover-mode')
  const bootPref = I18N.normalizeLanguage(URL_LANG || 'auto')
  const bootLang = I18N.resolveLanguage(bootPref, detectHostLocale())
  const baseTitle = I18N.dict(bootLang).popoverHistoryTitle
  document.title = WINDOW_TAG ? `${baseTitle} · ${WINDOW_TAG}` : baseTitle
}

function reportHostLocaleToWorker() {
  if (IS_POPOVER || !window.orca?.plugin?.request) return Promise.resolve()
  const locale = detectHostLocale()
  if (!locale || locale === lastReportedHostLocale) return Promise.resolve()
  lastReportedHostLocale = locale
  return window.orca.plugin
    .request('reportHostLocale', { locale })
    .then(() => undefined)
    .catch(() => undefined)
}

function getEffectiveHostLang() {
  if (activeLangPref === 'auto') return activeLang
  if (workerAutoLang === 'zh' || workerAutoLang === 'en') return workerAutoLang
  return I18N.detectLanguageFromLocale(detectHostLocale())
}

function syncThemeButton() {
  const d = I18N.dict(activeLang)
  const btn = el('themeBtn')
  const iconEl = el('themeIcon')
  const labelEl = el('themeLabel')
  const label = d.themeLabels[activeThemeMode] || d.themeLabels.auto
  const title = d.themeTitles[activeThemeMode] || d.themeTitles.auto
  if (iconEl) {
    const svg = THEME_SVGS[activeThemeMode] || THEME_SVGS.auto
    if (iconEl.innerHTML !== svg) iconEl.innerHTML = svg
  }
  setTextIfChanged(labelEl, label)
  if (btn) {
    setTitleIfChanged(btn, title)
    setAttrIfChanged(btn, 'aria-label', title)
  }
}

function syncLangButton() {
  const hostLang = getEffectiveHostLang()
  const info = I18N.formatLangButton(activeLangPref, activeLang, hostLang)
  const btn = el('langBtn')
  const labelEl = el('langLabel')
  setTextIfChanged(labelEl, info.label)
  if (btn) {
    setTitleIfChanged(btn, info.title)
    setAttrIfChanged(btn, 'aria-label', info.title)
  }
}

function syncPinButton() {
  const d = I18N.dict(activeLang)
  const btn = el('pinPopoverBtn')
  if (!btn) return
  setTextIfChanged(btn, popoverPinned ? d.pinnedPopover : d.pinPopover)
  setTitleIfChanged(btn, popoverPinned ? d.pinnedPopoverTitle : d.pinPopoverTitle)
}

function syncHeaderTitle() {
  const d = I18N.dict(activeLang)
  if (!IS_POPOVER) {
    setTextIfChanged(el('hdrTitle'), d.appTitle)
    setStylePropIfChanged(el('hdrSubtitle'), 'display', 'none')
    document.title = d.appTitle
    return
  }
  if (activeMainTab === 'history') {
    setTextIfChanged(el('hdrTitle'), d.popoverHistoryTitle)
    setTextIfChanged(el('hdrSubtitle'), d.popoverHistorySubtitle)
    setStylePropIfChanged(el('hdrSubtitle'), 'display', 'block')
    document.title = WINDOW_TAG
      ? `${d.popoverHistoryTitle} · ${WINDOW_TAG}`
      : d.popoverHistoryTitle
  } else {
    setTextIfChanged(el('hdrTitle'), d.popoverLiveTitle)
    setTextIfChanged(el('hdrSubtitle'), d.popoverLiveSubtitle)
    setStylePropIfChanged(el('hdrSubtitle'), 'display', 'block')
    document.title = WINDOW_TAG
      ? `${d.popoverLiveTitle} · ${WINDOW_TAG}`
      : d.popoverLiveTitle
  }
}

function applyStaticTranslations() {
  const d = I18N.dict(activeLang)
  document.documentElement.lang = d.htmlLang
  document.documentElement.dataset.lang = activeLang

  for (const node of document.querySelectorAll('[data-i18n]')) {
    const key = node.dataset.i18n
    if (key && typeof d[key] === 'string') {
      setTextIfChanged(node, d[key])
    }
  }

  syncHeaderTitle()
  syncLangButton()
  syncThemeButton()
  syncPinButton()

  const followBtn = el('followBtn')
  if (followBtn) setTitleIfChanged(followBtn, d.followBtnTitle)

  const modeBtn = el('popoverModeBtn')
  if (modeBtn) {
    const isPop = currentClickMode === 'popover'
    setTextIfChanged(modeBtn, isPop ? d.popoverModeOn : d.popoverModeOff)
    setTitleIfChanged(modeBtn, d.popoverModeTitle)
  }

  const cacheAlertBtn = el('cacheAlertToggleBtn')
  if (cacheAlertBtn) {
    setTextIfChanged(cacheAlertBtn, currentCacheAlertEnabled ? d.cacheAlertOn : d.cacheAlertOff)
    setTitleIfChanged(
      cacheAlertBtn,
      currentCacheAlertEnabled ? d.cacheAlertOnTitle : d.cacheAlertOffTitle
    )
    setAttrIfChanged(cacheAlertBtn, 'aria-pressed', currentCacheAlertEnabled ? 'true' : 'false')
    cacheAlertBtn.classList.toggle('on', currentCacheAlertEnabled)
  }

  const compactInput = el('chCompactInput')
  if (compactInput) setAttrIfChanged(compactInput, 'placeholder', d.chFieldThresholdPlaceholder)
  const ttlInput = el('chTtlInput')
  if (ttlInput) setAttrIfChanged(ttlInput, 'placeholder', d.chFieldWindowPlaceholder)

  const launchBtn = el('launchPopoverBtn')
  if (launchBtn) {
    setTextIfChanged(launchBtn, launchNoBrowserActive ? d.noBrowserBtn : d.launchPopover)
    setTitleIfChanged(launchBtn, launchNoBrowserActive ? d.noBrowserTitle : d.launchPopoverTitle)
  }

  const refreshBtn = el('refreshBtn')
  if (refreshBtn) setTitleIfChanged(refreshBtn, d.refreshBtnTitle)

  const closeBtn = el('closePopoverBtn')
  if (closeBtn) {
    setTitleIfChanged(closeBtn, d.closeBtnTitle)
    setAttrIfChanged(closeBtn, 'aria-label', d.closeBtnAria)
  }

  const heroBar = el('heroBar')
  if (heroBar) {
    setTitleIfChanged(heroBar, d.heroBarTitle)
    setAttrIfChanged(heroBar, 'aria-label', d.heroBarAria)
  }

  const mTtft = el('mTtft')
  if (mTtft) setTitleIfChanged(mTtft, d.ttftTooltip)
  const mTps = el('mTps')
  if (mTps) setTitleIfChanged(mTps, d.tpsTooltip)
  const sAvgEl = el('sAvg')
  if (sAvgEl) {
    setTitleIfChanged(sAvgEl, lastState?.active ? `${d.ttftTooltip}\n${d.tpsTooltip}` : '')
  }
  if (lastState) {
    renderLiveCostStrip(lastState.active, lastState.activeCost, { immediate: true })
  }

  const noticeEl = el('settingsNotice')
  if (noticeEl && settingsNoticeVisible) {
    setTextIfChanged(noticeEl, d[settingsNoticeKey] || d.settingsSaveFailed)
  }
  const chErrEl = el('chEditorError')
  if (chErrEl && chEditorErrorVisible) {
    setTextIfChanged(chErrEl, d[chEditorErrorKey] || d.settingsSaveFailed)
  }

  const presetCtrl = el('presetCtrl')
  if (presetCtrl) {
    setTitleIfChanged(presetCtrl, d.presetTitle)
    setAttrIfChanged(presetCtrl, 'aria-label', d.presetTitle)
  }

  const sectionCtrl = el('sectionCtrl')
  if (sectionCtrl) {
    setTitleIfChanged(sectionCtrl, d.sectionCtrlTitle)
    setAttrIfChanged(sectionCtrl, 'aria-label', d.sectionCtrlTitle)
    const displayPreset =
      pendingSectionMutations > 0 && optimisticPreset
        ? optimisticPreset
        : normalizeStatusBarPresetUi(lastState?.config?.statusBarPreset)
    const displaySections =
      pendingSectionMutations > 0 && optimisticCustomSections
        ? optimisticCustomSections
        : lastState?.config?.statusBarSections
    syncSectionPills(displayPreset, displaySections, activeLang)
    const controlsSummaryEl = el('controlsSummary')
    if (controlsSummaryEl) {
      const scope = lastState?.config?.tokenScope || 'session'
      setTextIfChanged(controlsSummaryEl, I18N.formatControlsSummary(scope, displayPreset, activeLang))
    }
  }
  applyCollapsedSectionsUi()

  const mainTabs = el('mainTabs')
  if (mainTabs) setAttrIfChanged(mainTabs, 'aria-label', d.mainTabsAria)

  const weekdaysEl = el('heatmapWeekdays')
  if (weekdaysEl) {
    const spans = weekdaysEl.querySelectorAll('span')
    for (let i = 0; i < spans.length && i < d.heatmapWeekdays.length; i++) {
      setTextIfChanged(spans[i], d.heatmapWeekdays[i])
    }
  }

  const rangeButtons = el('rangeCtrl')?.querySelectorAll?.('button') || []
  for (const btn of rangeButtons) {
    if (btn.dataset?.range) {
      btn.classList.toggle('on', normalizeHistoryRangeUi(btn.dataset.range) === activeRange)
    }
  }

  syncValueModeButtons()

  const exportBtn = el('exportCsvBtn')
  if (exportBtn) {
    setTitleIfChanged(exportBtn, d.exportCsvTitle)
    setAttrIfChanged(exportBtn, 'aria-label', d.exportCsvTitle)
  }
  const exportMenu = el('exportCsvMenu')
  if (exportMenu) {
    setAttrIfChanged(exportMenu, 'aria-label', d.exportCsvMenuAria)
  }
  const feedbackEl = el('exportFeedback')
  if (feedbackEl && exportFeedbackKey && typeof d[exportFeedbackKey] === 'string') {
    setTextIfChanged(feedbackEl, d[exportFeedbackKey])
  }

  const scopeNoteEl = el('historyScopeNote')
  if (scopeNoteEl) {
    setTextIfChanged(
      scopeNoteEl,
      I18N.formatHistoryScopeNote(
        lastHistory?.scanWindowDays || 365,
        lastHistory?.perSourceSessionCap || 400,
        activeLang
      )
    )
  }

  const tipEl = el('heatmapTip')
  if (tipEl) {
    if (selectedHeatmapDay) {
      showHeatmapTip(selectedHeatmapDay, selectedHeatmapCell, { immediate: true })
    } else {
      setTextIfChanged(tipEl, d.heatmapTipDefault)
      renderHeatmapDayModels(null, true)
    }
  }

  if (!lastHistory) {
    setTextIfChanged(el('hCurStreak'), I18N.formatStreakDays(0, activeLang))
    setTextIfChanged(el('hMaxStreak'), I18N.formatStreakDays(0, activeLang))
    setTextIfChanged(
      el('heatmapSummary'),
      I18N.formatHeatmapSummary(activeRange, '0', 0, activeLang)
    )
  }

  if (!lastState) {
    setTextIfChanged(el('mCache'), I18N.formatCacheShort(0, activeLang))
    setTextIfChanged(el('mTurns'), I18N.formatTurnsShort(0, activeLang))
    setTextIfChanged(el('sessionTitle'), d.waitingSession)
    setTextIfChanged(el('sessionCount'), I18N.formatSessionCount(0, activeLang))
  }
}

function applyPanelLanguage(pref, resolvedOverride) {
  const nextPref = I18N.normalizeLanguage(pref)
  const resolved =
    resolvedOverride === 'zh' || resolvedOverride === 'en'
      ? resolvedOverride
      : I18N.resolveLanguage(nextPref, detectHostLocale())
  const changed = nextPref !== activeLangPref || resolved !== activeLang
  activeLangPref = nextPref
  activeLang = resolved

  if (changed) {
    tweener.snapAll()
  }

  try {
    localStorage.setItem('orca-turn-metrics:language', nextPref)
  } catch {
    /* ignore storage failures in sandboxed frames */
  }

  applyStaticTranslations()
  return changed
}

function resolveCssColorToRgba(raw) {
  if (!raw || typeof raw !== 'string') return null
  const s = raw.trim()
  if (!s) return null

  if (
    typeof CSS !== 'undefined' &&
    typeof CSS.supports === 'function' &&
    !CSS.supports('color', s)
  ) {
    return null
  }

  try {
    if (!colorCanvasCtx && typeof document !== 'undefined') {
      const c = document.createElement('canvas')
      c.width = 1
      c.height = 1
      colorCanvasCtx = c.getContext('2d', { willReadFrequently: true })
    }
    if (colorCanvasCtx) {
      colorCanvasCtx.clearRect(0, 0, 1, 1)
      colorCanvasCtx.fillStyle = 'rgba(0, 0, 0, 0)'
      colorCanvasCtx.fillStyle = s
      colorCanvasCtx.fillRect(0, 0, 1, 1)
      const [r, g, b, a] = colorCanvasCtx.getImageData(0, 0, 1, 1).data
      if (a >= 128) return { r, g, b, a: a / 255 }
      return null
    }
  } catch {
    /* fall through to computed-style probe */
  }

  if (typeof document !== 'undefined' && document.body) {
    const probe = document.createElement('span')
    probe.style.display = 'none'
    probe.style.color = s
    document.body.appendChild(probe)
    const resolved = getComputedStyle(probe).color
    probe.remove()
    const rgb = resolved.match(/^rgba?\(\s*([\d.]+)[\s,]+([\d.]+)[\s,]+([\d.]+)/i)
    if (rgb) {
      return { r: Number(rgb[1]), g: Number(rgb[2]), b: Number(rgb[3]), a: 1 }
    }
  }
  return null
}

function parseCssColorLuminance(raw) {
  const rgba = resolveCssColorToRgba(raw)
  if (!rgba) return null
  const toLin = (v) => {
    const c = v / 255
    return c <= 0.03928 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4)
  }
  return 0.2126 * toLin(rgba.r) + 0.7152 * toLin(rgba.g) + 0.0722 * toLin(rgba.b)
}

function detectHostColorScheme() {
  const root = document.documentElement
  if (root.classList.contains('light') || root.dataset.theme === 'light') return 'light'
  if (root.classList.contains('dark') || root.dataset.theme === 'dark') return 'dark'
  if (hostThemeHint === 'light' || hostThemeHint === 'dark') return hostThemeHint

  const orcaBg = getComputedStyle(root).getPropertyValue('--orca-background').trim()
  const lum = parseCssColorLuminance(orcaBg)
  if (lum !== null) return lum >= 0.35 ? 'light' : 'dark'

  if (window.matchMedia && window.matchMedia('(prefers-color-scheme: light)').matches) {
    return 'light'
  }
  return 'dark'
}

function reportHostThemeToWorker() {
  if (IS_POPOVER || !window.orca?.plugin?.request) return
  const scheme = detectHostColorScheme()
  if (scheme === lastReportedHostTheme) return
  lastReportedHostTheme = scheme
  void window.orca.plugin.request('reportHostTheme', { colorScheme: scheme }).catch(() => undefined)
}

function normalizeThemeMode(mode) {
  return mode === 'light' || mode === 'dark' || mode === 'auto' ? mode : 'auto'
}

function applyPanelTheme(mode) {
  const next = normalizeThemeMode(mode)
  activeThemeMode = next
  const root = document.documentElement
  const resolved = next === 'auto' ? detectHostColorScheme() : next

  if (next === 'auto') {
    root.removeAttribute('data-panel-theme')
  } else {
    root.dataset.panelTheme = next
  }
  root.dataset.resolvedTheme = resolved

  try {
    localStorage.setItem('orca-turn-metrics:panelTheme', next)
  } catch {
    /* ignore storage failures in sandboxed frames */
  }

  syncThemeButton()
}

/* ========== Skeleton Loading States ========== */

function setHistoryLoadingState(loading) {
  const loadingEl = el('historyLoading')
  if (loadingEl) {
    setStylePropIfChanged(loadingEl, 'display', loading ? 'inline-flex' : 'none')
  }
  const historyCard = el('historyCard')
  if (historyCard) {
    historyCard.classList.toggle('is-refreshing', Boolean(loading && lastHistory))
  }

  const showInitialSkeleton = Boolean(loading && !lastHistory)
  const kpiNodes = document.querySelectorAll('#histOverviewPane .kpi')
  for (const kpi of kpiNodes) {
    kpi.classList.toggle('is-skeleton', showInitialSkeleton)
  }

  const hmWrap = el('heatmapWrap')
  if (hmWrap) {
    hmWrap.classList.toggle('is-skeleton', showInitialSkeleton)
  }

  if (showInitialSkeleton) {
    const grid = el('heatmapGrid')
    if (grid && (!grid.children || grid.children.length === 0)) {
      const frag =
        typeof document.createDocumentFragment === 'function'
          ? document.createDocumentFragment()
          : grid
      for (let i = 0; i < 16 * 7; i++) {
        const cell = document.createElement('span')
        cell.className = 'hm-cell skeleton'
        if (cell.dataset) cell.dataset.skeleton = '1'
        frag.appendChild(cell)
      }
      if (frag !== grid) grid.appendChild(frag)
    }
    setSkeletonCards(el('projectList'), 3)
    setSkeletonCards(el('modelList'), 3)
  } else if (!loading && !lastHistory) {
    const d = I18N.dict(activeLang)
    const grid = el('heatmapGrid')
    if (grid && grid.children && grid.children.length > 0 && grid.children[0]?.dataset?.skeleton === '1') {
      grid.innerHTML = ''
      if (Array.isArray(grid.children)) grid.children.length = 0
    }
    const projList = el('projectList')
    if (projList && projList.children && projList.children.length > 0 && projList.children[0]?.dataset?.skeleton === '1') {
      setEmptyState(projList, d.emptyProjects)
    }
    const modList = el('modelList')
    if (modList && modList.children && modList.children.length > 0 && modList.children[0]?.dataset?.skeleton === '1') {
      setEmptyState(modList, d.emptyModels)
    }
  }
}

function setLiveSkeletonState(loading) {
  const showSkeleton = Boolean(loading && !lastState)
  const statNodes = document.querySelectorAll('#activeCard .stat')
  for (const st of statNodes) {
    st.classList.toggle('is-skeleton', showSkeleton)
  }
}

/* ========== Tab & Sub-Tab Switching ========== */

function setMainTab(tab, opts = {}) {
  const next = tab === 'live' ? 'live' : 'history'
  const changed = next !== activeMainTab || opts.force
  activeMainTab = next

  const liveView = el('liveView')
  const historyView = el('historyView')
  setStylePropIfChanged(liveView, 'display', activeMainTab === 'live' ? 'flex' : 'none')
  setStylePropIfChanged(historyView, 'display', activeMainTab === 'history' ? 'flex' : 'none')

  if (changed && !opts.silent) {
    tweener.snapAll()
    triggerPaneEnter(activeMainTab === 'live' ? liveView : historyView)
  }

  for (const btn of el('mainTabs').querySelectorAll('button')) {
    btn.classList.toggle('on', btn.dataset.tab === activeMainTab)
  }
  syncHeaderTitle()
  if (activeMainTab === 'history') {
    stopCacheHealthTimer()
    void loadHistory(false)
  } else {
    setExportMenuOpen(false)
    renderCacheHealth(cacheHealthBase)
    syncCacheHealthTimer()
  }
}

function setHistorySub(sub) {
  const next = sub === 'models' || sub === 'projects' ? sub : 'overview'
  const changed = next !== activeHistSub
  activeHistSub = next

  const overview = el('histOverviewPane')
  const projects = el('histProjectsPane')
  const models = el('histModelsPane')
  setStylePropIfChanged(overview, 'display', activeHistSub === 'overview' ? 'flex' : 'none')
  setStylePropIfChanged(projects, 'display', activeHistSub === 'projects' ? 'flex' : 'none')
  setStylePropIfChanged(models, 'display', activeHistSub === 'models' ? 'flex' : 'none')

  if (changed) {
    const activePane =
      activeHistSub === 'projects' ? projects : activeHistSub === 'models' ? models : overview
    triggerPaneEnter(activePane)
    if (activeHistSub === 'overview') {
      updateHeatmapScrollFades()
    }
  }

  for (const btn of el('historySubTabs').querySelectorAll('button')) {
    btn.classList.toggle('on', btn.dataset.sub === activeHistSub)
  }
}

async function loadHistory(force = false, opts = {}) {
  if (!bridge.canRequest()) return
  const seq = ++historyReqSeq
  const hadHistory = Boolean(lastHistory)
  setHistoryLoadingState(true)
  try {
    const data = await bridge.request('getHistory', {
      range: activeRange,
      force
    })
    if (seq !== historyReqSeq) return
    lastHistory = data
    setHistoryLoadingState(false)
    renderHistory(data, {
      animateReveal: Boolean(opts.animateReveal || !hadHistory),
      immediate: Boolean(opts.immediate)
    })
  } catch (err) {
    if (seq !== historyReqSeq) return
    setHistoryLoadingState(false)
    console.error('Failed to load usage history:', err)
  } finally {
    if (seq === historyReqSeq) {
      setHistoryLoadingState(false)
    }
  }
}

/* ========== Heatmap (Incremental Patching + Custom Scroll Interactions) ========== */

function updateHeatmapScrollFades() {
  const sc = el('heatmapScroll')
  const shell = el('heatmapScrollShell')
  if (!sc || !shell || !shell.classList) return
  const maxScroll = Math.max(0, (sc.scrollWidth || 0) - (sc.clientWidth || 0))
  const left = sc.scrollLeft || 0
  shell.classList.toggle('can-scroll-left', maxScroll > 2 && left > 2)
  shell.classList.toggle('can-scroll-right', maxScroll > 2 && left < maxScroll - 2)
}

function sharePctText(sharePct, totalTokens) {
  return sharePct === 0 && totalTokens > 0 ? '<1' : String(sharePct)
}

function roundSharePercentages(values) {
  const total = values.reduce((acc, v) => acc + Math.max(0, v), 0)
  if (total <= 0) return values.map(() => 0)
  const exact = values.map((v) => (Math.max(0, v) / total) * 100)
  const floors = exact.map((v) => Math.floor(v))
  let rem = 100 - floors.reduce((a, b) => a + b, 0)
  const order = exact
    .map((v, i) => ({ i, frac: v - floors[i] }))
    .sort((a, b) => b.frac - a.frac || a.i - b.i)
  for (let k = 0; k < rem && k < order.length; k++) {
    floors[order[k].i] += 1
  }
  return floors
}

const MODEL_COLOR_COUNT = 14

function modelColorSlot(model) {
  // FNV-1a over the raw model ID keeps the color independent of rank and locale.
  let hash = 2166136261
  for (let i = 0; i < model.length; i++) {
    hash = Math.imul(hash ^ model.charCodeAt(i), 16777619)
  }
  return (hash >>> 0) % MODEL_COLOR_COUNT
}

function dayModelColorSlots(top) {
  // Reserve all primary colors before resolving ties in model-name order.
  const slots = new Map()
  const used = new Set()
  const collisions = []
  for (const name of top.map((m) => m.model).sort()) {
    const slot = modelColorSlot(name)
    if (used.has(slot)) collisions.push([name, slot])
    else slots.set(name, slot)
    used.add(slot)
  }
  for (const [name, slot] of collisions) {
    let next = (slot + 1) % MODEL_COLOR_COUNT
    while (used.has(next)) next = (next + 1) % MODEL_COLOR_COUNT
    slots.set(name, next)
    used.add(next)
  }
  return slots
}

function buildDayModelShareEntries(day, lang, showValue) {
  if (!day || !(day.totalTokens > 0) || !Array.isArray(day.modelBreakdown) || !day.modelBreakdown.length) {
    return []
  }
  const positive = day.modelBreakdown.filter((m) => m && m.totalTokens > 0)
  if (!positive.length) return []

  const maxDirect = positive.length <= 4 ? positive.length : 3
  const top = positive.slice(0, maxDirect)
  const rest = positive.slice(maxDirect)

  const colors = dayModelColorSlots(top)
  const buckets = top.map((m) => ({
    key: `day-model:${m.model}`,
    name: I18N.translateModelName(m.model, lang),
    totalTokens: m.totalTokens,
    estimatedCostUsd: m.estimatedCostUsd,
    hasOfficialRate: m.hasOfficialRate,
    isPartial: false,
    colorCls: `model-color-${colors.get(m.model)}`
  }))

  if (rest.length > 0) {
    let restTokens = 0
    let restCost = 0
    let pricedCount = 0
    let unpricedCount = 0
    for (const r of rest) {
      restTokens += r.totalTokens
      if (r.hasOfficialRate && r.estimatedCostUsd != null) {
        restCost += r.estimatedCostUsd
        pricedCount++
      } else {
        unpricedCount++
      }
    }
    buckets.push({
      key: 'day-model:__other__',
      name: I18N.formatOtherLabelShort(lang),
      totalTokens: restTokens,
      estimatedCostUsd: pricedCount > 0 ? restCost : null,
      hasOfficialRate: pricedCount > 0,
      isPartial: pricedCount > 0 && unpricedCount > 0,
      colorCls: 'model-color-other'
    })
  }

  const pcts = roundSharePercentages(buckets.map((b) => b.totalTokens))
  return buckets.map((b, idx) => {
    const sharePct = pcts[idx]
    const pctText = sharePctText(sharePct, b.totalTokens)
    return {
      key: b.key,
      name: b.name,
      totalTokens: b.totalTokens,
      sharePct,
      colorCls: b.colorCls,
      tooltip: I18N.formatDayModelTooltip(b, fmtTokens(b.totalTokens), pctText, lang, {
        showValue,
        fmtCost
      })
    }
  })
}

function renderHeatmapDayModels(day, immediate = false) {
  const container = el('heatmapDayModels')
  if (!container) return
  const showValue = valueDisplayMode !== 'tokens-only'
  const entries = buildDayModelShareEntries(day, activeLang, showValue)
  if (!entries.length) {
    setStylePropIfChanged(container, 'display', 'none')
    patchDistContainer(container, [], true)
    return
  }
  setStylePropIfChanged(container, 'display', 'flex')
  patchDistContainer(container, entries, immediate)
}

function showHeatmapTip(day, cellEl, opts = {}) {
  const tipEl = el('heatmapTip')
  if (selectedHeatmapCell && selectedHeatmapCell !== cellEl) {
    selectedHeatmapCell.classList.remove('sel')
  }
  selectedHeatmapCell = cellEl || null
  selectedHeatmapDay = day || null
  if (cellEl) cellEl.classList.add('sel')
  const showValue = valueDisplayMode !== 'tokens-only'
  if (tipEl) {
    if (day) {
      setTextIfChanged(
        tipEl,
        I18N.formatHeatmapDayTip(day, fmtTokens(day.totalTokens), activeLang, {
          showValue,
          fmtCost
        })
      )
    } else {
      setTextIfChanged(tipEl, I18N.dict(activeLang).heatmapTipDefault)
    }
  }
  renderHeatmapDayModels(day, Boolean(opts.immediate))
}

function normalizeWheelDelta(delta, deltaMode, pageSize) {
  if (!delta) return 0
  if (deltaMode === 1) return delta * 16
  if (deltaMode === 2) return delta * (pageSize || 300)
  return delta
}

function canOuterScrollVertically(node, deltaY) {
  if (!deltaY) return false
  let cur = node ? node.parentElement : null
  while (cur && cur !== document.documentElement) {
    if (typeof getComputedStyle === 'function') {
      const oy = getComputedStyle(cur).overflowY
      if (
        (oy === 'auto' || oy === 'scroll' || oy === 'overlay') &&
        (cur.scrollHeight || 0) > (cur.clientHeight || 0) + 1
      ) {
        if (deltaY > 0 && cur.scrollTop + cur.clientHeight < cur.scrollHeight - 1) return true
        if (deltaY < 0 && cur.scrollTop > 1) return true
      }
    }
    cur = cur.parentElement
  }
  const rootScroller = document.scrollingElement || document.documentElement
  if (rootScroller && (rootScroller.scrollHeight || 0) > (rootScroller.clientHeight || 0) + 1) {
    if (deltaY > 0 && rootScroller.scrollTop + rootScroller.clientHeight < rootScroller.scrollHeight - 1) {
      return true
    }
    if (deltaY < 0 && rootScroller.scrollTop > 1) {
      return true
    }
  }
  return false
}

function setupHeatmapInteractions() {
  const grid = el('heatmapGrid')
  const sc = el('heatmapScroll')

  if (grid) {
    const resolveCell = (target) => {
      if (!target || typeof target.closest !== 'function') return null
      const cell = target.closest('.hm-cell[data-date]')
      return cell && cell._dayData ? cell : null
    }
    grid.addEventListener('mouseover', (ev) => {
      if (heatmapDidDrag) return
      const cell = resolveCell(ev.target)
      if (cell) showHeatmapTip(cell._dayData, cell)
    })
    grid.addEventListener('click', (ev) => {
      if (heatmapDidDrag) return
      const cell = resolveCell(ev.target)
      if (cell) showHeatmapTip(cell._dayData, cell)
    })
  }

  if (sc) {
    sc.addEventListener('scroll', () => {
      updateHeatmapScrollFades()
    })

    // Translate vertical mouse-wheel over heatmap to horizontal scroll only when Shift is held
    // or when the outer panel/viewport cannot scroll vertically in that direction.
    sc.addEventListener(
      'wheel',
      (ev) => {
        if (ev.ctrlKey) return
        if ((sc.scrollWidth || 0) <= (sc.clientWidth || 0) + 1) return
        const dx = normalizeWheelDelta(ev.deltaX || 0, ev.deltaMode, sc.clientWidth)
        const dy = normalizeWheelDelta(ev.deltaY || 0, ev.deltaMode, sc.clientWidth)
        if (Math.abs(dy) <= Math.abs(dx) || dy === 0) return
        if (!ev.shiftKey && canOuterScrollVertically(sc, dy)) return
        const prev = sc.scrollLeft
        sc.scrollLeft += dy
        if (sc.scrollLeft !== prev) {
          ev.preventDefault()
          updateHeatmapScrollFades()
        }
      },
      { passive: false }
    )

    // Drag-to-scroll with small threshold so clicks still select days cleanly
    let pointerDown = false
    let startX = 0
    let startScrollLeft = 0
    let activePointerId = null

    const endDrag = (ev) => {
      if (!pointerDown) return
      if (ev && ev.pointerId !== undefined && activePointerId !== null && ev.pointerId !== activePointerId) {
        return
      }
      pointerDown = false
      sc.classList.remove('is-dragging')
      if (typeof sc.releasePointerCapture === 'function' && activePointerId != null) {
        try {
          sc.releasePointerCapture(activePointerId)
        } catch {
          /* ignore */
        }
      }
      activePointerId = null
      if (heatmapDidDrag) {
        setTimeout(() => {
          heatmapDidDrag = false
        }, 0)
      }
    }

    sc.addEventListener('pointerdown', (ev) => {
      if (ev.button !== 0) return
      if ((sc.scrollWidth || 0) <= (sc.clientWidth || 0) + 1) return
      // Ignore clicks on the horizontal scrollbar track/thumb
      if (
        typeof sc.getBoundingClientRect === 'function' &&
        typeof sc.clientHeight === 'number' &&
        sc.clientHeight > 0
      ) {
        const rect = sc.getBoundingClientRect()
        if (ev.clientY - rect.top > sc.clientHeight) return
      }
      pointerDown = true
      heatmapDidDrag = false
      startX = ev.clientX
      startScrollLeft = sc.scrollLeft
      activePointerId = ev.pointerId
    })

    sc.addEventListener('pointermove', (ev) => {
      if (!pointerDown || ev.pointerId !== activePointerId) return
      if (ev.pointerType === 'mouse' && (ev.buttons & 1) === 0) {
        endDrag()
        return
      }
      const dx = ev.clientX - startX
      if (!heatmapDidDrag && Math.abs(dx) >= 4) {
        heatmapDidDrag = true
        sc.classList.add('is-dragging')
        if (typeof sc.setPointerCapture === 'function' && activePointerId != null) {
          try {
            sc.setPointerCapture(activePointerId)
          } catch {
            /* ignore */
          }
        }
      }
      if (heatmapDidDrag) {
        sc.scrollLeft = startScrollLeft - dx
        updateHeatmapScrollFades()
      }
    })

    const onWinPointerUp = (ev) => endDrag(ev)
    const onWinBlur = () => endDrag()

    sc.addEventListener('pointerup', endDrag)
    sc.addEventListener('pointercancel', endDrag)
    sc.addEventListener('lostpointercapture', () => endDrag())
    sc.addEventListener('pointerleave', (ev) => {
      if (!heatmapDidDrag) endDrag(ev)
    })
    window.addEventListener('pointerup', onWinPointerUp)
    window.addEventListener('blur', onWinBlur)
    cleanupCallbacks.push(() => {
      window.removeEventListener?.('pointerup', onWinPointerUp)
      window.removeEventListener?.('blur', onWinBlur)
    })
  }
}

function computeHeatmapMonthLabels(days, firstDow, totalCols, d) {
  const monthLabels = new Array(totalCols).fill('')
  let prevMonth = -1
  for (let i = 0; i < days.length; i++) {
    const col = Math.floor((firstDow + i) / 7)
    const m = Number(days[i].date.slice(5, 7))
    if (m !== prevMonth) {
      const hasNeighbor =
        col > 0 &&
        (Boolean(monthLabels[col - 1]) ||
          (activeLang === 'en' && col > 1 && Boolean(monthLabels[col - 2])))
      if (!hasNeighbor) {
        monthLabels[col] = d.heatmapMonths[m - 1] || `${m}`
      }
      prevMonth = m
    }
  }
  return monthLabels
}

function renderHeatmap(days, opts = {}) {
  const grid = el('heatmapGrid')
  const monthsEl = el('heatmapMonths')
  const tipEl = el('heatmapTip')
  const d = I18N.dict(activeLang)

  if (!days || !days.length) {
    lastHeatmapLayoutKey = ''
    heatmapCellMap.clear()
    heatmapMonthSpans = []
    selectedHeatmapCell = null
    selectedHeatmapDay = null
    if (grid) grid.innerHTML = ''
    if (monthsEl) monthsEl.innerHTML = ''
    if (tipEl) setTextIfChanged(tipEl, d.heatmapTipDefault)
    renderHeatmapDayModels(null, true)
    updateHeatmapScrollFades()
    return
  }

  const showValue = valueDisplayMode !== 'tokens-only'
  const dayTipOpts = { showValue, fmtCost }

  const [y0, m0, d0] = days[0].date.split('-').map(Number)
  const firstDow = new Date(y0, m0 - 1, d0).getDay()
  const totalCols = Math.ceil((firstDow + days.length) / 7)
  const monthLabels = computeHeatmapMonthLabels(days, firstDow, totalCols, d)
  const layoutKey = `${days[0].date}:${days.length}:${firstDow}`
  const prevSelectedDate = selectedHeatmapDay?.date || null

  // Fast path: same 365-day grid layout -> patch cells & months in place (preserves scroll & hover!)
  if (
    layoutKey === lastHeatmapLayoutKey &&
    heatmapCellMap.size === days.length &&
    heatmapMonthSpans.length === totalCols
  ) {
    for (let c = 0; c < totalCols; c++) {
      setTextIfChanged(heatmapMonthSpans[c], monthLabels[c])
    }

    let matchedDay = null
    let matchedCell = null
    let latestActiveDay = null
    let latestActiveCell = null
    for (const day of days) {
      const cell = heatmapCellMap.get(day.date)
      if (!cell) continue
      const isSel = cell === selectedHeatmapCell || (prevSelectedDate && day.date === prevSelectedDate)
      const nextCls = `hm-cell lv-${day.level || 0}${isSel ? ' sel' : ''}`
      setClassIfChanged(cell, nextCls)
      setTitleIfChanged(
        cell,
        I18N.formatHeatmapDayTitle(day, fmtTokens(day.totalTokens), activeLang, dayTipOpts)
      )
      cell._dayData = day
      if (day.totalTokens > 0) {
        latestActiveDay = day
        latestActiveCell = cell
      }
      if (isSel) {
        matchedDay = day
        matchedCell = cell
      }
    }

    if (matchedDay && matchedCell) {
      showHeatmapTip(matchedDay, matchedCell, { immediate: true })
    } else if (latestActiveDay && latestActiveCell) {
      showHeatmapTip(latestActiveDay, latestActiveCell, { immediate: true })
    } else {
      showHeatmapTip(null, null, { immediate: true })
    }
    updateHeatmapScrollFades()
    return
  }

  // Full initial/layout rebuild
  lastHeatmapLayoutKey = layoutKey
  heatmapCellMap.clear()
  heatmapMonthSpans = []
  selectedHeatmapCell = null
  grid.innerHTML = ''
  monthsEl.innerHTML = ''
  if (Array.isArray(grid.children)) grid.children.length = 0
  if (Array.isArray(monthsEl.children)) monthsEl.children.length = 0

  const monthsFrag =
    typeof document.createDocumentFragment === 'function'
      ? document.createDocumentFragment()
      : monthsEl
  for (let c = 0; c < totalCols; c++) {
    const span = document.createElement('span')
    span.textContent = monthLabels[c]
    heatmapMonthSpans.push(span)
    monthsFrag.appendChild(span)
  }
  if (monthsFrag !== monthsEl) monthsEl.appendChild(monthsFrag)

  const gridFrag =
    typeof document.createDocumentFragment === 'function'
      ? document.createDocumentFragment()
      : grid

  for (let p = 0; p < firstDow; p++) {
    const pad = document.createElement('span')
    pad.className = 'hm-cell pad'
    gridFrag.appendChild(pad)
  }

  const doReveal = Boolean(opts.animateReveal && !reducedMotion)
  let matchedPrev = null
  let latestActive = null

  for (let i = 0; i < days.length; i++) {
    const day = days[i]
    const cell = document.createElement('span')
    const col = Math.floor((firstDow + i) / 7)
    cell.className = `hm-cell lv-${day.level || 0}${doReveal ? ' hm-reveal' : ''}`
    if (doReveal && cell.style && typeof cell.style.setProperty === 'function') {
      const bucket = Math.min(7, Math.floor((col / Math.max(1, totalCols)) * 8))
      cell.style.setProperty('--col-bucket', String(bucket))
    }
    if (cell.dataset) cell.dataset.date = day.date
    cell._dayData = day
    cell.title = I18N.formatHeatmapDayTitle(day, fmtTokens(day.totalTokens), activeLang, dayTipOpts)
    heatmapCellMap.set(day.date, cell)
    if (day.totalTokens > 0) {
      latestActive = { day, cell }
    }
    if (prevSelectedDate && day.date === prevSelectedDate) {
      matchedPrev = { day, cell }
    }
    gridFrag.appendChild(cell)
  }
  if (gridFrag !== grid) grid.appendChild(gridFrag)

  if (doReveal) {
    if (revealCleanupTimer) clearTimeout(revealCleanupTimer)
    revealCleanupTimer = setTimeout(() => {
      revealCleanupTimer = null
      for (const cell of heatmapCellMap.values()) {
        cell.classList.remove('hm-reveal')
      }
    }, 260)
  }

  if (matchedPrev) {
    showHeatmapTip(matchedPrev.day, matchedPrev.cell, { immediate: true })
  } else if (latestActive) {
    showHeatmapTip(latestActive.day, latestActive.cell, { immediate: true })
  } else {
    showHeatmapTip(null, null, { immediate: true })
  }

  requestAnimationFrame(() => {
    const sc = el('heatmapScroll')
    if (sc) {
      sc.scrollLeft = sc.scrollWidth
      updateHeatmapScrollFades()
    }
  })
}

/* ========== Distribution Bar Incremental Patcher ========== */

function shareTooltip(entry) {
  const { name, totalTokens, sharePct } = entry
  return entry.tooltip || `${name}: ${fmtTokens(totalTokens)} (${sharePctText(sharePct, totalTokens)}%)`
}

function scheduleShareWidth(fill, entry, isNew, immediate) {
  // CSS keeps tiny positive shares visible without imposing a percentage floor.
  setStylePropIfChanged(fill, 'display', entry.totalTokens > 0 ? '' : 'none')
  scheduleBarWidth(fill, Math.min(100, entry.sharePct), isNew, immediate)
}

function patchDistContainer(container, entries, immediate = false) {
  if (!container) return
  if (!entries || !entries.length) {
    container.innerHTML = ''
    if (Array.isArray(container.children)) container.children.length = 0
    container._barEl = null
    container._legendEl = null
    return
  }

  let barEl = container._barEl
  let legendEl = container._legendEl
  const isAttached = (child) => {
    if (!child) return false
    if ('parentNode' in child) return child.parentNode === container
    return Array.isArray(container.children) && container.children.includes(child)
  }
  if (!barEl || !legendEl || !isAttached(barEl) || !isAttached(legendEl)) {
    container.innerHTML = ''
    if (Array.isArray(container.children)) container.children.length = 0
    barEl = document.createElement('div')
    barEl.className = 'dist-bar'
    legendEl = document.createElement('div')
    legendEl.className = 'dist-legend'
    container.appendChild(barEl)
    container.appendChild(legendEl)
    container._barEl = barEl
    container._legendEl = legendEl
  }

  reconcileKeyedChildren(
    barEl,
    entries,
    (e) => e.key,
    () => document.createElement('span'),
    (seg, e, _i, isNew) => {
      setClassIfChanged(seg, `dist-seg ${e.colorCls}`)
      setTitleIfChanged(seg, shareTooltip(e))
      scheduleShareWidth(seg, e, isNew, immediate)
    }
  )

  reconcileKeyedChildren(
    legendEl,
    entries,
    (e) => e.key,
    () => {
      const item = document.createElement('span')
      item.className = 'dist-item'
      const dot = document.createElement('span')
      dot.className = 'dist-dot'
      const label = document.createElement('span')
      item.appendChild(dot)
      item.appendChild(label)
      item._dot = dot
      item._label = label
      return item
    },
    (item, e) => {
      setClassIfChanged(item._dot, `dist-dot ${e.colorCls}`)
      setTextIfChanged(item._label, `${e.name} ${sharePctText(e.sharePct, e.totalTokens)}%`)
      setTitleIfChanged(item, shareTooltip(e))
    }
  )
}

/* ========== Projects & Models (Keyed Incremental Cards) ========== */

function syncSourcePills(pillsWrap, sources) {
  const list = Array.isArray(sources) ? sources : []
  reconcileKeyedChildren(
    pillsWrap,
    list,
    (src) => src,
    () => document.createElement('span'),
    (pill, src) => {
      const meta = getSourceMeta(src)
      setClassIfChanged(pill, `agent-pill ${meta.cls}`)
      setTextIfChanged(pill, meta.name)
    }
  )
}

function createMetricCardEl(isProject) {
  const card = document.createElement('div')
  card.className = isProject ? 'model-card project-card' : 'model-card'

  const head = document.createElement('div')
  head.className = 'model-head'
  const title = document.createElement('span')
  title.className = 'model-title'
  const spacer = document.createElement('span')
  spacer.className = 'spacer'
  const share = document.createElement('span')
  share.className = 'model-share'
  head.appendChild(title)
  head.appendChild(spacer)
  head.appendChild(share)

  let pathEl = null
  if (isProject) {
    pathEl = document.createElement('div')
    pathEl.className = 'project-path'
  }

  const bar = document.createElement('div')
  bar.className = 'model-bar'
  const fill = document.createElement('div')
  fill.className = 'model-bar-fill'
  bar.appendChild(fill)

  const meta = document.createElement('div')
  meta.className = 'model-meta'
  const pillsWrap = document.createElement('span')
  pillsWrap.style.display = 'contents'
  const statsWrap = document.createElement('span')
  statsWrap.style.display = 'contents'
  meta.appendChild(pillsWrap)
  meta.appendChild(statsWrap)

  card.appendChild(head)
  if (pathEl) card.appendChild(pathEl)
  card.appendChild(bar)
  card.appendChild(meta)

  card._refs = { title, share, pathEl, fill, pillsWrap, statsWrap }
  return card
}

function renderProjects(projects, opts = {}) {
  const distEl = el('projectDist')
  const listEl = el('projectList')
  const d = I18N.dict(activeLang)
  const items = Array.isArray(projects) ? projects : []

  if (!items.length) {
    patchDistContainer(distEl, [])
    setEmptyState(listEl, d.emptyProjects)
    return
  }

  const top = items.slice(0, 5)
  const rest = items.slice(5)
  const chartEntries = top.map((p, idx) => ({
    key: p.projectKey,
    name: I18N.translateProjectName(p.projectKey, p.projectName, activeLang),
    totalTokens: p.totalTokens,
    sharePct: p.sharePct,
    colorCls: `proj-dot-${idx % 6}`
  }))
  if (rest.length) {
    const restTokens = rest.reduce((s, p) => s + p.totalTokens, 0)
    const restShare = Math.round(rest.reduce((s, p) => s + p.sharePct, 0) * 10) / 10
    chartEntries.push({
      key: '__other__',
      name: I18N.formatOtherBucket(rest.length, activeLang),
      totalTokens: restTokens,
      sharePct: restShare,
      colorCls: 'proj-dot-5'
    })
  }

  patchDistContainer(distEl, chartEntries, opts.immediate)

  const doReveal = Boolean(opts.animateReveal && !reducedMotion)
  reconcileKeyedChildren(
    listEl,
    items,
    (p) => p.projectKey,
    () => createMetricCardEl(true),
    (card, p, idx, isNew) => {
      const r = card._refs
      const displayName = I18N.translateProjectName(p.projectKey, p.projectName, activeLang)
      setTextIfChanged(r.title, displayName)
      setTextIfChanged(r.share, `${sharePctText(p.sharePct, p.totalTokens)}%`)

      if (r.pathEl) {
        if (p.projectPath) {
          setStylePropIfChanged(r.pathEl, 'display', 'block')
          setTextIfChanged(r.pathEl, p.projectPath)
          setTitleIfChanged(r.pathEl, p.projectPath)
        } else {
          setStylePropIfChanged(r.pathEl, 'display', 'none')
          setTextIfChanged(r.pathEl, '')
        }
      }

      scheduleShareWidth(r.fill, p, isNew, opts.immediate)
      syncSourcePills(r.pillsWrap, p.sources)

      const showValue = valueDisplayMode !== 'tokens-only'
      let costPart = ''
      if (showValue) {
        const pCov = p.pricingCoverage
        if (pCov && pCov.pricedTokens === 0 && p.totalTokens > 0) {
          costPart = `<span>${escapeHtml(d.cardCost)} <span class="unpriced-tag" title="${escapeHtml(d.noPublicRatesTitle)}">${escapeHtml(d.unpricedModelCard)}</span></span>`
        } else if (p.estimatedCostUsd != null) {
          const partialNote =
            pCov && pCov.coveragePct > 0 && pCov.coveragePct < 100
              ? ` <span class="cov-note" title="${escapeHtml(I18N.formatPricingCoverageTitle(pCov.coveragePct, fmtTokens(pCov.pricedTokens), fmtTokens(p.totalTokens), pCov.unpricedModelCount, activeLang))}">${escapeHtml(I18N.formatProjectPartialCoverage(pCov.coveragePct, activeLang))}</span>`
              : ''
          costPart = `<span>${escapeHtml(d.cardCost)} <strong>${escapeHtml(fmtCost(p.estimatedCostUsd))}</strong>${partialNote}</span>`
        }
      }
      const speedPart =
        p.avgTps != null || p.avgTtftMs != null
          ? `<span>${fmtTtft(p.avgTtftMs)} · ${fmtTps(p.avgTps, false)}</span>`
          : ''
      const topModelName =
        p.models && p.models.length ? I18N.translateModelName(p.models[0], activeLang) : ''
      const topModelPart = topModelName
        ? `<span>${escapeHtml(d.cardTopModel)} <strong>${escapeHtml(topModelName)}</strong>${p.models.length > 1 ? ` +${p.models.length - 1}` : ''}</span>`
        : ''
      const statsHtml =
        `<span>${escapeHtml(d.cardTotal)} <strong>${fmtTokens(p.totalTokens)}</strong></span>` +
        `<span>${escapeHtml(d.cardOutput)} <strong>${fmtTokens(p.output)}</strong></span>` +
        `<span>${escapeHtml(d.cardCache)} <strong>${p.cachePct}%</strong></span>` +
        `<span>${escapeHtml(I18N.formatSessionsTurns(p.sessionCount, p.turnCount, activeLang))}</span>` +
        costPart +
        topModelPart +
        speedPart

      if (r.statsWrap._html !== statsHtml) {
        r.statsWrap.innerHTML = statsHtml
        r.statsWrap._html = statsHtml
      }

      if (isNew && doReveal) {
        card.classList.add('reveal-item')
        if (card.style && typeof card.style.setProperty === 'function') {
          card.style.setProperty('--stagger', String(Math.min(idx, 5)))
        }
      } else if (!isNew) {
        card.classList.remove('reveal-item')
      }
    }
  )
}

function renderModels(models, agents, opts = {}) {
  const distEl = el('agentDist')
  const modelList = el('modelList')
  const d = I18N.dict(activeLang)

  const agentEntries = (agents || []).map((a) => {
    const meta = getSourceMeta(a.source)
    return {
      key: a.source,
      name: meta.name,
      totalTokens: a.totalTokens,
      sharePct: a.sharePct,
      colorCls: meta.segCls
    }
  })
  patchDistContainer(distEl, agentEntries, opts.immediate)

  const items = Array.isArray(models) ? models : []
  if (!items.length) {
    setEmptyState(modelList, d.emptyModels)
    return
  }

  const doReveal = Boolean(opts.animateReveal && !reducedMotion)
  reconcileKeyedChildren(
    modelList,
    items,
    (m) => m.model,
    () => createMetricCardEl(false),
    (card, m, idx, isNew) => {
      const r = card._refs
      const displayModel = I18N.translateModelName(m.model, activeLang)
      setTextIfChanged(r.title, displayModel)
      setTextIfChanged(r.share, `${sharePctText(m.sharePct, m.totalTokens)}%`)
      setClassIfChanged(r.fill, `model-bar-fill model-color-${modelColorSlot(m.model)}`)
      scheduleShareWidth(r.fill, m, isNew, opts.immediate)
      syncSourcePills(r.pillsWrap, m.sources)

      const showValue = valueDisplayMode !== 'tokens-only'
      let costPart = ''
      let ratePart = ''
      if (showValue) {
        if (m.estimatedCostUsd != null) {
          const rateTitle = m.officialRate
            ? I18N.formatOfficialModelRateTitle(m.officialRate, activeLang)
            : ''
          const rateShort = m.officialRate
            ? I18N.formatOfficialModelRateShort(m.officialRate, activeLang)
            : ''
          costPart = rateTitle
            ? `<span>${escapeHtml(d.cardCost)} <strong class="model-cost-val" title="${escapeHtml(rateTitle)}">${escapeHtml(fmtCost(m.estimatedCostUsd))}</strong></span>`
            : `<span>${escapeHtml(d.cardCost)} <strong>${escapeHtml(fmtCost(m.estimatedCostUsd))}</strong></span>`
          if (rateShort) {
            ratePart = `<span class="model-rate-note" title="${escapeHtml(rateTitle)}">${escapeHtml(rateShort)}</span>`
          }
        } else if (m.totalTokens > 0) {
          costPart = `<span>${escapeHtml(d.cardCost)} <span class="unpriced-tag" title="${escapeHtml(d.noPublicRatesTitle)}">${escapeHtml(d.unpricedModelCard)}</span></span>`
        }
      }
      const speedPart =
        m.avgTps != null || m.avgTtftMs != null
          ? `<span>${fmtTtft(m.avgTtftMs)} · ${fmtTps(m.avgTps, false)}</span>`
          : ''
      const statsHtml =
        `<span>${escapeHtml(d.cardTotal)} <strong>${fmtTokens(m.totalTokens)}</strong></span>` +
        `<span>${escapeHtml(d.cardCache)} <strong>${m.cachePct}%</strong></span>` +
        `<span>${escapeHtml(I18N.formatSessionsTurns(m.sessionCount, m.turnCount, activeLang))}</span>` +
        costPart +
        ratePart +
        speedPart

      if (r.statsWrap._html !== statsHtml) {
        r.statsWrap.innerHTML = statsHtml
        r.statsWrap._html = statsHtml
      }

      if (isNew && doReveal) {
        card.classList.add('reveal-item')
        if (card.style && typeof card.style.setProperty === 'function') {
          card.style.setProperty('--stagger', String(Math.min(idx, 5)))
        }
      } else if (!isNew) {
        card.classList.remove('reveal-item')
      }
    }
  )
}

function renderHistory(data, opts = {}) {
  if (!data) return
  lastHistory = data
  const immediate = Boolean(opts.immediate)
  const animateReveal = Boolean(opts.animateReveal)
  const lang = activeLang
  const d = I18N.dict(lang)
  const normRange = normalizeHistoryRangeUi(data.range)

  for (const btn of el('rangeCtrl').querySelectorAll('button')) {
    btn.classList.toggle('on', normalizeHistoryRangeUi(btn.dataset.range) === normRange)
  }

  const showValue = valueDisplayMode !== 'tokens-only'
  const costTile = el('kpiCostTile')
  if (costTile) {
    setStylePropIfChanged(costTile, 'display', showValue ? 'flex' : 'none')
  }

  if (animateReveal && !reducedMotion) {
    const kpis = Array.from(document.querySelectorAll('#histOverviewPane .kpi'))
    for (let i = 0; i < kpis.length; i++) {
      const kpi = kpis[i]
      kpi.classList.remove('reveal-item')
      if (kpi.style && typeof kpi.style.setProperty === 'function') {
        kpi.style.setProperty('--stagger', String(Math.min(i, 5)))
      }
    }
    if (kpis.length > 0 && typeof kpis[0].offsetWidth === 'number') {
      void kpis[0].offsetWidth
    }
    for (let i = 0; i < kpis.length; i++) {
      kpis[i].classList.add('reveal-item')
    }
  }

  const kpiDuration = 320
  tweener.setNumber('hSessions', el('hSessions'), data.sessionCount || 0, (v) => String(Math.round(v)), {
    duration: kpiDuration,
    immediate
  })
  tweener.setNumber('hTurns', el('hTurns'), data.turnCount || 0, (v) => String(Math.round(v)), {
    duration: kpiDuration,
    immediate
  })
  tweener.setNumber('hTotalTokens', el('hTotalTokens'), data.totalTokens || 0, (v) => fmtTokens(v), {
    duration: kpiDuration,
    immediate
  })
  tweener.setNumber('hActiveDays', el('hActiveDays'), data.activeDays || 0, (v) => String(Math.round(v)), {
    duration: kpiDuration,
    immediate
  })
  tweener.setNumber(
    'hCurStreak',
    el('hCurStreak'),
    data.currentStreakDays || 0,
    (v) => I18N.formatStreakDays(Math.round(v), lang),
    { duration: kpiDuration, immediate }
  )
  tweener.setNumber(
    'hMaxStreak',
    el('hMaxStreak'),
    data.longestStreakDays || 0,
    (v) => I18N.formatStreakDays(Math.round(v), lang),
    { duration: kpiDuration, immediate }
  )

  const cov = data.pricingCoverage
  const totalTok = data.totalTokens || 0
  const costSubEl = el('hCostSub')
  if (showValue) {
    if (totalTok <= 0) {
      tweener.setNumber('hCost', el('hCost'), null, (v) => fmtCost(v), {
        duration: kpiDuration,
        immediate: true,
        fallback: '—'
      })
      if (costSubEl) {
        setStylePropIfChanged(costSubEl, 'display', 'none')
        setTextIfChanged(costSubEl, '')
      }
      if (costTile) setTitleIfChanged(costTile, '')
    } else if (cov && cov.pricedTokens === 0) {
      tweener.setNumber('hCost', el('hCost'), null, (v) => fmtCost(v), {
        duration: kpiDuration,
        immediate: true,
        fallback: '—'
      })
      if (costSubEl) {
        setStylePropIfChanged(costSubEl, 'display', 'block')
        costSubEl.classList.remove('is-partial')
        setTextIfChanged(costSubEl, d.noPublicRates)
      }
      if (costTile) setTitleIfChanged(costTile, d.noPublicRatesTitle)
    } else if (data.estimatedCostUsd != null && data.estimatedCostUsd >= 0) {
      tweener.setNumber(
        'hCost',
        el('hCost'),
        data.estimatedCostUsd > 0 ? data.estimatedCostUsd : 0.0001,
        (v) => fmtCost(v),
        { duration: kpiDuration, immediate, fallback: '—' }
      )
      if (cov && cov.coveragePct > 0 && cov.coveragePct < 100) {
        const subText = I18N.formatPricingCoverageSub(
          cov.coveragePct,
          cov.unpricedModelCount,
          lang
        )
        const titleText = I18N.formatPricingCoverageTitle(
          cov.coveragePct,
          fmtTokens(cov.pricedTokens),
          fmtTokens(totalTok),
          cov.unpricedModelCount,
          lang
        )
        if (costSubEl) {
          setStylePropIfChanged(costSubEl, 'display', 'block')
          costSubEl.classList.add('is-partial')
          setTextIfChanged(costSubEl, subText)
        }
        if (costTile) setTitleIfChanged(costTile, titleText)
      } else {
        if (costSubEl) {
          setStylePropIfChanged(costSubEl, 'display', 'none')
          costSubEl.classList.remove('is-partial')
          setTextIfChanged(costSubEl, '')
        }
        if (costTile) setTitleIfChanged(costTile, d.fullPricingCoverageTitle)
      }
    } else {
      tweener.setNumber('hCost', el('hCost'), null, (v) => fmtCost(v), {
        duration: kpiDuration,
        immediate: true,
        fallback: '—'
      })
      if (costSubEl) {
        setStylePropIfChanged(costSubEl, 'display', 'block')
        costSubEl.classList.remove('is-partial')
        setTextIfChanged(costSubEl, d.noPublicRates)
      }
      if (costTile) setTitleIfChanged(costTile, d.noPublicRatesTitle)
    }
  }

  tweener.setNumber(
    'hCacheSaved',
    el('hCacheSaved'),
    data.cacheSavedTokens || 0,
    (v) => `${fmtTokens(v)} tokens`,
    { duration: kpiDuration, immediate }
  )
  tweener.setNumber(
    'hOutput',
    el('hOutput'),
    data.outputTokens || 0,
    (v) => `${fmtTokens(v)} tokens`,
    { duration: kpiDuration, immediate }
  )
  tweener.setNumber(
    'hCachePct',
    el('hCachePct'),
    data.cachePct || 0,
    (v) => `${Math.round(v)}%`,
    { duration: kpiDuration, immediate }
  )

  setTextIfChanged(
    el('heatmapSummary'),
    I18N.formatHeatmapSummary(
      normRange,
      fmtTokens(data.totalTokens || 0),
      data.activeDays || 0,
      activeLang
    )
  )

  const unattrEl = el('historyUnattrNotice')
  if (unattrEl) {
    const unattrTok = Math.max(0, Number(data.unattributedTokens || 0))
    if (unattrTok > 0) {
      setStylePropIfChanged(unattrEl, 'display', 'block')
      setTextIfChanged(
        unattrEl,
        I18N.formatUnattributedNotice(fmtTokens(unattrTok), data.unattributedSessions || 1, lang)
      )
    } else {
      setStylePropIfChanged(unattrEl, 'display', 'none')
      setTextIfChanged(unattrEl, '')
    }
  }

  const scopeNoteEl = el('historyScopeNote')
  if (scopeNoteEl) {
    setTextIfChanged(
      scopeNoteEl,
      I18N.formatHistoryScopeNote(
        data.scanWindowDays || 365,
        data.perSourceSessionCap || 400,
        lang
      )
    )
  }

  const exportBtn = el('exportCsvBtn')
  if (exportBtn) exportBtn.disabled = false

  renderHeatmap(data.heatmapDays || [], { animateReveal })
  renderProjects(data.projects || [], { animateReveal, immediate })
  renderModels(data.models || [], data.agents || [], { animateReveal, immediate })
}

/* ========== Value Display Mode & Reconciled CSV Export ========== */

function persistValueDisplayModeLocal(mode) {
  try {
    localStorage.setItem(VALUE_MODE_LOCAL_KEY, normalizeValueDisplayModeUi(mode))
  } catch {
    /* ignore storage failures in sandboxed frames */
  }
}

function loadValueDisplayModeLocal() {
  try {
    return normalizeValueDisplayModeUi(localStorage.getItem(VALUE_MODE_LOCAL_KEY))
  } catch {
    return 'api-value'
  }
}

function syncValueModeButtons() {
  const ctrl = el('valueModeCtrl')
  if (!ctrl) return
  const d = I18N.dict(activeLang)
  setAttrIfChanged(ctrl, 'aria-label', d.valueModeCtrlAria)
  for (const btn of ctrl.querySelectorAll('button[data-value-mode]')) {
    const m = normalizeValueDisplayModeUi(btn.dataset.valueMode)
    const isOn = m === valueDisplayMode
    btn.classList.toggle('on', isOn)
    setAttrIfChanged(btn, 'aria-pressed', isOn ? 'true' : 'false')
    setTitleIfChanged(btn, m === 'tokens-only' ? d.valueModeTokensTitle : d.valueModeApiTitle)
  }
}

function applyValueDisplayModeUi() {
  syncValueModeButtons()
  if (lastHistory) {
    renderHistory(lastHistory, { immediate: true })
  }
  if (cacheHealthBase) {
    renderCacheHealth(cacheHealthBase)
  }
  if (lastState) {
    renderLiveCostStrip(lastState.active, lastState.activeCost, { immediate: true })
  }
}

async function setValueDisplayMode(nextModeInput) {
  const nextMode = normalizeValueDisplayModeUi(nextModeInput)
  if (nextMode === valueDisplayMode) return
  const prevMode = valueDisplayMode
  valueDisplayMode = nextMode
  persistValueDisplayModeLocal(nextMode)
  applyValueDisplayModeUi()

  if (!bridge.canRequest()) return
  const seq = ++valueModeMutationSeq
  pendingValueMode = nextMode
  try {
    const updated = await bridge.request('setValueDisplayMode', { mode: nextMode })
    clearSettingsNotice()
    if (seq === valueModeMutationSeq) {
      pendingValueMode = null
      if (updated) render(updated, { immediate: true, preserveClockOffset: true })
    }
  } catch {
    if (seq === valueModeMutationSeq) {
      pendingValueMode = null
      valueDisplayMode =
        lastState?.valueDisplayMode !== undefined
          ? normalizeValueDisplayModeUi(lastState.valueDisplayMode)
          : prevMode
      persistValueDisplayModeLocal(valueDisplayMode)
      applyValueDisplayModeUi()
    }
    showSettingsNotice(null, 'storageSaveFailed')
  }
}

function getValueDisplayMode() {
  return valueDisplayMode
}

function neutralizeCsvFormula(raw) {
  const str = String(raw ?? '')
  if (!str) return ''
  const first = str.charAt(0)
  if (
    first === '=' ||
    first === '+' ||
    first === '-' ||
    first === '@' ||
    first === '\t' ||
    first === '\r' ||
    /^[ \t\r]+[=+\-@]/.test(str)
  ) {
    return `'${str}`
  }
  return str
}

function escapeCsvCell(value) {
  if (value === null || value === undefined) return ''
  if (typeof value === 'number') {
    return Number.isFinite(value) ? String(value) : ''
  }
  const safe = neutralizeCsvFormula(String(value))
  if (/[",\r\n]/.test(safe)) {
    return `"${safe.replace(/"/g, '""')}"`
  }
  return safe
}

function formatCsvUsd(usd) {
  if (usd == null || !Number.isFinite(usd) || usd < 0) return ''
  return usd.toFixed(4)
}

function formatCsvRate(rate) {
  if (rate == null || !Number.isFinite(rate) || rate < 0) return ''
  return Number(rate.toFixed(6)).toString()
}

const CSV_EXPORT_SCOPES = ['all', 'overview', 'daily', 'projects', 'models']

function normalizeCsvScope(scope) {
  const s = typeof scope === 'string' ? scope.trim().toLowerCase() : ''
  return CSV_EXPORT_SCOPES.includes(s) ? s : 'all'
}

function formatCsvRow(cells) {
  return cells.map(escapeCsvCell).join(',')
}

function buildOverviewCsvLines(historyData, normRange, includeCost) {
  const headers = [
    'range',
    'scan_window_days',
    'per_source_session_cap',
    'sessions',
    'turns',
    'active_days',
    'current_streak_days',
    'longest_streak_days',
    'input_tokens',
    'cache_read_tokens',
    'cache_write_tokens',
    'output_tokens',
    'reasoning_tokens',
    'total_tokens',
    'cache_hit_pct',
    'cache_saved_tokens',
    'unattributed_tokens',
    'unattributed_sessions'
  ]
  if (includeCost) {
    headers.push(
      'est_api_value_usd',
      'pricing_coverage_pct',
      'priced_tokens',
      'unpriced_tokens',
      'unpriced_model_count'
    )
  }
  const cov = historyData.pricingCoverage
  const totalTok = historyData.totalTokens || 0
  const row = [
    normRange,
    historyData.scanWindowDays || 365,
    historyData.perSourceSessionCap || 400,
    historyData.sessionCount || 0,
    historyData.turnCount || 0,
    historyData.activeDays || 0,
    historyData.currentStreakDays || 0,
    historyData.longestStreakDays || 0,
    historyData.inputTokens || 0,
    historyData.cachedTokens || 0,
    historyData.cacheWriteTokens || 0,
    historyData.outputTokens || 0,
    historyData.reasoningTokens || 0,
    totalTok,
    historyData.cachePct || 0,
    historyData.cacheSavedTokens || 0,
    historyData.unattributedTokens || 0,
    historyData.unattributedSessions || 0
  ]
  if (includeCost) {
    row.push(
      formatCsvUsd(historyData.estimatedCostUsd),
      totalTok > 0 && cov ? cov.coveragePct : '',
      cov ? cov.pricedTokens : 0,
      cov ? cov.unpricedTokens : 0,
      cov ? cov.unpricedModelCount : 0
    )
  }
  return [formatCsvRow(headers), formatCsvRow(row)]
}

function buildDailyCsvLines(historyData, normRange, includeCost, lang) {
  const rangeDays =
    normRange === '7d' ? 7 : normRange === '30d' ? 30 : normRange === '90d' ? 90 : 365
  const headers = [
    'row_type',
    'date',
    'models',
    'sessions',
    'turns',
    'input_tokens',
    'cache_read_tokens',
    'cache_write_tokens',
    'output_tokens',
    'reasoning_tokens',
    'total_tokens',
    'cache_hit_pct'
  ]
  if (includeCost) {
    headers.push('est_api_value_usd', 'pricing_coverage_pct')
  }
  const lines = [formatCsvRow(headers)]
  const allDays = Array.isArray(historyData.heatmapDays) ? historyData.heatmapDays : []
  const scopedDays = allDays.slice(-rangeDays)
  for (const day of scopedDays) {
    const dayModels = Array.isArray(day.models)
      ? day.models.map((m) => I18N.translateModelName(m, lang)).join('; ')
      : ''
    const cells = [
      'daily',
      day.date || '',
      dayModels,
      day.sessions || 0,
      day.turns || 0,
      day.inputTokens || 0,
      day.cachedTokens || 0,
      day.cacheWriteTokens || 0,
      day.outputTokens || 0,
      day.reasoningTokens || 0,
      day.totalTokens || 0,
      day.cachePct || 0
    ]
    if (includeCost) {
      const cov = day.pricingCoverage
      cells.push(
        formatCsvUsd(day.estimatedCostUsd),
        (day.totalTokens || 0) > 0 && cov ? cov.coveragePct : ''
      )
    }
    lines.push(formatCsvRow(cells))
  }
  if ((historyData.unattributedTokens || 0) > 0) {
    const unattrCells = [
      'unattributed_excluded',
      'unknown',
      'UNATTRIBUTED_EXCLUDED',
      historyData.unattributedSessions || 0,
      0,
      0,
      0,
      0,
      0,
      0,
      historyData.unattributedTokens || 0,
      0
    ]
    if (includeCost) {
      unattrCells.push('', '')
    }
    lines.push(formatCsvRow(unattrCells))
  }
  return lines
}

function buildProjectsCsvLines(historyData, normRange, includeCost, lang) {
  const headers = [
    'row_type',
    'range',
    'project_name',
    'project_path',
    'agents',
    'models',
    'sessions',
    'turns',
    'input_tokens',
    'cache_read_tokens',
    'cache_write_tokens',
    'output_tokens',
    'reasoning_tokens',
    'total_tokens',
    'share_pct',
    'cache_hit_pct'
  ]
  if (includeCost) {
    headers.push('est_api_value_usd', 'pricing_coverage_pct')
  }
  const lines = [formatCsvRow(headers)]
  for (const p of historyData.projects || []) {
    const projModels = Array.isArray(p.models)
      ? p.models.map((m) => I18N.translateModelName(m, lang)).join('; ')
      : ''
    const cells = [
      'project',
      normRange,
      I18N.translateProjectName(p.projectKey, p.projectName, lang),
      p.projectPath || '',
      Array.isArray(p.sources) ? p.sources.join(';') : '',
      projModels,
      p.sessionCount || 0,
      p.turnCount || 0,
      p.input || 0,
      p.cached || 0,
      p.cacheWrite || 0,
      p.output || 0,
      p.reasoning || 0,
      p.totalTokens || 0,
      p.sharePct || 0,
      p.cachePct || 0
    ]
    if (includeCost) {
      const cov = p.pricingCoverage
      cells.push(
        formatCsvUsd(p.estimatedCostUsd),
        (p.totalTokens || 0) > 0 && cov ? cov.coveragePct : ''
      )
    }
    lines.push(formatCsvRow(cells))
  }
  return lines
}

function buildModelsCsvLines(historyData, normRange, includeCost, lang) {
  const headers = [
    'row_type',
    'range',
    'model',
    'agents',
    'sessions',
    'turns',
    'input_tokens',
    'cache_read_tokens',
    'cache_write_tokens',
    'output_tokens',
    'reasoning_tokens',
    'total_tokens',
    'share_pct',
    'cache_hit_pct'
  ]
  if (includeCost) {
    headers.push(
      'official_input_usd_per_1m',
      'official_cached_usd_per_1m',
      'official_cache_write_usd_per_1m',
      'official_output_usd_per_1m',
      'est_api_value_usd',
      'pricing_status'
    )
  }
  const lines = [formatCsvRow(headers)]
  for (const m of historyData.models || []) {
    const cells = [
      'model',
      normRange,
      I18N.translateModelName(m.model, lang),
      Array.isArray(m.sources) ? m.sources.join(';') : '',
      m.sessionCount || 0,
      m.turnCount || 0,
      m.input || 0,
      m.cached || 0,
      m.cacheWrite || 0,
      m.output || 0,
      m.reasoning || 0,
      m.totalTokens || 0,
      m.sharePct || 0,
      m.cachePct || 0
    ]
    if (includeCost) {
      const rate = m.officialRate || null
      const isPriced = Boolean(m.hasPublicRate && (rate || m.estimatedCostUsd != null))
      cells.push(
        rate ? formatCsvRate(rate.input) : '',
        rate ? formatCsvRate(rate.cached) : '',
        rate ? formatCsvRate(rate.cacheWrite) : '',
        rate ? formatCsvRate(rate.output) : '',
        isPriced ? formatCsvUsd(m.estimatedCostUsd) : '',
        isPriced ? 'priced' : 'unpriced'
      )
    }
    lines.push(formatCsvRow(cells))
  }
  if ((historyData.unattributedTokens || 0) > 0) {
    const unattrCells = [
      'unattributed_excluded',
      'unknown',
      'UNATTRIBUTED_EXCLUDED',
      '',
      historyData.unattributedSessions || 0,
      0,
      0,
      0,
      0,
      0,
      0,
      historyData.unattributedTokens || 0,
      0,
      0
    ]
    if (includeCost) {
      unattrCells.push('', '', '', '', '', 'unattributed')
    }
    lines.push(formatCsvRow(unattrCells))
  }
  return lines
}

function buildHistoryCsv(historyData, opts = {}) {
  if (!historyData) return ''
  const mode = normalizeValueDisplayModeUi(
    opts.valueDisplayMode !== undefined ? opts.valueDisplayMode : valueDisplayMode
  )
  const includeCost = mode !== 'tokens-only'
  const lang = opts.lang === 'zh' || opts.lang === 'en' ? opts.lang : activeLang
  const normRange = normalizeHistoryRangeUi(historyData.range)
  const scope = normalizeCsvScope(opts.scope)

  let lines
  if (scope === 'overview') {
    lines = buildOverviewCsvLines(historyData, normRange, includeCost)
  } else if (scope === 'daily') {
    lines = buildDailyCsvLines(historyData, normRange, includeCost, lang)
  } else if (scope === 'projects') {
    lines = buildProjectsCsvLines(historyData, normRange, includeCost, lang)
  } else if (scope === 'models') {
    lines = buildModelsCsvLines(historyData, normRange, includeCost, lang)
  } else {
    lines = [
      formatCsvRow(['section', 'Overview', 'range', normRange, 'value_mode', mode]),
      ...buildOverviewCsvLines(historyData, normRange, includeCost),
      '',
      formatCsvRow(['section', 'Daily']),
      ...buildDailyCsvLines(historyData, normRange, includeCost, lang),
      '',
      formatCsvRow(['section', 'Projects']),
      ...buildProjectsCsvLines(historyData, normRange, includeCost, lang),
      '',
      formatCsvRow(['section', 'Models']),
      ...buildModelsCsvLines(historyData, normRange, includeCost, lang)
    ]
  }

  return `\uFEFF${lines.join('\r\n')}\r\n`
}

function setExportMenuOpen(open) {
  exportMenuOpen = Boolean(open)
  const btn = el('exportCsvBtn')
  const menu = el('exportCsvMenu')
  if (btn) {
    setAttrIfChanged(btn, 'aria-expanded', exportMenuOpen ? 'true' : 'false')
  }
  if (!menu) return
  if (exportMenuOpen) {
    menu.hidden = false
    if (btn && typeof btn.getBoundingClientRect === 'function') {
      const rect = btn.getBoundingClientRect()
      const menuWidth = 220
      const alignLeft = rect.right < menuWidth + 12
      menu.classList.toggle('align-left', alignLeft)
    } else {
      menu.classList.remove('align-left')
    }
  } else {
    menu.hidden = true
  }
}

function showExportFeedback(key, tone = 'ok') {
  const feedbackEl = el('exportFeedback')
  exportFeedbackKey = key
  exportFeedbackTone = tone
  if (feedbackEl) {
    const d = I18N.dict(activeLang)
    setTextIfChanged(feedbackEl, d[key] || '')
    setClassIfChanged(feedbackEl, `export-feedback is-${tone}`)
    setStylePropIfChanged(feedbackEl, 'display', 'inline-flex')
  }
  if (exportFeedbackTimer) clearTimeout(exportFeedbackTimer)
  exportFeedbackTimer = setTimeout(() => {
    exportFeedbackTimer = null
    exportFeedbackKey = ''
    if (feedbackEl) {
      setStylePropIfChanged(feedbackEl, 'display', 'none')
      setTextIfChanged(feedbackEl, '')
    }
  }, 3000)
}

function triggerBrowserBlobDownload(filename, csvText) {
  if (typeof Blob === 'undefined' || typeof URL === 'undefined' || typeof URL.createObjectURL !== 'function') {
    throw new Error('Blob download unavailable')
  }
  const blob = new Blob([csvText], { type: 'text/csv;charset=utf-8' })
  const url = URL.createObjectURL(blob)
  const link = document.createElement('a')
  link.href = url
  link.download = filename
  link.style.display = 'none'
  document.body?.appendChild?.(link)
  link.click()
  link.remove?.()
  setTimeout(() => {
    try {
      URL.revokeObjectURL(url)
    } catch {
      /* ignore */
    }
  }, 1000)
}

async function exportHistoryCsv(scopeInput = 'all') {
  const normScope = normalizeCsvScope(scopeInput)
  setExportMenuOpen(false)
  if (!lastHistory) {
    showExportFeedback('exportCsvNoData', 'err')
    return { status: 'empty', scope: normScope }
  }
  const normRange = normalizeHistoryRangeUi(lastHistory.range)
  const allDays = Array.isArray(lastHistory.heatmapDays) ? lastHistory.heatmapDays : []
  const lastDate = allDays.length > 0 && allDays[allDays.length - 1]?.date ? allDays[allDays.length - 1].date : 'export'
  const suggestedName = `turn-metrics-${normRange}-${normScope}-${lastDate}.csv`
  // Build CSV synchronously inside the click handler before awaiting so host files.saveAs keeps user activation.
  const csvText = buildHistoryCsv(lastHistory, {
    scope: normScope,
    valueDisplayMode,
    lang: activeLang
  })

  if (!IS_POPOVER) {
    const directSaveAs = typeof window.orca?.files?.saveAs === 'function'
    const hostSaveAs =
      !directSaveAs &&
      typeof window.orca?.host?.has === 'function' &&
      window.orca.host.has('files.saveAs') &&
      typeof window.orca?.host?.call === 'function'
    if (directSaveAs || hostSaveAs) {
      try {
        const res = directSaveAs
          ? await window.orca.files.saveAs({
              suggestedName,
              mimeType: 'text/csv;charset=utf-8',
              data: csvText
            })
          : await window.orca.host.call('files.saveAs', {
              suggestedName,
              mimeType: 'text/csv;charset=utf-8',
              data: csvText
            })
        if (res && res.status === 'cancelled') {
          return { status: 'cancelled', method: 'files.saveAs', scope: normScope }
        }
        showExportFeedback('exportCsvSaved', 'ok')
        return { status: 'saved', method: 'files.saveAs', scope: normScope, suggestedName }
      } catch (err) {
        const code = err && typeof err === 'object' ? err.code : ''
        if (code === 'cancelled') {
          return { status: 'cancelled', method: 'files.saveAs', scope: normScope }
        }
        // Only fall back to browser download when host saveAs is unavailable in this frame.
        if (code !== 'not_permitted' && code !== 'unknown_method' && code !== 'unavailable') {
          showExportFeedback('exportCsvFailed', 'err')
          return { status: 'failed', method: 'files.saveAs', scope: normScope }
        }
      }
    }
  }

  try {
    triggerBrowserBlobDownload(suggestedName, csvText)
    showExportFeedback('exportCsvSaved', 'ok')
    return { status: 'saved', method: 'blob', scope: normScope, suggestedName }
  } catch {
    showExportFeedback('exportCsvFailed', 'err')
    return { status: 'failed', method: 'blob', scope: normScope }
  }
}

/* ========== Cache Freshness Card & Live 1s Countdown ========== */

function computeClientCacheHealth(base, nowMs) {
  if (
    !base ||
    !base.enabled ||
    base.status === 'disabled' ||
    !(base.coldResendTokens > 0) ||
    !(base.lastActivityAt > 0)
  ) {
    return {
      enabled: Boolean(base && base.enabled),
      status: 'disabled',
      coldResendTokens: base?.coldResendTokens || 0,
      lastActivityAt: base?.lastActivityAt || 0,
      idleMs: 0,
      ttlMs: base?.ttlMs || 0,
      remainingMs: 0,
      cacheTtlMinutes: base?.cacheTtlMinutes || 0,
      compactRecommendK: base?.compactRecommendK || 0,
      coldCostUsd: base?.coldCostUsd ?? null,
      warmCostUsd: base?.warmCostUsd ?? null,
      extraCostUsd: base?.extraCostUsd ?? null,
      suggestCompact: false
    }
  }

  const now = typeof nowMs === 'number' && Number.isFinite(nowMs) ? nowMs : Date.now() - cacheHealthClockOffset
  const ttlMs =
    base.ttlMs > 0
      ? base.ttlMs
      : Math.round((base.effectiveTtlMinutes || base.cacheTtlMinutes || 5) * 60_000)
  const idleMs = Math.max(0, now - base.lastActivityAt)
  const remainingMs = Math.max(0, ttlMs - idleMs)

  if (base.status === 'running' && idleMs < ttlMs) {
    return {
      ...base,
      status: 'running',
      ttlMs,
      idleMs,
      remainingMs: ttlMs,
      suggestCompact: false
    }
  }

  let status
  if (idleMs >= ttlMs) {
    status = 'cold'
  } else if (remainingMs > 0 && remainingMs <= Math.min(60_000, ttlMs * 0.25)) {
    status = 'expiring'
  } else {
    status = 'warm'
  }

  const compactRecommendK = base.compactRecommendK || 0
  const suggestCompact =
    compactRecommendK > 0 &&
    (status === 'cold' || status === 'expiring') &&
    base.coldResendTokens >= compactRecommendK * 1000

  return {
    ...base,
    status,
    ttlMs,
    idleMs,
    remainingMs,
    suggestCompact
  }
}

function renderCacheHealth(baseHealth, nowMsOverride) {
  const card = el('cacheHealthCard')
  const heroBar = el('heroBar')
  const live = computeClientCacheHealth(baseHealth, nowMsOverride)
  const lang = activeLang
  const d = I18N.dict(lang)

  const isCold = live.status === 'cold'
  if (heroBar) {
    heroBar.classList.toggle('is-cold', isCold)
  }
  if (isCold) {
    tweener.reset('mCache')
    setTextIfChanged(el('mCache'), d.cacheHeroCold)
  } else if (lastState && lastState.active) {
    const scope = lastState.config?.tokenScope || 'session'
    const { cachePct } = pickScope(lastState.active, scope)
    const mCache = el('mCache')
    if (mCache && (mCache.textContent === I18N.dict('en').cacheHeroCold || mCache.textContent === I18N.dict('zh').cacheHeroCold)) {
      setTextIfChanged(mCache, I18N.formatCacheShort(cachePct, lang))
    }
  }

  if (!card) return live

  if (!live.enabled || live.status === 'disabled' || live.coldResendTokens <= 0) {
    setStylePropIfChanged(card, 'display', 'none')
    setClassIfChanged(
      card,
      `card cache-health-card${collapsedSections.has('cacheHealth') ? ' is-collapsed' : ''}`
    )
    if (chConfigOpen) setChConfigEditorOpen(false)
    return live
  }

  setStylePropIfChanged(card, 'display', 'flex')
  setClassIfChanged(
    card,
    `card cache-health-card state-${live.status}${collapsedSections.has('cacheHealth') ? ' is-collapsed' : ''}`
  )

  const pill = el('chStatusPill')
  if (pill) setClassIfChanged(pill, `ch-pill state-${live.status}`)

  const dot = el('chStatusDot')
  if (dot) setClassIfChanged(dot, `ch-dot state-${live.status}`)

  setTextIfChanged(
    el('chStatusText'),
    I18N.formatCacheStatusText(live.status, live.remainingMs, live.idleMs, lang)
  )

  const effMin =
    typeof live.effectiveTtlMinutes === 'number' && live.effectiveTtlMinutes > 0
      ? live.effectiveTtlMinutes
      : live.cacheTtlMinutes > 0
        ? live.cacheTtlMinutes
        : Math.max(1, Math.round((live.ttlMs || 300_000) / 60_000))
  const isAutoTtl = live.isAutoTtl !== undefined ? Boolean(live.isAutoTtl) : live.cacheTtlMinutes === 0
  const compactK = typeof live.compactRecommendK === 'number' ? live.compactRecommendK : 120

  const ttlNote = el('chTtlNote')
  setTextIfChanged(ttlNote, I18N.formatCacheTtlNote(effMin, isAutoTtl, compactK, lang))
  const cfgBtn = el('chConfigBtn')
  const cfgTitle = I18N.formatCacheConfigTitle(effMin, isAutoTtl, compactK, lang, live.ttlProvider)
  if (cfgBtn) {
    setTitleIfChanged(cfgBtn, cfgTitle)
    setAttrIfChanged(cfgBtn, 'aria-label', cfgTitle)
  } else {
    setTitleIfChanged(ttlNote, cfgTitle)
  }

  setTextIfChanged(
    el('chResendText'),
    I18N.formatCacheResend(live.status, fmtTokens(live.coldResendTokens), lang)
  )

  const costEl = el('chCostText')
  if (valueDisplayMode !== 'tokens-only' && live.coldCostUsd != null && live.warmCostUsd != null) {
    const coldStr = fmtCost(live.coldCostUsd)
    const warmStr = fmtCost(live.warmCostUsd)
    if (coldStr !== '-' && warmStr !== '-') {
      setStylePropIfChanged(costEl, 'display', 'inline')
      setTextIfChanged(costEl, I18N.formatCacheCostCompare(live.status, coldStr, warmStr, lang))
      setTitleIfChanged(costEl, d.cacheEstimateNoteTitle)
    } else {
      setStylePropIfChanged(costEl, 'display', 'none')
    }
  } else {
    setStylePropIfChanged(costEl, 'display', 'none')
  }

  const adviceBanner = el('chAdviceBanner')
  if (live.suggestCompact) {
    setStylePropIfChanged(adviceBanner, 'display', 'flex')
    setClassIfChanged(adviceBanner, `ch-advice state-${live.status}`)
    setTextIfChanged(el('chAdviceText'), I18N.formatCacheAdviceCompact(compactK, lang))
  } else {
    setStylePropIfChanged(adviceBanner, 'display', 'none')
  }

  return live
}

function showSettingsNotice(errOrMsg, noticeKeyOverride) {
  const d = I18N.dict(activeLang)
  const key =
    typeof noticeKeyOverride === 'string' && typeof d[noticeKeyOverride] === 'string'
      ? noticeKeyOverride
      : isPartialSettingsWriteError(errOrMsg)
        ? 'settingsSavePartialFailed'
        : 'settingsSaveFailed'
  settingsNoticeKey = key
  const text =
    typeof errOrMsg === 'string' && !errOrMsg.includes('PARTIAL_SETTINGS_WRITE')
      ? errOrMsg
      : d[key]
  const noticeEl = el('settingsNotice')
  settingsNoticeVisible = true
  if (noticeEl) {
    setTextIfChanged(noticeEl, text)
    setStylePropIfChanged(noticeEl, 'display', 'block')
  }
  if (settingsNoticeTimer) clearTimeout(settingsNoticeTimer)
  settingsNoticeTimer = setTimeout(() => {
    settingsNoticeTimer = null
    clearSettingsNotice()
  }, 4000)
}

function clearSettingsNotice() {
  settingsNoticeVisible = false
  settingsNoticeKey = 'settingsSaveFailed'
  if (settingsNoticeTimer) {
    clearTimeout(settingsNoticeTimer)
    settingsNoticeTimer = null
  }
  const noticeEl = el('settingsNotice')
  if (noticeEl) {
    setStylePropIfChanged(noticeEl, 'display', 'none')
    setTextIfChanged(noticeEl, '')
  }
}

function setChEditorError(visible, err) {
  chEditorErrorVisible = Boolean(visible)
  chEditorErrorKey = isPartialSettingsWriteError(err)
    ? 'settingsSavePartialFailed'
    : 'settingsSaveFailed'
  const errEl = el('chEditorError')
  if (!errEl) return
  if (chEditorErrorVisible) {
    const d = I18N.dict(activeLang)
    setTextIfChanged(errEl, d[chEditorErrorKey] || d.settingsSaveFailed)
    setStylePropIfChanged(errEl, 'display', 'block')
  } else {
    setStylePropIfChanged(errEl, 'display', 'none')
    setTextIfChanged(errEl, '')
  }
}

function setChConfigEditorOpen(open) {
  chConfigOpen = Boolean(open)
  setChEditorError(false)
  const editor = el('chConfigEditor')
  const btn = el('chConfigBtn')
  if (editor) setStylePropIfChanged(editor, 'display', chConfigOpen ? 'flex' : 'none')
  if (btn) {
    btn.classList.toggle('on', chConfigOpen)
    setAttrIfChanged(btn, 'aria-expanded', chConfigOpen ? 'true' : 'false')
  }
  if (chConfigOpen) {
    const compactInput = el('chCompactInput')
    const ttlInput = el('chTtlInput')
    const curCompact =
      typeof lastState?.config?.compactRecommendK === 'number'
        ? lastState.config.compactRecommendK
        : typeof cacheHealthBase?.compactRecommendK === 'number'
          ? cacheHealthBase.compactRecommendK
          : 120
    const curTtl =
      typeof lastState?.config?.cacheTtlMinutes === 'number'
        ? lastState.config.cacheTtlMinutes
        : typeof cacheHealthBase?.cacheTtlMinutes === 'number'
          ? cacheHealthBase.cacheTtlMinutes
          : 0
    if (compactInput) compactInput.value = String(curCompact)
    if (ttlInput) ttlInput.value = String(curTtl)
    if (compactInput && typeof compactInput.focus === 'function') {
      compactInput.focus()
    }
  }
}

async function saveChConfigEditor(resetToDefaults = false) {
  const compactInput = el('chCompactInput')
  const ttlInput = el('chTtlInput')
  let nextCompact = 120
  let nextTtl = 0
  if (!resetToDefaults) {
    const rawC = compactInput ? String(compactInput.value ?? '').trim() : ''
    const rawT = ttlInput ? String(ttlInput.value ?? '').trim() : ''
    const parsedC = rawC === '' ? 120 : Number(rawC)
    const parsedT = rawT === '' ? 0 : Number(rawT)
    nextCompact = Number.isFinite(parsedC) ? Math.min(2000, Math.max(0, Math.round(parsedC))) : 120
    nextTtl = Number.isFinite(parsedT) ? Math.min(1440, Math.max(0, Math.round(parsedT))) : 0
  }
  if (!bridge.canRequest()) {
    setChConfigEditorOpen(false)
    return
  }
  const seq = ++configMutationSeq
  setChEditorError(false)
  try {
    const next = await bridge.request('setCacheExpiryConfig', {
      compactRecommendK: nextCompact,
      cacheTtlMinutes: nextTtl
    })
    clearSettingsNotice()
    setChConfigEditorOpen(false)
    if (seq === configMutationSeq && next) render(next, { immediate: true })
  } catch (err) {
    // Keep editor open with user's edited input values preserved and show clear bilingual error notice
    setChEditorError(true, err)
    showSettingsNotice(err)
  }
}

function stopCacheHealthTimer() {
  if (cacheHealthTimer !== null) {
    clearTimeout(cacheHealthTimer)
    cacheHealthTimer = null
  }
}

function shouldRunCacheHealthTimer() {
  if (panelDisposed) return false
  if (activeMainTab !== 'live') return false
  if (document.hidden || document.visibilityState === 'hidden') return false
  if (
    !cacheHealthBase ||
    !cacheHealthBase.enabled ||
    cacheHealthBase.status === 'disabled' ||
    cacheHealthBase.status === 'running' ||
    !(cacheHealthBase.coldResendTokens > 0) ||
    !(cacheHealthBase.lastActivityAt > 0)
  ) {
    return false
  }
  return true
}

function syncCacheHealthTimer() {
  if (!shouldRunCacheHealthTimer()) {
    stopCacheHealthTimer()
    return
  }
  if (cacheHealthTimer !== null) return
  const tick = () => {
    cacheHealthTimer = null
    if (!shouldRunCacheHealthTimer()) return
    renderCacheHealth(cacheHealthBase)
    cacheHealthTimer = setTimeout(tick, 1000)
  }
  cacheHealthTimer = setTimeout(tick, 1000)
}

/* ========== Turn & Session Incremental Patchers ========== */

function createTurnRowEl() {
  const row = document.createElement('div')
  row.className = 'turn-row'

  const idxWrap = document.createElement('span')
  idxWrap.className = 'muted turn-idx'
  const liveDot = document.createElement('span')
  liveDot.className = 'live-dot sm'
  liveDot.style.display = 'none'
  setAttrIfChanged(liveDot, 'aria-hidden', 'true')
  const idxText = document.createElement('span')
  idxWrap.appendChild(liveDot)
  idxWrap.appendChild(idxText)

  const tokWrap = document.createElement('span')
  tokWrap.className = 'turn-tok-cell'
  const tokVal = document.createElement('span')
  const cacheSpan = document.createElement('span')
  cacheSpan.className = 'muted'
  const deltaBadge = document.createElement('span')
  deltaBadge.className = 'turn-delta-badge'
  deltaBadge.style.display = 'none'
  const reasBadge = document.createElement('span')
  reasBadge.className = 'turn-reas-badge'
  reasBadge.style.display = 'none'
  const coldBadge = document.createElement('span')
  coldBadge.className = 'turn-cold-badge'
  coldBadge.style.display = 'none'
  tokWrap.appendChild(tokVal)
  tokWrap.appendChild(cacheSpan)
  tokWrap.appendChild(deltaBadge)
  tokWrap.appendChild(reasBadge)
  tokWrap.appendChild(coldBadge)

  const ttftSpan = document.createElement('span')
  ttftSpan.className = 'muted'

  const tpsSpan = document.createElement('span')

  row.appendChild(idxWrap)
  row.appendChild(tokWrap)
  row.appendChild(ttftSpan)
  row.appendChild(tpsSpan)

  row._refs = {
    liveDot,
    idxText,
    tokWrap,
    tokVal,
    cacheSpan,
    deltaBadge,
    reasBadge,
    coldBadge,
    ttftSpan,
    tpsSpan
  }
  return row
}

function isCacheExpiryWarningActive(cfg) {
  if (!cfg) return true
  return cfg.enableCacheExpiryWarning !== false
}

function renderTurns(session, d) {
  const turnList = el('turnList')
  const missSummaryEl = el('turnMissSummary')
  if (!session || !session.turns || !session.turns.length) {
    setEmptyState(turnList, d.emptyTurns)
    if (missSummaryEl) setStylePropIfChanged(missSummaryEl, 'display', 'none')
    return
  }

  const showCacheMisses = isCacheExpiryWarningActive(lastState?.config)
  let missCount = 0
  let missTotal = 0
  if (showCacheMisses) {
    for (const t of session.turns) {
      if (t.cacheExpiredTokens && t.cacheExpiredTokens > 0) {
        missCount += 1
        missTotal += t.cacheExpiredTokens
      }
    }
  }
  if (missSummaryEl) {
    if (showCacheMisses && missCount > 0) {
      const totalStr = fmtTokens(missTotal)
      setStylePropIfChanged(missSummaryEl, 'display', 'inline-flex')
      setTextIfChanged(missSummaryEl, I18N.formatTurnMissSummary(missCount, totalStr, activeLang))
      setTitleIfChanged(
        missSummaryEl,
        I18N.formatTurnMissSummaryTitle(missCount, totalStr, activeLang)
      )
    } else {
      setStylePropIfChanged(missSummaryEl, 'display', 'none')
    }
  }

  reconcileKeyedChildren(
    turnList,
    session.turns,
    (t) => `${session.key}:${t.turnIndex}`,
    createTurnRowEl,
    (row, t, idx) => {
      const r = row._refs
      const total = t.input + t.cached + t.cacheWrite + t.output
      const cp = calcCachePct(t.input, t.cached, t.cacheWrite)
      const isLiveTurn = Boolean(t.live || (session.running && idx === 0))
      const hasColdMiss = Boolean(showCacheMisses && t.cacheExpiredTokens && t.cacheExpiredTokens > 0)

      row.classList.toggle('is-live', isLiveTurn)
      row.classList.toggle('has-cache-miss', hasColdMiss)
      setStylePropIfChanged(r.liveDot, 'display', isLiveTurn ? 'inline-block' : 'none')
      setTextIfChanged(r.idxText, `#${t.turnIndex}`)
      setTextIfChanged(r.tokVal, `${fmtTokens(total)} `)
      setTextIfChanged(r.cacheSpan, `· ${I18N.formatCacheShort(cp, activeLang)}`)
      const delta =
        typeof t.contextDeltaTokens === 'number' && Number.isFinite(t.contextDeltaTokens)
          ? t.contextDeltaTokens
          : null
      if (delta != null && Math.abs(delta) >= 10_000) {
        const signedStr = fmtSignedTokens(delta)
        const deltaCls =
          delta >= 30_000
            ? 'turn-delta-badge is-surge'
            : delta <= -10_000
              ? 'turn-delta-badge is-shrink'
              : 'turn-delta-badge is-grow'
        setStylePropIfChanged(r.deltaBadge, 'display', 'inline-flex')
        setClassIfChanged(r.deltaBadge, deltaCls)
        setTextIfChanged(r.deltaBadge, signedStr)
        setTitleIfChanged(r.deltaBadge, I18N.formatTurnDeltaTitle(delta, signedStr, activeLang))
        setTitleIfChanged(r.tokWrap, '')
      } else {
        setStylePropIfChanged(r.deltaBadge, 'display', 'none')
        if (delta != null && delta !== 0) {
          setTitleIfChanged(
            r.tokWrap,
            I18N.formatTurnDeltaTitle(delta, fmtSignedTokens(delta), activeLang)
          )
        } else {
          setTitleIfChanged(r.tokWrap, '')
        }
      }
      const turnReas = Math.max(0, t.reasoning || 0)
      if (turnReas > 0) {
        const rp = calcReasoningPct(t.output, turnReas)
        const reasStr = fmtTokens(turnReas)
        const outStr = fmtTokens(Math.max(t.output || 0, turnReas))
        setStylePropIfChanged(r.reasBadge, 'display', 'inline-flex')
        setTextIfChanged(r.reasBadge, I18N.formatTurnReasoningBadge(reasStr, rp, activeLang))
        setTitleIfChanged(r.reasBadge, I18N.formatTurnReasoningTitle(reasStr, outStr, rp, activeLang))
      } else {
        setStylePropIfChanged(r.reasBadge, 'display', 'none')
      }
      if (hasColdMiss) {
        const expStr = fmtTokens(t.cacheExpiredTokens)
        setStylePropIfChanged(r.coldBadge, 'display', 'inline-flex')
        setTextIfChanged(r.coldBadge, I18N.formatTurnColdBadge(expStr, activeLang))
        setTitleIfChanged(r.coldBadge, I18N.formatTurnColdTitle(expStr, activeLang))
      } else {
        setStylePropIfChanged(r.coldBadge, 'display', 'none')
      }
      setTextIfChanged(r.ttftSpan, fmtTtft(t.ttftMs))
      setTitleIfChanged(r.ttftSpan, d.ttftTooltip)
      setTextIfChanged(r.tpsSpan, fmtTps(t.tps, t.live))
      setTitleIfChanged(r.tpsSpan, d.tpsTooltip)
    }
  )
}

function renderLiveCostStrip(activeSession, activeCost, opts = {}) {
  const strip = el('liveCostStrip')
  if (!strip) return
  const valEl = el('sCost')
  const savedEl = el('sCostSaved')
  const noteEl = el('sCostNote')
  const lang = activeLang
  const d = I18N.dict(lang)
  const immediate = Boolean(opts.immediate)
  const showValue = valueDisplayMode !== 'tokens-only'

  if (!showValue || !activeSession || !activeCost || !(activeCost.totalTokens > 0)) {
    setStylePropIfChanged(strip, 'display', 'none')
    setTitleIfChanged(strip, '')
    if (valEl) {
      valEl.classList.remove('is-unpriced')
      tweener.setNumber('sCost', valEl, null, (v) => fmtLiveEstCost(v), {
        immediate: true,
        fallback: '—'
      })
    }
    if (savedEl) {
      setStylePropIfChanged(savedEl, 'display', 'none')
      setTextIfChanged(savedEl, '')
    }
    if (noteEl) {
      setStylePropIfChanged(noteEl, 'display', 'none')
      noteEl.classList.remove('is-partial')
      setTextIfChanged(noteEl, '')
    }
    return
  }

  setStylePropIfChanged(strip, 'display', 'flex')
  const cov = activeCost.pricingCoverage
  const isUnpriced = activeCost.pricedTokens <= 0 || activeCost.estimatedCostUsd == null

  if (isUnpriced) {
    if (valEl) {
      valEl.classList.add('is-unpriced')
      tweener.setNumber('sCost', valEl, null, (v) => fmtLiveEstCost(v), {
        immediate: true,
        fallback: '—'
      })
    }
    if (savedEl) {
      setStylePropIfChanged(savedEl, 'display', 'none')
      setTextIfChanged(savedEl, '')
    }
    if (noteEl) {
      setStylePropIfChanged(noteEl, 'display', 'inline-flex')
      noteEl.classList.remove('is-partial')
      setTextIfChanged(noteEl, d.noPublicRates)
    }
    setTitleIfChanged(strip, d.noPublicRatesTitle)
    return
  }

  if (valEl) {
    valEl.classList.remove('is-unpriced')
    tweener.setNumber(
      'sCost',
      valEl,
      activeCost.estimatedCostUsd > 0 ? activeCost.estimatedCostUsd : 0.0001,
      (v) => fmtLiveEstCost(v),
      { duration: 260, immediate, fallback: '—' }
    )
  }

  const savedStr = activeCost.savedUsd > 0 ? fmtCost(activeCost.savedUsd) : ''
  if (savedEl) {
    if (savedStr && savedStr !== '-') {
      setStylePropIfChanged(savedEl, 'display', 'inline-flex')
      setTextIfChanged(savedEl, I18N.formatLiveCostSaved(savedStr, lang))
    } else {
      setStylePropIfChanged(savedEl, 'display', 'none')
      setTextIfChanged(savedEl, '')
    }
  }

  if (noteEl) {
    if (cov && cov.coveragePct > 0 && cov.coveragePct < 100) {
      setStylePropIfChanged(noteEl, 'display', 'inline-flex')
      noteEl.classList.add('is-partial')
      setTextIfChanged(noteEl, I18N.formatLiveCostCoverageShort(cov.coveragePct, lang))
    } else {
      setStylePropIfChanged(noteEl, 'display', 'none')
      noteEl.classList.remove('is-partial')
      setTextIfChanged(noteEl, '')
    }
  }

  setTitleIfChanged(strip, I18N.formatLiveCostTooltip(activeCost, fmtTokens, fmtCost, lang))
}

function createSessionRowEl() {
  const btn = document.createElement('button')
  btn.className = 'sess-row'

  const top = document.createElement('div')
  top.className = 'sess-top'
  const pill = document.createElement('span')
  pill.className = 'agent-pill'
  const wsTag = document.createElement('span')
  wsTag.className = 'ws-tag'
  wsTag.style.display = 'none'
  const modelSpan = document.createElement('span')
  modelSpan.className = 'muted sess-model'
  const spacer = document.createElement('span')
  spacer.className = 'spacer'
  const timeWrap = document.createElement('span')
  timeWrap.className = 'muted sess-time'
  const runDot = document.createElement('span')
  runDot.className = 'live-dot sm sess-status-dot'
  runDot.style.display = 'none'
  setAttrIfChanged(runDot, 'aria-hidden', 'true')
  const timeText = document.createElement('span')
  timeWrap.appendChild(runDot)
  timeWrap.appendChild(timeText)

  top.appendChild(pill)
  top.appendChild(wsTag)
  top.appendChild(modelSpan)
  top.appendChild(spacer)
  top.appendChild(timeWrap)

  const titleEl = document.createElement('div')
  titleEl.className = 'sess-title'
  const metaEl = document.createElement('div')
  metaEl.className = 'sess-meta'

  btn.appendChild(top)
  btn.appendChild(titleEl)
  btn.appendChild(metaEl)

  btn._refs = { pill, wsTag, modelSpan, runDot, timeText, titleEl, metaEl }
  return btn
}

function renderSessions(sessions, selectedKey, d) {
  const sessList = el('sessList')
  setTextIfChanged(el('sessionCount'), I18N.formatSessionCount(sessions.length, activeLang))
  if (!sessions.length) {
    setEmptyState(sessList, d.emptySessions)
    return
  }

  reconcileKeyedChildren(
    sessList,
    sessions,
    (item) => item.key,
    createSessionRowEl,
    (btn, item) => {
      const r = btn._refs
      const meta = getSourceMeta(item.source)
      const isActive = item.key === selectedKey
      const isRunning = Boolean(item.running)

      btn.classList.toggle('active', isActive)
      btn.classList.toggle('is-running', isRunning)

      setClassIfChanged(r.pill, `agent-pill ${meta.cls}`)
      setTextIfChanged(r.pill, meta.name)

      if (item.inFocusedWorkspace) {
        setStylePropIfChanged(r.wsTag, 'display', 'inline-block')
        setTextIfChanged(r.wsTag, d.workspaceTag)
      } else {
        setStylePropIfChanged(r.wsTag, 'display', 'none')
      }

      setTextIfChanged(r.modelSpan, item.model || '')
      setStylePropIfChanged(r.runDot, 'display', isRunning ? 'inline-block' : 'none')
      setTextIfChanged(r.timeText, isRunning ? d.runningLabel : fmtRelTime(item.updatedAt))

      setTextIfChanged(
        r.titleEl,
        I18N.translateSessionTitle(item.title, item.sessionId, activeLang)
      )

      const metaLine = I18N.formatSessionMeta(
        fmtTokens(item.totals.totalTokens),
        item.totals.cachePct,
        item.turnCount,
        fmtTps(item.latestTurn ? item.latestTurn.tps : item.avgTps, Boolean(item.latestTurn?.live)),
        activeLang
      )
      setTextIfChanged(r.metaEl, metaLine)
    }
  )
}

function syncModeButtons(cfg) {
  currentClickMode = cfg?.clickOpenMode === 'popover' ? 'popover' : 'sidebar'
  popoverAutoClose = cfg?.popoverAutoClose !== false
  currentCacheAlertEnabled = cfg?.enableCacheExpiryWarning !== false
  const d = I18N.dict(activeLang)

  const modeBtn = el('popoverModeBtn')
  if (modeBtn) {
    const isPop = currentClickMode === 'popover'
    setTextIfChanged(modeBtn, isPop ? d.popoverModeOn : d.popoverModeOff)
    setTitleIfChanged(modeBtn, d.popoverModeTitle)
    modeBtn.classList.toggle('on', isPop)
  }

  const cacheAlertBtn = el('cacheAlertToggleBtn')
  if (cacheAlertBtn) {
    setTextIfChanged(cacheAlertBtn, currentCacheAlertEnabled ? d.cacheAlertOn : d.cacheAlertOff)
    setTitleIfChanged(
      cacheAlertBtn,
      currentCacheAlertEnabled ? d.cacheAlertOnTitle : d.cacheAlertOffTitle
    )
    setAttrIfChanged(cacheAlertBtn, 'aria-pressed', currentCacheAlertEnabled ? 'true' : 'false')
    cacheAlertBtn.classList.toggle('on', currentCacheAlertEnabled)
  }

  const compactInput = el('chCompactInput')
  if (compactInput) setAttrIfChanged(compactInput, 'placeholder', d.chFieldThresholdPlaceholder)
  const ttlInput = el('chTtlInput')
  if (ttlInput) setAttrIfChanged(ttlInput, 'placeholder', d.chFieldWindowPlaceholder)
}

function syncSectionPills(preset, customSections, lang) {
  const activeSections = resolveEffectiveSectionsUi(preset, customSections)
  currentEffectiveSections = activeSections
  const sectionCtrl = el('sectionCtrl')
  if (!sectionCtrl) return
  const d = I18N.dict(lang || activeLang)
  const activeSet = new Set(activeSections)
  for (const btn of sectionCtrl.querySelectorAll('button')) {
    const sec = btn.dataset?.section
    if (!sec) continue
    const isOn = activeSet.has(sec)
    const isLastActive = isOn && activeSections.length <= 1
    btn.classList.toggle('on', isOn)
    btn.classList.toggle('is-locked', isLastActive)
    setAttrIfChanged(btn, 'aria-pressed', isOn ? 'true' : 'false')
    setAttrIfChanged(btn, 'aria-disabled', isLastActive ? 'true' : 'false')
    setTitleIfChanged(btn, isLastActive ? d.minOneSectionHint : '')
  }
}

function persistCollapsedSectionsLocal(list) {
  try {
    localStorage.setItem(COLLAPSED_STORAGE_LOCAL_KEY, JSON.stringify(list))
  } catch {
    /* ignore storage failures in sandboxed frames */
  }
}

function loadCollapsedSectionsLocal() {
  try {
    const raw = localStorage.getItem(COLLAPSED_STORAGE_LOCAL_KEY)
    if (!raw) return []
    return normalizeCollapsedSectionsUi(JSON.parse(raw))
  } catch {
    return []
  }
}

function reconcileCollapsedSections(authoritativeList) {
  const base = Array.isArray(authoritativeList)
    ? normalizeCollapsedSectionsUi(authoritativeList)
    : COLLAPSIBLE_SECTIONS.filter((s) => collapsedSections.has(s))
  const next = new Set(base)
  for (const [secId, entry] of pendingSectionCollapse.entries()) {
    if (entry.collapsed) next.add(secId)
    else next.delete(secId)
  }
  collapsedSections = next
  persistCollapsedSectionsLocal(COLLAPSIBLE_SECTIONS.filter((s) => collapsedSections.has(s)))
}

function applyCollapsedSectionsUi() {
  const hint = I18N.dict(activeLang).collapseSectionHint
  if (collapsedSections.has('cacheHealth') && chConfigOpen) {
    setChConfigEditorOpen(false)
  }
  for (const secId of COLLAPSIBLE_SECTIONS) {
    const meta = COLLAPSE_SECTION_DOM[secId]
    if (!meta) continue
    const isCollapsed = collapsedSections.has(secId)
    const card = el(meta.cardId)
    if (card && card.classList) {
      card.classList.toggle('is-collapsed', isCollapsed)
    }
    const btn = el(meta.btnId)
    if (btn) {
      setAttrIfChanged(btn, 'aria-expanded', isCollapsed ? 'false' : 'true')
      setTitleIfChanged(btn, hint)
      const chevron = typeof btn.querySelector === 'function' ? btn.querySelector('.collapse-chevron') : null
      if (chevron) setTextIfChanged(chevron, isCollapsed ? '▸' : '▾')
    }
  }
}

async function toggleCollapsedSection(secId, forceCollapsed) {
  if (!COLLAPSIBLE_SECTIONS.includes(secId)) return
  const nextCollapsed =
    typeof forceCollapsed === 'boolean' ? forceCollapsed : !collapsedSections.has(secId)
  const prevCollapsed = collapsedSections.has(secId)
  if (nextCollapsed === prevCollapsed) return

  if (nextCollapsed) collapsedSections.add(secId)
  else collapsedSections.delete(secId)
  const ordered = COLLAPSIBLE_SECTIONS.filter((s) => collapsedSections.has(s))
  persistCollapsedSectionsLocal(ordered)
  applyCollapsedSectionsUi()

  if (!bridge.canRequest()) return
  const seq = ++collapseMutationSeq
  pendingSectionCollapse.set(secId, { collapsed: nextCollapsed, seq })
  try {
    const updated = await bridge.request('setCollapsedSections', {
      section: secId,
      collapsed: nextCollapsed
    })
    clearSettingsNotice()
    const curPending = pendingSectionCollapse.get(secId)
    if (curPending && curPending.seq === seq) {
      pendingSectionCollapse.delete(secId)
    }
    if (updated) {
      render(updated, { immediate: true, preserveClockOffset: true })
    }
  } catch {
    const curPending = pendingSectionCollapse.get(secId)
    if (curPending && curPending.seq === seq) {
      pendingSectionCollapse.delete(secId)
      if (Array.isArray(lastState?.collapsedSections)) {
        reconcileCollapsedSections(lastState.collapsedSections)
      } else {
        if (prevCollapsed) collapsedSections.add(secId)
        else collapsedSections.delete(secId)
        persistCollapsedSectionsLocal(COLLAPSIBLE_SECTIONS.filter((s) => collapsedSections.has(s)))
      }
      applyCollapsedSectionsUi()
    }
    showSettingsNotice(null, 'storageSaveFailed')
  }
}

function getCollapsedSections() {
  return COLLAPSIBLE_SECTIONS.filter((s) => collapsedSections.has(s))
}

function renderContextWindowRow(session, lang) {
  const row = el('contextWindowRow')
  if (!row) return
  const limit =
    session && typeof session.contextWindowTokens === 'number' && Number.isFinite(session.contextWindowTokens)
      ? session.contextWindowTokens
      : 0
  const measured = session?.hasMeasuredContext !== false
  const used = measured && limit >= 1024 ? computeSessionUsedContextTokens(session) : 0
  if (!session || !measured || limit < 1024 || used <= 0) {
    setStylePropIfChanged(row, 'display', 'none')
    setClassIfChanged(row, 'ctx-window-row')
    setTitleIfChanged(row, '')
    return
  }
  const rawPct = Math.round((used / limit) * 100)
  const clampedPct = Math.min(100, Math.max(1, rawPct))
  const usedStr = fmtTokens(used)
  const limitStr = fmtTokens(limit)
  const cls =
    rawPct >= 85 ? 'ctx-window-row is-danger' : rawPct >= 75 ? 'ctx-window-row is-warn' : 'ctx-window-row'
  setStylePropIfChanged(row, 'display', 'flex')
  setClassIfChanged(row, cls)
  setTitleIfChanged(row, I18N.formatContextWindowTitle(usedStr, limitStr, clampedPct, lang, rawPct))
  setTextIfChanged(el('contextWindowVal'), I18N.formatContextWindowUsage(usedStr, limitStr, clampedPct, rawPct))
  setStylePropIfChanged(el('contextWindowFill'), 'width', `${clampedPct}%`)
}

function render(state, opts = {}) {
  if (!state || panelDisposed) return
  if (
    !opts.forceStateSeq &&
    typeof state.stateSeq === 'number' &&
    state.stateSeq > 0 &&
    state.stateSeq < lastAppliedStateSeq
  ) {
    return
  }
  if (typeof state.stateSeq === 'number' && state.stateSeq > lastAppliedStateSeq) {
    lastAppliedStateSeq = state.stateSeq
  }
  lastState = state
  setLiveSkeletonState(false)

  if (state.config?.panelTheme && normalizeThemeMode(state.config.panelTheme) !== activeThemeMode) {
    applyPanelTheme(state.config.panelTheme)
  }

  let langChanged = false
  if (pendingLangPref === null) {
    const nextPref = state.config?.language
      ? I18N.normalizeLanguage(state.config.language)
      : activeLangPref
    const nextResolved =
      state.resolvedLanguage === 'zh' || state.resolvedLanguage === 'en'
        ? state.resolvedLanguage
        : I18N.resolveLanguage(nextPref, detectHostLocale())
    if (nextPref === 'auto' && (nextResolved === 'zh' || nextResolved === 'en')) {
      workerAutoLang = nextResolved
    }
    if (nextPref !== activeLangPref || nextResolved !== activeLang) {
      langChanged = applyPanelLanguage(nextPref, nextResolved)
      if (lastHistory) renderHistory(lastHistory, { immediate: true })
    } else {
      syncLangButton()
    }
  }

  const immediate = Boolean(opts.immediate || langChanged)
  const lang = activeLang
  const d = I18N.dict(lang)
  syncModeButtons(state.config)

  if (Array.isArray(state.collapsedSections)) {
    reconcileCollapsedSections(state.collapsedSections)
  }
  applyCollapsedSectionsUi()

  if (state.valueDisplayMode !== undefined && pendingValueMode === null) {
    const nextValueMode = normalizeValueDisplayModeUi(state.valueDisplayMode)
    if (nextValueMode !== valueDisplayMode) {
      valueDisplayMode = nextValueMode
      persistValueDisplayModeLocal(nextValueMode)
      syncValueModeButtons()
      if (lastHistory) renderHistory(lastHistory, { immediate: true })
    } else {
      syncValueModeButtons()
    }
  }

  if (!initialTabApplied) {
    initialTabApplied = true
    const preferred = state.config?.defaultPanelTab === 'live' ? 'live' : 'history'
    setMainTab(preferred, { silent: true, force: true })
  }

  const s = state.active
  const scope = state.config?.tokenScope || 'session'
  const isLive = Boolean(s?.running || s?.latestTurn?.live)

  setStylePropIfChanged(el('liveBadge'), 'display', isLive ? 'inline-flex' : 'none')
  const heroBar = el('heroBar')
  if (heroBar) heroBar.classList.toggle('is-streaming', isLive)
  const activeCard = el('activeCard')
  if (activeCard) activeCard.classList.toggle('is-streaming', isLive)

  const modeEl = el('modeBadge')
  const modeText = d.followMode[state.followMode] || ''
  const isUnsupportedAgent = !s && state.followMode === 'unsupported-agent'
  const isEmptyChat =
    !s && (state.followMode === 'empty-chat' || state.followMode === 'workspace-empty')
  setTextIfChanged(modeEl, modeText)
  if (modeEl) modeEl.classList.toggle('neutral', isEmptyChat || isUnsupportedAgent)
  setStylePropIfChanged(modeEl, 'display', !IS_POPOVER && modeText ? 'inline-block' : 'none')
  setStylePropIfChanged(el('followBtn'), 'display', state.pinnedKey ? 'inline-block' : 'none')
  el('prefixChk').checked = Boolean(state.config?.showAgentPrefix)

  for (const btn of el('scopeCtrl').querySelectorAll('button')) {
    btn.classList.toggle('on', btn.dataset.scope === scope)
  }

  const holdOptimisticPreset =
    pendingSectionMutations > 0 && optimisticPreset !== null && !opts.clearOptimisticSections
  const holdOptimisticCustom =
    pendingSectionMutations > 0 && optimisticCustomSections !== null && !opts.clearOptimisticSections
  const preset = holdOptimisticPreset
    ? optimisticPreset
    : normalizeStatusBarPresetUi(state.config?.statusBarPreset)
  const sectionsForUi = holdOptimisticCustom
    ? optimisticCustomSections
    : state.config?.statusBarSections
  const presetCtrl = el('presetCtrl')
  if (presetCtrl) {
    for (const btn of presetCtrl.querySelectorAll('button')) {
      btn.classList.toggle('on', btn.dataset.preset === preset)
    }
  }
  syncSectionPills(preset, sectionsForUi, lang)
  const controlsSummaryEl = el('controlsSummary')
  if (controlsSummaryEl) {
    setTextIfChanged(controlsSummaryEl, I18N.formatControlsSummary(scope, preset, lang))
  }

  const { tokens, cachePct } = pickScope(s, scope)
  const heroDuration = 260
  tweener.setNumber('mTokens', el('mTokens'), tokens, (v) => `${fmtTokens(v)} tokens`, {
    duration: heroDuration,
    immediate
  })

  cacheHealthBase = state.cacheHealth || null
  if (!cacheHealthBase) {
    lastCacheHealthSyncAt = 0
    cacheHealthClockOffset = 0
  } else if (
    !opts.preserveClockOffset &&
    typeof state.updatedAt === 'number' &&
    Number.isFinite(state.updatedAt) &&
    state.updatedAt > 0 &&
    state.updatedAt !== lastCacheHealthSyncAt
  ) {
    lastCacheHealthSyncAt = state.updatedAt
    cacheHealthClockOffset = Date.now() - state.updatedAt
  }
  const liveHealth = renderCacheHealth(cacheHealthBase)

  if (liveHealth.status !== 'cold') {
    tweener.setNumber(
      'mCache',
      el('mCache'),
      cachePct,
      (v) => I18N.formatCacheShort(Math.round(v), lang),
      { duration: heroDuration, immediate }
    )
  }
  syncCacheHealthTimer()
  tweener.setNumber(
    'mTurns',
    el('mTurns'),
    s ? s.turnCount : 0,
    (v) => I18N.formatTurnsShort(Math.round(v), lang),
    { duration: heroDuration, immediate }
  )

  const ttftVal = s ? (s.latestTurn ? s.latestTurn.ttftMs : s.avgTtftMs) ?? null : null
  tweener.setNumber('mTtft', el('mTtft'), ttftVal, (v) => fmtTtft(v), {
    duration: heroDuration,
    immediate,
    snapOnFirst: true,
    fallback: 'TTFT --'
  })

  const tpsVal = s ? (s.latestTurn ? s.latestTurn.tps : s.avgTps) ?? null : null
  const tpsLive = Boolean(s?.latestTurn?.live)
  tweener.setNumber(
    'mTps',
    el('mTps'),
    tpsVal != null && tpsVal > 0 ? tpsVal : null,
    (v) => fmtTps(v, tpsLive),
    { duration: heroDuration, immediate, snapOnFirst: true, fallback: '-- tok/s' }
  )

  const pill = el('agentPill')
  if (s) {
    const meta = getSourceMeta(s.source)
    setTextIfChanged(pill, meta.name)
    setClassIfChanged(pill, `agent-pill ${meta.cls}`)

    setTextIfChanged(el('modelName'), s.model || d.defaultModel)
    setTextIfChanged(el('updatedAt'), fmtRelTime(s.updatedAt))
    setTextIfChanged(
      el('sessionTitle'),
      I18N.translateSessionTitle(s.title, s.sessionId, lang)
    )
    setTextIfChanged(
      el('sessionCwd'),
      s.cwd ? (s.branch ? `${s.cwd} (${s.branch})` : s.cwd) : ''
    )
    renderContextWindowRow(s, lang)

    tweener.setNumber('sInput', el('sInput'), s.totals.input || 0, (v) => fmtTokens(v), {
      duration: 260,
      immediate
    })
    const targetCachePct = s.totals.cachePct || 0
    tweener.setNumber(
      'sCached',
      el('sCached'),
      s.totals.cached || 0,
      (v) => `${fmtTokens(v)} (${targetCachePct}%)`,
      { duration: 260, immediate }
    )
    tweener.setNumber('sOutput', el('sOutput'), s.totals.output || 0, (v) => fmtTokens(v), {
      duration: 260,
      immediate
    })
    const sReasoningEl = el('sReasoning')
    const sessReas = Math.max(0, s.totals.reasoning || 0)
    if (sReasoningEl) {
      if (sessReas > 0) {
        const reasPct = calcReasoningPct(s.totals.output, sessReas)
        const reasStr = fmtTokens(sessReas)
        const outStr = fmtTokens(Math.max(s.totals.output || 0, sessReas))
        setStylePropIfChanged(sReasoningEl, 'display', 'block')
        sReasoningEl.classList.remove('is-unreported')
        setTextIfChanged(sReasoningEl, I18N.formatReasoningSummary(reasStr, reasPct, lang))
        setTitleIfChanged(
          sReasoningEl,
          I18N.formatReasoningSummaryTitle(reasStr, outStr, reasPct, lang)
        )
      } else if ((s.totals.output || 0) > 0 || (s.turnCount || 0) > 0) {
        setStylePropIfChanged(sReasoningEl, 'display', 'block')
        sReasoningEl.classList.add('is-unreported')
        setTextIfChanged(sReasoningEl, d.reasoningNotLogged)
        setTitleIfChanged(sReasoningEl, d.reasoningNotLoggedTitle)
      } else {
        setStylePropIfChanged(sReasoningEl, 'display', 'none')
        sReasoningEl.classList.remove('is-unreported')
        setTextIfChanged(sReasoningEl, '')
        setTitleIfChanged(sReasoningEl, '')
      }
    }

    setTextIfChanged(
      el('sAvg'),
      `${fmtTtft(s.avgTtftMs).replace('TTFT ', '')} · ${fmtTps(s.avgTps)}`
    )
    setTitleIfChanged(el('sAvg'), `${d.ttftTooltip}\n${d.tpsTooltip}`)
    renderLiveCostStrip(s, state.activeCost, { immediate })
    setTextIfChanged(
      el('turnSummary'),
      I18N.formatTurnSummary(s.turns.length, s.turnCount, lang)
    )

    renderTurns(s, d)
  } else {
    const wsName = state.focusedWorkspace?.name || ''
    const wsBranch = state.focusedWorkspace?.branch || ''
    const wsSub = wsName ? (wsBranch ? `${wsName} (${wsBranch})` : wsName) : ''
    if (isUnsupportedAgent) {
      const agentName = state.focusedAgent?.name || d.unsupportedAgentFallback
      setTextIfChanged(pill, agentName)
      setClassIfChanged(pill, 'agent-pill src-default')
      setTextIfChanged(el('modelName'), '')
      setTextIfChanged(el('updatedAt'), '')
      setTextIfChanged(el('sessionTitle'), I18N.formatUnsupportedAgentTitle(agentName, lang))
      setTextIfChanged(el('sessionCwd'), wsSub)
    } else if (isEmptyChat) {
      const focusedSource = state.focusedAgent?.source
      if (focusedSource && SOURCE_LABELS[focusedSource]) {
        const meta = getSourceMeta(focusedSource)
        setTextIfChanged(pill, meta.name)
        setClassIfChanged(pill, `agent-pill ${meta.cls}`)
      } else {
        setTextIfChanged(pill, d.newChatPill)
        setClassIfChanged(pill, 'agent-pill src-default')
      }
      setTextIfChanged(el('modelName'), '')
      setTextIfChanged(el('updatedAt'), '')
      setTextIfChanged(el('sessionTitle'), d.newChatEmptyTitle)
      setTextIfChanged(el('sessionCwd'), wsSub)
    } else {
      setTextIfChanged(pill, '--')
      setClassIfChanged(pill, 'agent-pill src-default')
      setTextIfChanged(el('modelName'), '--')
      setTextIfChanged(el('updatedAt'), '--')
      setTextIfChanged(el('sessionTitle'), d.noRecentSession)
      setTextIfChanged(el('sessionCwd'), '')
    }
    tweener.setNumber('sInput', el('sInput'), 0, () => '0', { immediate: true })
    tweener.setNumber('sCached', el('sCached'), 0, () => '0', { immediate: true })
    tweener.setNumber('sOutput', el('sOutput'), 0, () => '0', { immediate: true })
    const sReasoningEmpty = el('sReasoning')
    if (sReasoningEmpty) {
      setStylePropIfChanged(sReasoningEmpty, 'display', 'none')
      sReasoningEmpty.classList.remove('is-unreported')
      setTextIfChanged(sReasoningEmpty, '')
      setTitleIfChanged(sReasoningEmpty, '')
    }
    setTextIfChanged(el('sAvg'), '--')
    setTitleIfChanged(el('sAvg'), '')
    renderLiveCostStrip(null, null, { immediate: true })
    setTextIfChanged(el('turnSummary'), '')
    renderContextWindowRow(null, lang)
    renderTurns(null, d)
  }

  renderSessions(state.sessions || [], state.selectedKey, d)
}

function setupLanguageListeners() {
  let savedLang = 'auto'
  if (IS_POPOVER && (URL_LANG === 'auto' || URL_LANG === 'zh' || URL_LANG === 'en')) {
    savedLang = URL_LANG
  } else {
    try {
      savedLang = I18N.normalizeLanguage(localStorage.getItem('orca-turn-metrics:language'))
    } catch {
      /* ignore */
    }
  }
  applyPanelLanguage(savedLang)
  const localeReportPromise = reportHostLocaleToWorker()

  if (IS_POPOVER) {
    const sub = bridge.on('locale.host', (payload) => {
      if (payload && typeof payload.locale === 'string' && payload.locale.trim()) {
        hostLocaleHint = payload.locale.trim()
        workerAutoLang = I18N.detectLanguageFromLocale(hostLocaleHint)
        if (activeLangPref === 'auto') {
          const changed = applyPanelLanguage('auto')
          if (changed) {
            if (lastState) {
              lastState = {
                ...lastState,
                resolvedLanguage: activeLang
              }
              render(lastState, { immediate: true, preserveClockOffset: true })
            }
            if (lastHistory) renderHistory(lastHistory, { immediate: true })
          }
        } else {
          syncLangButton()
        }
      }
    })
    if (sub && typeof sub.dispose === 'function') cleanupCallbacks.push(() => sub.dispose())
  }
  return localeReportPromise
}

function setupThemeListeners() {
  let savedTheme = 'auto'
  if (IS_POPOVER && (URL_THEME === 'auto' || URL_THEME === 'light' || URL_THEME === 'dark')) {
    savedTheme = URL_THEME
  } else {
    try {
      savedTheme = normalizeThemeMode(localStorage.getItem('orca-turn-metrics:panelTheme'))
    } catch {
      /* ignore */
    }
  }
  applyPanelTheme(savedTheme)
  reportHostThemeToWorker()

  if (!IS_POPOVER && window.orca && typeof window.orca.on === 'function') {
    const sub = window.orca.on('theme', (payload) => {
      if (payload && (payload.colorScheme === 'light' || payload.colorScheme === 'dark')) {
        hostThemeHint = payload.colorScheme
      }
      if (activeThemeMode === 'auto') applyPanelTheme('auto')
      reportHostThemeToWorker()
    })
    if (sub && typeof sub.dispose === 'function') cleanupCallbacks.push(() => sub.dispose())
  }

  if (IS_POPOVER) {
    const sub = bridge.on('theme.host', (payload) => {
      if (payload && (payload.colorScheme === 'light' || payload.colorScheme === 'dark')) {
        hostThemeHint = payload.colorScheme
        if (activeThemeMode === 'auto') applyPanelTheme('auto')
      }
    })
    if (sub && typeof sub.dispose === 'function') cleanupCallbacks.push(() => sub.dispose())
  }

  if (typeof MutationObserver !== 'undefined') {
    themeObserver = new MutationObserver(() => {
      if (activeThemeMode === 'auto') applyPanelTheme('auto')
      reportHostThemeToWorker()
    })
    themeObserver.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ['class', 'style', 'data-theme']
    })
    cleanupCallbacks.push(() => {
      if (themeObserver) {
        themeObserver.disconnect()
        themeObserver = null
      }
    })
  }

  if (window.matchMedia) {
    const mq = window.matchMedia('(prefers-color-scheme: light)')
    const onMq = () => {
      if (activeThemeMode === 'auto') applyPanelTheme('auto')
      reportHostThemeToWorker()
    }
    if (typeof mq.addEventListener === 'function') {
      mq.addEventListener('change', onMq)
      cleanupCallbacks.push(() => mq.removeEventListener('change', onMq))
    } else if (typeof mq.addListener === 'function') {
      mq.addListener(onMq)
      cleanupCallbacks.push(() => mq.removeListener?.(onMq))
    }

    const rmq = window.matchMedia('(prefers-reduced-motion: reduce)')
    syncReducedMotion()
    const onRmq = () => syncReducedMotion()
    if (typeof rmq.addEventListener === 'function') {
      rmq.addEventListener('change', onRmq)
      cleanupCallbacks.push(() => rmq.removeEventListener('change', onRmq))
    } else if (typeof rmq.addListener === 'function') {
      rmq.addListener(onRmq)
      cleanupCallbacks.push(() => rmq.removeListener?.(onRmq))
    }
  }
}

function disposePanel() {
  panelDisposed = true
  tweener.dispose()
  stopCacheHealthTimer()
  if (launchFeedbackTimer) {
    clearTimeout(launchFeedbackTimer)
    launchFeedbackTimer = null
  }
  if (revealCleanupTimer) {
    clearTimeout(revealCleanupTimer)
    revealCleanupTimer = null
  }
  if (settingsNoticeTimer) {
    clearTimeout(settingsNoticeTimer)
    settingsNoticeTimer = null
  }
  if (exportFeedbackTimer) {
    clearTimeout(exportFeedbackTimer)
    exportFeedbackTimer = null
  }
  closeSseSource()
  for (const fn of cleanupCallbacks) {
    try {
      fn()
    } catch {
      /* ignore */
    }
  }
  cleanupCallbacks.length = 0
}

/* Expose testable helpers for unit tests and DevTools verification */
window.TurnMetricsUI = {
  easeOutCubic,
  createMetricTweener,
  reconcileKeyedChildren,
  patchDistContainer,
  scheduleBarWidth,
  computeClientCacheHealth,
  renderCacheHealth,
  setChConfigEditorOpen,
  syncCacheHealthTimer,
  stopCacheHealthTimer,
  render,
  renderHistory,
  renderLiveCostStrip,
  buildDayModelShareEntries,
  renderHeatmapDayModels,
  showHeatmapTip,
  setMainTab,
  setHistorySub,
  applyPanelTheme,
  applyPanelLanguage,
  toggleCollapsedSection,
  getCollapsedSections,
  setValueDisplayMode,
  getValueDisplayMode,
  neutralizeCsvFormula,
  escapeCsvCell,
  normalizeCsvScope,
  setExportMenuOpen,
  buildHistoryCsv,
  exportHistoryCsv,
  tweener,
  disposePanel
}

async function init() {
  collapsedSections = new Set(loadCollapsedSectionsLocal())
  valueDisplayMode = loadValueDisplayModeLocal()
  const hostLocaleReady = setupLanguageListeners()
  setupThemeListeners()
  setupHeatmapInteractions()
  applyCollapsedSectionsUi()
  syncValueModeButtons()

  if (typeof document.addEventListener === 'function') {
    const onVisChange = () => {
      if (document.hidden || document.visibilityState === 'hidden') {
        tweener.snapAll()
        stopCacheHealthTimer()
      } else if (activeMainTab === 'live') {
        renderCacheHealth(cacheHealthBase)
        syncCacheHealthTimer()
      }
    }
    document.addEventListener('visibilitychange', onVisChange)
    cleanupCallbacks.push(() => document.removeEventListener?.('visibilitychange', onVisChange))
  }

  window.addEventListener('pagehide', disposePanel)
  window.addEventListener('beforeunload', disposePanel)
  window.addEventListener('resize', updateHeatmapScrollFades)

  if (IS_POPOVER) {
    el('closePopoverBtn').style.display = 'inline-flex'
    el('pinPopoverBtn').style.display = 'inline-flex'
    el('launchPopoverBtn').style.display = 'none'
    syncHeaderTitle()
    syncPinButton()

    el('closePopoverBtn').addEventListener('click', () => {
      bridge.closePopover()
    })

    el('pinPopoverBtn').addEventListener('click', () => {
      popoverPinned = !popoverPinned
      el('pinPopoverBtn').classList.toggle('toggle-pill', true)
      el('pinPopoverBtn').classList.toggle('on', popoverPinned)
      syncPinButton()
    })

    window.addEventListener('keydown', (ev) => {
      if (ev.key === 'Escape') {
        if (exportMenuOpen) {
          setExportMenuOpen(false)
          el('exportCsvBtn')?.focus?.()
          return
        }
        if (chConfigOpen) {
          setChConfigEditorOpen(false)
          return
        }
        bridge.closePopover()
      }
    })

    window.addEventListener('blur', () => {
      if (!popoverAutoClose || popoverPinned) return
      if (Date.now() - pageMountedAt < 1100) return
      bridge.closePopover()
    })
  } else {
    el('launchPopoverBtn').addEventListener('click', async () => {
      if (!bridge.canRequest()) return
      const res = await bridge.request('togglePopover')
      if (res && res.reason === 'no_browser') {
        launchNoBrowserActive = true
        const d = I18N.dict(activeLang)
        const btn = el('launchPopoverBtn')
        btn.textContent = d.noBrowserBtn
        btn.title = d.noBrowserTitle
        if (launchFeedbackTimer) clearTimeout(launchFeedbackTimer)
        launchFeedbackTimer = setTimeout(() => {
          launchFeedbackTimer = null
          launchNoBrowserActive = false
          const curDict = I18N.dict(activeLang)
          btn.textContent = curDict.launchPopover
          btn.title = curDict.launchPopoverTitle
        }, 2500)
      }
    })
  }

  el('langBtn').addEventListener('click', async () => {
    const hostLang = getEffectiveHostLang()
    const next = I18N.nextLanguagePreference(activeLangPref, hostLang)
    const seq = ++langReqSeq
    pendingLangPref = next

    applyPanelLanguage(next, next === 'auto' ? workerAutoLang : undefined)
    if (lastState) {
      lastState = {
        ...lastState,
        config: { ...(lastState.config || {}), language: next },
        resolvedLanguage: activeLang
      }
      render(lastState, { immediate: true, preserveClockOffset: true })
    }
    if (lastHistory) {
      renderHistory(lastHistory, { immediate: true })
    }

    if (bridge.canRequest()) {
      try {
        const updated = await bridge.request('setLanguage', { language: next })
        if (seq === langReqSeq) {
          pendingLangPref = null
          if (updated) render(updated, { immediate: true })
        }
      } catch {
        if (seq === langReqSeq) {
          pendingLangPref = null
        }
      }
    } else if (seq === langReqSeq) {
      pendingLangPref = null
    }
  })

  el('themeBtn').addEventListener('click', async () => {
    const idx = THEME_ORDER.indexOf(activeThemeMode)
    const next = THEME_ORDER[(idx + 1) % THEME_ORDER.length]
    applyPanelTheme(next)
    if (bridge.canRequest()) {
      try {
        const updated = await bridge.request('setTheme', { theme: next })
        render(updated, { immediate: true })
      } catch {
        /* local override already applied */
      }
    }
  })

  el('popoverModeBtn').addEventListener('click', async () => {
    if (!bridge.canRequest()) return
    const nextMode = currentClickMode === 'popover' ? 'sidebar' : 'popover'
    const seq = ++configMutationSeq
    try {
      const next = await bridge.request('setClickOpenMode', { mode: nextMode })
      clearSettingsNotice()
      if (seq === configMutationSeq && next) render(next)
    } catch (err) {
      showSettingsNotice(err)
      if (seq === configMutationSeq && lastState) {
        render(lastState, { immediate: true, preserveClockOffset: true, forceStateSeq: true })
      }
    }
  })

  el('refreshBtn').addEventListener('click', async () => {
    if (!bridge.canRequest()) return
    render(await bridge.request('refresh'))
    if (activeMainTab === 'history') {
      await loadHistory(true)
    }
  })

  el('followBtn').addEventListener('click', async () => {
    if (!bridge.canRequest()) return
    render(await bridge.request('pinSession', { key: null }))
  })

  el('heroBar').addEventListener('click', () => {
    setMainTab(activeMainTab === 'live' ? 'history' : 'live')
  })

  el('heroBar').addEventListener('keydown', (ev) => {
    if (ev.key === 'Enter' || ev.key === ' ') {
      ev.preventDefault()
      setMainTab(activeMainTab === 'live' ? 'history' : 'live')
    }
  })

  el('mainTabs').addEventListener('click', (ev) => {
    const btn = ev.target.closest('button[data-tab]')
    if (!btn) return
    setMainTab(btn.dataset.tab)
  })

  el('historySubTabs').addEventListener('click', (ev) => {
    const btn = ev.target.closest('button[data-sub]')
    if (!btn) return
    setHistorySub(btn.dataset.sub)
  })

  el('rangeCtrl').addEventListener('click', (ev) => {
    const btn = ev.target.closest('button[data-range]')
    if (!btn) return
    const nextRange = normalizeHistoryRangeUi(btn.dataset.range)
    if (nextRange === activeRange && lastHistory) return
    activeRange = nextRange
    // Optimistically highlight selected range immediately for instant feedback
    for (const b of el('rangeCtrl').querySelectorAll('button')) {
      b.classList.toggle('on', normalizeHistoryRangeUi(b.dataset.range) === activeRange)
    }
    void loadHistory(false, { animateReveal: true })
  })

  const valueModeCtrlEl = el('valueModeCtrl')
  if (valueModeCtrlEl) {
    valueModeCtrlEl.addEventListener('click', (ev) => {
      const btn = typeof ev.target?.closest === 'function' ? ev.target.closest('button[data-value-mode]') : null
      if (!btn) return
      void setValueDisplayMode(btn.dataset.valueMode)
    })
  }

  const exportCsvBtnEl = el('exportCsvBtn')
  const exportCsvMenuEl = el('exportCsvMenu')
  const exportMenuWrapEl = el('exportMenuWrap')
  if (exportCsvBtnEl) {
    exportCsvBtnEl.addEventListener('click', (ev) => {
      ev.stopPropagation?.()
      setExportMenuOpen(!exportMenuOpen)
    })
  }
  if (exportCsvMenuEl) {
    exportCsvMenuEl.addEventListener('click', (ev) => {
      const item =
        typeof ev.target?.closest === 'function'
          ? ev.target.closest('button[data-export-scope]')
          : null
      if (!item) return
      ev.stopPropagation?.()
      void exportHistoryCsv(item.dataset.exportScope)
    })
  }
  if (typeof document.addEventListener === 'function') {
    const onOutsideExportClick = (ev) => {
      if (!exportMenuOpen) return
      if (exportMenuWrapEl && typeof exportMenuWrapEl.contains === 'function' && exportMenuWrapEl.contains(ev.target)) {
        return
      }
      setExportMenuOpen(false)
    }
    const onGlobalExportKeydown = (ev) => {
      if (ev.key === 'Escape' && exportMenuOpen) {
        ev.preventDefault?.()
        setExportMenuOpen(false)
        exportCsvBtnEl?.focus?.()
      }
    }
    document.addEventListener('click', onOutsideExportClick)
    cleanupCallbacks.push(() => document.removeEventListener?.('click', onOutsideExportClick))
    if (!IS_POPOVER) {
      document.addEventListener('keydown', onGlobalExportKeydown)
      cleanupCallbacks.push(() => document.removeEventListener?.('keydown', onGlobalExportKeydown))
    }
  }

  el('scopeCtrl').addEventListener('click', async (ev) => {
    const btn = ev.target.closest('button[data-scope]')
    if (!btn || !bridge.canRequest()) return
    const nextScope = btn.dataset.scope
    const seq = ++configMutationSeq
    for (const b of el('scopeCtrl').querySelectorAll('button')) {
      b.classList.toggle('on', b.dataset.scope === nextScope)
    }
    try {
      const updated = await bridge.request('setScope', { scope: nextScope })
      clearSettingsNotice()
      if (seq === configMutationSeq && updated) render(updated, { immediate: true })
    } catch (err) {
      showSettingsNotice(err)
      if (seq === configMutationSeq && lastState) {
        render(lastState, { immediate: true, preserveClockOffset: true, forceStateSeq: true })
      }
    }
  })

  const presetCtrlEl = el('presetCtrl')
  if (presetCtrlEl) {
    presetCtrlEl.addEventListener('click', async (ev) => {
      const btn = ev.target.closest('button[data-preset]')
      if (!btn || !bridge.canRequest()) return
      const nextPreset = normalizeStatusBarPresetUi(btn.dataset.preset)
      const seq = ++configMutationSeq
      const secSeq = ++sectionMutationSeq
      const customSectionsSource =
        optimisticCustomSections || normalizeStatusBarSectionsUi(lastState?.config?.statusBarSections)
      pendingSectionMutations++
      optimisticPreset = nextPreset
      for (const b of presetCtrlEl.querySelectorAll('button')) {
        b.classList.toggle('on', b.dataset.preset === nextPreset)
      }
      syncSectionPills(nextPreset, customSectionsSource, activeLang)
      try {
        const updated = await bridge.request('setStatusBarPreset', { preset: nextPreset })
        clearSettingsNotice()
        if (secSeq === sectionMutationSeq) {
          optimisticPreset = null
          optimisticCustomSections = null
        }
        if (seq === configMutationSeq && secSeq === sectionMutationSeq && updated) {
          render(updated, { immediate: true, clearOptimisticSections: true })
        }
      } catch (err) {
        showSettingsNotice(err)
        if (secSeq === sectionMutationSeq) {
          optimisticPreset = null
          optimisticCustomSections = null
          if (lastState) {
            render(lastState, {
              immediate: true,
              preserveClockOffset: true,
              forceStateSeq: true,
              clearOptimisticSections: true
            })
          }
        }
      } finally {
        pendingSectionMutations = Math.max(0, pendingSectionMutations - 1)
        if (pendingSectionMutations === 0) {
          optimisticPreset = null
          optimisticCustomSections = null
        }
      }
    })
  }

  const sectionCtrlEl = el('sectionCtrl')
  if (sectionCtrlEl) {
    sectionCtrlEl.addEventListener('click', async (ev) => {
      const btn = ev.target.closest('button[data-section]')
      if (!btn || !bridge.canRequest()) return
      const targetSec = btn.dataset.section
      if (!STATUS_BAR_SECTIONS.includes(targetSec)) return
      const activeSet = new Set(currentEffectiveSections)
      if (activeSet.has(targetSec)) {
        if (activeSet.size <= 1) return
        activeSet.delete(targetSec)
      } else {
        activeSet.add(targetSec)
      }
      const nextSections = STATUS_BAR_SECTIONS.filter((s) => activeSet.has(s))
      const seq = ++configMutationSeq
      const secSeq = ++sectionMutationSeq
      pendingSectionMutations++
      optimisticPreset = 'custom'
      optimisticCustomSections = [...nextSections]
      if (presetCtrlEl) {
        for (const b of presetCtrlEl.querySelectorAll('button')) {
          b.classList.toggle('on', b.dataset.preset === 'custom')
        }
      }
      syncSectionPills('custom', nextSections, activeLang)
      try {
        const updated = await bridge.request('setStatusBarSections', {
          preset: 'custom',
          sections: nextSections
        })
        clearSettingsNotice()
        if (secSeq === sectionMutationSeq) {
          optimisticPreset = null
          optimisticCustomSections = null
        }
        if (seq === configMutationSeq && secSeq === sectionMutationSeq && updated) {
          render(updated, { immediate: true, clearOptimisticSections: true })
        }
      } catch (err) {
        showSettingsNotice(err)
        if (secSeq === sectionMutationSeq) {
          optimisticPreset = null
          optimisticCustomSections = null
          if (lastState) {
            render(lastState, {
              immediate: true,
              preserveClockOffset: true,
              forceStateSeq: true,
              clearOptimisticSections: true
            })
          }
        }
      } finally {
        pendingSectionMutations = Math.max(0, pendingSectionMutations - 1)
        if (pendingSectionMutations === 0) {
          optimisticPreset = null
          optimisticCustomSections = null
        }
      }
    })
  }

  el('prefixChk').addEventListener('change', async (ev) => {
    if (!bridge.canRequest()) return
    const nextShow = Boolean(ev.target.checked)
    const seq = ++configMutationSeq
    try {
      const updated = await bridge.request('togglePrefix', { show: nextShow })
      clearSettingsNotice()
      if (seq === configMutationSeq && updated) render(updated, { immediate: true })
    } catch (err) {
      showSettingsNotice(err)
      if (seq === configMutationSeq && lastState) {
        render(lastState, { immediate: true, preserveClockOffset: true, forceStateSeq: true })
      }
    }
  })

  const cacheAlertBtn = el('cacheAlertToggleBtn')
  if (cacheAlertBtn) {
    cacheAlertBtn.addEventListener('click', async () => {
      if (!bridge.canRequest()) return
      const nextEnabled = !currentCacheAlertEnabled
      const seq = ++configMutationSeq
      try {
        const next = await bridge.request('setCacheExpiryWarningEnabled', { enabled: nextEnabled })
        clearSettingsNotice()
        if (seq === configMutationSeq && next) render(next, { immediate: true })
      } catch (err) {
        showSettingsNotice(err)
        if (seq === configMutationSeq && lastState) {
          render(lastState, { immediate: true, preserveClockOffset: true, forceStateSeq: true })
        }
      }
    })
  }

  const chConfigBtn = el('chConfigBtn')
  if (chConfigBtn) {
    chConfigBtn.addEventListener('click', () => {
      const wasCollapsed = collapsedSections.has('cacheHealth')
      const nextOpen = wasCollapsed ? true : !chConfigOpen
      if (wasCollapsed) {
        void toggleCollapsedSection('cacheHealth', false)
      }
      setChConfigEditorOpen(nextOpen)
    })
  }

  for (const secId of COLLAPSIBLE_SECTIONS) {
    const meta = COLLAPSE_SECTION_DOM[secId]
    const btn = meta ? el(meta.btnId) : null
    if (btn) {
      btn.addEventListener('click', () => {
        void toggleCollapsedSection(secId)
      })
    }
  }

  const chSaveBtn = el('chSaveBtn')
  if (chSaveBtn) {
    chSaveBtn.addEventListener('click', () => {
      void saveChConfigEditor(false)
    })
  }

  const chResetBtn = el('chResetBtn')
  if (chResetBtn) {
    chResetBtn.addEventListener('click', () => {
      void saveChConfigEditor(true)
    })
  }

  const chConfigEditor = el('chConfigEditor')
  if (chConfigEditor) {
    chConfigEditor.addEventListener('keydown', (ev) => {
      if (ev.key === 'Enter') {
        ev.preventDefault()
        void saveChConfigEditor(false)
      } else if (ev.key === 'Escape') {
        ev.preventDefault()
        ev.stopPropagation?.()
        setChConfigEditorOpen(false)
      }
    })
  }

  // Delegated session pinning (zero per-render listener churn)
  el('sessList').addEventListener('click', async (ev) => {
    if (!bridge.canRequest()) return
    const btn = typeof ev.target?.closest === 'function' ? ev.target.closest('.sess-row[data-key]') : null
    if (!btn || !btn.dataset?.key) return
    const next = await bridge.request('pinSession', { key: btn.dataset.key })
    render(next)
  })

  const metricsSub = bridge.on('metrics.updated', (payload) => {
    render(payload)
  })
  if (metricsSub && typeof metricsSub.dispose === 'function') {
    cleanupCallbacks.push(() => metricsSub.dispose())
  }

  if (!IS_POPOVER && window.orca?.plugin?.on) {
    const pingSub = window.orca.plugin.on('panel.ping', (payload) => {
      const isVisible =
        document.visibilityState === 'visible' &&
        window.innerWidth > 0 &&
        window.innerHeight > 0 &&
        getComputedStyle(document.documentElement).visibility !== 'hidden'
      if (isVisible) {
        void window.orca.plugin.request('panelPong', { id: payload?.id }).catch(() => undefined)
      }
    })
    if (pingSub && typeof pingSub.dispose === 'function') {
      cleanupCallbacks.push(() => pingSub.dispose())
    }
  }

  if (bridge.canRequest()) {
    setLiveSkeletonState(true)
    try {
      await hostLocaleReady
      render(await bridge.request('getState'))
    } catch (err) {
      setLiveSkeletonState(false)
      console.error('Failed to load initial state:', err)
    }
  }
}

void init()
