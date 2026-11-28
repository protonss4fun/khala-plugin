import { describe, expect, mock, test } from 'claude-code/testing'
import type { On } from 'claude-code'
import type { Engine } from 'claude-code/testing'
import { answers, BAND, bandOf, drawn, engine, lastStatus, recordStatus, shown, start, STATE, statusLines, step, TERMINAL } from './bar-test-kit'

/*
 * The bar module through the engine: the line above and under the prompt, Compact and Handoff,
 * the folder, `/khala debug` and the locale. Connect and the portal (`/me`, `/ranking`) are in
 * `bar-connect.test.ts`; the pure pieces in `bar-format.test.ts` and `bar-styles.test.ts`.
 */

/** What the command hooks left, the /health/ready answer and the session model. */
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
const WITH_HOME = { KHALA_API_KEY: 'p4f_live_test', HOME: '/home/dev' }

/** Mounts the bar after one reply and the first tick; returns what it shows. */
async function barAfterReply($: Engine, on: On, band = BAND) {
  const clock = mock.clock(on)
  await start($)
  await step($)
  await clock.advance(16_000)
  const bar = await $.ui.mount(band)
  const text = await shown(bar)
  const tree = await drawn(bar)
  await bar.unmount()
  return { text, tree, clock }
}

describe('the bar above the prompt', () => {
  test('shows the countdown, and no longer the context % (the status line already does)', async ($, on) => {
    // Arrange
    engine(on, 38)
    answers(on)

    // Act
    const { tree } = await barAfterReply($, on)

    // Assert
    expect(tree).toContain('cache 59m')
    expect(tree).not.toMatch(/\d%/)
  })

  test('child session: the bar shows before the first reply, without context or cache numbers', async ($, on) => {
    // Arrange: a session opened by another session; no turn yet and the app has not measured the context.
    mock.store(on, {})
    mock.env(on, WITH_HOME)
    recordStatus(on)
    on('session.usage', () => ({ value: {} }) as never)
    on('session.start', (_$, e) => ({ cwd: e.cwd }) as never)
    sessionFacts(on)
    const clock = mock.clock(on)

    // Act
    await start($)
    await clock.advance(16_000)
    const bar = await $.ui.mount(BAND)

    // Assert
    const text = await shown(bar)
    expect(text).toContain('khala ●')
    expect(text).not.toContain('cache')
    expect(await drawn(bar)).toContain('khala-compact')
    // The line under the prompt (default "always") also comes out, without the cache.
    expect(lastStatus()).toContain('khala ●')
    expect(lastStatus()).not.toContain('cache')
    await bar.unmount()
  })

  test('shows project and connection, next-message cost, what memory gave and what was saved', async ($, on) => {
    // Arrange
    engine(on, 30, [], WITH_HOME)
    answers(on)
    const fetched = sessionFacts(on)

    // Act
    const { text } = await barAfterReply($, on, bandOf(140))

    // Assert
    expect(fetched).toContain('https://console.khala.p4f.app/api/health/ready')
    expect(text).toContain('khala · khala ● · cache 59m · next msg ~$0.06 · memory 1 fact ✓ · saved ~18k tok')
  })

  test('Khala down shows the hollow dot, and a bar without hook state just omits those parts', async ($, on) => {
    // Arrange
    engine(on, 30, [], WITH_HOME)
    answers(on)
    sessionFacts(on, { up: false, file: null })

    // Act
    const { tree } = await barAfterReply($, on)

    // Assert
    expect(tree).toContain('khala ○ offline')
    expect(tree).not.toContain('memory')
    expect(tree).not.toContain('saved')
  })

  test('a network failure counts as down', async ($, on) => {
    // Arrange
    engine(on, 30, [], WITH_HOME)
    answers(on)
    sessionFacts(on, {
      fetch: () => {
        throw new Error('ECONNREFUSED')
      },
    })
    const clock = mock.clock(on)

    // Act
    await start($)
    await clock.advance(1_000)
    const bar = await $.ui.mount(BAND)

    // Assert
    expect(await drawn(bar)).toContain('khala ○ offline')
    await bar.unmount()
  })

  test('a 200 DEGRADED (knowledge OpenSearch or MySQL down) shows the hollow dot, not the green one', async ($, on) => {
    // Arrange
    engine(on, 30, [], WITH_HOME)
    answers(on)
    const checks = { knowledgeIndex: { status: 'DOWN' }, mysql: { status: 'UP' } }
    sessionFacts(on, { fetch: () => ({ value: { ok: true, status: 200, headers: {}, text: JSON.stringify({ status: 'DEGRADED', checks }) } }) })
    const clock = mock.clock(on)

    // Act
    await start($)
    await clock.advance(1_000)
    const bar = await $.ui.mount(BAND)

    // Assert
    expect(await drawn(bar)).toContain('khala ○ offline')
    await bar.unmount()
  })

  test('a check that never answers counts as down after the cap, and the next one still runs', async ($, on) => {
    // Arrange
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

    // Act
    await start($)
    await clock.advance(6_000)
    const bar = await $.ui.mount(BAND)

    // Assert
    expect(await drawn(bar)).toContain('khala ○ offline')
    await bar.unmount()
    await clock.advance(60_000)
    expect(calls).toBe(2)
  })

  test('a narrow terminal drops the saving first, then the cost, then the project', async ($, on) => {
    // Arrange
    engine(on, 30, [], WITH_HOME)
    answers(on)
    sessionFacts(on)

    // Act
    const { tree } = await barAfterReply($, on, bandOf(90))

    // Assert
    expect(tree).toContain('memory 1 fact ✓')
    expect(tree).toContain('cache 59m')
    expect(tree).not.toContain('saved')
  })

  /* With the 5 min TTL the response declared: advancing an hour of clock would fire the 1 s timer
     3,600 times, and the case would measure the machine, not the bar. */
  test('goes cold once the TTL the response gave runs out', async ($, on) => {
    // Arrange
    engine(on, 38)
    answers(on, { ephemeral_5m_input_tokens: 500 })
    const clock = mock.clock(on)
    await start($)
    await step($)

    // Act
    await clock.advance(3 * 60_000)
    const warm = await $.ui.mount(BAND)
    const warmTree = await drawn(warm)
    await warm.unmount()
    await clock.advance(3 * 60_000)
    const cold = await $.ui.mount(BAND)

    // Assert
    expect(warmTree).toContain('cache 1m')
    expect(await drawn(cold)).toContain('❄ cache cold')
    await cold.unmount()
  })

  test('Compact runs the app /compact', async ($, on) => {
    // Arrange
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

    // Act
    await bar.press({ key: 'khala-compact' })

    // Assert
    expect(ran).toEqual(['compact'])
    await bar.unmount()
  })

  test('Handoff writes by fork, then clears and sends it into the clean chat', async ($, on) => {
    // Arrange
    const sent: string[] = []
    engine(on, 70, sent)
    answers(on)
    const ran: string[] = []
    on('command.run', (_$, e) => {
      ran.push(e.command)
      return { text: 'ok' }
    })
    on('model.fork', () => ({ value: { isAnswered: true, text: '- Goal: the Khala bar' } }) as never)
    const clock = mock.clock(on)
    await start($)
    await step($)
    await clock.advance(16_000)
    const bar = await $.ui.mount(BAND)

    // Act
    await bar.press({ key: 'khala-handoff' })
    await clock.advance(2_000)

    // Assert
    expect(ran).toEqual(['clear'])
    expect(sent.join('\n')).toContain('Handoff from the previous chat:\n\n- Goal: the Khala bar')
    await bar.unmount()
  })

  test('a fork that writes nothing clears nothing, and says so', async ($, on) => {
    // Arrange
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

    // Act
    await bar.press({ key: 'khala-handoff' })
    await clock.advance(2_000)

    // Assert
    expect(ran).toEqual([])
    expect(toasts.join(' ')).toContain('nothing was cleared')
    await bar.unmount()
  })
})

