import { describe, expect, mock, test } from 'claude-code/testing'
import type { On } from 'claude-code'
import type { Engine } from 'claude-code/testing'
import { answers, bandOf, drawn, engine, start, step } from './bar-test-kit'

/* The phrase buttons of the session bar: when they show, and what one press sends. */

const PHRASES = [
  { label: 'Status', text: 'Where do we stand?' },
  { label: 'Next step', text: 'What is the next step?' },
  { label: 'Tests', text: 'Run the tests.' },
]
const HEALTH_MS = 60_000
const GUARD_MS = 2_000
const WIDE = bandOf(320)

type Sent = { text: string; asUser?: boolean }

/** The bar of a person whose GET /me answers `me` (null: Khala is down), with every prompt and toast recorded. */
function world(on: On, me: object | null = { barPhrases: PHRASES }, stored: Record<string, unknown> = {}) {
  const sent: Sent[] = []
  const toasts: string[] = []
  const gate: { wait: Promise<void> | null; error: Error | null; drop: string | null } = { wait: null, error: null, drop: null }
  on('prompt.submit', async (_$, e) => {
    if (gate.error) throw gate.error
    if (gate.drop) return { drop: gate.drop }
    sent.push({ text: e.text, asUser: (e.origin as { asUser?: boolean } | undefined)?.asUser })
    if (gate.wait) await gate.wait
    return { text: e.text }
  })
  on('ui.toast', (_$, e) => {
    toasts.push(String((e as { text?: string }).text))
    return { value: undefined } as never
  })
  on('http.fetch', (_$, e) => {
    if (!me) return { deny: 'timeout' } as never
    const text = e.url.endsWith('/me') ? JSON.stringify(me) : JSON.stringify({ status: 'UP' })
    return { value: { ok: true, status: 200, headers: {}, text } } as never
  })
  // A heavy chat (70%): restart is lit and drawn, before the phrases.
  engine(on, 70, null, { KHALA_API_KEY: 'p4f_live_test' }, stored)
  answers(on)
  return { sent, toasts, gate }
}

async function open($: Engine, on: On) {
  const clock = mock.clock(on)
  await start($)
  await step($)
  await clock.advance(HEALTH_MS)
  return { clock, bar: await $.ui.mount(WIDE) }
}

describe('the phrase buttons', () => {
  test('show in order, lowercase, after the other buttons', async ($, on) => {
    // Arrange
    world(on)
    const { bar } = await open($, on)

    // Act
    const tree = await drawn(bar)

    // Assert
    const at = ['khala-handoff', 'khala-phrase-1', 'khala-phrase-2', 'khala-phrase-3'].map(key => tree.indexOf(key))
    expect(at.every(index => index > 0)).toBe(true)
    expect([...at].sort((a, b) => a - b)).toEqual(at)
    for (const label of ['"status"', '"next step"', '"tests"']) expect(tree).toContain(label)
    await bar.unmount()
  })

  test('one press sends the phrase once, as the words of the person, and the chat is left alone', async ($, on) => {
    // Arrange
    const { sent, toasts } = world(on)
    const { bar } = await open($, on)

    // Act
    await bar.press({ key: 'khala-phrase-2' })

    // Assert
    expect(sent).toEqual([{ text: 'What is the next step?', asUser: true }])
    expect(toasts).toEqual([])
    await bar.unmount()
  })

  test('a double click sends it once; after the guard it can be sent again', async ($, on) => {
    // Arrange
    const { sent } = world(on)
    const { clock, bar } = await open($, on)

    // Act / Assert
    await bar.press({ key: 'khala-phrase-1' })
    await bar.press({ key: 'khala-phrase-1' })
    expect(sent).toHaveLength(1)
    await clock.advance(GUARD_MS)
    await bar.press({ key: 'khala-phrase-1' })
    expect(sent).toHaveLength(2)
    await bar.unmount()
  })

  test('while one phrase waits in the queue, it does not repeat and a different one still goes', async ($, on) => {
    // Arrange
    const { sent, gate } = world(on)
    const { clock, bar } = await open($, on)
    let release = () => {}
    gate.wait = new Promise<void>(resolve => (release = resolve))

    // Act
    const first = bar.press({ key: 'khala-phrase-1' })
    await clock.advance(GUARD_MS * 5)
    const again = bar.press({ key: 'khala-phrase-1' })
    const other = bar.press({ key: 'khala-phrase-3' })
    await clock.advance(1)

    // Assert
    expect(sent.map(prompt => prompt.text)).toEqual(['Where do we stand?', 'Run the tests.'])
    release()
    await Promise.all([first, again, other])
    await bar.unmount()
  })

  test('when the phrase is refused, a toast says so and the button works again', async ($, on) => {
    // Arrange
    const { sent, toasts, gate } = world(on)
    const { clock, bar } = await open($, on)
    gate.error = new Error('blocked')

    // Act
    await bar.press({ key: 'khala-phrase-1' })

    // Assert
    expect(toasts).toHaveLength(1)
    expect(toasts[0]).toContain('could not send "Status"')
    gate.error = null
    await clock.advance(GUARD_MS)
    await bar.press({ key: 'khala-phrase-1' })
    expect(sent).toHaveLength(1)
    await bar.unmount()
  })

  test('when Claude Code drops the prompt without an error, a toast gives the reason', async ($, on) => {
    // Arrange
    const { sent, toasts, gate } = world(on)
    const { bar } = await open($, on)
    gate.drop = 'the session was stopped'

    // Act
    await bar.press({ key: 'khala-phrase-1' })

    // Assert
    expect(sent).toEqual([])
    expect(toasts).toHaveLength(1)
    expect(toasts[0]).toContain('could not send "Status" (the session was stopped)')
    await bar.unmount()
  })

  test('a session that had the layout of 0.18.0 in its state keeps the bar, even with Khala down', async ($, on) => {
    // Arrange: after /reload-plugins the state stays, without `phrases`.
    world(on, null)
    const old = { who: null, parts: null, bottom: 'always', sharing: null }
    on('state.get', (_$, e, next) => (e.key === 'barLayout' ? ({ value: { value: old, version: 1 } } as never) : next(e)))
    const clock = mock.clock(on)
    await start($)
    await clock.advance(16_000)

    // Act
    const bar = await $.ui.mount(WIDE)

    // Assert
    const tree = await drawn(bar)
    expect(tree).toContain('khala-handoff')
    expect(tree).not.toContain('khala-phrase')
    await bar.unmount()
  })

  test('without phrases, or with an older API, no phrase button shows', async ($, on) => {
    // Arrange
    world(on, { barStyle: 'classic' })

    // Act
    const { bar } = await open($, on)

    // Assert
    expect(await drawn(bar)).not.toContain('khala-phrase')
    await bar.unmount()
  })

  test('a narrow window drops them, from the last one', async ($, on) => {
    // Arrange
    world(on)
    const { bar: wide } = await open($, on)
    await wide.unmount()

    // Act
    const narrow = await $.ui.mount(bandOf(60))

    // Assert
    const tree = await drawn(narrow)
    expect(tree).not.toContain('khala-phrase-3')
    expect(tree).toContain('khala-handoff')
    await narrow.unmount()
  })

  test('a new session starts with the buttons of the last one, even with Khala down', async ($, on) => {
    // Arrange
    world(on, null, { barLayout: { who: null, parts: null, bottom: 'always', sharing: null, phrases: PHRASES } })
    mock.clock(on)
    await start($)

    // Act
    const bar = await $.ui.mount(WIDE)

    // Assert
    expect(await drawn(bar)).toContain('khala-phrase-3')
    await bar.unmount()
  })
})
