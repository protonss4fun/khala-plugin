import { describe, expect, mock, test } from 'claude-code/testing'
import type { On } from 'claude-code'
import type { Engine } from 'claude-code/testing'
import { bandOf, drawn, engine, start, step, answers } from './bar-test-kit'

/* The buttons of what waits for an admin on the console: alerts and new skills (`alerts` and `skillSuggestions` of the state file). */

const ALERTS = { pending: 3, url: 'https://khala.p4f.example/alerts' }
const SKILLS = { pending: 5, url: 'https://khala.p4f.example/drusa' }

/** The bar of a session whose start left `state`; the browser opens unless `opens` is false. */
async function open($: Engine, on: On, state: object, { opens = true, columns = 320, locale = 'en' }: { opens?: boolean; columns?: number; locale?: string } = {}) {
  const seen = { ran: [] as string[], toasts: [] as string[] }
  const session = { id: 'sess-1', state }
  engine(on, 30, [], { KHALA_API_KEY: 'p4f_live_test', KHALA_BAR_DIR: '/bar', KHALA_LANG: locale })
  answers(on)
  on('session.id', () => ({ value: session.id }) as never)
  on('http.fetch', (_$, e) => {
    const text = JSON.stringify(e.url.endsWith('/me') ? {} : { status: 'UP' })
    return { value: { ok: true, status: 200, headers: {}, text } } as never
  })
  on('fs.read', (_$, e) => {
    if (String((e as { path?: string }).path) === `/bar/${session.id}.json`) return { value: JSON.stringify(session.state) } as never
    throw new Error('ENOENT')
  })
  on('process.run', (_$, e) => {
    if (e.argv.some((arg: string) => arg.startsWith('http'))) seen.ran.push(e.argv.join(' '))
    return { value: { exitCode: opens ? 0 : 1, stdout: '', stderr: '' } } as never
  })
  on('ui.toast', (_$, e) => {
    seen.toasts.push(String((e as { text?: string }).text ?? e))
    return { value: undefined } as never
  })
  const clock = mock.clock(on)
  await start($)
  await step($)
  await clock.advance(60_000)
  return { ...seen, session, bar: await $.ui.mount(bandOf(columns)) }
}

describe('the buttons of what waits for an admin', () => {
  test('both show highlighted, with how many', async ($, on) => {
    // Arrange / Act
    const { bar } = await open($, on, { projectId: 'khala', alerts: ALERTS, skillSuggestions: SKILLS })
    const tree = await drawn(bar)

    // Assert
    expect(tree).toContain('3 alerts')
    expect(tree).toContain('5 new skills')
    expect(tree).toContain('"khala-alerts"')
    expect(tree).toContain('"khala-skills"')
    await bar.unmount()
  })

  test('one of each is said in the singular', async ($, on) => {
    const { bar } = await open($, on, { alerts: { ...ALERTS, pending: 1 }, skillSuggestions: { ...SKILLS, pending: 1 } })
    const tree = await drawn(bar)
    expect(tree).toContain('"1 alert"')
    expect(tree).toContain('"1 new skill"')
    await bar.unmount()
  })

  test('nothing waiting: no button', async ($, on) => {
    const { bar } = await open($, on, { projectId: 'khala' })
    const tree = await drawn(bar)
    expect(tree).toContain('"khala-compact"')
    expect(tree).not.toContain('"khala-alerts"')
    expect(tree).not.toContain('"khala-skills"')
    await bar.unmount()
  })

  test('a press opens that page in the browser and takes only that button off this session', async ($, on) => {
    // Arrange
    const { bar, ran, toasts } = await open($, on, { alerts: ALERTS, skillSuggestions: SKILLS })

    // Act
    await bar.press({ key: 'khala-alerts' })
    await bar.unmount()

    // Assert
    expect(ran).toEqual([`open ${ALERTS.url}`])
    expect(toasts).toEqual([])
    const after = await $.ui.mount(bandOf(320))
    const tree = await drawn(after)
    expect(tree).not.toContain('"khala-alerts"')
    expect(tree).toContain('"khala-skills"')
    await after.unmount()
  })

  test('a browser that does not open leaves the button and says the address', async ($, on) => {
    // Arrange
    const { bar, toasts } = await open($, on, { skillSuggestions: SKILLS }, { opens: false })

    // Act
    await bar.press({ key: 'khala-skills' })
    await bar.unmount()

    // Assert
    expect(toasts.join(' ')).toContain(SKILLS.url)
    const after = await $.ui.mount(bandOf(320))
    expect(await drawn(after)).toContain('"khala-skills"')
    await after.unmount()
  })

  /** The bar after the hooks wrote `state` for session `id`. */
  async function later($: Engine, session: { id: string; state: object }, id: string, state: object) {
    session.id = id
    session.state = state
    await step($)
    const bar = await $.ui.mount(bandOf(320))
    const tree = await drawn(bar)
    await bar.unmount()
    return tree
  }

  test('a pressed button comes back when more is waiting, and after /clear, which starts another session', async ($, on) => {
    // Arrange
    const { bar, session } = await open($, on, { alerts: ALERTS })
    await bar.press({ key: 'khala-alerts' })
    await bar.unmount()

    // Act / Assert
    expect(await later($, session, 'sess-1', { alerts: { ...ALERTS, pending: 2 } })).not.toContain('"khala-alerts"')
    expect(await later($, session, 'sess-1', { alerts: { ...ALERTS, pending: 7 } })).toContain('7 alerts')
    expect(await later($, session, 'sess-2', { alerts: ALERTS })).toContain('3 alerts')
  })

  test('a double click opens one page', async ($, on) => {
    const { bar, ran } = await open($, on, { alerts: ALERTS })
    await Promise.all([bar.press({ key: 'khala-alerts' }), bar.press({ key: 'khala-alerts' })])
    await bar.unmount()
    expect(ran).toEqual([`open ${ALERTS.url}`])
  })

  test('on a narrow bar the skills button leaves and the alerts stay', async ($, on) => {
    const { bar } = await open($, on, { projectId: 'khala', alerts: ALERTS, skillSuggestions: SKILLS }, { columns: 60 })
    const tree = await drawn(bar)
    expect(tree).toContain('"khala-alerts"')
    expect(tree).not.toContain('"khala-skills"')
    await bar.unmount()
  })

  for (const [locale, alerts, skills] of [
    ['pt-BR', '3 alertas', '5 skills novas'],
    ['es', '3 alertas', '5 skills nuevas'],
  ] as const) {
    test(`the labels in ${locale}`, async ($, on) => {
      const { bar } = await open($, on, { alerts: ALERTS, skillSuggestions: SKILLS }, { locale })
      const tree = await drawn(bar)
      expect(tree).toContain(alerts)
      expect(tree).toContain(skills)
      await bar.unmount()
    })
  }
})