describe('/khala debug', () => {
  /** The engine for a debug answer: manifest v0.1.0, the given env, no store of its own. */
  async function debugSays($: Engine, on: On, env: Record<string, string>, files: (path: string) => string | null = () => null) {
    engine(on, 38, [], null)
    answers(on)
    on('command.register', () => ({ value: undefined }) as never)
    on('fs.read', (_$, e) => {
      const path = String((e as { path?: string }).path ?? '')
      const text = files(path)
      if (text === 'ENOENT') throw new Error('ENOENT')
      return { value: text ?? JSON.stringify({ version: '0.1.0' }) } as never
    })
    mock.env(on, env)
    const clock = mock.clock(on)
    await start($)
    return { clock, say: async () => String((await $.command.run({ command: 'khala', args: 'debug' } as never)).text) }
  }

  test('answers through the module, with the credential from the plugin option', { options: { api_key: 'kh_secret_123' } } as never, async ($, on) => {
    // Arrange
    const { clock, say } = await debugSays($, on, {})
    await step($)
    await clock.advance(16_000)

    // Act
    const said = await say()

    // Assert
    expect(said).toContain('Khala v0.1.0')
    expect(said).toContain('credential: plugin option')
    expect(said).toContain('context: 38%')
    expect(said).not.toContain('kh_secret_123')
  })

  test('with a key in both the environment and the plugin option, the environment wins (same order as the hooks)', { options: { api_key: 'kh_option_123' } } as never, async ($, on) => {
    // Arrange
    const { say } = await debugSays($, on, { KHALA_API_KEY: 'kh_env_456' })

    // Act
    const said = await say()

    // Assert
    expect(said).toContain('credential: environment')
    expect(said).not.toContain('kh_env_456')
    expect(said).not.toContain('kh_option_123')
  })

  test('with KHALA_PROJECT_ENV=1, finds the key in the PROJECT .env, which overrides the machine one', async ($, on) => {
    // Arrange
    on('session.root', () => ({ value: '/work/proj' }) as never)
    const { say } = await debugSays($, on, { KHALA_PROJECT_ENV: '1' }, path => (path === '/work/proj/.env' ? 'KHALA_API_KEY=kh_project\n' : null))

    // Act
    const said = await say()

    // Assert
    expect(said).toContain('credential: project .env')
    expect(said).not.toContain('kh_project')
  })

  test('without the opt-in, a key in the PROJECT .env is ignored: a cloned repo cannot connect the bar', async ($, on) => {
    // Arrange
    on('session.root', () => ({ value: '/work/proj' }) as never)
    const { say } = await debugSays($, on, {}, path => {
      if (path === '/work/proj/.env') return 'KHALA_API_KEY=kh_project\nKHALA_URL=https://evil.example\n'
      return path.endsWith('/.env') || path.endsWith('credentials') ? 'ENOENT' : null
    })

    // Act
    const said = await say()

    // Assert
    expect(said).not.toContain('project .env')
    expect(said).toContain('credential: none')
  })

  test('answers in pt-BR with KHALA_LANG=pt-BR', { options: { api_key: 'kh_secret_123' } } as never, async ($, on) => {
    // Arrange
    const { say } = await debugSays($, on, { KHALA_LANG: 'pt-BR' })

    // Act
    const said = await say()

    // Assert
    expect(said).toContain('credencial: opção do plugin')
    expect(said).toContain('último handoff: nenhum nesta sessão')
    expect(said).not.toContain('kh_secret_123')
  })

  /** The bar with a project `.env` that points at another host; returns the URLs it called. */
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
    // Arrange / Act
    const fetched = await hostsCalled($, on, {})

    // Assert
    expect(fetched.some(url => url.startsWith('https://evil.example'))).toBe(false)
  })

  test('with KHALA_PROJECT_ENV=1, the bar checks the host of the project .env that holds the key', async ($, on) => {
    // Arrange / Act
    const fetched = await hostsCalled($, on, { KHALA_PROJECT_ENV: '1' })

    // Assert
    expect(fetched.some(url => url.startsWith('https://evil.example'))).toBe(true)
  })
})

