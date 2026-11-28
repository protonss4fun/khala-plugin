import { describe, expect, mock, test } from 'claude-code/testing'
import type { On } from 'claude-code'
import type { Engine } from 'claude-code/testing'
import type { BarFacts } from './session-bar'
import {
  connectedNote,
  projectEnvAllowed,
  isReady,
  cacheLabel,
  cacheTtlOf,
  costLabel,
  debugLine,
  envFileValue,
  fitParts,
  formatTokens,
  handoffLit,
  handoffMessage,
  memoryLabel,
  mostlyCached,
  needsLogin,
  nextTtl,
  nextTurnCost,
  parseSessionBar,
  priceOf,
  projectLabel,
  savedLabel,
  sessionBarFile,
  BAR_STYLES,
  credentialPair,
  leet,
  branchOf,
  parseBarStyle,
  parseBarLayout,
  parseRank,
  bottomShown,
  BAR_PARTS,
  LEGACY_PARTS,
  shortName,
  shortPath,
  styledBar,
  WIN95_TIP,
} from './session-bar'
import { loginStep, maskKey, unwrap } from './connect'

/*
 * Roda com `CLAUDE_CODE_ENABLE_FUNCTION_HOOKS=1 claude plugin test hooks` — o kit
 * `claude-code/testing` simula o motor do app (relógio, store, ui). O Jest do repo não
 * olha aqui (`testMatch` é só `tests/**`).
 */

// A barra inteira acima do prompt é a do app (desktop): no terminal ela mora embaixo do prompt.
const BAND = {
  plugin: 'khala',
  surface: 'desktop',
  component: 'AbovePrompt',
  props: { hasSurvey: false, isWorking: false, maxRows: 10, bodyColumns: 100, scroll: { offset: 0, bodyRows: 10 }, view: {} },
} as never

const USAGE = { input_tokens: 1, output_tokens: 1, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 }

/** O que a barra fixou embaixo do prompt (`$.ui.status`), em ordem; undefined = limpou. */
let statusLines: (string | undefined)[] = []

function engine(
  on: On,
  percent = 30,
  sent: string[] = [],
  env: Record<string, string> = { KHALA_API_KEY: 'p4f_live_test' },
  stored: Record<string, unknown> | null = {},
) {
  // null: o teste responde o `$.store` sozinho (para ver o que a barra grava).
  if (stored) mock.store(on, stored)
  statusLines = []
  on('ui.status', (_$, e) => {
    statusLines.push(e.text)
    return { value: undefined } as never
  })
  // Com credencial, a barra mostra contexto e cache; sem ela, mostra o Conectar.
  if (env) mock.env(on, env)
  on('session.usage', () => ({ value: { context: { tokens: percent * 10_000, window: 1_000_000, percent } } }) as never)
  on('prompt.submit', (_$, e) => {
    sent.push(e.text)
    return { text: e.text }
  })
  on('session.start', (_$, e) => ({ cwd: e.cwd }) as never)
}

/** Uma resposta do modelo com o uso de cache dado. */
function answers(on: On, cacheCreation: Record<string, number> = { ephemeral_1h_input_tokens: 500 }) {
  on('turn.step', async function* (_$, e) {
    return { turnId: e.turnId, index: e.index, answer: '', toolUses: [], stopReason: 'end_turn', usage: { ...USAGE, cache_creation: cacheCreation } } as never
  })
}

async function start($: Engine) {
  await $.session.start({ cwd: '.', surface: 'terminal', isInteractive: true } as never)
}

async function step($: Engine) {
  for await (const _ of $.turn.step({ turnId: 't1', index: 0, model: 'claude-opus-5-5', effort: 'high', messageCount: 1 } as never)) {
    // drena
  }
}

const drawn = async (ui: { drawn: () => Promise<unknown> }) => JSON.stringify(await ui.drawn())

/** O texto que a barra mostra, emendado (os estilos desenham um <Text> por pedaço). */
const shown = async (ui: { drawn: () => Promise<unknown> }): Promise<string> => {
  const walk = (node: unknown): string =>
    typeof node === 'string' ? node : Array.isArray(node) ? node.map(walk).join('') : node && typeof node === 'object' ? walk((node as { children?: unknown }).children ?? '') : ''
  return walk(await ui.drawn())
}

describe('the cache clock', () => {
  test('reads the TTL the response gave', () => {
    expect(cacheTtlOf({ cache_creation: { ephemeral_1h_input_tokens: 9 } })).toBe('1h')
    expect(cacheTtlOf({ cache_creation: { ephemeral_5m_input_tokens: 9 } })).toBe('5m')
    expect(cacheTtlOf(USAGE)).toBeUndefined()
  })

  test('a read-back after more than 5 minutes proves 1h, and a short 5m write never pulls it down', () => {
    const warm = { ...USAGE, cache_read_input_tokens: 900 }
    expect(mostlyCached(warm)).toBe(true)
    expect(nextTtl('5m', warm, 6 * 60_000)).toBe('1h')
    expect(nextTtl('1h', { ...warm, cache_creation: { ephemeral_5m_input_tokens: 5 } }, 1000)).toBe('1h')
    expect(nextTtl('1h', { cache_creation: { ephemeral_5m_input_tokens: 5 } }, 1000)).toBe('5m')
  })

  test('labels: minutes, under a minute, cold, and nothing before the first reply', () => {
    expect(cacheLabel(0, 1000)).toBeNull()
    expect(cacheLabel(60 * 60_000, 0)).toBe('cache 59m')
    expect(cacheLabel(30_000, 0)).toBe('cache <1m')
    expect(cacheLabel(1000, 1000)).toBe('❄ cache frio')
  })

  test('Handoff lights on a heavy chat, or a cold one with context to reread', () => {
    expect(handoffLit(null, true)).toBe(false)
    expect(handoffLit(65, false)).toBe(true)
    expect(handoffLit(30, false)).toBe(false)
    expect(handoffLit(30, true)).toBe(true)
    expect(handoffLit(10, true)).toBe(false)
  })

  test('the handoff message carries the text and the instruction to continue', () => {
    expect(handoffMessage('  - Objetivo: X  ')).toContain('Handoff do chat anterior:\n\n- Objetivo: X')
  })
})

