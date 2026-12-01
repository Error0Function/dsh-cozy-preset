import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-settings'
import en from '../locale/en.json' with { type: 'json' }
import zh from '../locale/zh.json' with { type: 'json' }

const copies = { en, zh }

export function resolveHostLocale(preference: unknown, systemLocale?: string): keyof typeof copies {
  const explicit = typeof preference === 'string' ? preference.trim() : ''
  const locale = explicit || (systemLocale ?? Intl.DateTimeFormat().resolvedOptions().locale)
  return /^zh(?:-|$)/i.test(locale) ? 'zh' : 'en'
}

export function hostCopy(ctx: Context): typeof en {
  const value: unknown = ctx.get('settings')?.describe({ redactSecrets: true }).find(section => section.ns === 'locale')?.value
  const preference = typeof value === 'object' && value !== null && 'preference' in value ? value.preference : undefined
  return copies[resolveHostLocale(preference)]
}

export function speakUpSummary(ctx: Context, steps: number): string {
  return hostCopy(ctx).speakUpSummary.replace('{steps}', String(steps)).slice(0, 120)
}
