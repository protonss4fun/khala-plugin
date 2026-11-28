/**
 * As peças PURAS do Conectar (as que usam o motor ficam em `session-bar.tsx`: o
 * `claude plugin validate` não segue `$` através de um import).
 *
 * Conectar ao Khala SEM sair do terminal: o botão da barra faz o device-flow (RFC 8628)
 * que o `/khala:login` fazia por um script em segundo plano.
 *
 * O Conectar (em `session-bar.tsx`) pede o código, abre o navegador já com ele, consulta o
 * status no relógio da sessão e, aprovado, grava a api-key na credencial da MÁQUINA
 * (`~/.khala/credentials`, por `hooks/machine-credentials.js`) — o mesmo lugar do
 * `scripts/device-login.js`. Aqui ficam só as peças puras que ele usa.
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

/** O corpo útil de uma resposta do backend: `{ data }` da heimdall ou o próprio objeto. */
export function unwrap(text: unknown): Record<string, unknown> | null {
  try {
    const body = JSON.parse(String(text)) as Record<string, unknown>
    if (body && typeof body.data === 'object' && body.data) return body.data as Record<string, unknown>
    return body && typeof body === 'object' ? body : null
  } catch {
    return null
  }
}

/** O que fazer com o login neste tique do relógio. */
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