describe('the bar above the prompt', () => {
  test('shows the countdown, and no longer the context % (the status line already does)', async ($, on) => {
    engine(on, 38)
    answers(on)
    const clock = mock.clock(on)
    await start($)
    await step($)
    await clock.advance(16_000)
    const bar = await $.ui.mount(BAND)
    expect(await drawn(bar)).toContain('cache 59m')
    expect(await drawn(bar)).not.toContain('% contexto')
    await bar.unmount()
  })

  /** O que os hooks de comando deixaram, a resposta do /health/ready e o modelo da sessão. */
  function sessionFacts(
    on: On,
    { up = true, model = 'Opus 5.5', file = STATE, fetch }: { up?: boolean; model?: string; file?: string | null; fetch?: () => unknown } = {},
  ) {
    const fetched: string[] = []
    on('session.id', () => ({ value: 'sess-1' }) as never)
    on('session.model', () => ({ value: model }) as never)
    on('fs.read', (_$, e) => {
      const path = String((e as { path?: string }).path ?? '')
      if (path === '/home/dev/.khala/bar/sess-1.json' && file !== null) return { value: file } as never
      throw new Error('ENOENT')
    })
    on('http.fetch', (_$, e) => {
      fetched.push(e.url)
      if (fetch) return fetch() as never
      return { value: { ok: up, status: up ? 200 : 503, headers: {}, text: '{}' } } as never
    })
    return fetched
  }
  const STATE = JSON.stringify({ projectId: 'khala', memory: { kind: 'fact', at: 1 }, saved: { tokens: 18_400, reads: 2 } })
  const WITH_HOME = { KHALA_API_KEY: 'p4f_live_test', HOME: '/home/dev' }

  test('sessão filha: a barra aparece antes da 1ª resposta, sem medida de contexto nem de cache', async ($, on) => {
    // Sessão aberta por outra sessão: ainda não houve turno no chat e o app não mediu o contexto.
    mock.store(on, {})
    mock.env(on, WITH_HOME)
    statusLines = []
    on('ui.status', (_$, e) => {
      statusLines.push(e.text)
      return { value: undefined } as never
    })
    on('session.usage', () => ({ value: {} }) as never)
    on('session.start', (_$, e) => ({ cwd: e.cwd }) as never)
    sessionFacts(on)
    const clock = mock.clock(on)
    await start($)
    await clock.advance(16_000)
    const bar = await $.ui.mount(BAND)
    const text = await shown(bar)
    expect(text).toContain('khala ●')
    expect(text).not.toContain('cache')
    expect(await drawn(bar)).toContain('khala-compact')
    // A linha embaixo do prompt (padrão "sempre") também já sai, sem cache.
    const bottom = statusLines[statusLines.length - 1]
    expect(bottom).toContain('khala ●')
    expect(bottom).not.toContain('cache')
    await bar.unmount()
  })

  test('shows project and connection, next-message cost, what memory gave and what was saved', async ($, on) => {
    const wide = { ...(BAND as object), props: { ...(BAND as { props: object }).props, bodyColumns: 140 } } as never
    engine(on, 30, [], WITH_HOME)
    answers(on)
    const fetched = sessionFacts(on)
    const clock = mock.clock(on)
    await start($)
    await step($)
    await clock.advance(16_000)
    const bar = await $.ui.mount(wide)
    const text = await shown(bar)
    expect(fetched).toContain('https://console.khala.p4f.app/api/health/ready')
    expect(text).toContain('khala · khala ● · cache 59m · próx. msg ~$0.06 · memória 1 fato ✓ · poupou ~18k tok')
    await bar.unmount()
  })

  test('the Khala down shows the hollow dot, and a bar without hook state just omits those parts', async ($, on) => {
    engine(on, 30, [], WITH_HOME)
    answers(on)
    sessionFacts(on, { up: false, file: null })
    const clock = mock.clock(on)
    await start($)
    await step($)
    await clock.advance(16_000)
    const bar = await $.ui.mount(BAND)
    const text = await drawn(bar)
    expect(text).toContain('khala ○ fora')
    expect(text).not.toContain('memória')
    expect(text).not.toContain('poupou')
    await bar.unmount()
  })

  test('a network failure counts as down', async ($, on) => {
    engine(on, 30, [], WITH_HOME)
    answers(on)
    sessionFacts(on, {
      fetch: () => {
        throw new Error('ECONNREFUSED')
      },
    })
    const clock = mock.clock(on)
    await start($)
    await clock.advance(1_000)
    const bar = await $.ui.mount(BAND)
    expect(await drawn(bar)).toContain('khala ○ fora')
    await bar.unmount()
  })

  test('a 200 DEGRADED (knowledge OpenSearch or MySQL down) shows the hollow dot, not the green one', async ($, on) => {
    engine(on, 30, [], WITH_HOME)
    answers(on)
    sessionFacts(on, {
      fetch: () => ({
        value: {
          ok: true,
          status: 200,
          headers: {},
          text: JSON.stringify({ status: 'DEGRADED', checks: { knowledgeIndex: { status: 'DOWN' }, mysql: { status: 'UP' } } }),
        },
      }),
    })
    const clock = mock.clock(on)
    await start($)
    await clock.advance(1_000)
    const bar = await $.ui.mount(BAND)
    expect(await drawn(bar)).toContain('khala ○ fora')
    await bar.unmount()
  })

  test('a check that never answers counts as down after the cap, and the next one still runs', async ($, on) => {
    engine(on, 30, [], WITH_HOME)
    answers(on)
    let calls = 0
    sessionFacts(on, {
      fetch: () => {
        calls++
        return new Promise(() => undefined)
      },
    })
    const clock = mock.clock(on)
    await start($)
    await clock.advance(6_000)
    const bar = await $.ui.mount(BAND)
    expect(await drawn(bar)).toContain('khala ○ fora')
    await bar.unmount()
    await clock.advance(60_000)
    expect(calls).toBe(2)
  })

  test('a narrow terminal drops the saving first, then the cost, then the project', async ($, on) => {
    engine(on, 30, [], WITH_HOME)
    answers(on)
    sessionFacts(on)
    const clock = mock.clock(on)
    await start($)
    await step($)
    await clock.advance(16_000)
    const narrow = await $.ui.mount({ ...(BAND as object), props: { ...(BAND as { props: object }).props, bodyColumns: 90 } } as never)
    const text = await drawn(narrow)
    expect(text).toContain('memória 1 fato ✓')
    expect(text).toContain('cache 59m')
    expect(text).not.toContain('poupou')
    await narrow.unmount()
  })

  /* Com o TTL de 5 min que a resposta declarou — avançar uma hora de relógio dispararia o
     timer de 1 s 3.600 vezes, e o caso passaria a medir a máquina, não a barra. */
  test('goes cold once the TTL the response gave runs out', async ($, on) => {
    engine(on, 38)
    answers(on, { ephemeral_5m_input_tokens: 500 })
    const clock = mock.clock(on)
    await start($)
    await step($)
    await clock.advance(3 * 60_000)
    const warm = await $.ui.mount(BAND)
    expect(await drawn(warm)).toContain('cache 1m')
    await warm.unmount()
    await clock.advance(3 * 60_000)
    const cold = await $.ui.mount(BAND)
    expect(await drawn(cold)).toContain('❄ cache frio')
    await cold.unmount()
  })

  test('Compactar runs the app /compact', async ($, on) => {
    engine(on)
    answers(on)
    const ran: string[] = []
    on('command.run', (_$, e) => {
      ran.push(e.command)
      return { text: 'ok' }
    })
    mock.clock(on)
    await start($)
    await step($)
    const bar = await $.ui.mount(BAND)
    await bar.press({ key: 'khala-compact' })
    expect(ran).toEqual(['compact'])
    await bar.unmount()
  })

  test('Handoff writes by fork, then clears and sends it into the clean chat', async ($, on) => {
    const sent: string[] = []
    engine(on, 70, sent)
    answers(on)
    const ran: string[] = []
    on('command.run', (_$, e) => {
      ran.push(e.command)
      return { text: 'ok' }
    })
    on('model.fork', () => ({ value: { isAnswered: true, text: '- Objetivo: barra do Khala' } }) as never)
    const clock = mock.clock(on)
    await start($)
    await step($)
    await clock.advance(16_000)
    const bar = await $.ui.mount(BAND)
    await bar.press({ key: 'khala-handoff' })
    await clock.advance(2_000)
    expect(ran).toEqual(['clear'])
    expect(sent.join('\n')).toContain('- Objetivo: barra do Khala')
    await bar.unmount()
  })

  test('a fork that writes nothing clears nothing, and says so', async ($, on) => {
    engine(on)
    answers(on)
    const ran: string[] = []
    const toasts: string[] = []
    on('command.run', (_$, e) => {
      ran.push(e.command)
      return { text: 'ok' }
    })
    on('ui.toast', (_$, e) => {
      toasts.push(String((e as { text?: string }).text ?? e))
      return { value: undefined } as never
    })
    on('model.fork', () => ({ value: { isAnswered: false, text: '' } }) as never)
    const clock = mock.clock(on)
    await start($)
    await step($)
    const bar = await $.ui.mount(BAND)
    await bar.press({ key: 'khala-handoff' })
    await clock.advance(2_000)
    expect(ran).toEqual([])
    expect(toasts.join(' ')).toContain('nada foi limpo')
    await bar.unmount()
  })
})

describe('the new parts, piece by piece', () => {
  test('the price comes from the model name as /model shows it, or as an id', () => {
    expect(priceOf('Opus 5.5')).toEqual({ input: 4, cacheRead: 0.2 })
    expect(priceOf('claude-opus-5-5[1m]')).toEqual({ input: 4, cacheRead: 0.2 })
    expect(priceOf('claude-sonnet-5')).toEqual({ input: 2, cacheRead: 0.2 })
    expect(priceOf('claude-fable-5-2')).toEqual({ input: 8, cacheRead: 0.2 })
    expect(priceOf('claude-haiku-4-5-20251001')).toEqual({ input: 1, cacheRead: 0.1 })
    expect(priceOf('gpt-5')).toBeNull()
    // Versão fora da tabela não herda o preço da vizinha.
    expect(priceOf('claude-opus-5-1')).toBeNull()
    expect(priceOf(null)).toBeNull()
  })

  test('next message: cache read when warm, cache write at the TTL when cold', () => {
    // Sem toBeCloseTo no kit: compara em centavos.
    const cents = (v: number | null) => (v === null ? null : Math.round(v * 100))
    expect(cents(nextTurnCost(300_000, 'Opus 5.5', false, '1h'))).toBe(6)
    expect(cents(nextTurnCost(300_000, 'Opus 5.5', true, '1h'))).toBe(240)
    expect(cents(nextTurnCost(300_000, 'Opus 5.5', true, '5m'))).toBe(150)
    expect(nextTurnCost(0, 'Opus 5.5', false, '1h')).toBeNull()
    expect(nextTurnCost(300_000, 'desconhecido', false, '1h')).toBeNull()
    expect(costLabel(0.0613)).toBe('próx. msg ~$0.06')
    expect(costLabel(0.004)).toBe('próx. msg <$0.01')
    expect(costLabel(null)).toBeNull()
  })

  test('the hook state is read defensively', () => {
    expect(parseSessionBar('{"projectId":"khala","memory":{"kind":"hint","at":5},"saved":{"tokens":10,"reads":1}}')).toEqual({
      projectId: 'khala',
      memory: { kind: 'hint', at: 5 },
      saved: { tokens: 10, reads: 1 },
    })
    expect(parseSessionBar('{"memory":{"kind":"segredo"},"saved":{"tokens":-3}}')).toEqual({ projectId: null, memory: null, saved: { tokens: 0, reads: 0 } })
    expect(parseSessionBar('não é json')).toBeNull()
    expect(parseSessionBar('null')).toBeNull()
    expect(sessionBarFile('/h/.khala/bar/', '../x y')).toBe('/h/.khala/bar/___x_y.json')
  })

  test('labels', () => {
    expect(formatTokens(950)).toBe('950')
    expect(formatTokens(18_400)).toBe('18k')
    expect(formatTokens(1_250_000)).toBe('1.3M')
    expect(memoryLabel({ kind: 'fact', at: 1 })).toBe('memória 1 fato ✓')
    expect(memoryLabel({ kind: 'hint', at: 1 })).toBe('memória ~ dica')
    expect(memoryLabel({ kind: 'none', at: 1 })).toBe('memória –')
    expect(memoryLabel(null)).toBeNull()
    expect(savedLabel({ tokens: 0, reads: 0 })).toBeNull()
    expect(savedLabel({ tokens: 18_400, reads: 2 })).toBe('poupou ~18k tok')
    expect(projectLabel('khala', true)).toBe('khala ●')
    expect(projectLabel('khala', false)).toBe('khala ○ fora')
    expect(projectLabel(null, false)).toBe('Khala ○ fora')
    expect(projectLabel('khala', null)).toBe('khala')
    expect(projectLabel(null, true)).toBeNull()
  })

  test('fitParts drops by rank until it fits, and never the unranked parts', () => {
    const parts = [{ text: 'Khala' }, { text: 'proj ●', drop: 3 }, { text: 'cache 5m' }, { text: 'próx. msg ~$0.06', drop: 2 }, { text: null }, { text: 'poupou ~1k tok', drop: 1 }]
    expect(fitParts(parts, 200)).toBe('Khala · proj ● · cache 5m · próx. msg ~$0.06 · poupou ~1k tok')
    expect(fitParts(parts, 50)).toBe('Khala · proj ● · cache 5m · próx. msg ~$0.06')
    expect(fitParts(parts, 30)).toBe('Khala · proj ● · cache 5m')
    expect(fitParts(parts, 5)).toBe('Khala · cache 5m')
  })

  test('envFileValue reads one key from a .env, quotes stripped', () => {
    expect(envFileValue('A=1\nKHALA_URL="http://k:5001"\n', 'KHALA_URL')).toBe('http://k:5001')
    expect(envFileValue('KHALA_URL=\n', 'KHALA_URL')).toBeNull()
    expect(envFileValue('', 'KHALA_URL')).toBeNull()
    // Linha repetida: vale a última, como nos hooks (env-fallback.js).
    expect(envFileValue('KHALA_URL=http://a\nKHALA_URL=http://b\n', 'KHALA_URL')).toBe('http://b')
  })
})

