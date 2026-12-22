import { credentialSourceLabel } from './bar-credentials'
import type { CredentialSource } from './bar-credentials'
import { formatTokens } from './bar-format'
import type { CacheTtl } from './bar-format'
import { barText } from './bar-messages'
import type { Locale } from './bar-i18n'

/** The handoff prompts and the `/khala debug` line. Pure: no engine here. */

/**
 * What the handoff fork is asked to write. Only the model reads it, so it is English; it asks
 * for the answer in the user's language.
 */
export const HANDOFF_PROMPT = [
  'Write a handoff so this work can continue in a new chat, with no other context.',
  '',
  'Start with the project, the folder and the branch. Then:',
  '- Goal: one or two lines.',
  '- Done: what changed, with file paths, and how each change was verified. Never present as done what was only planned, skipped or not tested.',
  '- Not done: what is half-way and the concrete blocker.',
  '- Git: local changes, commits, pushes and open PRs, as last seen in this chat ("at the last check").',
  '- Next steps in order. The first one actionable: a file, a command or a decision. Mark with "needs the user" what depends on them.',
  '- Do not redo: decisions taken and why, approaches that failed.',
  '',
  'Only the final state of what changed. Point to files instead of copying them. Never include secrets, environment values or raw logs. ' +
    "Write in the user's language. Short bullets, at most ~40 lines. Do not use tools. Answer with the handoff only.",
].join('\n')

/** The message that opens the clean chat: the person sees it as their own first message. */
export function handoffMessage(text: string, locale: Locale): string {
  return barText(locale)('handoffMessage', { text: text.trim() })
}

/** Quotes a value for a POSIX shell: inside single quotes, a single quote becomes '\\''. */
export const shellQuote = (value: string) => `'${value.replace(/'/g, `'\\''`)}'`

/**
 * The POSIX command that opens a new Claude Code session with the fork summary, in the project
 * folder of this one: `cd` there, then the file read by `$(cat …)` as the first prompt. Only the
 * paths are on the line, quoted; the summary comes from the file (capped under Linux's 128 KiB
 * single-argument limit by `fork-summary.js`).
 */
export function forkCommand(file: string, folder: string | null): string {
  const go = folder ? `cd ${shellQuote(folder)} && ` : ''
  return `${go}claude "$(cat ${shellQuote(file)})"`
}

/** The message that opens a forked session: the summary, and an order to wait (the other chat goes on). */
export function forkMessage(text: string, locale: Locale): string {
  return barText(locale)('forkMessage', { text: text.trim() })
}

/** What happened to the last handoff, for `/khala debug`. */
export type HandoffOutcome = 'none' | 'written' | 'empty' | 'done' | 'failed'

const HANDOFF_KEYS = {
  none: 'handoffNone',
  written: 'handoffWritten',
  empty: 'handoffEmpty',
  done: 'handoffDone',
  failed: 'handoffClearFailed',
} as const

/** The `/khala debug` line: the state without any secret. */
export function debugLine(
  p: {
    version: string
    credential: CredentialSource
    percent: number | null
    cache: string | null
    ttl: CacheTtl
    handoff: HandoffOutcome
    /** What the read gate (Prism) saved this session, in tokens (an estimate). */
    prism?: number
  },
  locale: Locale,
): string {
  const t = barText(locale)
  return [
    `Khala ${p.version}`,
    t('debugCredential', { source: credentialSourceLabel(p.credential, locale) }),
    p.percent === null ? t('debugContextUnread') : t('debugContext', { percent: p.percent }),
    t('debugCache', { cache: p.cache ?? t('debugCacheNoReply'), ttl: p.ttl }),
    t('debugHandoff', { handoff: t(HANDOFF_KEYS[p.handoff]) }),
    t('debugPrism', { tokens: formatTokens(p.prism ?? 0) }),
  ].join(' | ')
}

/** The end of the "connected" toast: whether a project .env (with the opt-in) hides the key here. */
export function connectedNote(shadowedByProject: boolean, locale: Locale): string {
  return barText(locale)(shadowedByProject ? 'connectedShadowed' : 'connectedNote')
}
