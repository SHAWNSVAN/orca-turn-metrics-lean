// v8: magpie routing-log served attribution + miss notes.
// (v13 removed TTL-by-served; served display and miss notes stay.)
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { enrichSessionsWithMagpie, lookupMagpieAttribution, magpieRoutingDirs } from '../src/magpie.ts'
import type { SessionMetrics } from '../src/protocol.ts'

function session(over: Partial<SessionMetrics>): SessionMetrics {
  return {
    key: 'k', source: 'pi', sessionId: 'sess-1', title: 't', model: 'group/executor',
    updatedAt: Date.now(), lastTurnAt: Date.now(), running: false, turnCount: 2,
    totals: { input: 1000, cached: 9000, cacheWrite: 0, output: 500, reasoning: 0, totalTokens: 10500, cachePct: 90 },
    latestTurn: null,
    latestContext: { input: 1000, cached: 9000, cacheWrite: 0, output: 0, reasoning: 0, totalTokens: 10000, cachePct: 90 },
    avgTps: null, avgTtftMs: null, turns: [],
    ...over
  } as SessionMetrics
}

function routingDir(records: unknown[]): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'magpie-'))
  const now = new Date()
  const p = (n: number) => String(n).padStart(2, '0')
  const name = `${now.getFullYear()}-${p(now.getMonth() + 1)}-${p(now.getDate())}.jsonl`
  fs.writeFileSync(path.join(dir, name), records.map((r) => JSON.stringify(r)).join('\n') + '\n')
  return dir
}

test('served attribution: group/executor -> opencode-go/deepseek', () => {
  const dir = routingDir([
    { time: new Date().toISOString(), session: 'sess-1', model: 'group/executor', provider: 'opencode-go', served: 'deepseek-v4.1-flash', tries: [{ status: 200 }], affinity: { kept: true } }
  ])
  const s = session({})
  enrichSessionsWithMagpie([s], [dir])
  assert.equal(s.magpie?.served, 'deepseek-v4.1-flash')
  assert.equal(s.magpie?.provider, 'opencode-go')
  assert.equal(s.magpie?.note, undefined)
})

test('miss attribution: fallback retries and backend switch flagged', () => {
  const dir = routingDir([
    { time: new Date(Date.now() - 60000).toISOString(), session: 'sess-1', model: 'group/executor', provider: 'opencode-go', served: 'deepseek-v4.1-flash', tries: [{ status: 200 }] },
    { time: new Date().toISOString(), session: 'sess-1', model: 'group/executor', provider: 'other', served: 'glm-5', tries: [{ status: 502 }, { status: 200 }], affinity: { kept: false, why: 'provider-down' } }
  ])
  const attr = lookupMagpieAttribution(['sess-1'], [dir])
  assert.equal(attr?.backendChanged, true)
  assert.match(attr?.note || '', /换后端，miss 归因于切后端/)
  assert.match(attr?.note || '', /亲和未保持（provider-down）/)

  const dir2 = routingDir([
    { time: new Date().toISOString(), session: 'sess-2', model: 'group/executor', provider: 'opencode-go', served: 'deepseek-v4.1-flash', tries: [{ status: 502 }, { status: 502 }, { status: 200 }] }
  ])
  assert.match(lookupMagpieAttribution(['sess-2'], [dir2])?.note || '', /兜底重试，miss 归因于重试/)
})

test('no magpie log: payload unchanged, dirs auto from home + extra roots', () => {
  const s = session({})
  enrichSessionsWithMagpie([s], ['/nonexistent/magpie/routing'])
  assert.equal(s.magpie, undefined)
  assert.deepEqual(magpieRoutingDirs('/home/u', ['/wsl/home/u']), [
    path.join('/home/u', '.config', 'magpie', 'routing'),
    path.join('/wsl/home/u', '.config', 'magpie', 'routing')
  ])
  assert.deepEqual(magpieRoutingDirs('/home/u', [], '/custom/routing'), ['/custom/routing'])
})