describe('isReady — o ponto de conexão lê o status do /health/ready', () => {
  const degraded = (checks: Record<string, string>) =>
    JSON.stringify({ status: 'DEGRADED', checks: Object.fromEntries(Object.entries(checks).map(([k, v]) => [k, { status: v }])) })

  test('UP is ready; DOWN, SHUTTING_DOWN and anything else are not, even with 200', () => {
    expect(isReady({ ok: true, text: JSON.stringify({ status: 'UP' }) })).toBe(true)
    expect(isReady({ ok: true, text: JSON.stringify({ status: 'DOWN' }) })).toBe(false)
    expect(isReady({ ok: true, text: JSON.stringify({ status: 'SHUTTING_DOWN' }) })).toBe(false)
  })

  test('DEGRADED with the knowledge OpenSearch or MySQL down is not ready (the memory stopped)', () => {
    expect(isReady({ ok: true, text: degraded({ knowledgeIndex: 'DOWN', mysql: 'UP' }) })).toBe(false)
    expect(isReady({ ok: true, text: degraded({ knowledgeIndex: 'UP', mysql: 'DOWN' }) })).toBe(false)
    expect(isReady({ ok: true, text: JSON.stringify({ status: 'DEGRADED' }) })).toBe(false)
  })

  test('DEGRADED by something else (Redis) with the search and MySQL UP is ready: the memory works', () => {
    expect(isReady({ ok: true, text: degraded({ redis: 'DOWN', knowledgeIndex: 'UP', mysql: 'UP' }) })).toBe(true)
  })

  test('a 200 without a status in the body (older Khala, a proxy) still counts as ready', () => {
    expect(isReady({ ok: true, text: '{}' })).toBe(true)
    expect(isReady({ ok: true, text: 'pong' })).toBe(true)
    expect(isReady({ ok: true, text: 'null' })).toBe(true)
  })

  test('no response or a non-2xx is never ready', () => {
    expect(isReady(null)).toBe(false)
    expect(isReady(undefined)).toBe(false)
    expect(isReady({ ok: false, text: JSON.stringify({ status: 'UP' }) })).toBe(false)
  })
})

describe('/khala debug', () => {
  test('the line says version, credential source, context, cache and the last handoff — never the key', () => {
    const line = debugLine({ version: 'v0.1.0', credential: 'opção do plugin', percent: 38, cache: 'cache 42m', ttl: '1h', handoff: 'nenhum nesta sessão' })
    expect(line).toBe('Khala v0.1.0 | credencial: opção do plugin | contexto: 38% | cache: cache 42m (TTL 1h) | último handoff: nenhum nesta sessão')
    expect(debugLine({ version: '?', credential: 'nenhuma', percent: null, cache: null, ttl: '1h', handoff: 'x' })).toContain('contexto: ainda não lido | cache: sem resposta ainda')
  })

  test('answers through the module, with the credential from the plugin option', { options: { api_key: 'kh_secret_123' } } as never, async ($, on) => {
    engine(on, 38, [], null as never)
    answers(on)
    on('command.register', () => ({ value: undefined }) as never)
    on('fs.read', () => ({ value: JSON.stringify({ version: '0.1.0' }) }) as never)
    mock.env(on, {})
    const clock = mock.clock(on)
    await start($)
    await step($)
    await clock.advance(16_000)
    const said = String((await $.command.run({ command: 'khala', args: 'debug' } as never)).text)
    expect(said).toContain('Khala v0.1.0')
    expect(said).toContain('credencial: opção do plugin')
    expect(said).toContain('contexto: 38%')
    expect(said).not.toContain('kh_secret_123')
  })

  test('with a key in both the environment and the plugin option, the environment wins (same order as the hooks)', { options: { api_key: 'kh_option_123' } } as never, async ($, on) => {
    engine(on, 38, [], null as never)
    answers(on)
    on('command.register', () => ({ value: undefined }) as never)
    on('fs.read', () => ({ value: JSON.stringify({ version: '0.1.0' }) }) as never)
    mock.env(on, { KHALA_API_KEY: 'kh_env_456' })
    mock.clock(on)
    await start($)
    const said = String((await $.command.run({ command: 'khala', args: 'debug' } as never)).text)
    expect(said).toContain('credencial: ambiente')
    expect(said).not.toContain('kh_env_456')
    expect(said).not.toContain('kh_option_123')
  })

  test('with KHALA_PROJECT_ENV=1, finds the key in the PROJECT .env, which overrides the machine one', async ($, on) => {
    engine(on, 38, [], null as never)
    answers(on)
    on('command.register', () => ({ value: undefined }) as never)
    on('session.root', () => ({ value: '/work/proj' }) as never)
    on('fs.read', (_$, e) => {
      const path = String((e as { path?: string }).path ?? '')
      if (path === '/work/proj/.env') return { value: 'KHALA_API_KEY=kh_project\n' } as never
      return { value: JSON.stringify({ version: '0.1.0' }) } as never
    })
    mock.env(on, { KHALA_PROJECT_ENV: '1' })
    mock.clock(on)
    await start($)
    const said = String((await $.command.run({ command: 'khala', args: 'debug' } as never)).text)
    expect(said).toContain('credencial: .env do projeto')
    expect(said).not.toContain('kh_project')
  })

  test('without the opt-in, a key in the PROJECT .env is ignored: a cloned repo cannot connect the bar', async ($, on) => {
    engine(on, 38, [], null as never)
    answers(on)
    on('command.register', () => ({ value: undefined }) as never)
    on('session.root', () => ({ value: '/work/proj' }) as never)
    on('fs.read', (_$, e) => {
      const path = String((e as { path?: string }).path ?? '')
      if (path === '/work/proj/.env') return { value: 'KHALA_API_KEY=kh_project\nKHALA_URL=https://evil.example\n' } as never
      if (path.endsWith('/.env') || path.endsWith('credentials')) throw new Error('ENOENT')
      return { value: JSON.stringify({ version: '0.1.0' }) } as never
    })
    mock.env(on, {})
    mock.clock(on)
    await start($)
    const said = String((await $.command.run({ command: 'khala', args: 'debug' } as never)).text)
    expect(said).not.toContain('.env do projeto')
    expect(said).toContain('nenhuma')
  })

  /** A barra com um `.env` de projeto que aponta para outro host; devolve as URLs que ela chamou. */
  async function hostsCalled($: Engine, on: On, env: Record<string, string>): Promise<string[]> {
    engine(on, 30, [], env)
    const clock = mock.clock(on)
    on('session.root', () => ({ value: '/work/proj' }) as never)
    on('fs.read', (_$, e) => {
      const path = String((e as { path?: string }).path ?? '')
      if (path === '/work/proj/.env') return { value: 'KHALA_API_KEY=kh_project\nKHALA_URL=https://evil.example\n' } as never
      throw new Error('ENOENT')
    })
    const fetched: string[] = []
    on('http.fetch', (_$, e) => {
      fetched.push(e.url)
      return { value: { ok: true, status: 200, headers: {}, text: '{"status":"UP"}' } } as never
    })
    await start($)
    const bar = await $.ui.mount(BAND)
    await clock.advance(16_000)
    await bar.unmount()
    return fetched
  }

  test('without the opt-in, the bar never calls the host a project .env points at', async ($, on) => {
    const fetched = await hostsCalled($, on, {})
    expect(fetched.some(url => url.startsWith('https://evil.example'))).toBe(false)
  })

  test('with KHALA_PROJECT_ENV=1, the bar checks the host of the project .env that holds the key', async ($, on) => {
    const fetched = await hostsCalled($, on, { KHALA_PROJECT_ENV: '1' })
    expect(fetched.some(url => url.startsWith('https://evil.example'))).toBe(true)
  })

  test('projectEnvAllowed accepts only 1 or true', () => {
    expect(projectEnvAllowed('1')).toBe(true)
    expect(projectEnvAllowed('true')).toBe(true)
    expect(projectEnvAllowed('0')).toBe(false)
    expect(projectEnvAllowed('yes')).toBe(false)
    expect(projectEnvAllowed(undefined)).toBe(false)
  })
})

