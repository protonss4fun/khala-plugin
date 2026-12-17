import { describe, expect, mock, test } from 'claude-code/testing'
import type { On } from 'claude-code'
import type { Engine } from 'claude-code/testing'
import { answers, bandOf, drawn, engine, start, step } from './bar-test-kit'

/* Os botões summarize, restart e fork que a pessoa liga e desliga em Preferências (`barButtons` do GET /me). */

const HEALTH_MS = 60_000
const WIDE = bandOf(320)
const KEYS = ['khala-compact', 'khala-handoff', 'khala-fork']

/** A barra de quem tem o GET /me `me` (null: o Khala está fora do ar), com o que a sessão anterior guardou. */
function world(on: On, me: object | null, stored: Record<string, unknown> = {}) {
  on('http.fetch', (_$, e) => {
    if (!me) return { deny: 'timeout' } as never
    const text = e.url.endsWith('/me') ? JSON.stringify(me) : JSON.stringify({ status: 'UP' })
    return { value: { ok: true, status: 200, headers: {}, text } } as never
  })
  engine(on, 30, null, { KHALA_API_KEY: 'p4f_live_test' }, stored)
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
  test('without barButtons (an API of before) the three show', async ($, on) => {
    // Arrange
    world(on, { barStyle: 'classic' })
    const bar = await open($, on)

    // Act
    const tree = await drawn(bar)

    // Assert
    expect(present(tree)).toEqual(KEYS)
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
    mock.clock(on)
    await start($)

    // Act
    const bar = await $.ui.mount(WIDE)

    // Assert
    expect(present(await drawn(bar))).toEqual(['khala-handoff'])
    await bar.unmount()
  })

  test('a session saved by a plugin before 0.20.0, without buttons, starts with the three', async ($, on) => {
    // Arrange
    world(on, null, { barLayout: { who: null, parts: null, bottom: 'always', sharing: null, phrases: [] } })
    mock.clock(on)
    await start($)

    // Act
    const bar = await $.ui.mount(WIDE)

    // Assert
    expect(present(await drawn(bar))).toEqual(KEYS)
    await bar.unmount()
  })

  test('a layout already in the state without buttons (a reload from 0.19) keeps the three', async ($, on) => {
    // Arrange
    world(on, null)
    const old = { who: null, parts: null, bottom: 'always', sharing: null, phrases: [] }
    on('state.get', (_$, e, next) => (e.key === 'barLayout' ? ({ value: { value: old, version: 1 } } as never) : next(e)))
    mock.clock(on)
    await start($)

    // Act
    const bar = await $.ui.mount(WIDE)

    // Assert
    expect(present(await drawn(bar))).toEqual(KEYS)
    await bar.unmount()
  })
})
