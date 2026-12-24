// Lean panel: current conversation only. No history, no aggregation.
'use strict'
const $ = (id) => document.getElementById(id)
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]))
const fmtTok = (n) => {
  const v = Math.max(0, Number(n) || 0)
  if (v >= 1e6) return (v / 1e6).toFixed(v >= 1e7 ? 1 : 2) + 'M'
  if (v >= 1e3) return (v / 1e3).toFixed(1) + 'k'
  return String(Math.round(v))
}
const fmtMs = (ms) => (ms == null || !Number.isFinite(ms) ? '--' : ms < 1000 ? Math.round(ms) + 'ms' : (ms / 1000).toFixed(1) + 's')
const cachePct = (input, cached, write) => {
  const d = Math.max(0, input || 0) + Math.max(0, cached || 0) + Math.max(0, write || 0)
  return d > 0 ? Math.round((Math.max(0, cached || 0) / d) * 100) : 0
}
const fmtAge = (ts) => {
  const ms = Date.now() - (ts || 0)
  if (!ts || ms < 3600000) return ''
  const h = Math.floor(ms / 3600000)
  return h < 24 ? ` · ${h}小时前` : ` · ${Math.floor(h / 24)}天前`
}
// Absolute + relative last-turn time, e.g. "21:43 · 12 分钟前".
// Mirrors formatLastTurnTime in src/protocol.ts (panel cannot import TS).
const fmtLastTurn = (ts, nowMs) => {
  if (!Number.isFinite(ts) || ts <= 0) return '—'
  const now = nowMs || Date.now()
  const d = new Date(ts)
  const n = new Date(now)
  const hh = String(d.getHours()).padStart(2, '0')
  const mm = String(d.getMinutes()).padStart(2, '0')
  const sameDay = d.getFullYear() === n.getFullYear() && d.getMonth() === n.getMonth() && d.getDate() === n.getDate()
  const abs = sameDay ? `${hh}:${mm}`
    : d.getFullYear() === n.getFullYear() ? `${d.getMonth() + 1}月${d.getDate()}日 ${hh}:${mm}`
    : `${d.getFullYear()}年${d.getMonth() + 1}月${d.getDate()}日 ${hh}:${mm}`
  const diffMin = Math.floor(Math.max(0, now - ts) / 60000)
  let rel
  if (diffMin < 1) rel = '刚刚'
  else if (diffMin < 60) rel = `${diffMin} 分钟前`
  else if (diffMin < 1440) { const h = Math.floor(diffMin / 60); const m = diffMin % 60; rel = m ? `${h} 小时 ${m} 分钟前` : `${h} 小时前` }
  else rel = `${Math.floor(diffMin / 1440)} 天前`
  return `${abs} · ${rel}`
}
const reasoningPct = (output, reasoning) => {
  const r = Math.max(0, reasoning || 0)
  if (!r) return null
  return Math.min(100, Math.round((r / Math.max(r, output || 0)) * 100))
}



function renderDiag(next) {
  const el = $('diag')
  if (!el) return
  const d = next.diagnostics
  if (!d) { el.hidden = true; el.textContent = ''; return }
  const w = d.wsl
  const parts = []
  if (!w) {
    parts.push('诊断：WSL bridge 未连接')
  } else if (w.error) {
    parts.push(`诊断：WSL bridge 错误：${String(w.error).slice(0, 160)}`)
  } else {
    const when = w.lastScanAt ? new Date(w.lastScanAt).toLocaleTimeString() : '未扫'
    const nameDb = w.nameDbReadable
      ? ` · 会话名库 ${w.nameCount ?? 0} 个名字`
      : ` · 会话名库不可读${w.nameDbError ? ` · 原因 ${String(w.nameDbError).slice(0, 120)}` : ''}`
    parts.push(`诊断：WSL ${w.distro || '?'} · 会话 ${w.sessionCount ?? 0} · 上次扫描 ${when}${w.readable === false ? ' · home 不可读' : ''}${nameDb}`)
  }
  parts.push(`本机会话 ${d.localSessionCount ?? 0}`)
  const remoteHosts = Array.isArray(d.remoteHosts) ? d.remoteHosts : []
  for (const h of remoteHosts) {
    const name = String(h?.name || h?.id || '?')
    if (h?.error) {
      const when = h?.lastSuccessAt ? ` · 最近成功 ${new Date(h.lastSuccessAt).toLocaleTimeString()}` : ''
      parts.push(`远端 ${name}：错误 ${String(h.error).slice(0, 160)}${when}`)
    } else {
      parts.push(`远端 ${name}：${h?.sessionCount ?? 0} sessions`)
    }
  }
  if (d.branchNote) parts.push(d.branchNote)
  if (d.fallbackNote) parts.push(d.fallbackNote)
  el.hidden = false
  el.textContent = parts.join('；')
}

