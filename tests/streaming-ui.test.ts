import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import vm from 'node:vm'
import type { SessionMetrics } from '../src/protocol.ts'
import activate, { computePollDelayMs, deactivate } from '../src/worker.ts'

function loadPanelUI(
  opts: {
    reducedMotion?: boolean
    hidden?: boolean
    requestAnimationFrame?: (cb: (ts: number) => void) => number
    cancelAnimationFrame?: (id: number) => void
  } = {}
) {
  const repoDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
  const i18nCode = fs.readFileSync(path.join(repoDir, 'panel', 'i18n.js'), 'utf8')
  const appCode = fs.readFileSync(path.join(repoDir, 'panel', 'app.js'), 'utf8')

  const makeNode = (id = '') => {
    const classes = new Set<string>()
    const attrs = new Map<string, string>()
    const listeners = new Map<string, Array<(ev: any) => void>>()
    let rawHtml = ''
    const node: any = {
      id,
      textContent: '',
      title: '',
      checked: false,
      style: { setProperty: () => undefined },
      dataset: {},
      children: [] as any[],
      className: '',
      parentNode: null as any,
      parentElement: null as any,
      scrollLeft: 0,
      scrollTop: 0,
      scrollWidth: 0,
      clientWidth: 0,
      scrollHeight: 0,
      clientHeight: 0,
      get innerHTML() {
        return rawHtml
      },
      set innerHTML(val: string) {
        rawHtml = String(val)
        for (const c of node.children) {
          c.parentNode = null
          c.parentElement = null
        }
        node.children.length = 0
      },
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
      removeEventListener: (ev: string, fn: (e: any) => void) => {
        const list = listeners.get(ev) || []
        const idx = list.indexOf(fn)
        if (idx >= 0) list.splice(idx, 1)
      },
      dispatch: (ev: string, payload: any = {}) => {
        for (const fn of [...(listeners.get(ev) || [])]) fn(payload)
      },
      querySelectorAll: () => [],
      querySelector: () => null,
      appendChild: (c: any) => {
        if (c.parentNode) {
          const prevIdx = c.parentNode.children.indexOf(c)
          if (prevIdx >= 0) c.parentNode.children.splice(prevIdx, 1)
        }
        c.parentNode = node
        c.parentElement = node
        node.children.push(c)
        return c
      },
      insertBefore: (c: any, ref: any) => {
        if (c.parentNode) {
          const prevIdx = c.parentNode.children.indexOf(c)
          if (prevIdx >= 0) c.parentNode.children.splice(prevIdx, 1)
        }
        c.parentNode = node
        c.parentElement = node
        if (!ref) {
          node.children.push(c)
        } else {
          const idx = node.children.indexOf(ref)
          if (idx >= 0) node.children.splice(idx, 0, c)
          else node.children.push(c)
        }
        return c
      },
      remove: () => {
        if (!node.parentNode) return
        const idx = node.parentNode.children.indexOf(node)
        if (idx >= 0) node.parentNode.children.splice(idx, 1)
        node.parentNode = null
        node.parentElement = null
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
  const docEl = makeNode('html')
  const winListeners = new Map<string, Array<(ev: any) => void>>()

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
    requestAnimationFrame: opts.requestAnimationFrame || (() => 0),
    cancelAnimationFrame: opts.cancelAnimationFrame || (() => undefined),
    performance: { now: () => 0 },
    matchMedia: (q: string) => ({
      matches: q.includes('reduced-motion') ? Boolean(opts.reducedMotion) : false,
      addEventListener: () => undefined,
      removeEventListener: () => undefined
    }),
    navigator: { language: 'en-US', languages: ['en-US'] },
    localStorage: { getItem: () => null, setItem: () => undefined },
    getComputedStyle: () => ({ getPropertyValue: () => '', overflowY: 'visible', visibility: 'visible', color: 'rgb(0,0,0)' }),
    document: {
      documentElement: docEl,
      scrollingElement: docEl,
      title: '',
      hidden: Boolean(opts.hidden),
      visibilityState: opts.hidden ? 'hidden' : 'visible',
      body: makeNode('body'),
      getElementById: getEl,
      querySelectorAll: () => [],
      createElement: () => makeNode(),
      addEventListener: () => undefined,
      removeEventListener: () => undefined
    },
    addEventListener: (ev: string, fn: (e: any) => void) => {
      const list = winListeners.get(ev) || []
      list.push(fn)
      winListeners.set(ev, list)
    },
    removeEventListener: (ev: string, fn: (e: any) => void) => {
      const list = winListeners.get(ev) || []
      const idx = list.indexOf(fn)
      if (idx >= 0) list.splice(idx, 1)
    },
    location: { search: '' },
    innerWidth: 400,
    innerHeight: 600
  }
  sandbox.window = sandbox
  sandbox.globalThis = sandbox

  vm.runInNewContext(i18nCode, sandbox, { filename: 'panel/i18n.js' })
  vm.runInNewContext(appCode, sandbox, { filename: 'panel/app.js' })

  return {
    ui: sandbox.TurnMetricsUI,
    makeNode,
    getEl,
    docEl,
    dispatchWindow: (ev: string, payload: any = {}) => {
      for (const fn of [...(winListeners.get(ev) || [])]) fn(payload)
    }
  }
}

test('MetricTweener smoothly interpolates with ease-out, retargets mid-flight without jitter, and respects reduced-motion/hidden', () => {
  const { ui } = loadPanelUI()

  assert.equal(ui.easeOutCubic(0), 0)
  assert.equal(ui.easeOutCubic(1), 1)
  assert.ok(ui.easeOutCubic(0.5) > 0.85 && ui.easeOutCubic(0.5) < 0.9)

  let fakeNow = 100
  let nextRafId = 1
  const scheduled = new Map<number, (ts: number) => void>()
  let reduced = false
  let hidden = false

  const tweener = ui.createMetricTweener({
    now: () => fakeNow,
    requestAnimationFrame: (cb: (ts: number) => void) => {
      const id = nextRafId++
      scheduled.set(id, cb)
      return id
    },
    cancelAnimationFrame: (id: number) => {
      scheduled.delete(id)
    },
    isReducedMotion: () => reduced,
    isHidden: () => hidden,
    hasRealRaf: true
  })

  const stepFrame = (advanceMs: number) => {
    fakeNow += advanceMs
    const cbs = [...scheduled.entries()]
    scheduled.clear()
    for (const [, cb] of cbs) cb(fakeNow)
  }

  const node = { textContent: '' }

  // 1. Animate 0 -> 1000 over 200ms
  tweener.setNumber('tok', node, 1000, (v: number) => `${Math.round(v)} tokens`, { duration: 200 })
  assert.equal(tweener.getActiveCount(), 1)
  assert.equal(scheduled.size, 1)

  stepFrame(100) // t = 0.5 -> easeOutCubic(0.5) = 0.875 -> 875
  assert.equal(node.textContent, '875 tokens')
  assert.equal(tweener.getActiveCount(), 1)

  // 2. Rapid update mid-flight: retarget 875 -> 2000 smoothly (single RAF loop, no jump back to 0)
  tweener.setNumber('tok', node, 2000, (v: number) => `${Math.round(v)} tokens`, { duration: 200 })
  assert.equal(scheduled.size, 1)
  const st = tweener.getState('tok')
  assert.equal(Math.round(st.from), 875)

  stepFrame(100) // halfway from 875 to 2000 -> 875 + 1125 * 0.875 = 1859.375
  assert.equal(node.textContent, '1859 tokens')

  stepFrame(120) // completed
  assert.equal(node.textContent, '2000 tokens')
  assert.equal(tweener.getActiveCount(), 0)
  assert.equal(scheduled.size, 0)

  // 3. Unchanged value does NOT trigger a new RAF loop (zero jitter), but still updates formatter on lang switch
  tweener.setNumber('tok', node, 2000, (v: number) => `${Math.round(v)} 令牌`, { duration: 200 })
  assert.equal(node.textContent, '2000 令牌')
  assert.equal(scheduled.size, 0)

  // 4. Reduced motion snaps immediately without scheduling RAF
  reduced = true
  tweener.setNumber('tok', node, 5000, (v: number) => `${Math.round(v)} tokens`, { duration: 300 })
  assert.equal(node.textContent, '5000 tokens')
  assert.equal(scheduled.size, 0)
  reduced = false

  // 5. Hidden tab snaps mid-flight tween and cancels RAF
  tweener.setNumber('tok', node, 8000, (v: number) => `${Math.round(v)} tokens`, { duration: 300 })
  assert.equal(scheduled.size, 1)
  hidden = true
  tweener.snapAll()
  assert.equal(node.textContent, '8000 tokens')
  assert.equal(scheduled.size, 0)
  assert.equal(tweener.getActiveCount(), 0)

  // 6. Null resets cleanly to fallback
  hidden = false
  tweener.setNumber('tok', node, null, (v: number) => `${v}`, { fallback: '--' })
  assert.equal(node.textContent, '--')
  assert.equal(tweener.getState('tok'), null)
})

test('reconcileKeyedChildren preserves DOM node identity and avoids redundant moves when order is stable', () => {
  const { ui, makeNode } = loadPanelUI()
  const parent = makeNode('list')

  let insertBeforeCalls = 0
  const origInsertBefore = parent.insertBefore
  parent.insertBefore = (c: any, ref: any) => {
    insertBeforeCalls++
    return origInsertBefore(c, ref)
  }

  // Start with a placeholder empty node
  const empty = makeNode('empty')
  parent.appendChild(empty)
  assert.equal(parent.children.length, 1)

  const initial = [
    { id: 'a', val: 1 },
    { id: 'b', val: 2 },
    { id: 'c', val: 3 }
  ]

  const createdNodes: any[] = []
  const run = (items: Array<{ id: string; val: number }>) =>
    ui.reconcileKeyedChildren(
      parent,
      items,
      (x: any) => x.id,
      () => {
        const n = makeNode()
        createdNodes.push(n)
        return n
      },
      (n: any, item: any) => {
        n.textContent = `${item.id}:${item.val}`
      }
    )

  run(initial)
  assert.equal(parent.children.length, 3)
  assert.equal(createdNodes.length, 3)
  const [nodeA, nodeB, nodeC] = parent.children
  assert.equal(nodeA.textContent, 'a:1')

  // Second render with updated values in same order -> ZERO insertBefore calls and exact same node references!
  insertBeforeCalls = 0
  run([
    { id: 'a', val: 10 },
    { id: 'b', val: 20 },
    { id: 'c', val: 30 }
  ])
  assert.equal(insertBeforeCalls, 0)
  assert.equal(createdNodes.length, 3)
  assert.strictEqual(parent.children[0], nodeA)
  assert.strictEqual(parent.children[1], nodeB)
  assert.strictEqual(parent.children[2], nodeC)
  assert.equal(nodeB.textContent, 'b:20')

  // Reorder + remove 'b' + add 'd' -> preserves nodeC & nodeA identity, creates only nodeD
  run([
    { id: 'c', val: 31 },
    { id: 'd', val: 40 },
    { id: 'a', val: 11 }
  ])
  assert.equal(parent.children.length, 3)
  assert.equal(createdNodes.length, 4)
  assert.strictEqual(parent.children[0], nodeC)
  assert.strictEqual(parent.children[2], nodeA)
  assert.equal(parent.children[1].textContent, 'd:40')
})

test('computePollDelayMs speeds up to 1s during active streaming turns and returns to configured cadence when idle', () => {
  const idleSession: SessionMetrics = {
    key: 'claude:s1',
    source: 'claude',
    sessionId: 's1',
    title: 'Idle',
    updatedAt: Date.now(),
    running: false,
    turnCount: 2,
    totals: { input: 10, cached: 0, cacheWrite: 0, output: 10, reasoning: 0, totalTokens: 20, cachePct: 0 },
    latestTurn: {
      turnIndex: 2,
      startedAt: 100,
      endedAt: 200,
      input: 10,
      cached: 0,
      cacheWrite: 0,
      output: 10,
      reasoning: 0,
      ttftMs: 50,
      genMs: 50,
      durMs: 100,
      tps: 200,
      live: false
    },
    latestContext: null,
    avgTps: 200,
    avgTtftMs: 50,
    turns: []
  }

  assert.equal(computePollDelayMs(3, null), 3000)
  assert.equal(computePollDelayMs(5, idleSession), 5000)
  assert.equal(computePollDelayMs(1, idleSession), 2000) // min 2s floor
  assert.equal(computePollDelayMs(3, { ...idleSession, running: true }), 1000)
  assert.equal(
    computePollDelayMs(10, {
      ...idleSession,
      running: false,
      latestTurn: { ...idleSession.latestTurn!, live: true }
    }),
    1000
  )
})

test('worker settings.onDidChange honors stopped guard after deactivate() while syncSettings is in flight', async () => {
  let resolveSettings!: (v: Record<string, unknown>) => void
  let settingsCalls = 0
  const settingsListeners: Array<() => void> = []
  let statusCallsAfterDeactivate = 0
  let postCallsAfterDeactivate = 0
  let deactivated = false

  const mockOrca: any = {
    api: { major: 1, minor: 10 },
    settings: {
      get: () => {
        settingsCalls++
        if (settingsCalls === 1) {
          return Promise.resolve({
            language: 'en',
            enableAntigravity: false,
            enableClaude: false,
            enableCodex: false,
            enableOpenCode: false,
            enableGemini: false,
            enablePi: false,
            enableHermes: false
          })
        }
        return new Promise((resolve) => {
          resolveSettings = resolve
        })
      },
      set: async () => undefined,
      onDidChange: (fn: () => void) => {
        settingsListeners.push(fn)
        return { dispose() {} }
      }
    },
    panels: {
      handle: () => ({ dispose() {} }),
      post: () => {
        if (deactivated) postCallsAfterDeactivate++
      }
    },
    commands: { register: () => ({ dispose() {} }) },
    events: { on: () => ({ dispose() {} }) },
    host: {
      has: (m: string) => m === 'statusBar.update',
      call: async () => {
        if (deactivated) statusCallsAfterDeactivate++
        return { ok: true }
      }
    },
    log: () => undefined
  }

  activate(mockOrca)
  await new Promise((r) => setTimeout(r, 30))

  // Trigger settings.onDidChange whose syncSettings() resolves AFTER deactivate()
  for (const fn of settingsListeners) fn()
  deactivated = true
  deactivate()
  resolveSettings({ language: 'zh' })
  await new Promise((r) => setTimeout(r, 40))

  assert.equal(statusCallsAfterDeactivate, 0)
  assert.equal(postCallsAfterDeactivate, 0)
})

test('daily model colors survive rank changes and resolve collisions for both segments and dots', () => {
  const { ui, getEl } = loadPanelUI()
  const colors = (...models: string[]): string[] => {
    const modelBreakdown = models.map((model) => ({ model, totalTokens: 1 }))
    ui.renderHeatmapDayModels({ totalTokens: models.length, modelBreakdown }, true)
    const [bar, legend] = getEl('heatmapDayModels').children
    return bar.children.map((seg: any, i: number) => {
      const color = seg.className.split(' ')[1]
      assert.equal(legend.children[i]._dot.className, `dist-dot ${color}`)
      return color
    })
  }

  const models = ['gpt-6.1-sol', 'gpt-6.3-astra', 'DeepSeek-V4.1-Flash', 'gemini-4-neon-high', 'claude-sonnet-4-5']
  const solo = models.map((name) => colors(name)[0])
  assert.equal(new Set(solo).size, models.length)
  assert.deepEqual(colors(...models.slice(0, 4).reverse()), solo.slice(0, 4).reverse())
  assert.deepEqual(colors(...models), [...solo.slice(0, 3), 'model-color-other'])

  // model-1 and model-14 hash to the same slot. Preserve model-2's adjacent slot.
  assert.equal(colors('model-1')[0], colors('model-14')[0])
  const mixed = colors('model-1', 'model-14', 'model-2', 'model-3')
  assert.equal(new Set(mixed).size, 4)
  assert.equal(mixed[2], colors('model-2')[0])
  assert.deepEqual(colors('model-3', 'model-2', 'model-14', 'model-1'), mixed.reverse())
})

test('tiny shares show <1% in daily and history labels and tooltips, but true zeros stay 0%', () => {
  const { ui, getEl } = loadPanelUI()
  ui.renderHeatmapDayModels({
    totalTokens: 1000,
    modelBreakdown: [{ model: 'main', totalTokens: 999 }, { model: 'tiny', totalTokens: 1 }]
  }, true)
  const daily = getEl('heatmapDayModels')
  const item = daily._legendEl.children[1]
  assert.equal(item._label.textContent, 'tiny <1%')
  assert.match(item.title, /\(<1%\)/)
  assert.equal(daily._barEl.children[1].title, item.title)
  assert.equal(daily._barEl.children[1].style.display, '')

  const dist = getEl('agentDist')
  for (const [totalTokens, sharePct, expected] of [[0, 0, '0%'], [1, 0, '<1%'], [10, 0.1, '0.1%']] as const) {
    ui.patchDistContainer(dist, [{ key: 'a', name: 'A', totalTokens, sharePct }], true)
    const seg = dist._barEl.children[0]
    const legend = dist._legendEl.children[0]
    assert.equal(legend._label.textContent, `A ${expected}`)
    assert.ok(seg.title.endsWith(`(${expected})`))
    assert.equal(legend.title, seg.title)
    assert.equal(seg.style.display, totalTokens ? '' : 'none')
    assert.equal(seg.style.width, `${sharePct}%`)
  }
})

test('patchDistContainer recovers #projectDist and #agentDist after non-empty -> empty -> non-empty range transitions', () => {
  const { ui, getEl } = loadPanelUI()

  const makeHist = (hasData: boolean) => ({
    generatedAt: Date.now(),
    range: hasData ? 'all' : '7d',
    sessionCount: hasData ? 3 : 0,
    turnCount: hasData ? 12 : 0,
    totalTokens: hasData ? 500_000 : 0,
    inputTokens: hasData ? 100_000 : 0,
    cachedTokens: hasData ? 350_000 : 0,
    cacheWriteTokens: 0,
    outputTokens: hasData ? 50_000 : 0,
    reasoningTokens: 0,
    cachePct: hasData ? 78 : 0,
    cacheSavedTokens: hasData ? 350_000 : 0,
    activeDays: hasData ? 2 : 0,
    currentStreakDays: hasData ? 1 : 0,
    longestStreakDays: hasData ? 2 : 0,
    estimatedCostUsd: hasData ? 0.004 : null,
    heatmapDays: [],
    projects: hasData
      ? [
          {
            projectKey: 'proj-a',
            projectName: 'alpha',
            sources: ['claude'],
            models: ['claude-sonnet-4-5'],
            sessionCount: 3,
            turnCount: 12,
            input: 100_000,
            cached: 350_000,
            cacheWrite: 0,
            output: 50_000,
            reasoning: 0,
            totalTokens: 500_000,
            cachePct: 78,
            avgTtftMs: 1100,
            avgTps: 90,
            estimatedCostUsd: 0.004,
            sharePct: 100
          }
        ]
      : [],
    agents: hasData
      ? [
          {
            source: 'claude',
            sessionCount: 3,
            turnCount: 12,
            totalTokens: 500_000,
            cachedTokens: 350_000,
            cachePct: 78,
            sharePct: 100
          }
        ]
      : [],
    models: hasData
      ? [
          {
            model: 'claude-sonnet-4-5',
            sources: ['claude'],
            sessionCount: 3,
            turnCount: 12,
            input: 100_000,
            cached: 350_000,
            cacheWrite: 0,
            output: 50_000,
            reasoning: 0,
            totalTokens: 500_000,
            cachePct: 78,
            avgTtftMs: 1100,
            avgTps: 90,
            estimatedCostUsd: 0.004,
            sharePct: 100
          }
        ]
      : []
  })

  const projectDist = getEl('projectDist')
  const agentDist = getEl('agentDist')

  // 1. Non-empty populates both dist containers
  ui.renderHistory(makeHist(true), { immediate: true })
  assert.equal(projectDist.children.length, 2)
  assert.equal(agentDist.children.length, 2)
  assert.equal(projectDist.children[0].children.length, 1)
  assert.equal(agentDist.children[0].children.length, 1)

  // Verify `<$0.01` is HTML-escaped in project/model cards
  const projCard = getEl('projectList').children[0]
  assert.match(projCard._refs.statsWrap.innerHTML, /&lt;\$0\.01/)
  const modCard = getEl('modelList').children[0]
  assert.match(modCard._refs.statsWrap.innerHTML, /&lt;\$0\.01/)

  // 2. Empty range clears dist containers cleanly
  ui.renderHistory(makeHist(false), { immediate: true })
  assert.equal(projectDist.children.length, 0)
  assert.equal(agentDist.children.length, 0)
  assert.equal(projectDist._barEl, null)
  assert.equal(agentDist._barEl, null)

  // 3. Returning to non-empty range MUST re-attach fresh bar + legend nodes into DOM
  ui.renderHistory(makeHist(true), { immediate: true })
  assert.equal(projectDist.children.length, 2)
  assert.equal(agentDist.children.length, 2)
  assert.equal(projectDist._barEl.parentNode, projectDist)
  assert.equal(projectDist._legendEl.parentNode, projectDist)
  assert.equal(agentDist._barEl.parentNode, agentDist)
  assert.equal(agentDist._legendEl.parentNode, agentDist)
  assert.equal(projectDist.children[0].children.length, 1)
  assert.equal(agentDist.children[0].children.length, 1)
})

test('reconcileKeyedChildren handles duplicate keys, empty keys, and duplicate pre-existing nodes without DOM leaks', () => {
  const { ui, makeNode } = loadPanelUI()
  const parent = makeNode('list')

  // Seed duplicate pre-existing nodes with same key in DOM
  const dup1 = makeNode('d1')
  dup1.dataset.key = 'x'
  const dup2 = makeNode('d2')
  dup2.dataset.key = 'x'
  parent.appendChild(dup1)
  parent.appendChild(dup2)

  const run = (items: Array<{ id: string; label: string }>) =>
    ui.reconcileKeyedChildren(
      parent,
      items,
      (x: any) => x.id,
      () => makeNode(),
      (n: any, item: any) => {
        n.textContent = item.label
      }
    )

  // Duplicate keys including collision with literal `x#1` and empty-string keys
  run([
    { id: 'x', label: 'first-x' },
    { id: 'x', label: 'second-x' },
    { id: 'x#1', label: 'literal-x#1' },
    { id: '', label: 'empty-1' },
    { id: '', label: 'empty-2' }
  ])

  assert.equal(parent.children.length, 5)
  assert.deepEqual(
    parent.children.map((c: any) => c.textContent),
    ['first-x', 'second-x', 'literal-x#1', 'empty-1', 'empty-2']
  )
  // Every child must have a distinct non-empty dataset.key
  const keys = parent.children.map((c: any) => c.dataset.key)
  assert.equal(new Set(keys).size, 5)
  assert.ok(keys.every((k: string) => k.length > 0))
  // First 'x' reused dup1, while extra pre-existing dup2 was removed
  assert.strictEqual(parent.children[0], dup1)
  assert.equal(dup2.parentNode, null)

  // Updating in place preserves identity of all 5 nodes
  const snapshot = [...parent.children]
  run([
    { id: 'x', label: 'first-x-v2' },
    { id: 'x', label: 'second-x-v2' },
    { id: 'x#1', label: 'literal-x#1-v2' },
    { id: '', label: 'empty-1-v2' },
    { id: '', label: 'empty-2-v2' }
  ])
  for (let i = 0; i < 5; i++) {
    assert.strictEqual(parent.children[i], snapshot[i])
  }

  // Removing duplicates leaves no leaked DOM nodes
  run([{ id: 'x', label: 'only-x' }])
  assert.equal(parent.children.length, 1)
  assert.strictEqual(parent.children[0], dup1)
  assert.equal(parent.children[0].textContent, 'only-x')
})

test('scheduleBarWidth cancels stale rAF so a newer bar width is never overwritten', () => {
  let nextRafId = 1
  const pendingRafs = new Map<number, (ts: number) => void>()

  const { ui, makeNode } = loadPanelUI({
    requestAnimationFrame: (cb) => {
      const id = nextRafId++
      pendingRafs.set(id, cb)
      return id
    },
    cancelAnimationFrame: (id) => {
      pendingRafs.delete(id)
    }
  })

  const fill = makeNode('fill')

  // Initial animated mount schedules rAF #1 for 35%
  ui.scheduleBarWidth(fill, 35, true, false)
  assert.equal(fill.style.width, '0%')
  assert.equal(pendingRafs.size, 1)

  // Before rAF #1 fires, a newer update sets width to 80% (isNew = false)
  ui.scheduleBarWidth(fill, 80, false, false)
  assert.equal(fill.style.width, '80%')
  assert.equal(pendingRafs.size, 0, 'stale rAF must be canceled')

  // Flush any remaining callbacks -> width stays 80%
  for (const cb of [...pendingRafs.values()]) cb(16)
  assert.equal(fill.style.width, '80%')
})

test('heatmap wheel & drag-to-scroll respect ctrlKey zoom, vertical outer scroll, scrollbar hits, and release recovery', () => {
  const { getEl, docEl, dispatchWindow } = loadPanelUI()
  const sc = getEl('heatmapScroll')
  sc.scrollWidth = 900
  sc.clientWidth = 300
  sc.clientHeight = 100
  sc.scrollLeft = 200
  sc.getBoundingClientRect = () => ({ top: 50, left: 0, width: 300, height: 108 })

  // 1. ctrlKey (pinch-to-zoom) must NOT scroll or preventDefault
  let prevented = false
  sc.dispatch('wheel', {
    ctrlKey: true,
    deltaY: 40,
    deltaX: 0,
    deltaMode: 0,
    preventDefault: () => {
      prevented = true
    }
  })
  assert.equal(prevented, false)
  assert.equal(sc.scrollLeft, 200)

  // 2. When outer root can scroll vertically in deltaY direction and shiftKey is false, do NOT hijack
  docEl.scrollHeight = 1400
  docEl.clientHeight = 600
  docEl.scrollTop = 100
  prevented = false
  sc.dispatch('wheel', {
    ctrlKey: false,
    shiftKey: false,
    deltaY: 50,
    deltaX: 0,
    deltaMode: 0,
    preventDefault: () => {
      prevented = true
    }
  })
  assert.equal(prevented, false)
  assert.equal(sc.scrollLeft, 200)

  // 3. With shiftKey held, vertical wheel DOES scroll heatmap horizontally & normalizes deltaMode=1 (*16)
  prevented = false
  sc.dispatch('wheel', {
    ctrlKey: false,
    shiftKey: true,
    deltaY: 3,
    deltaX: 0,
    deltaMode: 1,
    preventDefault: () => {
      prevented = true
    }
  })
  assert.equal(prevented, true)
  assert.equal(sc.scrollLeft, 248)

  // 4. pointerdown on horizontal scrollbar area (clientY - rect.top > clientHeight) is ignored
  sc.dispatch('pointerdown', { button: 0, pointerId: 1, clientX: 100, clientY: 155 }) // 155 - 50 = 105 > 100
  sc.dispatch('pointermove', { pointerId: 1, pointerType: 'mouse', buttons: 1, clientX: 60, clientY: 155 })
  assert.equal(sc.classList.contains('is-dragging'), false)
  assert.equal(sc.scrollLeft, 248)

  // 5. Valid drag starts, ignores wrong pointerId, and exits cleanly when mouse button released (buttons === 0) or on window blur
  sc.dispatch('pointerdown', { button: 0, pointerId: 7, clientX: 100, clientY: 90 })
  sc.dispatch('pointermove', { pointerId: 99, pointerType: 'mouse', buttons: 1, clientX: 40, clientY: 90 })
  assert.equal(sc.classList.contains('is-dragging'), false)

  sc.dispatch('pointermove', { pointerId: 7, pointerType: 'mouse', buttons: 1, clientX: 70, clientY: 90 })
  assert.equal(sc.classList.contains('is-dragging'), true)
  assert.equal(sc.scrollLeft, 278)

  // Mouse button already released outside window -> pointermove with buttons: 0 exits is-dragging immediately
  sc.dispatch('pointermove', { pointerId: 7, pointerType: 'mouse', buttons: 0, clientX: 50, clientY: 90 })
  assert.equal(sc.classList.contains('is-dragging'), false)

  // Window blur also clears active drag
  sc.dispatch('pointerdown', { button: 0, pointerId: 8, clientX: 100, clientY: 90 })
  sc.dispatch('pointermove', { pointerId: 8, pointerType: 'mouse', buttons: 1, clientX: 80, clientY: 90 })
  assert.equal(sc.classList.contains('is-dragging'), true)
  dispatchWindow('blur')
  assert.equal(sc.classList.contains('is-dragging'), false)
})