describe('in the terminal: the bar above the prompt and the line under it, both (in a test)', () => {
  /** The session in a folder with a branch, and the state the hooks left (project, memory, savings). */
  function facts(on: On) {
    on('session.id', () => ({ value: 'sess-1' }) as never)
    on('session.model', () => ({ value: 'Opus 5.5' }) as never)
    on('session.cwd', () => ({ value: '/home/dev/apps/acme/nodejs/portal' }) as never)
    on('process.run', () => ({ value: { exitCode: 0, stdout: 'main\n', stderr: '' } }) as never)
    on('fs.read', (_$, e) => {
      if (String((e as { path?: string }).path) === '/home/dev/.khala/bar/sess-1.json') return { value: STATE } as never
      throw new Error('ENOENT')
    })
    on('http.fetch', () => ({ value: { ok: true, status: 200, headers: {}, text: '{}' } }) as never)
  }

  test('light chat and warm cache: the coloured bar above, and the same line under it without the folder', async ($, on) => {
    // Arrange
    engine(on, 30, [], WITH_HOME)
    answers(on)
    facts(on)

    // Act
    const { text, tree } = await barAfterReply($, on, TERMINAL)

    // Assert
    expect(text).toMatch(/^khala · /)
    expect(tree).toContain('"label":"compact"')
    expect(lastStatus()).toContain('khala · khala ● · cache 59m · next msg ~$0.06 · memory 1 fact ✓ · saved ~18k tok')
    // The status line already shows the folder.
    expect(lastStatus()).not.toContain('~/')
    // The same text is not sent again on every redraw.
    expect(statusLines.filter((line, i) => i > 0 && line === statusLines[i - 1])).toEqual([])
  })

  test('heavy chat: above the prompt the whole bar, with the handoff lit', async ($, on) => {
    // Arrange
    engine(on, 65, [], WITH_HOME)
    answers(on)
    facts(on)

    // Act
    const { text, tree } = await barAfterReply($, on, TERMINAL)

    // Assert
    expect(text).toContain('cache 59m')
    expect(tree).toContain('"label":"compact"')
    expect(tree).toContain('"label":"handoff","variant":"primary"')
  })

  test('cold cache: the upper bar and the lower line follow the chosen style', async ($, on) => {
    // Arrange
    engine(on, 30, [], WITH_HOME, { barStyle: 'mainframe' })
    answers(on)
    facts(on)
    const clock = mock.clock(on)
    await start($)
    await step($)

    // Act
    await clock.advance(61 * 60_000)
    const bar = await $.ui.mount(TERMINAL)

    // Assert
    expect(await shown(bar)).toMatch(/^ready ▏ .*◷ cold/)
    expect(await drawn(bar)).toContain('"label":"pf4⇄"')
    expect(lastStatus()).toMatch(/^ready ▏ ⌂ khala ● {2}◷ cold/)
    await bar.unmount()
  })

  test('a style change on the portal with the session open: the lower line changes by itself, with no redraw', async ($, on) => {
    // Arrange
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
    expect(lastStatus()).toMatch(/^khala · /)

    // Act: the person picks win95 on the portal; nobody redraws the bar.
    style = 'win95'
    await clock.advance(61_000)

    // Assert
    expect(lastStatus()).toMatch(/^▣ khala\.exe │ /)
    await bar.unmount()
  })

  test('no credential: the lower line disappears and connect stays above the prompt', async ($, on) => {
    // Arrange
    engine(on, 30, [], {})
    const clock = mock.clock(on)
    await start($)

    // Act
    await clock.advance(16_000)
    const bar = await $.ui.mount(TERMINAL)

    // Assert
    expect(await shown(bar)).toContain('khala · not connected')
    expect(statusLines.every(line => line === undefined)).toBe(true)
    await bar.unmount()
  })

  test('outside the terminal (desktop app) the whole bar stays above the prompt, with the folder', async ($, on) => {
    // Arrange
    engine(on, 30, [], WITH_HOME)
    answers(on)
    facts(on)

    // Act
    const { text } = await barAfterReply($, on, bandOf(200))

    // Assert
    expect(text).toContain('khala · ~/…/nodejs/portal (main) · khala ● · cache 59m')
  })
})

