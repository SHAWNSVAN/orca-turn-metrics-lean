import { formatDurationShort, formatUsdCompact } from './cache-health.ts'
import {
  SOURCE_LABELS,
  STATUS_BAR_TOOLTIP_MAX_LEN,
  calcReasoningPct,
  fmtTokens,
  fmtTps,
  type CacheHealthInfo,
  type ClickOpenMode,
  type FocusedAgentInfo,
  type FollowMode,
  type LanguagePreference,
  type ResolvedLanguage,
  type SessionMetrics,
  type TokenScope
} from './protocol.ts'

export function normalizeLanguage(v: unknown): LanguagePreference {
  if (v === 'zh' || v === 'en' || v === 'auto') return v
  return 'auto'
}

export function detectLanguageFromLocale(locale?: string | null): ResolvedLanguage {
  const raw = typeof locale === 'string' ? locale.trim().toLowerCase() : ''
  if (!raw) return 'en'
  if (raw === 'zh' || raw.startsWith('zh-') || raw.startsWith('zh_')) {
    return 'zh'
  }
  return 'en'
}

export function detectSystemLocale(env: NodeJS.ProcessEnv = process.env): string {
  const envLocale = (env.LC_ALL || env.LC_MESSAGES || env.LANG || '').trim()
  if (envLocale && !/^(c|posix)(\.|$)/i.test(envLocale)) {
    return envLocale
  }
  try {
    const intlLocale = Intl.DateTimeFormat().resolvedOptions().locale
    if (intlLocale) return intlLocale
  } catch {
    /* ignore */
  }
  return 'en'
}

export function resolveEffectiveHostLocale(
  lastHostLocale?: string | null,
  env: NodeJS.ProcessEnv = process.env
): string {
  const host = typeof lastHostLocale === 'string' ? lastHostLocale.trim() : ''
  return host || detectSystemLocale(env)
}

export function resolveLanguage(
  pref: LanguagePreference,
  hostLocale?: string | null,
  fallbackLocale?: string | null
): ResolvedLanguage {
  if (pref === 'zh') return 'zh'
  if (pref === 'en') return 'en'
  const host = typeof hostLocale === 'string' ? hostLocale.trim() : ''
  if (host) return detectLanguageFromLocale(host)
  const fb = typeof fallbackLocale === 'string' ? fallbackLocale.trim() : ''
  if (fb) return detectLanguageFromLocale(fb)
  return detectLanguageFromLocale(detectSystemLocale())
}

export function nextLanguagePreference(
  currentPref: LanguagePreference,
  hostLang: ResolvedLanguage
): LanguagePreference {
  if (currentPref === 'auto') return hostLang === 'zh' ? 'en' : 'zh'
  if (currentPref === 'en') return hostLang === 'zh' ? 'zh' : 'auto'
  return hostLang === 'zh' ? 'auto' : 'en'
}

export function formatRelativeTime(
  ts: number | null | undefined,
  lang: ResolvedLanguage = 'zh',
  nowMs: number = Date.now()
): string {
  if (!ts || !Number.isFinite(ts)) return '--'
  const diff = Math.max(0, nowMs - ts)
  if (lang === 'en') {
    if (diff < 10_000) return 'just now'
    if (diff < 60_000) return `${Math.floor(diff / 1000)}s ago`
    if (diff < 3_600_000) return `${Math.floor(diff / 60_000)}m ago`
    if (diff < 86_400_000) return `${Math.floor(diff / 3_600_000)}h ago`
    return `${Math.floor(diff / 86_400_000)}d ago`
  }
  if (diff < 10_000) return '刚刚'
  if (diff < 60_000) return `${Math.floor(diff / 1000)}秒前`
  if (diff < 3_600_000) return `${Math.floor(diff / 60_000)}分钟前`
  if (diff < 86_400_000) return `${Math.floor(diff / 3_600_000)}小时前`
  return `${Math.floor(diff / 86_400_000)}天前`
}

function clampTooltipSegment(raw: string, maxLen: number): string {
  const singleLine = raw.replace(/[\r\n]+/g, ' ').trim()
  if (singleLine.length <= maxLen) return singleLine
  if (maxLen <= 1) return singleLine.slice(0, Math.max(0, maxLen))
  return `${singleLine.slice(0, maxLen - 1).trimEnd()}…`
}

