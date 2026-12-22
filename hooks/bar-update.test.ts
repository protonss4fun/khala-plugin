import { describe, expect, mock, test } from 'claude-code/testing'
import type { On } from 'claude-code'
import type { Engine } from 'claude-code/testing'
import { BAR_STYLES } from './bar-format'
import { LOCALES } from './bar-i18n'
import { barText } from './bar-messages'
import { styledWithButtons } from './bar-styles'
import { answers, BAND, drawn, engine, shown, start, step } from './bar-test-kit'
import { installedVersion, isNewer, isReloaded, newVersionOf, UPDATE_COMMAND } from './bar-update'

/*
 * The update button: when it shows, what the press runs, what the person is told, and how often the
 * check goes out. The check itself (GitHub, its deadlines and its copy) is `update-notice.js`, tested
 * by `tests/update-notice.test.js`.
 */

type Run = { exitCode: number; stdout: string; stderr: string }
const ok = (stdout = ''): Run => ({ exitCode: 0, stdout, stderr: '' })
const updated = (version: string, updateOutcome = 'updated') =>
  ok(`${JSON.stringify({ command: 'update', outcome: 'ok', updateOutcome, oldVersion: '0.16.0', newVersion: version })}\n`)

const MARKETPLACE = 'claude plugin marketplace update khala'
const UPDATE = 'claude plugin update khala@khala --json'
const FIRST_CHECK_MS = 6_000
const NEXT_CHECK_MS = 10 * 60_000

type Options = {
  /** What the check prints, in order; the last one repeats, and null is a check that failed. */
  printed?: (string | null)[]
  /** Answers by command line; a string is why the call rejected (the program did not start, or a policy blocked it). */
  answer?: Record<string, Run | string | (() => Promise<Run>)>
  env?: Record<string, string>
  reload?: string | Error
}

/** The bar with the check, the `claude` commands, the toasts and the slash commands all recorded. */
function world(on: On, { printed = ['99.0.1\n'], answer = {}, env = {}, reload = 'Reloaded: 1 plugin' }: Options = {}) {
  engine(on, 30, [], { KHALA_API_KEY: 'p4f_live_test', HOME: '/home/dev', ...env })
  answers(on)
  const ran: string[] = []
  const toasts: string[] = []
  const commands: string[] = []
  const folders: (string | undefined)[] = []
  let checks = 0
  on('ui.toast', (_$, e) => {
    toasts.push(String((e as { text?: string }).text))
    return { value: undefined } as never
  })
  on('command.run', (_$, e) => {
    commands.push(e.command)
    if (reload instanceof Error) throw reload
    return { text: reload }
  })
  on('process.run', async (_$, e) => {
    const line = e.argv.join(' ')
    if (line.endsWith('/hooks/update-notice.js')) {
      const text = printed[Math.min(checks++, printed.length - 1)]
      return (typeof text === 'string' ? { value: ok(text) } : { deny: 'timeout' }) as never
    }
    if (!/claude(\.exe|\.cmd)? /.test(line)) return { value: ok() } as never
    ran.push(line)
    folders.push(e.init?.cwd)
    const found = answer[line] ?? (line === UPDATE ? updated('99.0.1') : ok('2.1.345'))
    if (typeof found === 'string') return { deny: found } as never
    return { value: typeof found === 'function' ? await found() : found } as never
  })
  return { ran, toasts, commands, folders, checks: () => checks }
}

/** A session open long enough for the first check. */
async function open($: Engine, on: On) {
  const clock = mock.clock(on)
  await start($)
  await step($)
  await clock.advance(FIRST_CHECK_MS)
  return { clock, bar: await $.ui.mount(BAND) }
}