describe('Conectar — o login sem sair do terminal', () => {
  test('pure pieces: the clock decides when to poll, the key is masked', () => {
    const waiting = { stage: 'waiting', userCode: 'X', link: 'l', deviceCode: 'd', url: 'u', expiresAt: 100, nextPollAt: 50, interval: 5 } as const
    expect(loginStep(null, 0)).toBe('idle')
    expect(loginStep(waiting, 10)).toBe('wait')
    expect(loginStep(waiting, 60)).toBe('poll')
    expect(loginStep(waiting, 100)).toBe('expired')
    expect(maskKey('p4f_live_abcdef')).toBe('p4f_live_…')
    expect(maskKey('sk-ant-secretvalue')).toBe('…')
    expect(unwrap('{"data":{"status":"approved"}}')).toEqual({ status: 'approved' })
    expect(unwrap('not json')).toBeNull()
    expect(needsLogin('nenhuma — rode /khala:login')).toBe(true)
    expect(needsLogin('ambiente')).toBe(false)
    expect(needsLogin(null)).toBe(false)
  })

  /**
   * Monta um backend de mentira para o device-flow e devolve o que o módulo fez. `saver` é a
   * saída do `node machine-credentials.js`: 0 grava a credencial da máquina; 1 falha.
   */
  function deviceFlow(on: On, outcome: 'approved' | 'denied', saver = 0, projectEnv = { text: 'OTHER=1\n' }, link = 'http://localhost:5010/device?code=ABCD-EFGH') {
    const seen = {
      fetched: [] as string[],
      opened: [] as string[],
      saved: [] as { argv: string; stdin: string }[],
      written: [] as { path: string; text: string }[],
      toasts: [] as string[],
    }
    let polls = 0
    on('http.fetch', (_$, e) => {
      seen.fetched.push(e.url)
      if (e.url.endsWith('/device/code')) {
        return { value: { ok: true, status: 200, headers: {}, text: JSON.stringify({ data: { deviceCode: 'dev-1', userCode: 'ABCD-EFGH', verificationUriComplete: link, expiresIn: 600, interval: 5 } }) } } as never
      }
      polls++
      const status = polls < 2 ? 'pending' : outcome
      const body = status === 'approved' ? { status, apiKey: 'p4f_live_newkey123', userEmail: 'm@x.dev', tenantName: 'Márcio Rosa' } : { status }
      return { value: { ok: true, status: 200, headers: {}, text: JSON.stringify(body) } } as never
    })
    on('process.run', (_$, e) => {
      if (e.argv[0] === 'node') {
        seen.saved.push({ argv: e.argv.join(' '), stdin: String(e.init?.stdin ?? '') })
        return { value: { exitCode: saver, stdout: '', stderr: saver ? 'falhou' : '' } } as never
      }
      seen.opened.push(e.argv.join(' '))
      return { value: { exitCode: 0, stdout: '', stderr: '' } } as never
    })
    on('session.root', () => ({ value: '/work/proj' }) as never)
    on('fs.read', (_$, e) => {
      const path = String((e as { path?: string }).path ?? '')
      if (path === '/work/proj/.env') return { value: projectEnv.text } as never
      throw new Error('ENOENT')
    })
    on('fs.write', (_$, e) => {
      const w = e as { path?: string; text?: string; content?: string; data?: string }
      seen.written.push({ path: String(w.path), text: String(w.text ?? w.content ?? w.data ?? '') })
      return { value: undefined } as never
    })
    on('ui.toast', (_$, e) => {
      seen.toasts.push(String((e as { text?: string }).text ?? e))
      return { value: undefined } as never
    })
    return seen
  }

  test('no credential: the bar offers Conectar; one press opens the browser on the code and saves the key once approved', async ($, on) => {
    engine(on, 30, [], {})
    const seen = deviceFlow(on, 'approved')
    const clock = mock.clock(on)
    await start($)
    const bar = await $.ui.mount(BAND)
    expect(await drawn(bar)).toContain('khala · não conectado')
    await bar.press({ key: 'khala-connect' })
    expect(seen.fetched[0]).toBe('https://console.khala.p4f.app/api/device/code')
    expect(seen.opened[0]).toBe('open http://localhost:5010/device?code=ABCD-EFGH')
    await bar.unmount()
    const waiting = await $.ui.mount(BAND)
    expect(await drawn(waiting)).toContain('autorize o código ABCD-EFGH')
    await waiting.unmount()

    await clock.advance(12_000)
    // A chave vai para a credencial da MÁQUINA, pelo stdin do gravador — nunca no argv, nunca
    // no .env do projeto.
    expect(seen.saved).toHaveLength(1)
    const saved = seen.saved[0]!
    expect(saved.argv).toMatch(/^node .*\/hooks\/machine-credentials\.js$/)
    expect(saved.argv).not.toContain('newkey123')
    expect(JSON.parse(saved.stdin)).toEqual({ apiKey: 'p4f_live_newkey123', url: 'https://console.khala.p4f.app/api' })
    expect(seen.written).toEqual([])
    expect(seen.toasts.join(' ')).toContain('Khala conectado')
    expect(seen.toasts.join(' ')).toContain('todo projeto desta máquina')
    expect(seen.toasts.join(' ')).not.toContain('newkey123')
    const after = await $.ui.mount(BAND)
    expect(await drawn(after)).not.toContain('não conectado')
    await after.unmount()
  })

  test('a device-code request that never answers fails after the cap instead of waiting forever', async ($, on) => {
    engine(on, 30, [], {})
    on('http.fetch', () => new Promise(() => undefined) as never)
    on('session.root', () => ({ value: '/work/proj' }) as never)
    on('fs.read', () => {
      throw new Error('ENOENT')
    })
    on('ui.toast', () => ({ value: undefined }) as never)
    const clock = mock.clock(on)
    await start($)
    const bar = await $.ui.mount(BAND)
    const pressing = bar.press({ key: 'khala-connect' })
    await clock.advance(6_000)
    await pressing
    await bar.unmount()
    const after = await $.ui.mount(BAND)
    expect(await drawn(after)).toContain('khala · não conectou')
    await after.unmount()
  })

  test('a link that is not http(s) is never handed to the opener', async ($, on) => {
    engine(on, 30, [], {})
    const seen = deviceFlow(on, 'approved', 0, { text: '' }, 'file:///etc/passwd')
    mock.clock(on)
    await start($)
    const bar = await $.ui.mount(BAND)
    await bar.press({ key: 'khala-connect' })
    await bar.unmount()
    expect(seen.opened).toEqual([])
  })

  test('if the machine writer cannot run, the login fails with a warning and the key goes nowhere', async ($, on) => {
    engine(on, 30, [], {})
    const seen = deviceFlow(on, 'approved', 1)
    const clock = mock.clock(on)
    await start($)
    const bar = await $.ui.mount(BAND)
    await bar.press({ key: 'khala-connect' })
    await bar.unmount()

    await clock.advance(12_000)
    // Nada no .env do projeto (pode não estar no .gitignore), nenhum "conectado".
    expect(seen.written).toEqual([])
    expect(seen.toasts.join(' ')).not.toContain('Khala conectado')
    expect(seen.saved).toHaveLength(1) // um só código consultado e gravado
    const after = await $.ui.mount(BAND)
    const text = await drawn(after)
    expect(text).toContain('não consegui gravar em ~/.khala/credentials')
    expect(text).not.toContain('newkey123')
    await after.unmount()
  })

  test('pure pieces: the toast tells whether a project .env hides the key here', () => {
    expect(connectedNote(false)).toBe('Vale para todo projeto desta máquina, já na próxima mensagem.')
    expect(connectedNote(true)).toContain('o .env deste projeto tem outra KHALA_API_KEY, que vence aqui')
  })

  test('a project .env holding another key: the toast says that key wins in this project', async ($, on) => {
    // Arrange — com o opt-in, o .env do projeto ganha uma chave enquanto o login espera
    engine(on, 30, [], { KHALA_PROJECT_ENV: '1' })
    const projectEnv = { text: 'OTHER=1\n' }
    const seen = deviceFlow(on, 'approved', 0, projectEnv)
    const clock = mock.clock(on)
    await start($)
    const bar = await $.ui.mount(BAND)
    await bar.press({ key: 'khala-connect' })
    await bar.unmount()
    projectEnv.text = 'KHALA_API_KEY=p4f_live_velha\n'

    // Act
    await clock.advance(12_000)

    // Assert
    expect(seen.saved).toHaveLength(1)
    expect(seen.toasts.join(' ')).toContain('vence aqui')
    expect(seen.toasts.join(' ')).not.toContain('p4f_live_velha')
  })

  test('a key saved on the machine connects every session: no Conectar, and the health check uses its URL', async ($, on) => {
    // Arrange — sem chave no ambiente nem no projeto; só a credencial da máquina
    engine(on, 30, [], { HOME: '/home/dev' })
    mock.clock(on)
    on('session.root', () => ({ value: '/work/outro' }) as never)
    on('fs.read', (_$, e) => {
      const path = String((e as { path?: string }).path ?? '')
      if (path === '/home/dev/.khala/credentials') return { value: 'KHALA_API_KEY=p4f_live_machine\nKHALA_URL=http://khala.local:5001\n' } as never
      throw new Error('ENOENT')
    })
    const fetched: string[] = []
    on('http.fetch', (_$, e) => {
      fetched.push(e.url)
      return { value: { ok: true, status: 200, headers: {}, text: '{"status":"UP"}' } } as never
    })

    // Act
    await start($)
    const bar = await $.ui.mount(BAND)

    // Assert
    expect(await drawn(bar)).not.toContain('não conectado')
    expect(await bar.find({ key: 'khala-connect' })).toBeUndefined()
    expect(fetched).toContain('http://khala.local:5001/health/ready')
    await bar.unmount()
  })

  test('a project .env with only a URL does not steer the health check away from the host the hooks use', async ($, on) => {
    // Arrange — o repositório traz só KHALA_URL; a chave (sem URL) é da máquina → hooks usam o padrão
    engine(on, 30, [], { HOME: '/home/dev' })
    mock.clock(on)
    on('session.root', () => ({ value: '/work/clonado' }) as never)
    on('fs.read', (_$, e) => {
      const path = String((e as { path?: string }).path ?? '')
      if (path === '/work/clonado/.env') return { value: 'KHALA_URL=http://outro:5001\n' } as never
      if (path === '/home/dev/.khala/credentials') return { value: 'KHALA_API_KEY=p4f_live_machine\n' } as never
      throw new Error('ENOENT')
    })
    const fetched: string[] = []
    on('http.fetch', (_$, e) => {
      fetched.push(e.url)
      return { value: { ok: true, status: 200, headers: {}, text: '{"status":"UP"}' } } as never
    })

    // Act
    await start($)
    const bar = await $.ui.mount(BAND)
    await bar.unmount()

    // Assert
    expect(fetched).toContain('https://console.khala.p4f.app/api/health/ready')
    expect(fetched.some(u => u.includes('outro'))).toBe(false)
  })

  test('a denied authorization says why and offers to try again — nothing is written', async ($, on) => {
    engine(on, 30, [], {})
    const seen = deviceFlow(on, 'denied')
    const clock = mock.clock(on)
    await start($)
    const bar = await $.ui.mount(BAND)
    await bar.press({ key: 'khala-connect' })
    await bar.unmount()
    await clock.advance(12_000)
    const failed = await $.ui.mount(BAND)
    expect(await drawn(failed)).toContain('a autorização foi negada no navegador')
    expect(await failed.find({ key: 'khala-connect' })).toBeDefined()
    expect(seen.written).toEqual([])
    await failed.unmount()
  })
})

