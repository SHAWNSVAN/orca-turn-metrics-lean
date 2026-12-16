import assert from 'node:assert/strict'
import fs from 'node:fs'
import { createRequire } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { parseCodexFile } from '../src/adapters/codex.ts'
import { orcaAppDataRoots } from '../src/adapters/common.ts'
import { collectAllSessions } from '../src/adapters/index.ts'
import { parsePiFile } from '../src/adapters/pi.ts'
import {
  loadOrcaDomainIndex,
  normalizeNativeIdVariants,
  resolveWorkspaceDomainMatch,
  workspaceLookupKeys,
  type OrcaDomainIndex
} from '../src/orca-domain.ts'
import type { PluginConfig, SessionMetrics } from '../src/protocol.ts'
import {
  extractFocusedSessionHint,
  matchesSessionId,
  matchesSessionIdSet,
  normalizeAgentHint,
  orderSessionsForDisplay,
  pickActiveSession
} from '../src/selection.ts'

const req = createRequire(import.meta.url)

function withTempDir(fn: (dir: string) => void): void {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'orca-turn-metrics-test-'))
  try {
    fn(dir)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
}


test('parses Codex JSONL turns and token_count without double counting', () => {
  withTempDir((dir) => {
    const file = path.join(dir, 'rollout-12345678-1234-1234-1234-1234567890ab.jsonl')
    const lines = [
      JSON.stringify({
        type: 'session_meta',
        timestamp: '2026-12-08T10:00:00.000Z',
        payload: { id: '12345678-1234-1234-1234-1234567890ab', cwd: 'E:/repo', git: { branch: 'feat' } }
      }),
      JSON.stringify({
        type: 'event_msg',
        timestamp: '2026-12-08T10:00:00.500Z',
        payload: { type: 'task_started' }
      }),
      JSON.stringify({
        type: 'turn_context',
        timestamp: '2026-12-08T10:00:00.600Z',
        payload: { model: 'gpt-5-codex', cwd: 'E:/repo' }
      }),
      JSON.stringify({
        type: 'response_item',
        timestamp: '2026-12-08T10:00:02.600Z',
        payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Done.' }] }
      }),
      JSON.stringify({
        type: 'event_msg',
        timestamp: '2026-12-08T10:00:06.600Z',
        payload: {
          type: 'token_count',
          info: {
            last_token_usage: {
              input_tokens: 10000,
              cached_input_tokens: 6000,
              output_tokens: 400
            },
            total_token_usage: { total_tokens: 10400 }
          }
        }
      })
    ]
    fs.writeFileSync(file, lines.join('\n'), 'utf8')
    const s = parseCodexFile(file, Date.now())
    assert.ok(s)
    assert.equal(s.turnCount, 1)
    assert.equal(s.totals.input, 4000)
    assert.equal(s.totals.cached, 6000)
    assert.equal(s.totals.cachePct, 60)
    assert.equal(s.latestTurn?.ttftMs, 2000)
    assert.equal(Math.round(s.latestTurn?.tps || 0), 100)
  })
})


test('collectAllSessions handles empty or real home directory without throwing', () => {
  withTempDir((emptyHome) => {
    const cfg: PluginConfig = {
      clickOpenMode: 'sidebar',
      defaultPanelTab: 'history',
      popoverAutoClose: true,
      panelTheme: 'auto',
      language: 'auto',
      pollIntervalSec: 3,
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
      }
    }
    const sessions = collectAllSessions(cfg, emptyHome, 3)
    assert.ok(Array.isArray(sessions))
  })
})




function makeFakeSession(overrides: Partial<SessionMetrics>): SessionMetrics {
  return {
    key: 'claude:s1',
    source: 'claude',
    sessionId: 'sess-default-1111',
    title: 'Test Session',
    cwd: 'E:/ws-a',
    updatedAt: 1000,
    running: false,
    turnCount: 1,
    totals: { input: 100, cached: 0, cacheWrite: 0, output: 50, reasoning: 0, totalTokens: 150, cachePct: 0 },
    latestTurn: null,
    latestContext: null,
    avgTps: null,
    avgTtftMs: null,
    turns: [],
    ...overrides
  }
}