describe('the update button', () => {
  test('shows the newer version, and only then', async ($, on) => {
    // Arrange: nothing newer at the start; a release comes out with the session open.
    const w = world(on, { printed: ['', '99.0.1\n'] })
    const { clock, bar } = await open($, on)
    const before = await drawn(bar)

    // Act
    await clock.advance(NEXT_CHECK_MS)

    // Assert
    expect(before).not.toContain('khala-update')
    expect(await drawn(bar)).toContain('update 99.0.1')
    expect(w.checks()).toBe(2)
    await bar.unmount()
  })

  for (const [locale, label] of [['pt-BR', 'atualizar 99.0.1'], ['es', 'actualizar 99.0.1']] as const) {
    test(`speaks ${locale}`, async ($, on) => {
      world(on, { env: { KHALA_LANG: locale } })

      const { bar } = await open($, on)

      expect(await drawn(bar)).toContain(label)
      await bar.unmount()
    })
  }

  test('does not show what is not a version, whatever the check printed', async ($, on) => {
    world(on, { printed: ['99.0.1; rm -rf ~\n'] })

    const { bar } = await open($, on)

    expect(await drawn(bar)).not.toContain('khala-update')
    await bar.unmount()
  })

  test('a check that failed keeps the button there was', async ($, on) => {
    // Arrange
    const w = world(on, { printed: ['99.0.1\n', null] })
    const { clock, bar } = await open($, on)

    // Act
    await clock.advance(NEXT_CHECK_MS)

    // Assert
    expect(w.checks()).toBe(2)
    expect(await drawn(bar)).toContain('update 99.0.1')
    await bar.unmount()
  })

  test('without a login nothing is asked, and the bar offers only Connect', async ($, on) => {
    const w = world(on, { env: { KHALA_API_KEY: '' } })

    const { bar } = await open($, on)

    expect(w.checks()).toBe(0)
    expect(await drawn(bar)).toContain('khala-connect')
    expect(await drawn(bar)).not.toContain('khala-update')
    await bar.unmount()
  })

  test('goes away when the plugin was updated in another way', async ($, on) => {
    world(on, { printed: ['99.0.1\n', ''] })
    const { clock, bar } = await open($, on)
    const before = await drawn(bar)

    await clock.advance(NEXT_CHECK_MS)

    expect(before).toContain('khala-update')
    expect(await drawn(bar)).not.toContain('khala-update')
    await bar.unmount()
  })

  test('before the credential is read, nothing is asked', async ($, on) => {
    // Arrange: the module reloaded in an open session draws before any session start.
    const w = world(on, { env: { KHALA_API_KEY: '' } })
    const clock = mock.clock(on)
    const bar = await $.ui.mount(BAND)

    // Act
    await clock.advance(FIRST_CHECK_MS)

    // Assert
    expect(w.checks()).toBe(0)
    await bar.unmount()
  })

  test('keeps its place on a narrow bar: fork leaves first', () => {
    const facts = { projectId: 'khala', up: true, cacheMinutes: 59, costUsd: 0.06, savedTokens: 18_400, lit: false }
    const showFork = (style: (typeof BAR_STYLES)[number], columns: number, update: string | null) =>
      styledWithButtons(style, facts, columns, 'en', null, 8, update).showFork
    for (const style of BAR_STYLES) {
      // The narrowest bar of this style that still has the three buttons.
      let columns = 20
      while (!showFork(style, columns, null)) columns++

      expect({ style, fork: showFork(style, columns, 'update 99.0.1') }).toEqual({ style, fork: false })
      expect({ style, fork: showFork(style, 160, 'update 99.0.1') }).toEqual({ style, fork: true })
    }
  })
})