function formatTooltipCacheFreshness(
  cacheHealth: CacheHealthInfo | null | undefined,
  lang: ResolvedLanguage,
  hideCostEstimates = false
): string {
  if (!cacheHealth || !cacheHealth.enabled || cacheHealth.status === 'disabled') return ''
  const tok = fmtTokens(cacheHealth.coldResendTokens)
  const cost = hideCostEstimates ? null : formatUsdCompact(cacheHealth.coldCostUsd)
  const costPart = cost ? ` ~${cost}` : ''

  if (lang === 'en') {
    if (cacheHealth.status === 'running') {
      return `Cache hot (~${tok} resend)`
    }
    if (cacheHealth.status === 'warm') {
      const rem = formatDurationShort(cacheHealth.remainingMs, { roundUp: true })
      return `Cache warm (~${rem} left, ~${tok} resend)`
    }
    if (cacheHealth.status === 'expiring') {
      const rem = formatDurationShort(cacheHealth.remainingMs, { roundUp: true })
      const compactPart = cacheHealth.suggestCompact ? ', try /compact' : ''
      return `Cache expiring (~${rem} left, may recompute ~${tok}${costPart}${compactPart})`
    }
    const idle = formatDurationShort(cacheHealth.idleMs, { lang })
    const compactPart = cacheHealth.suggestCompact ? ', try /compact' : ''
    return `Cache likely expired (idle ${idle}, may recompute ~${tok}${costPart}${compactPart})`
  }

  if (cacheHealth.status === 'running') {
    return `缓存热 · 预计复用 ~${tok}`
  }
  if (cacheHealth.status === 'warm') {
    const rem = formatDurationShort(cacheHealth.remainingMs, { roundUp: true, lang })
    return `缓存有效(约剩${rem}, 预计复用~${tok})`
  }
  if (cacheHealth.status === 'expiring') {
    const rem = formatDurationShort(cacheHealth.remainingMs, { roundUp: true, lang })
    const compactPart = cacheHealth.suggestCompact ? ', 建议/compact' : ''
    return `缓存快过期(约剩${rem}, 过期续聊预计重算~${tok}${costPart}${compactPart})`
  }
  const idle = formatDurationShort(cacheHealth.idleMs, { lang })
  const compactPart = cacheHealth.suggestCompact ? ', 建议/compact' : ''
  return `缓存可能已过期(已间隔${idle}, 续聊预计重算~${tok}${costPart}${compactPart})`
}