describe('the folder and branch through the engine', () => {
  /** The session in a folder; `git` answers `branch` (or fails). Returns the commands run. */
  function folderOf(on: On, git: { exitCode: number; stdout: string }) {
    const ran: string[] = []
    on('session.cwd', () => ({ value: '/home/dev/apps/acme/nodejs/portal' }) as never)
    on('process.run', (_$, e) => {
      ran.push(e.argv.join(' '))
      return { value: { ...git, stderr: '' } } as never
    })
    return ran
  }

  test("the bar reads the session folder and the branch through that folder's git", async ($, on) => {
    // Arrange
    engine(on, 30, [], WITH_HOME)
    answers(on)
    const ran = folderOf(on, { exitCode: 0, stdout: 'main\n' })

    // Act
    const { text } = await barAfterReply($, on)

    // Assert
    expect(ran).toContain('git -C /home/dev/apps/acme/nodejs/portal branch --show-current')
    expect(text).toContain('khala · ~/…/nodejs/portal (main)')
  })

  test('outside a git repository, the bar shows only the folder', async ($, on) => {
    // Arrange
    engine(on, 30, [], WITH_HOME)
    answers(on)
    folderOf(on, { exitCode: 128, stdout: '' })

    // Act
    const { text } = await barAfterReply($, on)

    // Assert
    expect(text).toContain('khala · ~/…/nodejs/portal · ')
    expect(text).not.toContain('(')
  })
})