describe('the press', () => {
  test('runs the two commands in order, never with the version, and says it is done', async ($, on) => {
    // Arrange
    const w = world(on)
    const { clock, bar } = await open($, on)

    // Act
    await bar.press({ key: 'khala-update' })

    // Assert
    expect(w.ran).toEqual(['claude --version', MARKETPLACE, UPDATE])
    // From the session's folder, where `claude` looks for a plugin installed for the project.
    expect([...new Set(w.folders)]).toEqual([undefined])
    expect(w.toasts[0]).toContain('Khala 99.0.1 installed')
    expect(await drawn(bar)).not.toContain('khala-update')
    // This session still runs the old files, so the check goes on naming the version: no button.
    await clock.advance(NEXT_CHECK_MS)
    expect(w.checks()).toBe(2)
    expect(await drawn(bar)).not.toContain('khala-update')
    await bar.unmount()
  })

  test('in the terminal, loads the new version into this session', async ($, on) => {
    const w = world(on, { env: { CLAUDE_CODE_ENTRYPOINT: 'cli' } })
    const { bar } = await open($, on)

    await bar.press({ key: 'khala-update' })

    expect(w.commands).toEqual(['reload-plugins'])
    expect(w.toasts).toHaveLength(1)
    await bar.unmount()
  })

  for (const [name, reload] of [
    ['answers that it did not reload', 'This reload changes MCP tools (other)'],
    ['is refused', new Error('the session was stopped')],
  ] as const) {
    test(`in the terminal, when the reload ${name}, asks the person to type it`, async ($, on) => {
      const w = world(on, { reload })
      const { bar } = await open($, on)

      await bar.press({ key: 'khala-update' })

      expect(w.toasts.at(-1)).toContain('Type /reload-plugins')
      await bar.unmount()
    })
  }

  test('outside the terminal, where only the person can reload, asks them to type it', async ($, on) => {
    const w = world(on, { env: { CLAUDE_CODE_ENTRYPOINT: 'claude-desktop' } })
    const { bar } = await open($, on)

    await bar.press({ key: 'khala-update' })

    expect(w.commands).toEqual([])
    expect(w.toasts).toHaveLength(1)
    expect(w.toasts[0]).toContain('Khala 99.0.1 installed. Type /reload-plugins')
    await bar.unmount()
  })

  test('says updating while it works, and a second press runs nothing', async ($, on) => {
    // Arrange: the marketplace takes its time.
    let finish: (run: Run) => void = () => undefined
    const slow = new Promise<Run>(resolve => {
      finish = resolve
    })
    const w = world(on, { answer: { [MARKETPLACE]: () => slow } })
    const { clock, bar } = await open($, on)

    // Act
    const presses = [bar.press({ key: 'khala-update' }), bar.press({ key: 'khala-update' })]
    await clock.advance(100)
    const working = await shown(bar)
    finish(ok())
    await Promise.all(presses)

    // Assert
    expect(working).toContain('updating…')
    expect(w.ran).toEqual(['claude --version', MARKETPLACE, UPDATE])
    await bar.unmount()
  })

  test('another session updated first: it counts as done', async ($, on) => {
    const w = world(on, { answer: { [UPDATE]: updated('99.0.2', 'up_to_date') } })
    const { bar } = await open($, on)

    await bar.press({ key: 'khala-update' })

    expect(w.toasts[0]).toContain('Khala 99.0.2 installed')
    expect(await drawn(bar)).not.toContain('khala-update')
    await bar.unmount()
  })

  for (const [name, answer, why] of [
    [
      'no network',
      { [MARKETPLACE]: { exitCode: 1, stdout: 'Updating marketplace: khala...', stderr: '✘ Failed to update marketplace(s): no route to GitHub\n\nOriginal error: …' } },
      'Failed to update marketplace(s): no route to GitHub',
    ],
    ['the update refused', { [UPDATE]: { exitCode: 1, stdout: '{"outcome":"failed","message":"Plugin \\"khala\\" not found"}\n', stderr: '✘ other' } }, 'Plugin "khala" not found'],
    ['a marketplace held at an old version', { [UPDATE]: updated('0.16.0', 'up_to_date') }, 'the marketplace still has 0.16.0'],
    [
      'a marketplace that has nothing newer and names no version',
      { [UPDATE]: ok('{"outcome":"ok","updateOutcome":"up_to_date","message":"khala is already at the latest version."}\n') },
      'khala is already at the latest version.',
    ],
    ['a policy that blocks the program', { [MARKETPLACE]: 'blocked by your organization' }, 'blocked by your organization'],
    ['claude not on this machine', { 'claude --version': 'ENOENT', '/home/dev/.local/bin/claude --version': 'ENOENT' }, 'claude was not found'],
  ] as [string, Options['answer'], string][]) {
    test(`with ${name}: says why, gives the commands and keeps the button`, async ($, on) => {
      const w = world(on, { answer })
      const { bar } = await open($, on)

      await bar.press({ key: 'khala-update' })

      expect(w.toasts).toHaveLength(2)
      expect(w.toasts[0]).toContain(why)
      expect(w.toasts[1]).toBe('Run in a terminal: claude plugin marketplace update khala && claude plugin update khala@khala')
      expect(w.commands).toEqual([])
      expect(await drawn(bar)).toContain('update 99.0.1')
      await bar.unmount()
    })
  }

  test('finds the claude of the native installer when the PATH does not have it', async ($, on) => {
    const w = world(on, { answer: { 'claude --version': 'ENOENT', '/home/dev/.local/bin/claude plugin update khala@khala --json': updated('99.0.1') } })
    const { bar } = await open($, on)

    await bar.press({ key: 'khala-update' })

    expect(w.ran.slice(-2)).toEqual([`/home/dev/.local/bin/${MARKETPLACE}`, `/home/dev/.local/bin/${UPDATE}`])
    expect(w.toasts[0]).toContain('installed')
    await bar.unmount()
  })

  test('on Windows tries the native claude.exe, then the claude.cmd of npm', async ($, on) => {
    const native = 'C:\\Users\\dev\\.local\\bin\\claude.exe'
    const w = world(on, {
      env: { OS: 'Windows_NT', USERPROFILE: 'C:\\Users\\dev' },
      answer: { 'claude --version': 'ENOENT', [`${native} --version`]: 'ENOENT', 'claude.cmd plugin update khala@khala --json': updated('99.0.1') },
    })
    const { bar } = await open($, on)

    await bar.press({ key: 'khala-update' })

    expect(w.ran).toEqual([
      'claude --version',
      `${native} --version`,
      'claude.cmd --version',
      'claude.cmd plugin marketplace update khala',
      'claude.cmd plugin update khala@khala --json',
    ])
    // Never from the project's folder, where Windows looks a bare name up first.
    expect([...new Set(w.folders)]).toEqual(['C:\\Users\\dev'])
    await bar.unmount()
  })
})