test('pickActiveSession prioritizes focused session hint and focused workspace over background running', () => {
  const sWsARunning = makeFakeSession({
    key: 'claude:wsA-1',
    source: 'claude',
    sessionId: 'aaaa1111-0000-0000-0000-000000000001',
    cwd: 'E:/ws-a',
    running: true,
    updatedAt: 5000
  })
  const sWsBIdle1 = makeFakeSession({
    key: 'codex:wsB-1',
    source: 'codex',
    sessionId: 'bbbb2222-0000-0000-0000-000000000002',
    cwd: 'E:/ws-b',
    running: false,
    updatedAt: 4000
  })
  const sWsBIdle2 = makeFakeSession({
    key: 'pi:wsB-2',
    source: 'pi',
    sessionId: 'cccc3333-0000-0000-0000-000000000003',
    cwd: 'E:/ws-b',
    running: false,
    updatedAt: 3000
  })
  const all = [sWsARunning, sWsBIdle1, sWsBIdle2]

  // Switching to ws-b should NOT get hijacked by a background running session in ws-a
  const rWsB = pickActiveSession(all, {
    pinnedKey: null,
    focusedPath: 'E:/ws-b',
    workspaceSessionPrefixes: new Set()
  })
  assert.equal(rWsB.session?.key, 'codex:wsB-1')
  assert.equal(rWsB.followMode, 'workspace-recent')

  // Forward-compatible activeAgent hint (PR #56974) selects exact tab within ws-b
  const hint = extractFocusedSessionHint({
    workspaceId: 'ws-b',
    activeAgent: {
      surface: 'chat',
      orcaSessionId: 'orca-chat-9',
      providerSessionId: 'cccc3333-0000-0000-0000-000000000003',
      terminalId: null,
      agent: 'pi'
    }
  })
  const rHint = pickActiveSession(all, {
    pinnedKey: null,
    focusedPath: 'E:/ws-b',
    workspaceSessionPrefixes: new Set(),
    focusedHint: hint
  })
  assert.equal(rHint.session?.key, 'pi:wsB-2')
  assert.equal(rHint.followMode, 'focused-session')

  // Same-workspace agent.status.changed session switches immediately
  const rEvent = pickActiveSession(all, {
    pinnedKey: null,
    focusedPath: 'E:/ws-b',
    workspaceSessionPrefixes: new Set(),
    lastEventSessionId: 'cccc3333-0000-0000-0000-000000000003'
  })
  assert.equal(rEvent.session?.key, 'pi:wsB-2')
  assert.equal(rEvent.followMode, 'workspace-active')

  // Display order puts focused workspace sessions first
  const ordered = orderSessionsForDisplay(all, {
    focusedPath: 'E:/ws-b',
    workspaceSessionPrefixes: new Set()
  })
  assert.equal(ordered[0].key, 'codex:wsB-1')
  assert.equal(ordered[0].inFocusedWorkspace, true)
  assert.equal(ordered[1].key, 'pi:wsB-2')
  assert.equal(ordered[1].inFocusedWorkspace, true)
  assert.equal(ordered[2].key, 'claude:wsA-1')
  assert.equal(ordered[2].inFocusedWorkspace, false)
})

test('shared-path sibling workspaces count independently and never borrow each other', () => {
  const sConv1 = makeFakeSession({
    key: 'antigravity:11111111-1111-1111-1111-111111111111',
    source: 'antigravity',
    sessionId: '11111111-1111-1111-1111-111111111111',
    cwd: '/tmp/shared-workspace',
    running: true,
    updatedAt: 9000
  })
  const sConv2 = makeFakeSession({
    key: 'antigravity:22222222-2222-2222-2222-222222222222',
    source: 'antigravity',
    sessionId: '22222222-2222-2222-2222-222222222222',
    cwd: '/tmp/shared-workspace',
    running: false,
    updatedAt: 8000
  })
  const all = [sConv1, sConv2]

  // Switching to sibling conversation #2 (same cwd!) must select conv2 even while conv1 is running
  const r2 = pickActiveSession(all, {
    pinnedKey: null,
    focusedPath: '/tmp/shared-workspace',
    workspaceSessionPrefixes: new Set(),
    exactWorkspaceNativeIds: ['22222222-2222-2222-2222-222222222222'],
    otherWorkspaceNativeIds: new Set(['11111111-1111-1111-1111-111111111111']),
    strictWorkspaceIsolation: true
  })
  assert.equal(r2.session?.key, sConv2.key)
  assert.equal(r2.followMode, 'focused-session')

  // Switching to a brand-new empty sibling conversation (same cwd!) must show 0 tokens, NOT conv1
  const rEmpty = pickActiveSession(all, {
    pinnedKey: null,
    focusedPath: '/tmp/shared-workspace',
    workspaceSessionPrefixes: new Set(),
    exactWorkspaceNativeIds: [],
    otherWorkspaceNativeIds: new Set([
      '11111111-1111-1111-1111-111111111111',
      '22222222-2222-2222-2222-222222222222'
    ]),
    strictWorkspaceIsolation: true
  })
  assert.equal(rEmpty.session, null)
  assert.equal(rEmpty.followMode, 'workspace-empty')
})

