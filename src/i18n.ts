import type { LanguagePreference, ResolvedLanguage } from './protocol.ts'

export function normalizeLanguage(_v: unknown): LanguagePreference {
  return 'zh'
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
  _pref: LanguagePreference,
  _hostLocale?: string | null,
  _fallbackLocale?: string | null
): ResolvedLanguage {
  return 'zh'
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
