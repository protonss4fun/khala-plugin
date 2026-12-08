/**
 * Locale and translation for the session bar: the TypeScript twin of `hooks/i18n.js`.
 *
 * The bar is an ES module that Claude Code loads, so it cannot import that CommonJS file. This
 * mirrors it rule for rule, and the bar suite pins the same table as `tests/i18n.test.js`:
 * `KHALA_LANG` when it names a supported language, else the POSIX locale (`LC_ALL`, then
 * `LC_MESSAGES`, then `LANG`). `C` and `POSIX` name no language and are skipped. `pt*` is
 * Brazilian Portuguese, `en*` is English, `es*` is Spanish, anything else falls back to English.
 */

export const LOCALES = ['en', 'pt-BR', 'es'] as const
export type Locale = (typeof LOCALES)[number]
export const DEFAULT_LOCALE: Locale = 'en'

/** The variables the locale is read from. The bar fills it from `$.env.get`. */
export type LocaleVariables = {
  KHALA_LANG?: string | null
  LC_ALL?: string | null
  LC_MESSAGES?: string | null
  LANG?: string | null
}

const POSIX_VARIABLES = ['LC_ALL', 'LC_MESSAGES', 'LANG'] as const

/** The supported locale a value names (`pt_BR.UTF-8`, `pt-BR`, `en_US`, `en`, `es_MX`), or null (`fr_FR`, `C`, empty). */
export function localeOf(value: unknown): Locale | null {
  const text = String(value ?? '').trim().toLowerCase()
  if (!text || text === 'c' || text === 'posix' || text.startsWith('c.')) return null
  if (/^pt(?:[-_.@]|$)/.test(text)) return 'pt-BR'
  if (/^en(?:[-_.@]|$)/.test(text)) return 'en'
  if (/^es(?:[-_.@]|$)/.test(text)) return 'es'
  return null
}

/** The locale these variables pick. */
export function resolveLocale(vars: LocaleVariables): Locale {
  const explicit = localeOf(vars.KHALA_LANG)
  if (explicit) return explicit
  for (const name of POSIX_VARIABLES) {
    const locale = localeOf(vars[name])
    if (locale) return locale
  }
  return DEFAULT_LOCALE
}

export type Vars = Readonly<Record<string, string | number | null | undefined>>
/** A string with `{name}` placeholders, or a function of the variables (for plurals). */
export type Message = string | ((vars: Vars) => string)
/** One entry per locale, each with the same keys. */
export type Catalog<K extends string> = { readonly [L in Locale]: Readonly<Record<K, Message>> }
export type Translate<K extends string> = (key: K, vars?: Vars) => string

/** Replaces each `{name}` with `vars[name]`; a placeholder without a value stays as written. */
export function interpolate(template: string, vars: Vars): string {
  return template.replace(/\{([A-Za-z0-9_]+)\}/g, (match, name: string) => {
    const value = Object.prototype.hasOwnProperty.call(vars, name) ? vars[name] : undefined
    return value === undefined || value === null ? match : String(value)
  })
}

/** One message in the given locale, falling back to English, then to the key itself (visible, not silent). */
export function format<K extends string>(catalog: Catalog<K>, locale: Locale, key: K, vars: Vars = {}): string {
  const entries: Readonly<Record<string, Message>> = catalog[locale] ?? {}
  const fallback: Readonly<Record<string, Message>> = catalog[DEFAULT_LOCALE] ?? {}
  const message = Object.prototype.hasOwnProperty.call(entries, key) ? entries[key] : fallback[key]
  if (typeof message === 'function') return String(message(vars))
  if (typeof message === 'string') return interpolate(message, vars)
  return key
}

/** A `t(key, vars)` bound to one catalog and one locale. */
export function translator<K extends string>(catalog: Catalog<K>, locale: Locale): Translate<K> {
  return (key, vars) => format(catalog, locale, key, vars)
}

/** The `{name}` placeholders a message uses, sorted (for the catalog parity test). */
export function placeholdersOf(message: Message): string[] {
  if (typeof message !== 'string') return []
  return [...message.matchAll(/\{([A-Za-z0-9_]+)\}/g)].map(m => m[1] ?? '').sort()
}
