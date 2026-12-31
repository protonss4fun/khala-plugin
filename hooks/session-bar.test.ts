import { describe, expect, mock, test } from 'claude-code/testing'
import type { On } from 'claude-code'
import type { Engine } from 'claude-code/testing'
import { answers, apiText, BAND, bandOf, drawn, engine, lastStatus, recordStatus, SHORT_CACHE, shown, start, STATE, statusLines, step, TERMINAL, WITH_FORK } from './bar-test-kit'

/*
 * The bar module through the engine: the line above and under the prompt, Compact and Handoff,
 * the folder, `/khala debug` and the locale. Connect and the portal (`/me`, `/ranking`) are in
 * `bar-connect.test.ts`; the pure pieces in `bar-format.test.ts` and `bar-styles.test.ts`.
 */

/** What the command hooks left, the /health/ready answer and the session model. */
function sessionFacts(
  on: On,
  { up = true, model = 'Opus 5.5', file = STATE, fetch }: { up?: boolean; model?: string; file?: string | null; fetch?: (url: string) => unknown } = {},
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
    if (fetch) return fetch(e.url) as never
    return { value: { ok: up, status: up ? 200 : 503, headers: {}, text: apiText(e.url) } } as never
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
  test('a fresh reply shows no cache clock (only an alert does), and no context % (the status line has it)', async ($, on) => {
    // Arrange
    engine(on, 38)
    answers(on)

    // Act
    const { tree } = await barAfterReply($, on)

    // Assert
    expect(tree).not.toContain('cache')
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
    expect(text).toContain('khala · khala ● · session $0.06 · saved ~18k tok/wk (est.)')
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
    // Without the ranking (Khala down) the week's savings are not known: they leave; no hook state, no cost.
    expect(tree).not.toContain('saved')
    expect(tree).not.toContain('session')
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

  test('a narrow bar drops the cost before the savings', async ($, on) => {
    // Arrange
    engine(on, 30, [], WITH_HOME)
    answers(on)
    sessionFacts(on)

    // Act
    const { tree } = await barAfterReply($, on, bandOf(52))

    // Assert
    expect(tree).toContain('saved ~18k tok/wk (est.)')
    expect(tree).not.toContain('$0.06')
  })

  test('restart shows only while it is lit: a heavy chat brings it, a light one hides it', async ($, on) => {
    // Arrange
    let percent = 30
    mock.store(on, {})
    mock.env(on, WITH_HOME)
    recordStatus(on)
    on('session.usage', () => ({ value: { context: { tokens: percent * 10_000, window: 1_000_000, percent } } }) as never)
    on('session.start', (_$, e) => ({ cwd: e.cwd }) as never)
    answers(on)
    sessionFacts(on)
    const clock = mock.clock(on)
    await start($)
    await step($)
    await clock.advance(16_000)

    // Act
    const light = await drawn(await $.ui.mount(BAND))
    percent = 65
    await clock.advance(16_000)
    const heavy = await drawn(await $.ui.mount(BAND))

    // Assert
    expect(light).toContain('"key":"khala-compact"')
    expect(light).not.toContain('"key":"khala-handoff"')
    expect(heavy).toContain('"key":"khala-handoff"')
    // Fork is off for whoever never chose it.
    expect(heavy).not.toContain('"key":"khala-fork"')
  })

  test('goes cold once the TTL the response gave runs out', async ($, on) => {
    // Arrange
    engine(on, 38)
    answers(on, SHORT_CACHE)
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
    // Arrange: a heavy chat, so restart is lit and drawn.
    engine(on, 70)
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

  /** The engine for a fork: the model's summary, the private save and the clipboards, all recorded. */
  async function forkBar(
    $: Engine,
    on: On,
    opts: { summary?: string; saved?: { exitCode: number; stdout: string; stderr?: string }; clipboard?: boolean; env?: Record<string, string> } = {},
  ) {
    engine(on, 30, [], { KHALA_API_KEY: 'p4f_live_test', ...opts.env }, WITH_FORK)
    answers(on)
    const ran: string[] = []
    const runs: { argv: string; stdin: string }[] = []
    const toasts: string[] = []
    on('command.run', (_$, e) => {
      ran.push(e.command)
      return { text: 'ok' }
    })
    on('ui.toast', (_$, e) => {
      toasts.push(String((e as { text?: string }).text ?? e))
      return { value: undefined } as never
    })
    const summary = opts.summary ?? '- Goal: the Khala bar'
    on('model.fork', () => ({ value: { isAnswered: Boolean(summary), text: summary } }) as never)
    on('process.run', (_$, e) => {
      const argv = e.argv.join(' ')
      runs.push({ argv, stdin: String(e.init?.stdin ?? '') })
      if (e.argv[0] === 'node') return { value: { stderr: '', ...(opts.saved ?? { exitCode: 0, stdout: '/home/dev/.khala/tmp/fork-ab.md\n' }) } } as never
      return { value: { exitCode: opts.clipboard === false ? 1 : 0, stdout: '', stderr: '' } } as never
    })
    const clock = mock.clock(on)
    await start($)
    await step($)
    const bar = await $.ui.mount(BAND)
    await bar.press({ key: 'khala-fork' })
    await clock.advance(2_000)
    await bar.unmount()
    return { ran, runs, toasts }
  }

  test('fork writes the summary by fork, saves it privately and copies the command; this chat stays', async ($, on) => {
    // Arrange / Act
    const { ran, runs, toasts } = await forkBar($, on)

    // Assert: nothing cleared or compacted here
    expect(ran).toEqual([])
    const save = runs.find(run => run.argv.endsWith('/hooks/fork-summary.js'))
    expect(save?.stdin).toContain('Forked from another chat, which goes on by itself:\n\n- Goal: the Khala bar')
    // The forked session waits: this chat goes on with the work.
    expect(save?.stdin).toContain('wait for the instruction')
    // The summary goes on stdin, never on the command line.
    expect(save?.argv).not.toContain('Goal')
    const copy = runs.find(run => run.argv === 'pbcopy')
    expect(copy?.stdin).toBe(`claude "$(cat '/home/dev/.khala/tmp/fork-ab.md')"`)
    expect(toasts.join(' ')).toContain('the command copied')
  })

  test('without a clipboard, the toast shows the command to run', async ($, on) => {
    // Arrange / Act
    const { runs, toasts } = await forkBar($, on, { clipboard: false })

    // Assert: every clipboard was tried, then the command went to the toast
    expect(runs.map(run => run.argv)).toEqual(expect.arrayContaining(['pbcopy', 'wl-copy', 'xclip -selection clipboard']))
    // `clip` is for Windows only, where the command is PowerShell's.
    expect(runs.map(run => run.argv)).not.toContain('clip')
    expect(toasts.join(' ')).toContain(`claude "$(cat '/home/dev/.khala/tmp/fork-ab.md')"`)
  })

  test('a path with a quote stays one shell word in the command', async ($, on) => {
    // Arrange / Act
    const { runs } = await forkBar($, on, { saved: { exitCode: 0, stdout: "/home/o'neil/.khala/tmp/fork-ab.md\n" } })

    // Assert
    expect(runs.find(run => run.argv === 'pbcopy')?.stdin).toBe(`claude "$(cat '/home/o'\\''neil/.khala/tmp/fork-ab.md')"`)
  })

  test("the command opens the new session in the session's project folder", async ($, on) => {
    // Arrange / Act
    on('session.root', () => ({ value: "/home/dev/apps/o'neil/portal" }) as never)
    const { runs } = await forkBar($, on)

    // Assert
    expect(runs.find(run => run.argv === 'pbcopy')?.stdin).toBe(
      `cd '/home/dev/apps/o'\\''neil/portal' && claude "$(cat '/home/dev/.khala/tmp/fork-ab.md')"`,
    )
  })

  test('without a project root, the command opens the new session in the current folder', async ($, on) => {
    // Arrange / Act
    on('session.root', () => ({ value: '' }) as never)
    on('session.cwd', () => ({ value: '/home/dev/apps/portal/sub' }) as never)
    const { runs } = await forkBar($, on)

    // Assert
    expect(runs.find(run => run.argv === 'pbcopy')?.stdin).toBe(`cd '/home/dev/apps/portal/sub' && claude "$(cat '/home/dev/.khala/tmp/fork-ab.md')"`)
  })

  test('the line and the buttons fit the terminal; too narrow, fork leaves before the line breaks', async ($, on) => {
    // Arrange: fork turned on, and a heavy chat so restart is drawn.
    engine(on, 70, [], { KHALA_API_KEY: 'p4f_live_test' }, WITH_FORK)
    answers(on)
    const me = JSON.stringify({ barButtons: ['summarize', 'restart', 'fork'] })
    sessionFacts(on, { fetch: url => ({ value: { ok: true, status: 200, headers: {}, text: url.endsWith('/me') ? me : apiText(url) } }) })
    const fits = (tree: string, text: string, columns: number) => {
      const labels = [...tree.matchAll(/"label":"([^"]+)"/g)].map(match => match[1] as string)
      return text.length + labels.reduce((n, label) => n + label.length + 8, 0) <= columns
    }

    const clock = mock.clock(on)
    await start($)
    await step($)
    await clock.advance(16_000)
    const at = async (columns: number) => {
      const bar = await $.ui.mount(bandOf(columns))
      const result = { text: await shown(bar), tree: await drawn(bar) }
      await bar.unmount()
      return result
    }

    // Act
    const wide = await at(100)
    const narrow = await at(45)

    // Assert
    expect(wide.tree).toContain('"key":"khala-fork"')
    expect(fits(wide.tree, wide.text, 100)).toBe(true)
    expect(narrow.tree).not.toContain('"key":"khala-fork"')
    expect(narrow.tree).toContain('"key":"khala-handoff"')
    expect(fits(narrow.tree, narrow.text, 45)).toBe(true)
  })

  test('on Windows no command is built: the toast names the file to read in a new session', async ($, on) => {
    // Arrange / Act
    const { runs, toasts } = await forkBar($, on, { env: { OS: 'Windows_NT' }, saved: { exitCode: 0, stdout: 'C:\\Users\\ana\\.khala\\tmp\\fork-ab.md\n' } })

    // Assert: the summary was saved, nothing was copied
    expect(runs.some(run => run.argv.endsWith('/hooks/fork-summary.js'))).toBe(true)
    expect(runs.filter(run => !run.argv.startsWith('node '))).toEqual([])
    expect(toasts.join(' ')).toContain('send: Read C:\\Users\\ana\\.khala\\tmp\\fork-ab.md.')
    // The file itself tells the new session to wait; the toast adds no order of its own.
    expect(toasts.join(' ')).not.toContain('continue')
  })

  test('a fork that writes nothing saves nothing, and says so', async ($, on) => {
    // Arrange / Act
    const { runs, toasts } = await forkBar($, on, { summary: '' })

    // Assert
    expect(runs.filter(run => run.argv.includes('fork-summary.js') || run.argv === 'pbcopy')).toEqual([])
    expect(toasts.join(' ')).toContain('nothing changed')
  })

  test('a summary that cannot be saved says why, and copies nothing', async ($, on) => {
    // Arrange / Act
    const { runs, toasts } = await forkBar($, on, { saved: { exitCode: 1, stdout: '', stderr: 'fork summary not saved: summary too big' } })

    // Assert
    expect(runs.find(run => run.argv === 'pbcopy')).toBeUndefined()
    expect(toasts.join(' ')).toContain('could not fork (fork summary not saved: summary too big)')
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

  test('answers through the module, with the credential from the environment', async ($, on) => {
    // Arrange
    const { clock, say } = await debugSays($, on, { KHALA_API_KEY: 'kh_secret_123' })
    await step($)
    await clock.advance(16_000)

    // Act
    const said = await say()

    // Assert
    expect(said).toContain('Khala v0.1.0')
    expect(said).toContain('credential: environment')
    expect(said).toContain('context: 38%')
    expect(said).not.toContain('kh_secret_123')
  })

  test('an unreadable manifest: the version shows "?" and the rest of the diagnostic holds', async ($, on) => {
    // Arrange
    const { say } = await debugSays($, on, { KHALA_API_KEY: 'kh_secret_123' }, path => (path.endsWith('/.claude-plugin/plugin.json') ? '<html>' : null))

    // Act
    const said = await say()

    // Assert
    expect(said).toMatch(/^Khala \? \| /)
    expect(said).toContain('credential: environment')
  })

  test('ignores a key left in the old plugin option: the plugin has no options since 0.7.3', { options: { api_key: 'kh_option_123' } } as never, async ($, on) => {
    // Arrange
    const { say } = await debugSays($, on, {})

    // Act
    const said = await say()

    // Assert
    expect(said).toContain('credential: none')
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

  test('answers in pt-BR with KHALA_LANG=pt-BR', async ($, on) => {
    // Arrange
    const { say } = await debugSays($, on, { KHALA_LANG: 'pt-BR', KHALA_API_KEY: 'kh_secret_123' })

    // Act
    const said = await say()

    // Assert
    expect(said).toContain('credencial: ambiente')
    expect(said).toContain('último recomeço: nenhum nesta sessão')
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
    on('http.fetch', (_$, e) => ({ value: { ok: true, status: 200, headers: {}, text: apiText(e.url) } }) as never)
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
    expect(tree).toContain('"label":"summarize"')
    expect(lastStatus()).toContain('khala · khala ● · session $0.06 · saved ~18k tok/wk (est.)')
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
    expect(text).toContain('session $0.06')
    expect(tree).toContain('"label":"summarize"')
    expect(tree).toContain('"label":"restart","variant":"primary"')
  })

  test('cold cache: the upper bar and the lower line follow the chosen style', async ($, on) => {
    // Arrange
    engine(on, 30, [], WITH_HOME, { barStyle: 'mainframe' })
    answers(on, SHORT_CACHE)
    facts(on)
    const clock = mock.clock(on)
    await start($)
    await step($)

    // Act
    await clock.advance(6 * 60_000)
    const bar = await $.ui.mount(TERMINAL)

    // Assert
    expect(await shown(bar)).toMatch(/^ready ▏ .*◷ cold/)
    expect(await drawn(bar)).toContain('"label":"pf4 restart"')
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
    expect(lastStatus()).toMatch(/^khala/)

    // Act: the person picks win95 on the portal; nobody redraws the bar.
    style = 'win95'
    await clock.advance(61_000)

    // Assert
    expect(lastStatus()).toMatch(/^▣ khala\.exe │/)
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
    expect(text).toContain('khala · ~/…/nodejs/portal (main) · khala ● · session $0.06')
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

    // Act: wide enough for the folder (narrow, it is the first part to leave).
    const { text } = await barAfterReply($, on, bandOf(160))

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
    const { text } = await barAfterReply($, on, bandOf(160))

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
    expect(text).toContain('khala · khala ● · sessão $0,06 · poupou ~18k tok/sem (est.)')
    expect(tree).toContain('"label":"resumir"')
    expect(lastStatus()).toContain('poupou ~18k tok')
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