test('resolveWorkspaceDomainMatch resolves workspace aliases and pi paths cleanly', () => {
  const wsA = 'repo-1::/tmp/shared::workspace:aaaaaaaa-1111-2222-3333-444444444444'
  const wsB = 'repo-1::/tmp/shared::workspace:bbbbbbbb-1111-2222-3333-444444444444'
  const piNative = '/home/user/.pi/agent/sessions/proj/2026-12-01_pi-session-1.jsonl'

  const recordsByWorkspaceKey = new Map()
  const recA = {
    orcaSessionId: 'orca-a',
    workspaceId: wsA,
    provider: 'antigravity',
    adoptedNativeId: 'native-a-12345678',
    nativeIds: ['native-a-12345678'],
    lastActivityAt: 2000
  }
  const recB = {
    orcaSessionId: 'orca-b',
    workspaceId: wsB,
    provider: 'pi',
    adoptedNativeId: piNative,
    nativeIds: [piNative],
    lastActivityAt: 1000
  }
  for (const k of workspaceLookupKeys(wsA)) recordsByWorkspaceKey.set(k, [recA])
  for (const k of workspaceLookupKeys(wsB)) recordsByWorkspaceKey.set(k, [recB])

  const workspaceKeyByNativeId = new Map<string, string>()
  for (const v of normalizeNativeIdVariants('native-a-12345678')) workspaceKeyByNativeId.set(v, wsA.toLowerCase())
  for (const v of normalizeNativeIdVariants(piNative)) workspaceKeyByNativeId.set(v, wsB.toLowerCase())

  const idx: OrcaDomainIndex = {
    recordsByWorkspaceKey,
    activeOrcaSessionByWorkspaceKey: new Map(),
    workspaceKeyByNativeId
  }

  const mA = resolveWorkspaceDomainMatch(wsA, idx)
  const mBAlias = resolveWorkspaceDomainMatch('wt2:local:bbbbbbbb-1111-2222-3333-444444444444', idx)

  assert.equal(mA.hasWorkspaceRecord, true)
  assert.deepEqual(mA.nativeIds, ['native-a-12345678'])
  assert.equal(mBAlias.hasWorkspaceRecord, true)
  assert.ok(mBAlias.nativeIds.includes('2026-12-01_pi-session-1'))
  assert.ok(mBAlias.otherWorkspaceNativeIds.has('native-a-12345678'))
})