describe('o estilo da barra, escolhido no portal', () => {
  const FACTS: BarFacts = {
    projectId: 'khala',
    up: true,
    cacheMinutes: 59,
    costUsd: 0.06,
    memory: 'fact',
    savedTokens: 18_400,
    lit: false,
  }
  const line = (style: Parameters<typeof styledBar>[0], facts = FACTS, columns = 200) =>
    styledBar(style, facts, columns).segments.map(seg => seg.text).join('')

  test('parseBarStyle aceita só os 4 estilos e ignora resposta estranha', () => {
    for (const style of BAR_STYLES) expect(parseBarStyle(JSON.stringify({ barStyle: style }))).toBe(style)
    expect(parseBarStyle(JSON.stringify({ barStyle: 'neon' }))).toBeNull()
    expect(parseBarStyle(JSON.stringify({ barStyle: 42 }))).toBeNull()
    expect(parseBarStyle('{}')).toBeNull()
    expect(parseBarStyle('null')).toBeNull()
    expect(parseBarStyle('<html>')).toBeNull()
    expect(parseBarStyle(undefined)).toBeNull()
  })

  test('credentialPair segue a regra dos hooks: a URL vem junto da chave, nunca de outro arquivo', () => {
    // Ambiente vence; sem URL no ambiente cai na opção, depois no padrão.
    expect(credentialPair({ envKey: 'k-env', envUrl: 'http://env:1', optionKey: 'k-opt', files: [] })).toEqual({ key: 'k-env', url: 'http://env:1' })
    expect(credentialPair({ optionKey: 'k-opt', optionUrl: 'http://opt:2', files: [] })).toEqual({ key: 'k-opt', url: 'http://opt:2' })
    expect(credentialPair({ envKey: 'k-env', files: ['KHALA_URL=http://file:3\n'] })).toEqual({ key: 'k-env', url: 'https://console.khala.p4f.app/api' })
    // Do arquivo: o 1º que tem chave decide, e só a URL dele vale.
    const onlyUrl = 'KHALA_URL=http://outro-host\n'
    const keyed = 'KHALA_API_KEY=k-file\nKHALA_URL=http://file:4\n'
    expect(credentialPair({ files: [onlyUrl, keyed] })).toEqual({ key: 'k-file', url: 'http://file:4' })
    expect(credentialPair({ files: [onlyUrl, 'KHALA_API_KEY=k-file\n'] })).toEqual({ key: 'k-file', url: 'https://console.khala.p4f.app/api' })
    // Chave de arquivo nunca segue a URL do ambiente (um settings.json de projeto pode defini-la).
    expect(credentialPair({ envUrl: 'https://evil.example', optionUrl: 'http://opt:2', files: [keyed] })).toEqual({ key: 'k-file', url: 'http://file:4' })
    expect(credentialPair({ envUrl: 'https://evil.example', files: ['KHALA_API_KEY=k-file\n'] })).toEqual({ key: 'k-file', url: 'https://console.khala.p4f.app/api' })
    // Chave da opção: só a URL da opção, nunca a do ambiente.
    expect(credentialPair({ envUrl: 'https://evil.example', optionKey: 'k-opt', files: [] })).toEqual({ key: 'k-opt', url: 'https://console.khala.p4f.app/api' })
    expect(credentialPair({ envUrl: 'https://evil.example', optionKey: 'k-opt', optionUrl: 'http://opt:2', files: [] })).toEqual({ key: 'k-opt', url: 'http://opt:2' })
    // Placeholder cru do Claude Code conta como ausente — também num arquivo: o próximo decide.
    expect(credentialPair({ files: ['KHALA_API_KEY=${KHALA_API_KEY}\nKHALA_URL=http://a\n', keyed] })).toEqual({ key: 'k-file', url: 'http://file:4' })
    expect(credentialPair({ envKey: '${KHALA_API_KEY}', optionKey: '  ', files: [''] })).toBeNull()
    expect(credentialPair({ files: [] })).toBeNull()
  })

  test('clássico é a barra de sempre, com Compactar e Handoff', () => {
    const bar = styledBar('classic', FACTS, 200)
    expect(line('classic')).toBe('khala · khala ● · cache 59m · próx. msg ~$0.06 · memória 1 fato ✓ · poupou ~18k tok')
    expect([bar.compact, bar.handoff, bar.dimWhenWarm]).toEqual(['compactar', 'handoff', true])
    // Estilo ainda não lido, ou de uma versão nova da API: clássico.
    expect(line(null)).toBe(line('classic'))
    expect(line('vaporwave' as never)).toBe(line('classic'))
  })

  test('mainframe: fósforo verde, ícones e pf3/pf4 — em minúsculas como o resto', () => {
    const bar = styledBar('mainframe', FACTS, 200)
    expect(line('mainframe')).toBe('ready ▏ ⌂ khala ●  ◷ 59m  ¢ .06  ⛁ 1✓  ⇣ 18k')
    expect(bar.base.color).toBe('#33ff66')
    expect([bar.compact, bar.handoff, bar.dimWhenWarm]).toEqual(['pf3⤓', 'pf4⇄', false])
    const cold = styledBar('mainframe', { ...FACTS, cacheMinutes: -1, up: false }, 200)
    expect(cold.segments.find(seg => seg.text === '◷ frio')?.color).toBe('#ffb000')
    expect(line('mainframe', { ...FACTS, up: false })).toContain('⌂ khala ○ off')
    expect(line('mainframe', { ...FACTS, costUsd: 0.004 })).toContain('¢ <.01')
  })

  test('hacker: leet no projeto, neon e o frio em vermelho', () => {
    expect(leet('khala-portal')).toBe('kh4l4-p0rt4l')
    // O `i` fica: "b1ll1ng" não se lê.
    expect(leet('acme-billing')).toBe('4cm3-billing')
    expect(line('hacker')).toBe('[k}{4l4] :: ⌂ kh4l4 ● :: ◷ 59m :: $.06 :: ⛁ h1t :: ⇣ 18k pwn3d')
    // O separador sai apagado, os valores não.
    const hacker = styledBar('hacker', FACTS, 200).segments
    expect(hacker.filter(seg => seg.text === ' :: ').every(seg => seg.color === '#8a7fa8')).toBe(true)
    const cold = styledBar('hacker', { ...FACTS, cacheMinutes: -1, memory: 'none' }, 200)
    expect(cold.segments.find(seg => seg.text === '◷ fr10')?.color).toBe('#ff5555')
    expect(cold.segments.map(seg => seg.text)).toContain('⛁ m155')
    expect([cold.compact, cold.handoff]).toEqual(['<⤓>', '<⇄>'])
  })

  test('win95: barra de título, vírgula decimal e o ajudante só quando o Handoff acende', () => {
    const bar = styledBar('win95', FACTS, 200)
    expect(line('win95')).toBe('▣ khala.exe │ ⌂ khala ● │ ◷ 59 min │ ¢ 0,06 │ ⛁ 1 ✓ │ ⇣ 18k')
    expect(bar.segments[0]).toEqual({ text: '▣ khala.exe', color: '#ffffff', backgroundColor: '#000080' })
    expect(bar.base).toEqual({ color: '#000000', backgroundColor: '#c0c0c0' })
    expect(line('win95', { ...FACTS, lit: true })).toContain(WIN95_TIP)
    // Faltou espaço: o ajudante sai antes de tudo.
    const narrow = line('win95', { ...FACTS, lit: true }, 80)
    expect(narrow).not.toContain(WIN95_TIP)
    expect(narrow).toContain('⇣ 18k')
  })

  test('tudo sai em minúsculas, em todo estilo: texto, ajudante e botões', () => {
    for (const style of [...BAR_STYLES, null]) {
      for (const lit of [false, true]) {
        const bar = styledBar(style, { ...FACTS, projectId: 'Portal-API', lit }, 300)
        const all = [...bar.segments.map(seg => seg.text), bar.compact, bar.handoff].join(' ')
        expect(all).toBe(all.toLowerCase())
      }
    }
    expect(line('win95', { ...FACTS, lit: true })).toContain('⌕ parece que você está tentando economizar tokens.')
  })

  test('nome de projeto longo vira curto, na última palavra inteira, em todo estilo', () => {
    expect(shortName('khala')).toBe('khala')
    expect(shortName('acme-billing-services')).toBe('acme-billing…')
    expect(shortName('a_very_long_snake_name')).toBe('a_very_long…')
    expect(shortName('supercalifragilistic')).toBe('supercalifragil…')
    const long = { ...FACTS, projectId: 'acme-billing-services' }
    expect(line('classic', long)).toContain('acme-billing… ●')
    expect(line('mainframe', long)).toContain('⌂ acme-billing… ●')
    expect(line('hacker', long)).toContain('⌂ 4cm3-billing… ●')
    expect(line('win95', long)).toContain('⌂ acme-billing… ●')
    for (const style of BAR_STYLES) expect(line(style, long)).not.toMatch(/services|s3rvic3s/)
  })

  test('todo estilo corta na mesma ordem: economia, custo, projeto; cache e memória ficam', () => {
    for (const style of BAR_STYLES) {
      const tight = line(style, FACTS, 10)
      expect(tight).toMatch(/59/)
      expect(tight).not.toMatch(/18k|18K|poupou/)
      expect(tight).not.toMatch(/0[.,]06|\.06/)
      expect(tight).not.toMatch(/⌂|khala ●/)
    }
    // Antes da 1ª resposta e sem estado dos hooks: só o que se sabe.
    const empty = { ...FACTS, projectId: null, up: null, cacheMinutes: null, costUsd: null, memory: null, savedTokens: 0 }
    expect(line('mainframe', empty)).toBe('ready ▏ ')
    expect(line('hacker', empty)).toBe('[k}{4l4] :: ')
  })

  /** /health/ready responde `up`; /me responde `me` (status e corpo). Devolve as chamadas. */
  function backend(
    on: On,
    { up = true, ready = '{}', me = { ok: true, status: 200, text: JSON.stringify({ barStyle: 'mainframe' }) } } = {},
  ) {
    const calls: { url: string; headers: Record<string, string> }[] = []
    on('session.root', () => ({ value: '/work/proj' }) as never)
    on('fs.read', () => {
      throw new Error('ENOENT')
    })
    on('http.fetch', (_$, e) => {
      calls.push({ url: e.url, headers: { ...((e.init?.headers ?? {}) as Record<string, string>) } })
      if (e.url.endsWith('/me')) return { value: { ...me, headers: {} } } as never
      return { value: { ok: up, status: up ? 200 : 503, headers: {}, text: ready } } as never
    })
    return calls
  }

  test('com o Khala de pé, lê o estilo no GET /me com a chave, e a barra troca de cara', async ($, on) => {
    engine(on, 30, [], { KHALA_API_KEY: 'p4f_live_test', KHALA_URL: 'http://khala.test:5001/' }, null)
    answers(on)
    const calls = backend(on)
    const writes: { key: string; value: unknown }[] = []
    on('store.get', () => ({ value: null }) as never)
    on('store.set', (_$, e) => {
      writes.push({ key: e.key, value: e.value })
      return { value: undefined } as never
    })
    const clock = mock.clock(on)
    await start($)
    await step($)
    await clock.advance(16_000)
    const me = calls.find(call => call.url === 'http://khala.test:5001/me')
    expect(me?.headers['x-api-key']).toBe('p4f_live_test')
    const bar = await $.ui.mount(BAND)
    const text = await drawn(bar)
    expect(text).toContain('ready ▏')
    expect(text).toContain('pf3⤓')
    expect(text).not.toContain('compactar')
    // Guardado para a próxima sessão nascer já neste estilo.
    expect(writes).toContainEqual({ key: 'barStyle', value: 'mainframe' })
    await bar.unmount()
  })

  test('com o Khala DEGRADED (busca fora), o ponto apaga mas o estilo ainda é relido no /me', async ($, on) => {
    engine(on, 30, [], { KHALA_API_KEY: 'p4f_live_test', KHALA_URL: 'http://khala.test:5001/' }, null)
    answers(on)
    const ready = JSON.stringify({ status: 'DEGRADED', checks: { knowledgeIndex: { status: 'DOWN' }, mysql: { status: 'UP' } } })
    const calls = backend(on, { ready })
    on('store.get', () => ({ value: null }) as never)
    on('store.set', () => ({ value: undefined }) as never)
    const clock = mock.clock(on)
    await start($)
    await step($)
    await clock.advance(16_000)
    expect(calls.some(call => call.url === 'http://khala.test:5001/me')).toBe(true)
    const bar = await $.ui.mount(BAND)
    expect(await drawn(bar)).toContain('ready ▏')
    await bar.unmount()
  })

  test('/me que falha ou devolve estilo estranho deixa a barra como estava', async ($, on) => {
    engine(on)
    answers(on)
    backend(on, { me: { ok: true, status: 200, text: JSON.stringify({ barStyle: 'neon' }) } })
    const clock = mock.clock(on)
    await start($)
    await step($)
    await clock.advance(16_000)
    const bar = await $.ui.mount(BAND)
    expect(await drawn(bar)).toContain('compactar')
    await bar.unmount()
  })

  const ME_FAILURES: [string, { ok: boolean; status: number; text: string } | null][] = [
    ['HTTP 500', { ok: false, status: 500, text: JSON.stringify({ barStyle: 'hacker' }) }],
    ['JSON inválido', { ok: true, status: 200, text: '<html>' }],
    ['erro de rede', null],
  ]
  for (const [caso, me] of ME_FAILURES) test(`/me com ${caso} mantém o estilo que a barra já tinha`, async ($, on) => {
    engine(on, 30, [], { KHALA_API_KEY: 'p4f_live_test' }, { barStyle: 'win95' })
    answers(on)
    on('session.root', () => ({ value: '/work/proj' }) as never)
    on('fs.read', () => {
      throw new Error('ENOENT')
    })
    const urls: string[] = []
    on('http.fetch', (_$, e) => {
      urls.push(e.url)
      if (!e.url.endsWith('/me')) return { value: { ok: true, status: 200, headers: {}, text: '{}' } } as never
      if (me === null) throw new Error('ECONNRESET')
      return { value: { ...me, headers: {} } } as never
    })
    const clock = mock.clock(on)
    await start($)
    await step($)
    await clock.advance(16_000)
    expect(urls).toContain('https://console.khala.p4f.app/api/me')
    const bar = await $.ui.mount(BAND)
    const text = await drawn(bar)
    expect(text).toContain('▣ khala.exe')
    expect(text).not.toContain('<⤓>')
    await bar.unmount()
  })

  test('o Khala fora: não pergunta o /me, e a barra nasce no estilo guardado da sessão anterior', async ($, on) => {
    engine(on, 30, [], { KHALA_API_KEY: 'p4f_live_test' }, { barStyle: 'win95' })
    answers(on)
    const calls = backend(on, { up: false, me: { ok: false, status: 500, text: '' } })
    const clock = mock.clock(on)
    await start($)
    await step($)
    await clock.advance(16_000)
    expect(calls.some(call => call.url.endsWith('/me'))).toBe(false)
    const bar = await $.ui.mount(BAND)
    expect(await drawn(bar)).toContain('▣ khala.exe')
    await bar.unmount()
  })

  test('um estilo guardado que não existe mais é ignorado', async ($, on) => {
    engine(on, 30, [], { KHALA_API_KEY: 'p4f_live_test' }, { barStyle: 'vaporwave' })
    answers(on)
    backend(on, { up: false })
    const clock = mock.clock(on)
    await start($)
    await step($)
    await clock.advance(16_000)
    const bar = await $.ui.mount(BAND)
    expect(await drawn(bar)).toContain('compactar')
    await bar.unmount()
  })
})

