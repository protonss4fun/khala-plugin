import { DEFAULT_URL } from './connect'
import { barText } from './bar-messages'
import type { Locale } from './bar-i18n'

/**
 * Where the bar takes its credential from, by the SAME rules as the command hooks
 * (`env-fallback.js` and `plugin-options.js`). Pure: the engine reads (`$.env`, `$.fs`) stay in
 * `session-bar.tsx`.
 */

/** Where the key came from, in the hooks' order. `none` means the bar offers Connect. */
export type CredentialSource = 'env' | 'option' | 'projectEnv' | 'machine' | 'pluginEnv' | 'none'

/** No credential at all? Then the bar offers Connect. */
export function needsLogin(source: CredentialSource | null): boolean {
  return source === 'none'
}

const SOURCE_KEYS = {
  env: 'sourceEnv',
  option: 'sourceOption',
  projectEnv: 'sourceProjectEnv',
  machine: 'sourceMachine',
  pluginEnv: 'sourcePluginEnv',
  none: 'sourceNone',
} as const

/** The source as `/khala debug` names it ("environment", "machine credential"…), never the key. */
export function credentialSourceLabel(source: CredentialSource, locale: Locale): string {
  return barText(locale)(SOURCE_KEYS[source] ?? 'sourceNone')
}

/** Where the bar takes the credential from, in the hooks' order. `files` = texts of the candidate `.env` files. */
export type CredentialSources = {
  envKey?: string | null
  envUrl?: string | null
  optionKey?: string | null
  optionUrl?: string | null
  files: readonly unknown[]
}

const usable = (value: unknown): string | null => {
  const text = typeof value === 'string' ? value.trim() : ''
  return text && !/^\$\{[^}]+\}$/.test(text) ? text : null
}

/** Does the text of a credential file carry a `KHALA_API_KEY`? */
export const hasKey = (text: unknown) => /^\s*KHALA_API_KEY\s*=\s*\S/m.test(String(text))

/**
 * The project `.env` counts only with `KHALA_PROJECT_ENV=1` (or `true`) in the environment, the
 * same rule as `env-fallback.js`. Without it, a cloned repository with a key and a URL in its
 * `.env` would redirect the bar and the hooks of whoever opens it to another server.
 */
export function projectEnvAllowed(value: unknown): boolean {
  return /^(1|true)$/i.test(String(value ?? '').trim())
}

/** The value of `KEY=value` in a .env (quotes stripped), or null. A repeated line: the LAST wins, as in the hooks. */
export function envFileValue(text: unknown, key: string): string | null {
  const all = [...String(text ?? '').matchAll(new RegExp(`^\\s*${key}\\s*=\\s*(.*)$`, 'gm'))]
  const value = all.at(-1)?.[1]?.trim().replace(/^(['"])(.*)\1$/, '$2')
  return value ? value : null
}

/**
 * The key and the URL it may go to, by the SAME rule as the hooks: the key comes from the
 * environment, else from the plugin option, else from the first file that has it. An
 * environment key goes to the environment URL, else the option's; an option key only to the
 * option URL; a file key only to the URL of the SAME file — never to a `KHALA_URL` from the
 * environment, which a project `.claude/settings.json` can set. Without a URL, the default.
 * @returns null when there is no key anywhere
 */
export function credentialPair(sources: CredentialSources): { key: string; url: string } | null {
  const envKey = usable(sources.envKey)
  if (envKey) return { key: envKey, url: usable(sources.envUrl) ?? usable(sources.optionUrl) ?? DEFAULT_URL }
  // The option key follows only the option URL, never the environment's (as in plugin-options.js).
  const optionKey = usable(sources.optionKey)
  if (optionKey) return { key: optionKey, url: usable(sources.optionUrl) ?? DEFAULT_URL }
  // A `${...}` placeholder in a file is not a key: the next file decides (as in env-fallback.js).
  const owner = sources.files.find(text => usable(envFileValue(text, 'KHALA_API_KEY')))
  if (owner === undefined) return null
  const fileKey = usable(envFileValue(owner, 'KHALA_API_KEY')) as string
  return { key: fileKey, url: usable(envFileValue(owner, 'KHALA_URL')) ?? DEFAULT_URL }
}