export function buildStatusBarTooltip(
  session: SessionMetrics | null,
  scope: TokenScope,
  followMode: FollowMode,
  clickOpenMode: ClickOpenMode,
  focusedName?: string,
  lang: ResolvedLanguage = 'zh',
  cacheHealth?: CacheHealthInfo | null,
  hideCostEstimates = false,
  focusedAgent?: FocusedAgentInfo | null
): string {
  const safeFocused = focusedName ? clampTooltipSegment(focusedName, 80) : undefined
  const freshness = session ? formatTooltipCacheFreshness(cacheHealth, lang, hideCostEstimates) : ''
  const isNonSessionScope = scope !== 'session'

  if (lang === 'en') {
    const actionHint =
      clickOpenMode === 'popover' ? 'Click to toggle popover' : 'Click to toggle panel'
    if (!session) {
      const agentLabel = focusedAgent?.name ? clampTooltipSegment(focusedAgent.name, 40) : ''
      const text =
        followMode === 'unsupported-agent'
          ? `${agentLabel || 'Active agent'}${safeFocused ? ` (${safeFocused})` : ''} does not write local token usage logs · ${actionHint}`
          : followMode === 'empty-chat'
            ? `${agentLabel ? `${agentLabel} · ` : ''}New chat${safeFocused ? ` (${safeFocused})` : ''} — send a message to start tracking · ${actionHint}`
            : followMode === 'workspace-empty'
              ? `No turns yet${safeFocused ? ` (${safeFocused})` : ''} · ${actionHint}`
              : `No recent session detected · ${actionHint}`
      return clampTooltipSegment(text, STATUS_BAR_TOOLTIP_MAX_LEN)
    }
    const meta = SOURCE_LABELS[session.source]
    const safeModel = session.model ? clampTooltipSegment(session.model, freshness ? 48 : 80) : ''
    const head = `${meta.name}${safeModel ? ` · ${safeModel}` : ''}`
    const reas = Math.max(0, session.totals.reasoning || 0)
    const reasPct = calcReasoningPct(session.totals.output, reas)
    const scopePrefixLong = isNonSessionScope ? 'Session total: ' : ''
    const scopePrefixShort = isNonSessionScope ? 'Session: ' : ''
    const rawBreakdown = `In ${fmtTokens(session.totals.input)} / Cache ${fmtTokens(session.totals.cached)} / Out ${fmtTokens(session.totals.output)}`
    const baseBreakdown = `${scopePrefixLong}${rawBreakdown}`
    const shortBreakdown = `${scopePrefixShort}${rawBreakdown}`
    const breakdownWithReas =
      reas > 0 ? `${baseBreakdown} (Reasoning ${fmtTokens(reas)}, ${reasPct}%)` : baseBreakdown
    const shortWithReas =
      reas > 0 ? `${shortBreakdown} (Reasoning ${fmtTokens(reas)}, ${reasPct}%)` : shortBreakdown
    const avg = session.avgTps ? ` · Avg ${fmtTps(session.avgTps)}` : ''
    const candidates = freshness
      ? [
          ...(reas > 0 ? [`${head} | ${breakdownWithReas}${avg} · ${freshness} · ${actionHint}`] : []),
          ...(reas > 0 && isNonSessionScope ? [`${head} | ${shortWithReas}${avg} · ${freshness} · ${actionHint}`] : []),
          ...(reas > 0 ? [`${head} | ${shortWithReas} · ${freshness} · ${actionHint}`] : []),
          `${head} | ${baseBreakdown}${avg} · ${freshness} · ${actionHint}`,
          ...(isNonSessionScope ? [`${head} | ${shortBreakdown}${avg} · ${freshness} · ${actionHint}`] : []),
          `${head} | ${shortBreakdown} · ${freshness} · ${actionHint}`,
          `${meta.name} | ${shortBreakdown} · ${freshness} · ${actionHint}`,
          `${meta.name} · ${freshness} · ${actionHint}`
        ]
      : [
          ...(reas > 0 ? [`${head} | ${breakdownWithReas}${avg} · ${actionHint}`] : []),
          ...(reas > 0 && isNonSessionScope ? [`${head} | ${shortWithReas}${avg} · ${actionHint}`] : []),
          `${head} | ${baseBreakdown}${avg} · ${actionHint}`,
          ...(isNonSessionScope ? [`${head} | ${shortBreakdown}${avg} · ${actionHint}`] : [])
        ]
    for (const c of candidates) {
      const clean = c.replace(/[\r\n]+/g, ' ').trim()
      if (clean.length <= STATUS_BAR_TOOLTIP_MAX_LEN) return clean
    }
    return clampTooltipSegment(candidates[candidates.length - 1], STATUS_BAR_TOOLTIP_MAX_LEN)
  }

  const actionHint =
    clickOpenMode === 'popover' ? '点击展开/收起上方浮窗' : '点击展开/收起详情面板'
  if (!session) {
    const agentLabel = focusedAgent?.name ? clampTooltipSegment(focusedAgent.name, 40) : ''
    const text =
      followMode === 'unsupported-agent'
        ? `${agentLabel || '当前 Agent'}${safeFocused ? `（${safeFocused}）` : ''} 未写入本地 Token 用量日志 · ${actionHint}`
        : followMode === 'empty-chat'
          ? `${agentLabel ? `${agentLabel} · ` : ''}新建对话${safeFocused ? `（${safeFocused}）` : ''}，发送首条消息后开始统计 · ${actionHint}`
          : followMode === 'workspace-empty'
            ? `当前会话${safeFocused ? `（${safeFocused}）` : ''}暂无记录 · ${actionHint}`
            : `暂未检测到近期会话 · ${actionHint}`
    return clampTooltipSegment(text, STATUS_BAR_TOOLTIP_MAX_LEN)
  }
  const meta = SOURCE_LABELS[session.source]
  const safeModel = session.model ? clampTooltipSegment(session.model, freshness ? 48 : 80) : ''
  const head = `${meta.name}${safeModel ? ` · ${safeModel}` : ''}`
  const reas = Math.max(0, session.totals.reasoning || 0)
  const reasPct = calcReasoningPct(session.totals.output, reas)
  const scopePrefixZh = isNonSessionScope ? '会话累计：' : ''
  const baseBreakdown = `${scopePrefixZh}入 ${fmtTokens(session.totals.input)} / 缓 ${fmtTokens(session.totals.cached)} / 出 ${fmtTokens(session.totals.output)}`
  const breakdownWithReas =
    reas > 0 ? `${baseBreakdown}（思考 ${fmtTokens(reas)}，${reasPct}%）` : baseBreakdown
  const avg = session.avgTps ? ` · 均速 ${fmtTps(session.avgTps)}` : ''
  const candidates = freshness
    ? [
        ...(reas > 0 ? [`${head} ｜ ${breakdownWithReas}${avg} · ${freshness} · ${actionHint}`] : []),
        ...(reas > 0 ? [`${head} ｜ ${breakdownWithReas} · ${freshness} · ${actionHint}`] : []),
        `${head} ｜ ${baseBreakdown}${avg} · ${freshness} · ${actionHint}`,
        `${head} ｜ ${baseBreakdown} · ${freshness} · ${actionHint}`,
        `${meta.name} ｜ ${baseBreakdown} · ${freshness} · ${actionHint}`,
        `${meta.name} · ${freshness} · ${actionHint}`
      ]
    : [
        ...(reas > 0 ? [`${head} ｜ ${breakdownWithReas}${avg} · ${actionHint}`] : []),
        `${head} ｜ ${baseBreakdown}${avg} · ${actionHint}`
      ]
  for (const c of candidates) {
    const clean = c.replace(/[\r\n]+/g, ' ').trim()
    if (clean.length <= STATUS_BAR_TOOLTIP_MAX_LEN) return clean
  }
  return clampTooltipSegment(candidates[candidates.length - 1], STATUS_BAR_TOOLTIP_MAX_LEN)
}

export const formatStatusBarTooltip = buildStatusBarTooltip
