/**
 * The PURE pieces of Connect (the ones that use the engine stay in `session-bar.tsx`:
 * `claude plugin validate` does not follow `$` through an import).
 *
 * Connect to Khala WITHOUT leaving the terminal: the bar's button runs the device flow
 * (RFC 8628) that `/khala:login` used to run through a background script.
 *
 * Connect (in `session-bar.tsx`) asks for the code, opens the browser already on it, polls the
 * status on the session clock and, once approved, writes the api-key to the MACHINE credential
 * (`~/.khala/credentials`, through `hooks/machine-credentials.js`), the same place as
 * `scripts/device-login.js`. Only the pure pieces it uses live here.
 */

// Same value as hooks/default-url.js (pinned by a test).
export const DEFAULT_URL = 'https://console.khala.p4f.app/api'
export const DEFAULT_INTERVAL_S = 5
export const DEFAULT_EXPIRES_S = 600
export const CLIENT_NAME = 'claude-code-cli'

export type Waiting = {
  stage: 'waiting'
  userCode: string
  link: string
  deviceCode: string
  url: string
  expiresAt: number
  nextPollAt: number
  interval: number
}
export type Login = Waiting | { stage: 'failed'; why: string } | null

/** The useful body of a backend response: heimdall's `{ data }`, or the object itself. */
export function unwrap(text: unknown): Record<string, unknown> | null {
  try {
    const body = JSON.parse(String(text)) as Record<string, unknown>
    if (body && typeof body.data === 'object' && body.data) return body.data as Record<string, unknown>
    return body && typeof body === 'object' ? body : null
  } catch {
    return null
  }
}

/** What to do with the login on this clock tick. */
export function loginStep(state: Login, now: number): 'idle' | 'wait' | 'poll' | 'expired' {
  if (!state || state.stage !== 'waiting') return 'idle'
  if (now >= state.expiresAt) return 'expired'
  return now >= state.nextPollAt ? 'poll' : 'wait'
}

/** Only a recognizable key prefix, for messages: `p4f_live_…`; any other key shows just `…`. */
export function maskKey(key: string): string {
  const prefix = /^([a-zA-Z0-9]{1,8}_[a-zA-Z0-9]{1,8}_)/.exec(String(key ?? ''))
  return prefix ? `${prefix[1]}…` : '…'
}