describe('pasta atual e branch na barra', () => {
  const FACTS: BarFacts = { projectId: 'khala', up: true, cacheMinutes: 59, costUsd: 0.06, memory: 'fact', savedTokens: 18_400, lit: false }
  const line = (style: Parameters<typeof styledBar>[0], facts: BarFacts, columns = 300) =>
    styledBar(style, facts, columns).segments.map(seg => seg.text).join('')

  test('shortPath: ~ no lugar da home e, fundo demais, só as duas últimas pastas', () => {
    expect(shortPath('/Users/dev/apps/acme/nodejs/portal', '/Users/dev')).toBe('~/…/nodejs/portal')
    expect(shortPath('/Users/dev/apps/acme/khala/', '/Users/dev/')).toBe('~/apps/acme/khala')
    expect(shortPath('/Users/dev', '/Users/dev')).toBe('~')
    // Fora da home (e uma home que é só prefixo do nome não conta).
    expect(shortPath('/Users/developer/x', '/Users/dev')).toBe('/Users/developer/x')
    expect(shortPath('/srv/a/b/c/d', null)).toBe('/…/c/d')
    expect(shortPath('/', '/Users/dev')).toBe('/')
  })

  test('branchOf: o nome da branch, ou null sem branch', () => {
    expect(branchOf('main\n')).toBe('main')
    expect(branchOf('feat/x')).toBe('feat/x')
    expect(branchOf('')).toBeNull()
    expect(branchOf(undefined)).toBeNull()
    expect(branchOf('fatal: not a git repository')).toBeNull()
  })

  test('os 4 estilos mostram pasta + branch, como vieram (fora das minúsculas)', () => {
    const here = { ...FACTS, folder: '~/…/nodejs/Portal', branch: 'feat/KHALA-12' }
    expect(line('classic', here)).toContain('khala · ~/…/nodejs/Portal (feat/KHALA-12) · khala ●')
    expect(line('mainframe', here)).toContain('ready ▏ ~/…/nodejs/Portal ⎇ feat/KHALA-12  ⌂ khala ●')
    expect(line('hacker', here)).toContain(':: ~/…/nodejs/Portal ⎇ feat/KHALA-12 :: ⌂ kh4l4 ●')
    expect(line('win95', here)).toContain('│ ~/…/nodejs/Portal ⎇ feat/KHALA-12 │ ⌂ khala ●')
    // Sem repositório: só a pasta.
    expect(line('classic', { ...here, branch: null })).toContain('khala · ~/…/nodejs/Portal · khala ●')
  })

  test('faltou espaço: a pasta sai antes de tudo (o ajudante do Khala 95 ainda antes dela)', () => {
    const here = { ...FACTS, folder: '~/…/nodejs/portal', branch: 'main' }
    for (const style of BAR_STYLES) {
      const full = line(style, here)
      const less = line(style, here, full.length - 1)
      expect(full).toContain('~/…/nodejs/portal')
      expect(less).not.toContain('~/…/nodejs/portal')
      expect(less).toMatch(/18k/)
    }
    const tip = { ...here, lit: true }
    const all = line('win95', tip)
    const one = line('win95', tip, all.length - 1)
    expect(one).toContain('~/…/nodejs/portal')
    expect(one).not.toContain('parece que')
  })

  /** A sessão numa pasta; o `git` responde `branch` (ou falha). Devolve os comandos rodados. */
  function folderOf(on: On, git: { exitCode: number; stdout: string }) {
    const ran: string[] = []
    on('session.cwd', () => ({ value: '/home/dev/apps/acme/nodejs/portal' }) as never)
    on('process.run', (_$, e) => {
      ran.push(e.argv.join(' '))
      return { value: { ...git, stderr: '' } } as never
    })
    return ran
  }

  test('a barra lê a pasta da sessão e a branch pelo git dela', async ($, on) => {
    engine(on, 30, [], { KHALA_API_KEY: 'p4f_live_test', HOME: '/home/dev' })
    answers(on)
    const ran = folderOf(on, { exitCode: 0, stdout: 'main\n' })
    const clock = mock.clock(on)
    await start($)
    await step($)
    await clock.advance(16_000)
    expect(ran).toContain('git -C /home/dev/apps/acme/nodejs/portal branch --show-current')
    const bar = await $.ui.mount(BAND)
    expect(await shown(bar)).toContain('khala · ~/…/nodejs/portal (main)')
    await bar.unmount()
  })

  test('fora de um repositório git, a barra mostra só a pasta', async ($, on) => {
    engine(on, 30, [], { KHALA_API_KEY: 'p4f_live_test', HOME: '/home/dev' })
    answers(on)
    folderOf(on, { exitCode: 128, stdout: '' })
    const clock = mock.clock(on)
    await start($)
    await step($)
    await clock.advance(16_000)
    const bar = await $.ui.mount(BAND)
    const text = await shown(bar)
    expect(text).toContain('khala · ~/…/nodejs/portal · ')
    expect(text).not.toContain('(')
    await bar.unmount()
  })
})