test('closed stale legacy activeTabId yields to open tab and bots domain fallback works', () => {
  const { DatabaseSync } = req('node:sqlite') as { DatabaseSync: new (p: string, o?: object) => any }
  withTempDir((home) => {
    const orcaRoot = orcaAppDataRoots(home)[0]
    const profileDir = path.join(orcaRoot, 'profiles', 'local-default')
    fs.mkdirSync(profileDir, { recursive: true })

    const ws1 = 'folder:11111111-2222-3333-4444-555555555555'
    const ws2 = 'folder:aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee'
    const closedOldOrca = '10000000-0000-0000-0000-000000000001'
    const openNewOrca = '20000000-0000-0000-0000-000000000002'
    const botChatOrca = '30000000-0000-0000-0000-000000000003'
    const botOtherOrca = '40000000-0000-0000-0000-000000000004'

    const domDb = new DatabaseSync(path.join(orcaRoot, 'agent-session-domain.db'))
    domDb.exec(`
      CREATE TABLE agent_session_records (session_id TEXT PRIMARY KEY, adopted_native_id TEXT, record_json TEXT NOT NULL);
      CREATE TABLE journal_chat_state (session_id TEXT PRIMARY KEY, workspace_id TEXT, last_activity_at INTEGER);
      CREATE TABLE agent_session_tabs (tab_id TEXT PRIMARY KEY, session_id TEXT NOT NULL, position INTEGER NOT NULL);
    `)
    const insR = domDb.prepare('INSERT INTO agent_session_records VALUES (?, ?, ?)')
    const insJ = domDb.prepare('INSERT INTO journal_chat_state VALUES (?, ?, ?)')
    insR.run(closedOldOrca, 'native-closed-old', JSON.stringify({ provider: 'opencode', updatedAt: 1000, location: { workspaceId: ws1 } }))
    insJ.run(closedOldOrca, ws1, 1000)
    insR.run(openNewOrca, 'native-open-new', JSON.stringify({ provider: 'antigravity', updatedAt: 2000, location: { workspaceId: ws1 } }))
    insJ.run(openNewOrca, ws1, 2000)
    insR.run(botChatOrca, 'native-bot-chat', JSON.stringify({ provider: 'antigravity', updatedAt: 1500, location: { workspaceId: ws2 } }))
    insJ.run(botChatOrca, ws2, 1500)
    insR.run(botOtherOrca, 'native-bot-other', JSON.stringify({ provider: 'opencode', updatedAt: 1800, location: { workspaceId: ws2 } }))
    insJ.run(botOtherOrca, ws2, 1800)
    domDb.prepare('INSERT INTO agent_session_tabs VALUES (?, ?, 1)').run(`structured-agent-session-${openNewOrca}`, openNewOrca)
    domDb.close()

    // Legacy profile_state_documents only (no parts table): stale closed tab in ws1 + bots fallback in ws2
    const psDb = new DatabaseSync(path.join(profileDir, 'profile-state.db'))
    psDb.exec('CREATE TABLE profile_state_documents (domain TEXT PRIMARY KEY, payload TEXT NOT NULL);')
    psDb.prepare('INSERT INTO profile_state_documents VALUES (?, ?)').run(
      'workspaceSession',
      JSON.stringify({
        tabGroups: {
          [ws1]: [{ id: 'g1', activeTabId: `structured-agent-session-${closedOldOrca}` }]
        }
      })
    )
    psDb.prepare('INSERT INTO profile_state_documents VALUES (?, ?)').run(
      'bots',
      JSON.stringify([
        {
          id: 'bot-1',
          folderWorkspaceId: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee',
          chatSessionId: botChatOrca
        }
      ])
    )
    psDb.close()

    const idx = loadOrcaDomainIndex(home)
    const m1 = resolveWorkspaceDomainMatch(ws1, idx)
    assert.equal(m1.nativeIds[0], 'native-open-new')

    const m2 = resolveWorkspaceDomainMatch(`id:${ws2}`, idx)
    assert.equal(m2.nativeIds[0], 'native-bot-chat')
  })
})