describe('the toasts', () => {
  test('in every language, what carries an instruction fits the 3 lines of 40 columns the terminal draws', () => {
    for (const locale of LOCALES) {
      const t = barText(locale)
      const texts = [t('updateRun', { command: UPDATE_COMMAND }), t('updateInstalled', { version: '10.10.10' }), t('updateReload', { version: '10.10.10' })]
      for (const text of texts) {
        let lines = 1
        let used = 0
        for (const word of text.split(' ')) {
          if (used && used + 1 + word.length > 40) {
            lines++
            used = 0
          }
          used += (used ? 1 : 0) + word.length
        }
        expect({ locale, text, fits: lines <= 3 }).toEqual({ locale, text, fits: true })
      }
    }
  })
})

describe('reading the answers', () => {
  test('a version is x.y.z and nothing else', () => {
    expect(newVersionOf('1.2.3\n')).toBe('1.2.3')
    for (const text of ['', '1.2', 'v1.2.3', '1.2.3-beta', '1.2.3\n4.5.6', `${'9'.repeat(30)}.0.0`]) expect(newVersionOf(text)).toBeNull()
  })

  test('versions compare by number, not as text', () => {
    expect(isNewer('0.16.0', '0.9.9')).toBe(true)
    expect(isNewer('0.16.0', '0.16.0')).toBe(false)
    expect(isNewer('0.9.9', '0.16.0')).toBe(false)
  })

  test('an update with an unreadable answer and exit 0 counts as the version asked for', () => {
    expect(installedVersion('done', '1.2.3')).toBe('1.2.3')
    expect(installedVersion('{"newVersion":"1.2.3; rm"}', '1.2.3')).toBe('1.2.3')
  })

  test('only the summary of a reload counts as reloaded', () => {
    expect(isReloaded('Reloaded: 3 plugins · 1 skill')).toBe(true)
    for (const text of ["/reload-plugins isn't available over a remote connection in this session.", '', undefined]) expect(isReloaded(text)).toBe(false)
  })
})
