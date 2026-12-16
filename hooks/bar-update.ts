/**
 * The update button, without the engine: which commands it runs and how their answers read.
 * Pure: what uses `$` is in `session-bar.tsx`.
 */

const MARKETPLACE_ARGS = ['plugin', 'marketplace', 'update', 'khala'] as const
const UPDATE_ARGS = ['plugin', 'update', 'khala@khala'] as const

/** What the person runs by hand when the button cannot. */
export const UPDATE_COMMAND = `claude ${MARKETPLACE_ARGS.join(' ')} && claude ${UPDATE_ARGS.join(' ')}`

/** The button's two steps, as arguments of `claude`. `--json`: the answer names the version installed. */
export const UPDATE_STEPS: readonly (readonly string[])[] = [MARKETPLACE_ARGS, [...UPDATE_ARGS, '--json']]

/**
 * The names `claude` may run by, in order. An app opened from the Dock or the Start menu may not have
 * the native installer's folder on its PATH; on Windows, npm leaves a `claude.cmd`, which a program
 * started without a shell may not find as `claude`.
 */
export function claudeCandidates(home: string | null, windows: boolean): string[] {
  const native = windows ? `${home}\\.local\\bin\\claude.exe` : `${home}/.local/bin/claude`
  return ['claude', ...(home ? [native] : []), ...(windows ? ['claude.cmd'] : [])]
}

// Twins of `pluginVersion` and `isNewer` in `client-version.js`: this module cannot import CommonJS.
const VERSION = /^\d+\.\d+\.\d+$/
const MAX_VERSION_CHARS = 20

const versionOf = (value: unknown): string | null =>
  typeof value === 'string' && value.length <= MAX_VERSION_CHARS && VERSION.test(value) ? value : null

/** The version `update-notice.js` printed, or null when there is nothing newer (or it is not a version). */
export const newVersionOf = (stdout: string): string | null => versionOf(stdout.trim())

/** Is `head` strictly greater than `base`? Both `x.y.z`. */
export function isNewer(head: string, base: string): boolean {
  const b = base.split('.').map(Number)
  const at = head.split('.').map(Number)
  const first = at.findIndex((n, i) => n !== b[i])
  return first >= 0 && (at[first] ?? 0) > (b[first] ?? 0)
}

/** The object on the last line of a `--json` answer, or null. */
function jsonAnswer(stdout: string): Record<string, unknown> | null {
  try {
    const value: unknown = JSON.parse(stdout.trim().split('\n').at(-1) ?? '')
    return value && typeof value === 'object' ? (value as Record<string, unknown>) : null
  } catch {
    return null
  }
}

/**
 * The version an update that ended well left installed. An answer that names none counts as `wanted`,
 * unless it says nothing changed: then it is null, for there is no telling which version that is.
 */
export function installedVersion(stdout: string, wanted: string): string | null {
  const answer = jsonAnswer(stdout)
  return versionOf(answer?.newVersion) ?? (answer?.updateOutcome === 'up_to_date' ? null : wanted)
}

/** Why a step failed, in its own words: the first line after its `✘`, or the `--json` message. */
export function failureText(run: { exitCode: number; stdout: string; stderr: string }): string {
  const said = String(jsonAnswer(run.stdout)?.message ?? `${run.stderr}\n${run.stdout}`)
  const line = said
    .slice(said.indexOf('✘') + 1)
    .split('\n')
    .map(text => text.trim())
    .find(Boolean)
  return line ?? `exit ${run.exitCode}`
}

/** Did `/reload-plugins` reload? Any other answer (refused, waiting for `--force`) is a no. */
export const isReloaded = (text: string | undefined): boolean => /^Reloaded\b/.test(text ?? '')