test('empty new chat tab and empty focused workspace stay on empty-chat without leaking sibling or global-fallback', () => {
  const { DatabaseSync } = req('node:sqlite') as { DatabaseSync: new (p: string, o?: object) => any }
  const fangtoothRunning = makeFakeSession({
    key: 'antigravity:fangtooth-live-1',
    source: 'antigravity',
    sessionId: 'fangtooth-live-11111111',
    title: '你好',
    cwd: 'C:/Users/Test/orca/workspaces/demo/fangtooth',
    running: true,
    updatedAt: 9000
  })
  const ospreySibling = makeFakeSession({
    key: 'opencode:ses_osprey_sibling',
    source: 'opencode',
    sessionId: 'ses_osprey_sibling',
    title: '问候',
    cwd: 'C:/Users/Test/orca/workspaces/demo/osprey',
    running: false,
    updatedAt: 8500
  })
  const ospreyTerminalCli = makeFakeSession({
    key: 'claude:cli-osprey-1',
    source: 'claude',
    sessionId: 'cli-osprey-11111111',
    title: 'Terminal CLI run',
    cwd: 'C:/Users/Test/orca/workspaces/demo/osprey',
    running: false,
    updatedAt: 8600
  })
  const all = [fangtoothRunning, ospreyTerminalCli, ospreySibling]

  // 1. Focused workspace with an EMPTY new chat tab (sibling tab exists in same workspace + running session in fangtooth)
  const rEmptyActiveTab = pickActiveSession(all, {
    pinnedKey: null,
    focusedPath: 'C:/Users/Test/orca/workspaces/demo/osprey',
    hasFocusedWorkspace: true,
    workspaceSessionPrefixes: new Set(['ses_osprey_sibling']),
    activeTabOrcaSessionId: '43b995f6-48ee-417c-ba79-a46c96e1507d',
    activeTabNativeIds: [],
    exactWorkspaceNativeIds: ['ses_osprey_sibling'],
    otherWorkspaceNativeIds: new Set(['fangtooth-live-11111111']),
    strictWorkspaceIsolation: true
  })
  assert.equal(rEmptyActiveTab.session, null)
  assert.equal(rEmptyActiveTab.followMode, 'empty-chat')

  // 2. Manual pin STILL works even while sitting on an empty new chat tab
  const rPinned = pickActiveSession(all, {
    pinnedKey: fangtoothRunning.key,
    focusedPath: 'C:/Users/Test/orca/workspaces/demo/osprey',
    hasFocusedWorkspace: true,
    workspaceSessionPrefixes: new Set(),
    activeTabOrcaSessionId: '43b995f6-48ee-417c-ba79-a46c96e1507d',
    activeTabNativeIds: []
  })
  assert.equal(rPinned.session?.key, fangtoothRunning.key)
  assert.equal(rPinned.followMode, 'pinned')

  // 3. Focused brand-new workspace with 0 sessions -> empty-chat (NEVER fangtooth global-fallback)
  const rBrandNewWs = pickActiveSession(all, {
    pinnedKey: null,
    focusedPath: 'C:/Users/Test/orca/workspaces/demo/brand-new-wt',
    hasFocusedWorkspace: true,
    workspaceSessionPrefixes: new Set()
  })
  assert.equal(rBrandNewWs.session, null)
  assert.equal(rBrandNewWs.followMode, 'empty-chat')

  // 4. Populated active chat tab selects that exact tab's session
  const rPopulatedTab = pickActiveSession(all, {
    pinnedKey: null,
    focusedPath: 'C:/Users/Test/orca/workspaces/demo/osprey',
    hasFocusedWorkspace: true,
    workspaceSessionPrefixes: new Set(),
    activeTabOrcaSessionId: 'orca-tab-sibling',
    activeTabNativeIds: ['ses_osprey_sibling'],
    exactWorkspaceNativeIds: ['ses_osprey_sibling']
  })
  assert.equal(rPopulatedTab.session?.key, ospreySibling.key)
  assert.equal(rPopulatedTab.followMode, 'focused-session')

  // 5. No active chat tab (e.g. terminal tab running CLI in osprey) still picks osprey's latest CLI session
  const rTerminalTab = pickActiveSession(all, {
    pinnedKey: null,
    focusedPath: 'C:/Users/Test/orca/workspaces/demo/osprey',
    hasFocusedWorkspace: true,
    workspaceSessionPrefixes: new Set(),
    activeTabOrcaSessionId: null,
    activeTabNativeIds: []
  })
  assert.equal(rTerminalTab.session?.key, ospreyTerminalCli.key)
  assert.equal(rTerminalTab.followMode, 'workspace-recent')

  // 6. No focused workspace (dashboard / settings) falls back to global-fallback
  const rNoWorkspace = pickActiveSession(all, {
    pinnedKey: null,
    hasFocusedWorkspace: false,
    workspaceSessionPrefixes: new Set()
  })
  assert.equal(rNoWorkspace.session?.key, fangtoothRunning.key)
  assert.equal(rNoWorkspace.followMode, 'global-fallback')

  // 7. End-to-end Orca DB check: osprey with sibling OpenCode tab + active empty OpenCode 2 Chat tab + terminal tab check
  withTempDir((home) => {
    const orcaRoot = orcaAppDataRoots(home)[0]
    const profileDir = path.join(orcaRoot, 'profiles', 'local-default')
    fs.mkdirSync(profileDir, { recursive: true })

    const ospreyWs = 'repo-1::C:/Users/Test/orca/workspaces/demo/osprey'
    const ospreyAlias = 'wt2:local:cf091592-ad7d-459f-a641-b8cf3d02072c'
    const termWs = 'repo-1::C:/Users/Test/orca/workspaces/demo/term-ws'
    const siblingOrcaId = '11111111-1111-1111-1111-111111111111'
    const emptyChatOrcaId = '43b995f6-48ee-417c-ba79-a46c96e1507d'

    const domDb = new DatabaseSync(path.join(orcaRoot, 'agent-session-domain.db'))
    domDb.exec(`
      CREATE TABLE agent_session_records (session_id TEXT PRIMARY KEY, adopted_native_id TEXT, record_json TEXT NOT NULL);
      CREATE TABLE journal_chat_state (session_id TEXT PRIMARY KEY, workspace_id TEXT, last_activity_at INTEGER);
      CREATE TABLE agent_session_tabs (tab_id TEXT PRIMARY KEY, session_id TEXT NOT NULL, position INTEGER NOT NULL);
    `)
    domDb
      .prepare('INSERT INTO agent_session_records VALUES (?, ?, ?)')
      .run(
        siblingOrcaId,
        'ses_osprey_sibling',
        JSON.stringify({ provider: 'opencode', updatedAt: 8500, location: { workspaceId: ospreyWs } })
      )
    domDb.prepare('INSERT INTO journal_chat_state VALUES (?, ?, ?)').run(siblingOrcaId, ospreyWs, 8500)
    domDb
      .prepare('INSERT INTO agent_session_records VALUES (?, ?, ?)')
      .run(
        emptyChatOrcaId,
        null,
        JSON.stringify({ provider: 'opencode2', updatedAt: 9000, location: { workspaceId: ospreyWs }, providerHandleChain: [] })
      )
    domDb.prepare('INSERT INTO journal_chat_state VALUES (?, ?, ?)').run(emptyChatOrcaId, ospreyWs, 0)
    domDb.prepare('INSERT INTO agent_session_tabs VALUES (?, ?, 1)').run(`structured-agent-session-${siblingOrcaId}`, siblingOrcaId)
    domDb.prepare('INSERT INTO agent_session_tabs VALUES (?, ?, 2)').run(`structured-agent-session-${emptyChatOrcaId}`, emptyChatOrcaId)
    domDb.close()

    const psDb = new DatabaseSync(path.join(profileDir, 'profile-state.db'))
    psDb.exec(`
      CREATE TABLE profile_state_document_parts (
        domain TEXT NOT NULL,
        part_key TEXT NOT NULL,
        ordinal INTEGER NOT NULL DEFAULT 0,
        payload TEXT NOT NULL,
        PRIMARY KEY (domain, part_key)
      );
    `)
    const insPart = psDb.prepare(
      'INSERT INTO profile_state_document_parts (domain, part_key, ordinal, payload) VALUES (?, ?, 0, ?)'
    )
    insPart.run('worktreeIdentityAliases', JSON.stringify([`local|${ospreyWs}`]), JSON.stringify([ospreyAlias]))
    insPart.run(
      'workspaceSession',
      JSON.stringify(['tabGroups', ospreyWs]),
      JSON.stringify([{ id: 'g1', activeTabId: `structured-agent-session-${emptyChatOrcaId}` }])
    )
    insPart.run('workspaceSession', JSON.stringify(['activeGroupIdByWorktree', ospreyWs]), JSON.stringify('g1'))
    // Workspace whose active tab is a terminal tab (NOT a structured agent chat tab)
    insPart.run(
      'workspaceSession',
      JSON.stringify(['tabGroups', termWs]),
      JSON.stringify([{ id: 'g2', activeTabId: 'terminal-pane-999' }])
    )
    insPart.run('workspaceSession', JSON.stringify(['activeTabTypeByWorktree', termWs]), JSON.stringify('terminal'))
    psDb.close()

    const idx = loadOrcaDomainIndex(home)
    const mOsprey = resolveWorkspaceDomainMatch(ospreyAlias, idx)
    assert.equal(mOsprey.activeTabOrcaSessionId, emptyChatOrcaId)
    assert.deepEqual(mOsprey.activeTabNativeIds, [])
    // Sibling tab's nativeId is still tracked for workspace ownership, but activeTabNativeIds is empty!
    assert.ok(mOsprey.nativeIds.includes('ses_osprey_sibling'))

    const pickedOsprey = pickActiveSession(all, {
      pinnedKey: null,
      focusedPath: 'C:/Users/Test/orca/workspaces/demo/osprey',
      hasFocusedWorkspace: true,
      workspaceSessionPrefixes: new Set(),
      activeTabOrcaSessionId: mOsprey.activeTabOrcaSessionId,
      activeTabNativeIds: mOsprey.activeTabNativeIds,
      exactWorkspaceNativeIds: mOsprey.nativeIds,
      otherWorkspaceNativeIds: mOsprey.otherWorkspaceNativeIds,
      strictWorkspaceIsolation: true
    })
    assert.equal(pickedOsprey.session, null)
    assert.equal(pickedOsprey.followMode, 'empty-chat')

    // Terminal tab workspace does NOT set activeTabOrcaSessionId so terminal CLI sessions still match
    const mTerm = resolveWorkspaceDomainMatch(termWs, idx)
    assert.equal(mTerm.activeTabOrcaSessionId, null)
  })
})