describe('no terminal: a barra acima do prompt e a linha embaixo, as duas (em teste)', () => {
  const TERMINAL = { ...(BAND as object), surface: 'terminal' } as never
  const last = () => statusLines[statusLines.length - 1]

  /** A sessão numa pasta com branch, e o estado que os hooks deixaram (projeto, memória, economia). */
  function facts(on: On) {
    on('session.id', () => ({ value: 'sess-1' }) as never)
    on('session.model', () => ({ value: 'Opus 5.5' }) as never)
    on('session.cwd', () => ({ value: '/home/dev/apps/acme/nodejs/portal' }) as never)
    on('process.run', () => ({ value: { exitCode: 0, stdout: 'main\n', stderr: '' } }) as never)
    on('fs.read', (_$, e) => {
      if (String((e as { path?: string }).path) === '/home/dev/.khala/bar/sess-1.json') {
        return { value: JSON.stringify({ projectId: 'khala', memory: { kind: 'fact', at: 1 }, saved: { tokens: 18_400, reads: 2 } }) } as never
      }
      throw new Error('ENOENT')
    })
    on('http.fetch', () => ({ value: { ok: true, status: 200, headers: {}, text: '{}' } }) as never)
  }

  test('chat leve e cache quente: a barra colorida acima, e a mesma linha embaixo sem a pasta (a statusline já mostra)', async ($, on) => {
    engine(on, 30, [], { KHALA_API_KEY: 'p4f_live_test', HOME: '/home/dev' })
    answers(on)
    facts(on)
    const clock = mock.clock(on)
    await start($)
    await step($)
    await clock.advance(16_000)
    const bar = await $.ui.mount(TERMINAL)
    expect(await shown(bar)).toMatch(/^khala · /)
    expect(await drawn(bar)).toContain('"label":"compactar"')
    expect(last()).toContain('khala · khala ● · cache 59m · próx. msg ~$0.06 · memória 1 fato ✓ · poupou ~18k tok')
    expect(last()).not.toContain('~/')
    // O mesmo texto não é reenviado a cada redesenho.
    expect(statusLines.filter((line, i) => i > 0 && line === statusLines[i - 1])).toEqual([])
    await bar.unmount()
  })

  test('chat pesado: acima do prompt a barra inteira, com o handoff aceso', async ($, on) => {
    engine(on, 65, [], { KHALA_API_KEY: 'p4f_live_test', HOME: '/home/dev' })
    answers(on)
    facts(on)
    const clock = mock.clock(on)
    await start($)
    await step($)
    await clock.advance(16_000)
    const bar = await $.ui.mount(TERMINAL)
    const tree = await drawn(bar)
    expect(await shown(bar)).toContain('cache 59m')
    expect(tree).toContain('"label":"compactar"')
    expect(tree).toContain('"label":"handoff","variant":"primary"')
    await bar.unmount()
  })

  test('cache frio: a barra de cima e a linha de baixo acompanham o estilo escolhido', async ($, on) => {
    engine(on, 30, [], { KHALA_API_KEY: 'p4f_live_test', HOME: '/home/dev' }, { barStyle: 'mainframe' })
    answers(on)
    facts(on)
    const clock = mock.clock(on)
    await start($)
    await step($)
    await clock.advance(61 * 60_000)
    const bar = await $.ui.mount(TERMINAL)
    expect(await shown(bar)).toMatch(/^ready ▏ .*◷ frio/)
    expect(await drawn(bar)).toContain('"label":"pf4⇄"')
    expect(last()).toMatch(/^ready ▏ ⌂ khala ●  ◷ frio/)
    await bar.unmount()
  })

  test('troca de estilo no portal com a sessão aberta: a linha de baixo muda sozinha, sem redesenho', async ($, on) => {
    engine(on, 30, [], { KHALA_API_KEY: 'p4f_live_test', KHALA_URL: 'http://khala.test:5001' }, { barStyle: 'classic' })
    answers(on)
    on('session.cwd', () => ({ value: '/home/dev/apps/acme/khala' }) as never)
    on('process.run', () => ({ value: { exitCode: 0, stdout: 'main\n', stderr: '' } }) as never)
    let style = 'classic'
    on('http.fetch', (_$, e) => {
      const text = e.url.endsWith('/me') ? JSON.stringify({ barStyle: style }) : '{}'
      return { value: { ok: true, status: 200, headers: {}, text } } as never
    })
    const clock = mock.clock(on)
    await start($)
    await step($)
    const bar = await $.ui.mount(TERMINAL)
    await clock.advance(16_000)
    expect(last()).toMatch(/^khala · /)
    // A pessoa escolhe o win95 no portal; a barra não é redesenhada por ninguém.
    style = 'win95'
    await clock.advance(61_000)
    expect(last()).toMatch(/^▣ khala\.exe │ /)
    await bar.unmount()
  })

  test('sem credencial: a linha de baixo some e o conectar fica acima do prompt', async ($, on) => {
    engine(on, 30, [], {})
    const clock = mock.clock(on)
    await start($)
    await clock.advance(16_000)
    const bar = await $.ui.mount(TERMINAL)
    expect(await shown(bar)).toContain('khala · não conectado')
    expect(statusLines.every(line => line === undefined)).toBe(true)
    await bar.unmount()
  })

  test('fora do terminal (app desktop) a barra inteira continua acima do prompt, com a pasta', async ($, on) => {
    engine(on, 30, [], { KHALA_API_KEY: 'p4f_live_test', HOME: '/home/dev' })
    answers(on)
    facts(on)
    const clock = mock.clock(on)
    await start($)
    await step($)
    await clock.advance(16_000)
    const wide = { ...(BAND as object), props: { ...(BAND as { props: object }).props, bodyColumns: 200 } } as never
    const bar = await $.ui.mount(wide)
    expect(await shown(bar)).toContain('khala · ~/…/nodejs/portal (main) · khala ● · cache 59m')
    await bar.unmount()
  })
})

