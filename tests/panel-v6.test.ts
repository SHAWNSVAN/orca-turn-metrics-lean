// v6 regression: v5 panel/app.js had stray `})` lines after deleting the
// scope/preset button listeners — a SyntaxError killed the whole panel
// script, so the panel showed no data at all. (v13 removed the cache
// warning toggle that used to be pinned here.)
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import vm from 'node:vm'

const appJs = readFileSync(new URL('../panel/app.js', import.meta.url), 'utf8')

function fakeElement() {
  const el: any = {
    textContent: '',
    innerHTML: '',
    hidden: false,
    attrs: {} as Record<string, string>,
    listeners: {} as Record<string, Function>,
    classList: {
      set: new Set<string>(),
      toggle(name: string, force?: boolean) {
        if (force) this.set.add(name)
        else this.set.delete(name)
      },
      contains(name: string) {
        return this.set.has(name)
      }
    },
    setAttribute(k: string, v: string) {
      this.attrs[k] = v
    },
    getAttribute(k: string) {
      return this.attrs[k] ?? null
    },
    addEventListener(type: string, fn: Function) {
      this.listeners[type] = fn
    },
    click() {
      this.listeners.click?.()
    }
  }
  return el
}

function loadPanel(payload: unknown) {
  const els: Record<string, any> = {}
  for (const id of ['liveBadge', 'groups', 'turns', 'refreshBtn']) {
    els[id] = fakeElement()
  }
  const rpcCalls: Array<[string, any]> = []
  const sandbox: any = {
    document: { getElementById: (id: string) => els[id] },
    window: {
      orca: {
        plugin: {
          request: async (name: string, input: any) => {
            rpcCalls.push([name, input])
            return name === 'getState' ? payload : null
          },
          on: () => {}
        }
      }
    },
    console
  }
  sandbox.window.document = sandbox.document
  vm.createContext(sandbox)
  vm.runInContext(appJs, sandbox)
  return { els, rpcCalls }
}

const payload = {
  stateSeq: 1,
  config: {},
  focusedAgent: null,
  active: {
    title: 'pi 会话',
    source: 'pi',
    model: 'group/executor',
    running: false,
    turnCount: 20,
    avgTps: 100.7,
    latestTurn: { tps: 88.5, ttftMs: null },
    latestContext: { totalTokens: 211700 },
    totals: { totalTokens: 34700000, input: 2970000, cached: 31500000, cacheWrite: 0, output: 213600, reasoning: 70000, cachePct: 91 },
    turns: []
  }
}

test('panel app.js parses (no stray tokens)', () => {
  assert.doesNotThrow(() => new vm.Script(appJs))
})

test('panel renders current-session metrics from payload', async () => {
  const { els } = loadPanel(payload)
  await new Promise((r) => setImmediate(r))
  assert.match(els.groups.innerHTML, /211\.7k/)
  assert.match(els.groups.innerHTML, /91%/)
  assert.match(els.groups.innerHTML, /20/)
})