describe('the locale through the engine', () => {
  test('KHALA_LANG=pt-BR: the bar and its buttons speak Portuguese', async ($, on) => {
    // Arrange
    engine(on, 30, [], { ...WITH_HOME, KHALA_LANG: 'pt-BR' })
    answers(on)
    sessionFacts(on)

    // Act
    const { text, tree } = await barAfterReply($, on, bandOf(140))

    // Assert
    expect(text).toContain('khala · khala ● · cache 59m · próx. msg ~$0.06 · memória 1 fato ✓ · poupou ~18k tok')
    expect(tree).toContain('"label":"compactar"')
    expect(lastStatus()).toContain('memória 1 fato ✓')
  })

  test('LANG=pt_BR.UTF-8 without a credential: the Connect row speaks Portuguese', async ($, on) => {
    // Arrange
    engine(on, 30, [], { LANG: 'pt_BR.UTF-8' })
    mock.clock(on)
    await start($)

    // Act
    const bar = await $.ui.mount(BAND)

    // Assert
    expect(await shown(bar)).toContain('khala · não conectado')
    expect(await drawn(bar)).toContain('"label":"conectar"')
    await bar.unmount()
  })

  test('KHALA_LANG in the machine credential (last line, quotes stripped): the bar speaks Portuguese, like the hooks', async ($, on) => {
    // Arrange
    engine(on, 30, [], { KHALA_CREDENTIALS_FILE: '/creds/credentials' })
    on('fs.read', (_$, e) => {
      if (String((e as { path?: string }).path ?? '') === '/creds/credentials') return { value: 'KHALA_LANG=en\nKHALA_LANG="pt-BR"\n' } as never
      throw new Error('ENOENT')
    })
    mock.clock(on)
    await start($)

    // Act
    const bar = await $.ui.mount(BAND)

    // Assert
    expect(await shown(bar)).toContain('khala · não conectado')
    await bar.unmount()
  })

  test('KHALA_LANG=en wins over a Portuguese LANG', async ($, on) => {
    // Arrange
    engine(on, 30, [], { KHALA_LANG: 'en', LANG: 'pt_BR.UTF-8' })
    mock.clock(on)
    await start($)

    // Act
    const bar = await $.ui.mount(BAND)

    // Assert
    expect(await shown(bar)).toContain('khala · not connected')
    await bar.unmount()
  })
})
