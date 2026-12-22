import { describe, expect, mock, test } from 'claude-code/testing'
import type { On } from 'claude-code'
import type { Engine } from 'claude-code/testing'
import { answers, bandOf, drawn, engine, start, step } from './bar-test-kit'

/* Os botões summarize, restart e fork que a pessoa liga e desliga em Preferências (`barButtons` do GET /me). */

const HEALTH_MS = 60_000
const WIDE = bandOf(320)
const KEYS = ['khala-compact', 'khala-handoff', 'khala-fork']
// Fork comes off for whoever never chose (the API's DEFAULT_BAR_BUTTONS).
const DEFAULT_KEYS = ['khala-compact', 'khala-handoff']

/**
 * A barra de quem tem o GET /me `me` (null: o Khala está fora do ar), com o que a sessão anterior guardou.
 * O chat está pesado (70%): o recomeçar está aceso e aparece.
 */
function world(on: On, me: object | null, stored: Record<string, unknown> = {}) {
  on('http.fetch', (_$, e) => {
    if (!me) return { deny: 'timeout' } as never
    const text = e.url.endsWith('/me') ? JSON.stringify(me) : JSON.stringify({ status: 'UP' })
    return { value: { ok: true, status: 200, headers: {}, text } } as never
  })
  engine(on, 70, null, { KHALA_API_KEY: 'p4f_live_test' }, stored)
  answers(on)
}

async function open($: Engine, on: On) {
  const clock = mock.clock(on)
  await start($)
  await step($)
  await clock.advance(HEALTH_MS)
  return $.ui.mount(WIDE)
}

const present = (tree: string) => KEYS.filter(key => tree.includes(`"${key}"`))

describe('the summarize, restart and fork buttons', () => {
  test('without barButtons (an API of before) summarize and restart show; fork stays off', async ($, on) => {
    // Arrange
    world(on, { barStyle: 'classic' })
    const bar = await open($, on)

    // Act
    const tree = await drawn(bar)

    // Assert
    expect(present(tree)).toEqual(DEFAULT_KEYS)
    await bar.unmount()
  })

  test('fork shows when the person turned it on', async ($, on) => {
    // Arrange
    world(on, { barButtons: ['summarize', 'restart', 'fork'] })
    const bar = await open($, on)

    // Act / Assert
    expect(present(await drawn(bar))).toEqual(KEYS)
    await bar.unmount()
  })

  test('only the ones turned on show; the phrases stay', async ($, on) => {
    // Arrange
    world(on, { barButtons: ['fork'], barPhrases: [{ label: 'Status', text: 'Where do we stand?' }] })
    const bar = await open($, on)

    // Act
    const tree = await drawn(bar)

    // Assert
    expect(present(tree)).toEqual(['khala-fork'])
    expect(tree).toContain('"khala-phrase-1"')
    await bar.unmount()
  })

  test('an empty list turns the three off', async ($, on) => {
    // Arrange
    world(on, { barButtons: [] })
    const bar = await open($, on)

    // Act
    const tree = await drawn(bar)

    // Assert
    expect(present(tree)).toEqual([])
    await bar.unmount()
  })

  test('a new session starts with the choice of the last one, even with Khala down', async ($, on) => {
    // Arrange
    world(on, null, { barLayout: { who: null, parts: null, bottom: 'always', sharing: null, phrases: [], buttons: ['restart'] } })
    const clock = mock.clock(on)
    await start($)
    // The context is read on the tick: restart lights up with the heavy chat.
    await clock.advance(16_000)

    // Act
    const bar = await $.ui.mount(WIDE)

    // Assert
    expect(present(await drawn(bar))).toEqual(['khala-handoff'])
    await bar.unmount()
  })

  test('a session saved by a plugin before 0.20.0, without buttons, starts with the default', async ($, on) => {
    // Arrange
    world(on, null, { barLayout: { who: null, parts: null, bottom: 'always', sharing: null, phrases: [] } })
    const clock = mock.clock(on)
    await start($)
    await clock.advance(16_000)

    // Act
    const bar = await $.ui.mount(WIDE)

    // Assert
    expect(present(await drawn(bar))).toEqual(DEFAULT_KEYS)
    await bar.unmount()
  })

  test('a layout already in the state without buttons (a reload from 0.19) gets the default', async ($, on) => {
    // Arrange
    world(on, null)
    const old = { who: null, parts: null, bottom: 'always', sharing: null, phrases: [] }
    on('state.get', (_$, e, next) => (e.key === 'barLayout' ? ({ value: { value: old, version: 1 } } as never) : next(e)))
    const clock = mock.clock(on)
    await start($)
    await clock.advance(16_000)

    // Act
    const bar = await $.ui.mount(WIDE)

    // Assert
    expect(present(await drawn(bar))).toEqual(DEFAULT_KEYS)
    await bar.unmount()
  })
})
