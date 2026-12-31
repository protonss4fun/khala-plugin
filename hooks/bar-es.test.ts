import { describe, expect, test } from 'claude-code/testing'
import { BAR_PARTS, BAR_STYLES } from './bar-format'
import { localeOf, placeholdersOf, resolveLocale } from './bar-i18n'
import { barMessages, barText } from './bar-messages'
import { BUTTON_CHROME_COLUMNS, styledBar, styledWithButtons } from './bar-styles'
import type { BarFacts } from './bar-styles'
import { connectedNote, forkMessage, handoffMessage } from './bar-text'

/* The bar in Spanish (`es`): its detection, its catalog against English, and the layout rules every language keeps. */

const FACTS: BarFacts = { projectId: 'khala', up: true, cacheMinutes: 59, costUsd: 0.06, savedTokens: 18_400, lit: false }
const WHO = { user: 'Ana', org: 'Acme' }
const FULL: BarFacts = { ...FACTS, who: WHO, folder: '~/…/p4f/khala', branch: 'main', parts: [...BAR_PARTS], sharing: true, rank: 2 }
const width = (texts: string[]) => texts.reduce((n, text) => n + text.length, 0)
const line = (style: Parameters<typeof styledBar>[0], facts = FACTS) =>
  styledBar(style, facts, 300, 'es').segments.map(seg => seg.text).join('')

describe('the bar in Spanish — detection', () => {
  test('KHALA_LANG=es and the es_* POSIX locales pick Spanish, like hooks/i18n.js', () => {
    // Arrange
    const TABLE: [Record<string, string>, string][] = [
      [{ KHALA_LANG: 'es' }, 'es'],
      [{ LANG: 'es_ES.UTF-8' }, 'es'],
      [{ LANG: 'es_MX.UTF-8' }, 'es'],
      [{ LC_ALL: 'es_CO.UTF-8', LANG: 'pt_BR.UTF-8' }, 'es'],
      [{ LC_ALL: 'C', LANG: 'es_ES' }, 'es'],
      [{ KHALA_LANG: 'en', LANG: 'es_ES.UTF-8' }, 'en'],
      [{ LANG: 'est_EE.UTF-8' }, 'en'],
    ]

    for (const [vars, expected] of TABLE) {
      // Act / Assert
      expect(`${JSON.stringify(vars)} → ${resolveLocale(vars)}`).toBe(`${JSON.stringify(vars)} → ${expected}`)
    }
    expect(localeOf('es@euro')).toBe('es')
  })
})

describe('the bar in Spanish — catalog', () => {
  test('es has the same keys, kinds and placeholders as English, and no empty entry', () => {
    // Arrange
    const shape = (entries: Record<string, unknown>) =>
      Object.keys(entries)
        .sort()
        .map(key => `${key}:${typeof entries[key]}:${placeholdersOf(entries[key] as never).join(',')}`)

    // Act
    const empty = Object.entries(barMessages.es).filter(([, message]) => typeof message === 'string' && !message.trim())

    // Assert
    expect(shape(barMessages.es)).toEqual(shape(barMessages.en))
    expect(empty).toEqual([])
  })

  test('the person reads the bar and its sentences in Spanish', () => {
    // Arrange
    const cold = { ...FACTS, cacheMinutes: -1 }

    // Act / Assert
    expect(line('classic', cold)).toContain('❄ caché fría')
    // Classic and the short form of the other styles: the week's number is an estimate.
    expect(line('classic')).toContain('ahorró ~18k tok/sem (est.)')
    expect(line('mirc')).toContain('ahorró ~18k tok/sem (est.)')
    expect(line('win95', { ...FACTS, lit: true })).toContain('⌕ parece que buscas una decisión del equipo.')
    expect(connectedNote(false, 'es')).toBe('Vale para todos los proyectos de esta máquina, desde el próximo mensaje.')
    expect(handoffMessage('- Objetivo: X', 'es')).toContain('- Objetivo: X')
    expect(forkMessage('- Goal: x', 'es')).not.toBe(forkMessage('- Goal: x', 'en'))
  })
})

describe('the bar in Spanish — layout', () => {
  test('everything comes out lowercase, in every style', () => {
    for (const style of [...BAR_STYLES, null]) {
      for (const lit of [false, true]) {
        // Arrange / Act
        const bar = styledBar(style, { ...FACTS, projectId: 'Portal-API', who: WHO, lit, cacheMinutes: lit ? -1 : 59 }, 300, 'es')
        const all = [...bar.segments.map(seg => seg.text), bar.compact, bar.handoff, bar.fork].join(' ')

        // Assert
        expect({ style, all }).toEqual({ style, all: all.toLowerCase() })
      }
    }
  })

  test('in every style and state, the line and the buttons shown fit from 72 columns up', () => {
    for (const style of BAR_STYLES) {
      for (const lit of [false, true]) {
        for (const columns of [72, 76, 80, 84, 88, 90, 100, 120, 160]) {
          // Arrange / Act
          const { styled, showFork } = styledWithButtons(style, { ...FULL, lit, cacheMinutes: lit ? -1 : 59 }, columns, 'es')
          const buttons = [styled.compact, styled.handoff, ...(showFork ? [styled.fork] : [])]

          // Assert
          const used = width(styled.segments.map(seg => seg.text)) + width(buttons) + buttons.length * BUTTON_CHROME_COLUMNS
          expect({ style, lit, columns, fits: used <= columns }).toEqual({ style, lit, columns, fits: true })
        }
      }
    }
  })

  test('while a button works, its busy text fits in 80 columns, in every style', () => {
    for (const style of BAR_STYLES) {
      for (const key of ['busyCompact', 'busyHandoff', 'busyFork'] as const) {
        // Arrange
        const busy = barText('es')(key)

        // Act
        const { styled, showFork } = styledWithButtons(style, FULL, 80, 'es', busy)

        // Assert
        expect(showFork).toBe(false)
        expect({ style, key, fits: width(styled.segments.map(seg => seg.text)) + busy.length + 1 <= 80 }).toEqual({ style, key, fits: true })
      }
    }
  })
})
