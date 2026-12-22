import { mock } from 'claude-code/testing'
import type { On } from 'claude-code'
import type { Engine } from 'claude-code/testing'

/*
 * Shared helpers of the session bar suites (`*.test.ts` in this folder). They run with
 * `CLAUDE_CODE_ENABLE_FUNCTION_HOOKS=1 claude plugin test .`: the `claude-code/testing` kit
 * stands in for the app's engine (clock, store, ui). The repo's Jest does not look here
 * (`testMatch` is only `tests/**`).
 */

// The whole bar above the prompt is the app's (desktop): in the terminal it lives under the prompt.
export const BAND = {
  plugin: 'khala',
  surface: 'desktop',
  component: 'AbovePrompt',
  props: { hasSurvey: false, isWorking: false, maxRows: 10, bodyColumns: 100, scroll: { offset: 0, bodyRows: 10 }, view: {} },
} as never

/** The bar at another width. */
export const bandOf = (bodyColumns: number, surface: 'desktop' | 'terminal' = 'desktop') =>
  ({ ...(BAND as object), surface, props: { ...(BAND as { props: object }).props, bodyColumns } }) as never

export const TERMINAL = { ...(BAND as object), surface: 'terminal' } as never

export const USAGE = { input_tokens: 1, output_tokens: 1, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 }

/** What the bar pinned under the prompt (`$.ui.status`), in order; undefined = cleared. */
export const statusLines: (string | undefined)[] = []
export const lastStatus = () => statusLines[statusLines.length - 1]

/** Records `$.ui.status` into `statusLines`, from empty. */
export function recordStatus(on: On) {
  statusLines.length = 0
  on('ui.status', (_$, e) => {
    statusLines.push(e.text)
    return { value: undefined } as never
  })
}

/**
 * The engine under the bar: store, status line, environment, context usage, prompt and start.
 * `sent: null` leaves `prompt.submit` to the test; `env: null` leaves `$.env` to the test; `stored: null` leaves `$.store` to the test (to see
 * what the bar writes).
 */
export function engine(
  on: On,
  percent = 30,
  sent: string[] | null = [],
  env: Record<string, string> | null = { KHALA_API_KEY: 'p4f_live_test' },
  stored: Record<string, unknown> | null = {},
) {
  if (stored) mock.store(on, stored)
  recordStatus(on)
  // With a credential the bar shows context and cache; without one it shows Connect.
  if (env) mock.env(on, env)
  on('session.usage', () => ({ value: { context: { tokens: percent * 10_000, window: 1_000_000, percent } } }) as never)
  if (sent) {
    on('prompt.submit', (_$, e) => {
      sent.push(e.text)
      return { text: e.text }
    })
  }
  on('session.start', (_$, e) => ({ cwd: e.cwd }) as never)
}

/**
 * The 5 min TTL, for the cases that wait for the cache to go cold. Advancing an hour of clock
 * would fire the 1 s timer 3,600 times, and the case would measure the machine, not the bar.
 */
export const SHORT_CACHE = { ephemeral_5m_input_tokens: 500 }

/** A model reply with the given cache usage. */
export function answers(on: On, cacheCreation: Record<string, number> = { ephemeral_1h_input_tokens: 500 }) {
  // eslint-disable-next-line require-yield -- the kit's turn.step hook is a generator that answers without streaming
  on('turn.step', async function* (_$, e) {
    return { turnId: e.turnId, index: e.index, answer: '', toolUses: [], stopReason: 'end_turn', usage: { ...USAGE, cache_creation: cacheCreation } } as never
  })
}

export async function start($: Engine) {
  await $.session.start({ cwd: '.', surface: 'terminal', isInteractive: true } as never)
}

export async function step($: Engine) {
  for await (const _ of $.turn.step({ turnId: 't1', index: 0, model: 'claude-opus-5-5', effort: 'high', messageCount: 1 } as never)) {
    // drain
  }
}

/** The drawn tree as JSON (keys, labels, variants). */
export const drawn = async (ui: { drawn: () => Promise<unknown> }) => JSON.stringify(await ui.drawn())

/** The text the bar shows, joined (the styles draw one <Text> per piece). */
export const shown = async (ui: { drawn: () => Promise<unknown> }): Promise<string> => {
  const walk = (node: unknown): string =>
    typeof node === 'string' ? node : Array.isArray(node) ? node.map(walk).join('') : node && typeof node === 'object' ? walk((node as { children?: unknown }).children ?? '') : ''
  return walk(await ui.drawn())
}

/**
 * The hook state file the command hooks leave for session `sess-1`: the session read 300k tokens
 * from the cache on Opus 5.5 ($0.20 per million), so it cost $0.06 so far.
 */
export const STATE = JSON.stringify({
  projectId: 'khala',
  memory: { kind: 'fact', at: 1 },
  saved: { tokens: 18_400, reads: 2 },
  usage: { 'claude-opus-5-5': { input: 0, write5m: 0, write1h: 0, read: 300_000, output: 0 } },
})

/** A layout kept by an earlier session with fork turned on (it comes off by default). */
export const WITH_FORK = { barLayout: { buttons: ['summarize', 'restart', 'fork'] } }

/** What the API answers the bar: /ranking with 18k saved this week (position 2); anything else, `{}`. */
export const apiText = (url: string) => (url.includes('/ranking') ? JSON.stringify({ me: { rank: 2, savedTokens: 18_400 } }) : '{}')