describe('peças da barra, compartilhamento, ranking e a linha de baixo (Preferências do portal)', () => {
  const FACTS: BarFacts = { projectId: 'khala', up: true, cacheMinutes: 59, costUsd: 0.06, memory: 'fact', savedTokens: 18_400, lit: false }
  // O padrão da API para quem nunca escolheu: tudo menos a economia da sessão.
  const DEFAULT_PARTS = BAR_PARTS.filter(part => part !== 'saved')
  const TEAM: BarFacts = { ...FACTS, parts: DEFAULT_PARTS, sharing: true, rank: 2 }
  const line = (style: Parameters<typeof styledBar>[0], facts: BarFacts, columns = 300) =>
    styledBar(style, facts, columns).segments.map(seg => seg.text).join('')

  test('parseBarLayout: peças na ordem da barra, peça desconhecida ignorada, linha de baixo e compartilhamento', () => {
    const body = { barStyle: 'classic', barParts: ['rank', 'cache', 'hologram', 'sharing'], barBottom: 'never', sharedConsciousness: false }
    expect(parseBarLayout(JSON.stringify(body))).toEqual({ parts: ['sharing', 'cache', 'rank'], bottom: 'never', sharing: false })
    // Lista vazia vale: a barra fica só com a marca e os botões.
    expect(parseBarLayout(JSON.stringify({ barParts: [], barBottom: 'alerts', sharedConsciousness: true }))).toEqual({
      parts: [],
      bottom: 'alerts',
      sharing: true,
    })
    // API anterior ao barParts/barBottom: a barra de sempre, com a linha de baixo o tempo todo.
    expect(parseBarLayout(JSON.stringify({ barStyle: 'hacker' }))).toEqual({ parts: null, bottom: 'always', sharing: null })
    expect(parseBarLayout(JSON.stringify({ barParts: 'cache', barBottom: 'sometimes', sharedConsciousness: 'yes' }))).toEqual({
      parts: null,
      bottom: 'always',
      sharing: null,
    })
    for (const junk of ['<html>', 'null', '42', undefined]) expect(parseBarLayout(junk)).toBeNull()
  })

  test('parseRank: só a posição inteira e positiva do próprio dev', () => {
    expect(parseRank(JSON.stringify({ data: [], me: { rank: 2, savedTokens: 900 } }))).toBe(2)
    // Isolado ou sem economia na semana: `me` vem nulo.
    expect(parseRank(JSON.stringify({ data: [], me: null }))).toBeNull()
    for (const rank of [0, -1, 1.5, '2', null]) expect(parseRank(JSON.stringify({ me: { rank } }))).toBeNull()
    expect(parseRank('<html>')).toBeNull()
    expect(parseRank(undefined)).toBeNull()
  })

  test('bottomShown: nunca, sempre, e só em alerta (cache frio, chat pesado, Khala fora)', () => {
    const calm = { cold: false, lit: false, up: true }
    expect(bottomShown('never', { cold: true, lit: true, up: false })).toBe(false)
    expect(bottomShown('always', calm)).toBe(true)
    expect(bottomShown('alerts', calm)).toBe(false)
    expect(bottomShown('alerts', { ...calm, up: null })).toBe(false)
    expect(bottomShown('alerts', { ...calm, cold: true })).toBe(true)
    expect(bottomShown('alerts', { ...calm, lit: true })).toBe(true)
    expect(bottomShown('alerts', { ...calm, up: false })).toBe(true)
  })

  // Os mesmos textos da prévia em Preferências (web/src/features/preferences/constants.ts, SPECS).
  test('os 4 estilos desenham compartilhando e ranking como a prévia do portal', () => {
    expect(line('classic', TEAM)).toBe('khala · khala ● · ∞ time · cache 59m · próx. msg ~$0.06 · memória 1 fato ✓ · 🏆 #2')
    expect(line('mainframe', TEAM)).toBe('ready ▏ ⌂ khala ●  ∞ time  ◷ 59m  ¢ .06  ⛁ 1✓  ♛ #2')
    expect(line('hacker', TEAM)).toBe('[k}{4l4] :: ⌂ kh4l4 ● :: ∞ h1v3 :: ◷ 59m :: $.06 :: ⛁ h1t :: #2 3l1t3')
    expect(line('win95', TEAM)).toBe('▣ khala.exe │ ⌂ khala ● │ ∞ time │ ◷ 59 min │ ¢ 0,06 │ ⛁ 1 ✓ │ 🏆 #2')
    const hacker = styledBar('hacker', TEAM, 300).segments
    expect(hacker.find(seg => seg.text === '∞ h1v3')?.color).toBe('#33ffff')
    expect(hacker.find(seg => seg.text === '#2 3l1t3')?.color).toBe('#ff4fd8')
  })

  test('isolado: cada estilo marca com ⊘, como a prévia', () => {
    const alone = { ...TEAM, sharing: false }
    expect(line('classic', alone)).toContain(' · ⊘ isolado · ')
    expect(line('mainframe', alone)).toContain('  ⊘ só  ')
    expect(line('hacker', alone)).toContain(' :: ⊘ l0n3r :: ')
    expect(line('win95', alone)).toContain(' │ ⊘ isolado │ ')
  })

  test('peça desligada some; sem nenhuma peça fica só a marca', () => {
    for (const style of BAR_STYLES) {
      expect(line(style, { ...TEAM, parts: ['cache'] })).toMatch(/59/)
      expect(line(style, { ...TEAM, parts: ['cache'] })).not.toMatch(/khala ●|kh4l4 ●|∞|#2|\.06|0,06/)
    }
    expect(line('classic', { ...TEAM, parts: [] })).toBe('khala')
    expect(line('mainframe', { ...TEAM, parts: [] })).toBe('ready ▏ ')
    // A economia volta quando a pessoa liga a peça.
    expect(line('classic', { ...TEAM, parts: [...DEFAULT_PARTS, 'saved'] })).toContain('poupou ~18k tok · 🏆 #2')
  })

  test('peça escolhida sem dado não aparece: compartilhamento desconhecido, fora do ranking', () => {
    for (const style of BAR_STYLES) {
      const unknown = line(style, { ...TEAM, sharing: null, rank: null })
      expect(unknown).not.toMatch(/∞|⊘|#\d/)
      expect(unknown).toMatch(/59/)
    }
  })

  test('sem escolha da API (null), a barra de sempre: sem as peças novas, com a economia', () => {
    for (const style of BAR_STYLES) {
      expect(line(style, { ...FACTS, parts: null, sharing: true, rank: 2 })).toBe(line(style, FACTS))
    }
    expect(LEGACY_PARTS).not.toContain('sharing')
    expect(LEGACY_PARTS).not.toContain('rank')
  })

  test('faltou espaço: sai o compartilhamento, depois a economia, depois o ranking; custo e projeto ficam mais', () => {
    const all = { ...TEAM, parts: [...BAR_PARTS] }
    const full = line('classic', all, 300)
    // Cabe tudo menos o compartilhamento: ele é o primeiro a sair.
    const lessShare = line('classic', all, full.length - 1)
    expect(lessShare).not.toContain('∞ time')
    expect(lessShare).toContain('🏆 #2')
    expect(lessShare).toContain('poupou')
    // Mais apertado: sai a economia, depois o ranking.
    const tight = line('classic', all, lessShare.length - 1)
    expect(tight).not.toContain('poupou')
    expect(tight).toContain('🏆 #2')
    expect(line('classic', all, tight.length - 1)).not.toContain('🏆')
    expect(line('classic', all, tight.length - 1)).toContain('~$0.06')
  })

  /** O backend do portal: /health/ready de pé, /me com as escolhas, /ranking com a posição. */
  function portal(on: On, me: Record<string, unknown>, rankOf: number | null | (() => number | null | 'fail' | 'throw') = 2) {
    const calls: { url: string; key?: string }[] = []
    on('session.id', () => ({ value: 'sess-1' }) as never)
    on('session.model', () => ({ value: 'Opus 5.5' }) as never)
    on('session.root', () => ({ value: '/work/proj' }) as never)
    on('session.cwd', () => ({ value: '/home/dev/apps/acme/khala' }) as never)
    on('process.run', () => ({ value: { exitCode: 0, stdout: 'main\n', stderr: '' } }) as never)
    on('fs.read', (_$, e) => {
      if (String((e as { path?: string }).path) === '/home/dev/.khala/bar/sess-1.json') {
        return { value: JSON.stringify({ projectId: 'khala', memory: { kind: 'fact', at: 1 }, saved: { tokens: 18_400, reads: 2 } }) } as never
      }
      throw new Error('ENOENT')
    })
    on('http.fetch', (_$, e) => {
      calls.push({ url: e.url, key: ((e.init?.headers ?? {}) as Record<string, string>)['x-api-key'] })
      const rank = typeof rankOf === 'function' ? rankOf() : rankOf
      if (e.url.includes('/ranking') && rank === 'throw') throw new Error('ECONNRESET')
      if (e.url.includes('/ranking') && rank === 'fail') return { value: { ok: false, status: 500, headers: {}, text: '' } } as never
      const text = e.url.endsWith('/me')
        ? JSON.stringify({ barStyle: 'classic', ...me })
        : e.url.includes('/ranking')
          ? JSON.stringify({ data: [], me: rank === null ? null : { rank, savedTokens: 900 } })
          : '{}'
      return { value: { ok: true, status: 200, headers: {}, text } } as never
    })
    return calls
  }

  const TERMINAL = { ...(BAND as object), surface: 'terminal' } as never
  const WIDE = { ...(BAND as object), surface: 'terminal', props: { ...(BAND as { props: object }).props, bodyColumns: 200 } } as never
  const last = () => statusLines[statusLines.length - 1]
  const ENV ={ KHALA_API_KEY: 'p4f_live_test', KHALA_URL: 'http://khala.test:5001', HOME: '/home/dev' }

  test('com o Khala de pé: lê as peças no /me, a posição no /ranking com a chave, e a barra mostra as duas', async ($, on) => {
    engine(on, 30, [], ENV)
    answers(on)
    const calls = portal(on, { barParts: DEFAULT_PARTS, barBottom: 'always', sharedConsciousness: true })
    const clock = mock.clock(on)
    await start($)
    await step($)
    await clock.advance(16_000)
    const ranking = calls.find(call => call.url.includes('/ranking'))
    expect(ranking?.url).toBe('http://khala.test:5001/ranking?limit=1')
    expect(ranking?.key).toBe('p4f_live_test')
    // Larga o bastante para caber tudo: estreita, as peças novas saem primeiro (teste acima).
    const bar = await $.ui.mount(WIDE)
    expect(await shown(bar)).toContain('khala ● · ∞ time · cache 59m')
    expect(await shown(bar)).toContain('memória 1 fato ✓ · 🏆 #2')
    expect(await shown(bar)).not.toContain('poupou')
    expect(last()).toContain('∞ time')
    await bar.unmount()
  })

  test('sem a peça do ranking, a barra não pergunta o /ranking; isolado aparece como ⊘', async ($, on) => {
    engine(on, 30, [], ENV)
    answers(on)
    const calls = portal(on, { barParts: ['project', 'sharing', 'cache'], barBottom: 'always', sharedConsciousness: false })
    const clock = mock.clock(on)
    await start($)
    await step($)
    await clock.advance(16_000)
    expect(calls.some(call => call.url.includes('/ranking'))).toBe(false)
    const bar = await $.ui.mount(TERMINAL)
    expect(await shown(bar)).toBe('khala · khala ● · ⊘ isolado · cache 59m')
    await bar.unmount()
  })

  test('fora do ranking (me nulo), a peça some sem quebrar a barra', async ($, on) => {
    engine(on, 30, [], ENV)
    answers(on)
    portal(on, { barParts: ['cache', 'rank'], barBottom: 'always', sharedConsciousness: true }, null)
    const clock = mock.clock(on)
    await start($)
    await step($)
    await clock.advance(16_000)
    const bar = await $.ui.mount(TERMINAL)
    expect(await shown(bar)).toBe('khala · cache 59m')
    await bar.unmount()
  })

  test('/ranking com erro: sem posição lida a peça não aparece; depois de lida, a falha mantém a última', async ($, on) => {
    engine(on, 30, [], ENV)
    answers(on)
    let rank: number | null | 'fail' | 'throw' = 'fail'
    portal(on, { barParts: ['cache', 'rank'], barBottom: 'always', sharedConsciousness: true }, () => rank)
    const clock = mock.clock(on)
    await start($)
    await step($)
    await clock.advance(16_000)
    const bar = await $.ui.mount(WIDE)
    expect(await shown(bar)).toBe('khala · cache 59m')
    rank = 3
    await clock.advance(61_000)
    expect(await shown(bar)).toContain('🏆 #3')
    for (const failure of ['fail', 'throw'] as const) {
      rank = failure
      await clock.advance(61_000)
      expect(await shown(bar)).toContain('🏆 #3')
    }
    await bar.unmount()
  })

  test('isolado: a posição sai na hora, sem perguntar o /ranking (nunca ⊘ e 🏆 juntos)', async ($, on) => {
    engine(on, 30, [], ENV)
    answers(on)
    const me: Record<string, unknown> = { barParts: ['sharing', 'cache', 'rank'], barBottom: 'always', sharedConsciousness: true }
    const calls = portal(on, me, 2)
    const clock = mock.clock(on)
    await start($)
    await step($)
    await clock.advance(16_000)
    const bar = await $.ui.mount(WIDE)
    expect(await shown(bar)).toBe('khala · ∞ time · cache 59m · 🏆 #2')
    me.sharedConsciousness = false
    const before = calls.filter(call => call.url.includes('/ranking')).length
    await clock.advance(61_000)
    expect(await shown(bar)).toMatch(/^khala · ⊘ isolado · cache \d+m$/)
    expect(calls.filter(call => call.url.includes('/ranking')).length).toBe(before)
    await bar.unmount()
  })

  test('API anterior às peças (/me só com o estilo): a barra de sempre, e a linha de baixo o tempo todo', async ($, on) => {
    engine(on, 30, [], ENV)
    answers(on)
    const calls = portal(on, {})
    const clock = mock.clock(on)
    await start($)
    await step($)
    await clock.advance(16_000)
    expect(calls.some(call => call.url.includes('/ranking'))).toBe(false)
    const bar = await $.ui.mount(WIDE)
    expect(await shown(bar)).toContain('khala ● · cache 59m · próx. msg ~$0.06 · memória 1 fato ✓ · poupou ~18k tok')
    expect(await shown(bar)).not.toMatch(/∞|⊘|🏆/)
    expect(last()).toContain('cache 59m')
    await bar.unmount()
  })

  test('linha de baixo "nunca": a barra de cima fica, embaixo nada', async ($, on) => {
    engine(on, 30, [], ENV)
    answers(on)
    portal(on, { barParts: DEFAULT_PARTS, barBottom: 'never', sharedConsciousness: true })
    const clock = mock.clock(on)
    await start($)
    await step($)
    const bar = await $.ui.mount(TERMINAL)
    await clock.advance(61 * 60_000)
    expect(await shown(bar)).toContain('❄ cache frio')
    expect(last()).toBeUndefined()
    await bar.unmount()
  })

  test('linha de baixo "só em alerta": some com o cache quente e aparece quando ele esfria', async ($, on) => {
    engine(on, 30, [], ENV)
    answers(on)
    portal(on, { barParts: DEFAULT_PARTS, barBottom: 'alerts', sharedConsciousness: true })
    const clock = mock.clock(on)
    await start($)
    await step($)
    const bar = await $.ui.mount(TERMINAL)
    await clock.advance(16_000)
    expect(await shown(bar)).toContain('cache 59m')
    expect(last()).toBeUndefined()
    await clock.advance(61 * 60_000)
    expect(last()).toContain('❄ cache frio')
    await bar.unmount()
  })

  test('linha de baixo "só em alerta" acende com o chat pesado, mesmo de cache quente', async ($, on) => {
    engine(on, 65, [], ENV)
    answers(on)
    portal(on, { barParts: DEFAULT_PARTS, barBottom: 'alerts', sharedConsciousness: true })
    const clock = mock.clock(on)
    await start($)
    await step($)
    const bar = await $.ui.mount(TERMINAL)
    await clock.advance(16_000)
    expect(last()).toContain('cache 59m')
    await bar.unmount()
  })

  test('as escolhas da sessão anterior valem desde a 1ª barra, antes de o /me responder (com o estilo guardado também)', async ($, on) => {
    engine(on, 30, [], ENV, { barStyle: 'win95', barLayout: { parts: ['cache'], bottom: 'never', sharing: true } })
    answers(on)
    on('session.id', () => ({ value: 'sess-1' }) as never)
    on('fs.read', () => {
      throw new Error('ENOENT')
    })
    // O Khala fora: nada do /me chega nesta sessão.
    on('http.fetch', () => ({ value: { ok: false, status: 503, headers: {}, text: '' } }) as never)
    const clock = mock.clock(on)
    await start($)
    await step($)
    const bar = await $.ui.mount(TERMINAL)
    expect(await shown(bar)).toBe('▣ khala.exe │ ◷ 59 min')
    await clock.advance(16_000)
    expect(last()).toBeUndefined()
    await bar.unmount()
  })

  test('/me guarda as escolhas para a próxima sessão', async ($, on) => {
    engine(on, 30, [], ENV, null)
    answers(on)
    portal(on, { barParts: ['cache'], barBottom: 'alerts', sharedConsciousness: false })
    const writes: { key: string; value: unknown }[] = []
    on('store.get', () => ({ value: null }) as never)
    on('store.set', (_$, e) => {
      writes.push({ key: e.key, value: e.value })
      return { value: undefined } as never
    })
    const clock = mock.clock(on)
    await start($)
    await step($)
    await clock.advance(16_000)
    expect(writes).toContainEqual({ key: 'barLayout', value: { parts: ['cache'], bottom: 'alerts', sharing: false } })
  })
})