let lastSeq = -1
let state = null

function sessionListHtml(next) {
  const list = Array.isArray(next.sessions) ? next.sessions : []
  if (!list.length) return ''
  const items = list.map((s) => {
    const selected = s.key === next.selectedKey || s.key === next.active?.key
    const tags = []
    if (s.remoteName) tags.push(`远端 ${s.remoteName}${s.remoteHost ? '@' + s.remoteHost : ''}`)
    else if (s.originRoot) tags.push(s.originRoot)
    if (s.running) tags.push('运行中')
    if (s.inFocusedWorkspace === false) tags.push('非当前工作区')
    const meta = [s.source || '', s.model || '模型未知', ...tags].filter(Boolean).join(' · ')
    return `<button type="button" class="session-item${selected ? ' on' : ''}" data-key="${esc(s.key)}">` +
      `<span class="session-name">${esc(s.title || s.sessionId || '未命名会话')}</span>` +
      `<span class="session-meta">${esc(meta)}</span></button>`
  }).join('')
  return `<section class="card"><h2 class="card-title">会话列表</h2><div class="session-list">${items}</div></section>`
}

function render(next) {
  if (!next || typeof next !== 'object') return
  if (typeof next.stateSeq === 'number') {
    if (next.stateSeq < lastSeq) return
    lastSeq = next.stateSeq
  }
  state = next
  renderDiag(next)
  const a = next.active
  const listHtml = sessionListHtml(next)
  $('liveBadge').hidden = !(a && (a.running || a.latestTurn?.live))


  // Focused workspace's branch, full name. Always the focused
  // workspace's own — even when the metrics below fall back to a
  // non-current session, this label must not read as that session's.
  const fwBranch = typeof next.focusedWorkspace?.branch === 'string' ? next.focusedWorkspace.branch.trim() : ''
  const branchMetric = fwBranch
    ? `<div class="metric"><span class="k">当前工作区 branch</span><span class="v">⎇ ${esc(fwBranch)}</span></div>`
    : ''

  if (!a) {
    const fa = next.focusedAgent
    $('groups').innerHTML = listHtml + '<section class="card"><span class="muted">' +
      (fa && !fa.hasLocalMetrics
        ? `${esc(fa.name)} 无本地用量日志（lean 版只读 pi / codex / hermes / opencode / mcode），不显示其他会话的数字。`
        : '当前没有可显示的会话（pi / codex / hermes / opencode / mcode）。') +
      '</span>' + branchMetric + '</section>'
    $('turns').innerHTML = '<span class="muted">—</span>'
    return
  }

  const t = a.totals || {}
  const lt = a.latestTurn
  const rp = reasoningPct(t.output, t.reasoning)
  const ctx = a.latestContext
  const metric = (k, v, big) => `<div class="metric"><span class="k">${k}</span><span class="v${big ? ' big' : ''}">${v}</span></div>`
  const group = (title, inner) => `<section class="card"><h2 class="card-title">${title}</h2>${inner}</section>`

  const sessionGroup = group('会话',
    `<div class="session-name">${esc(a.title || a.sessionId || '未命名会话')}</div>` +
    `<div class="session-meta">${esc(a.source)} · ${esc(a.model || '模型未知')}${a.magpie?.served ? ' → ' + esc((a.magpie.provider ? a.magpie.provider + '/' : '') + a.magpie.served) : ''}${next.followMode === 'extra-root-fallback' ? ` · 非当前工作区（最近活跃${fmtAge(Math.max(a.updatedAt || 0, a.latestTurn?.endedAt || 0))}）` : ''}${a.remoteName ? ` · 远端 ${esc(a.remoteName)}${a.remoteHost ? '@' + esc(a.remoteHost) : ''}` : a.originRoot ? ' · 来源 ' + esc(a.originRoot) : ''}</div>` +
    metric('最后对话', fmtLastTurn(a.lastTurnAt || a.latestTurn?.endedAt || a.latestTurn?.startedAt || a.updatedAt)) +
    branchMetric)

  let usage = ''
  if (ctx) {
    usage += metric('当前上下文', fmtTok(ctx.totalTokens) +
      (a.contextWindowTokens ? ` / ${fmtTok(a.contextWindowTokens)}（${Math.round((ctx.totalTokens / a.contextWindowTokens) * 100)}%）` : ''), true)
    if (a.contextWindowTokens) {
      usage += `<div class="bar"><i style="width:${Math.min(100, (ctx.totalTokens / a.contextWindowTokens) * 100)}%"></i></div>`
    }
  }
  usage += metric('总 Token', fmtTok(t.totalTokens))
  usage += metric('缓存命中率', `${t.cachePct ?? cachePct(t.input, t.cached, t.cacheWrite)}%`)
  usage += metric('缓存 / 新输入', `${fmtTok(t.cached)} / ${fmtTok(t.input)}`)
  if (a.magpie?.note) usage += `<div class="warn">${esc(a.magpie.note)}</div>`
  const usageGroup = group('用量', usage)

  const speedGroup = group('速率',
    metric('最近速率', lt?.tps ? lt.tps.toFixed(1) + ' tok/s' : '-- tok/s') +
    metric('平均速率', a.avgTps ? a.avgTps.toFixed(1) + ' tok/s' : '--') +
    metric('最近 TTFT', fmtMs(lt?.ttftMs)) +
    metric('回合', String(a.turnCount ?? 0)))

  const thinkGroup = group('思考',
    metric('输出 / 思考', fmtTok(t.output)) +
    metric('思考占比', rp == null ? '未单独上报' : rp + '%'))

  $('groups').innerHTML = listHtml + sessionGroup + usageGroup + speedGroup + thinkGroup


  const turns = Array.isArray(a.turns) ? a.turns.slice(0, 15) : []
  $('turns').innerHTML = turns.length
    ? turns.map((tn) => {
        const total = (tn.input || 0) + (tn.cached || 0) + (tn.cacheWrite || 0) + (tn.output || 0)
        const delta = tn.contextDeltaTokens
        const detail = [`缓存 ${cachePct(tn.input, tn.cached, tn.cacheWrite)}%`,
          `TTFT ${fmtMs(tn.ttftMs)}`,
          tn.tps ? tn.tps.toFixed(1) + ' tok/s' : '-- tok/s']
        if (delta) detail.push(`上下文 ${delta > 0 ? '+' : ''}${fmtTok(Math.abs(delta))}${delta < 0 ? '↓' : ''}`)
        return `<div class="turn"><div class="turn-head">#${tn.turnIndex} · ${fmtTok(total)} tokens` +
          (tn.live ? ' <span class="warn">生成中</span>' : '') + '</div>' +
          `<div class="turn-detail">${detail.join(' · ')}</div>` +
          '</div>'
      }).join('')
    : '<span class="muted">—</span>'
}

async function rpc(name, input) {
  if (!window.orca?.plugin?.request) return null
  try {
    const out = await window.orca.plugin.request(name, input)
    if (out && typeof out === 'object' && 'active' in out) render(out)
    return out
  } catch {
    return null
  }
}

$('refreshBtn').addEventListener('click', () => void rpc('refresh'))
const groupsEl = $('groups')
if (groupsEl && typeof groupsEl.addEventListener === 'function') {
  groupsEl.addEventListener('click', (event) => {
    const target = event && event.target
    const btn = target && typeof target.closest === 'function' ? target.closest('button[data-key]') : null
    if (!btn) return
    const key = btn.getAttribute('data-key')
    if (key) void rpc('pinSession', { key })
  })
}

if (window.orca?.plugin?.on) window.orca.plugin.on('metrics.updated', render)
void rpc('getState')
