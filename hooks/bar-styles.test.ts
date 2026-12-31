import { describe, expect, test } from 'claude-code/testing'
import { credentialPair, envFileValue, needsLogin, projectEnvAllowed } from './bar-credentials'
import { BAR_PARTS, BAR_STYLES, LEGACY_PARTS, parseBarStyle } from './bar-format'
import { barText } from './bar-messages'
import { BUTTON_CHROME_COLUMNS, buttonChrome, leet, PILL_CHROME_COLUMNS, shortName, styledBar, styledWithButtons } from './bar-styles'
import type { BarFacts } from './bar-styles'
import { connectedNote, debugLine, forkCommand, forkMessage, handoffMessage } from './bar-text'
import { loginStep, maskKey, unwrap } from './connect'

/* The pure pieces of the bar styles (bar-styles.ts), the credential rules and the bar's sentences. */

// The cache shows only as an alert: 3 minutes left is one.
const FACTS: BarFacts = { projectId: 'khala', up: true, cacheMinutes: 3, costUsd: 0.06, savedTokens: 18_400, lit: false }
const WHO = { user: 'Ana', org: 'Acme' }
const TIP = barText('en')('win95Tip')
const line = (style: Parameters<typeof styledBar>[0], facts = FACTS, columns = 200, locale: 'en' | 'pt-BR' = 'en') =>
  styledBar(style, facts, columns, locale).segments.map(seg => seg.text).join('')
const buttons = (style: Parameters<typeof styledBar>[0], facts = FACTS, locale: 'en' | 'pt-BR' = 'en') => {
  const bar = styledBar(style, facts, 200, locale)
  return [bar.compact, bar.handoff, bar.fork]
}
const colorOf = (style: Parameters<typeof styledBar>[0], facts: BarFacts, text: string) =>
  styledBar(style, facts, 300, 'en').segments.find(seg => seg.text === text)?.color

describe('the bar style, chosen on the portal', () => {
  test('parseBarStyle accepts only the 11 styles and ignores an odd response', () => {
    // Arrange / Act / Assert
    expect(BAR_STYLES).toEqual(['classic', 'mainframe', 'hacker', 'win95', 'mirc', 'bbs', 'avalanche', 'ninja', 'matrix', 'messenger', 'pager'])
    for (const style of BAR_STYLES) expect(parseBarStyle(JSON.stringify({ barStyle: style }))).toBe(style)
    expect(parseBarStyle(JSON.stringify({ barStyle: 'neon' }))).toBeNull()
    expect(parseBarStyle(JSON.stringify({ barStyle: 42 }))).toBeNull()
    expect(parseBarStyle('{}')).toBeNull()
    expect(parseBarStyle('null')).toBeNull()
    expect(parseBarStyle('<html>')).toBeNull()
    expect(parseBarStyle(undefined)).toBeNull()
  })

  test('classic is the usual bar, with summarize, restart and fork', () => {
    // Arrange / Act
    const bar = styledBar('classic', FACTS, 200, 'en')

    // Assert
    expect(line('classic')).toBe('khala · khala ● · cache 3m · session $0.06 · saved ~18k tok/wk (est.)')
    expect([...buttons('classic'), bar.dimWhenWarm]).toEqual(['summarize', 'restart', 'fork', true])
    // A style not read yet, or from a newer API: classic.
    expect(line(null)).toBe(line('classic'))
    expect(line('vaporwave' as never)).toBe(line('classic'))
  })

  test('mainframe: green phosphor, icons and pf3/pf4/pf5, lowercase like the rest', () => {
    // Arrange / Act
    const bar = styledBar('mainframe', FACTS, 200, 'en')

    // Assert
    expect(line('mainframe')).toBe('ready ▏ ⌂ khala ●  ◷ 3m  ¢ .06  ⇣ 18k')
    expect(bar.base.color).toBe('#33ff66')
    expect(buttons('mainframe')).toEqual(['pf3 summarize', 'pf4 restart', 'pf5 fork'])
    expect(colorOf('mainframe', { ...FACTS, cacheMinutes: -1 }, '◷ cold')).toBe('#ffb000')
    expect(line('mainframe', { ...FACTS, up: false })).toContain('⌂ khala ○ off')
    expect(line('mainframe', { ...FACTS, costUsd: 0.004 })).toContain('¢ <.01')
  })

  test('hacker: a two-bracket prompt frame, leet, neon and the cold in red', () => {
    // Arrange / Act
    const hacker = styledBar('hacker', FACTS, 200, 'en').segments

    // Assert
    expect(leet('khala-portal')).toBe('kh4l4-p0rt4l')
    // The `i` stays: "b1ll1ng" cannot be read.
    expect(leet('acme-billing')).toBe('4cm3-billing')
    expect(line('hacker')).toBe('┌[k}{4l4]─[⌂ kh4l4 ●]─[◷ 3m]─[$.06]─[⇣ 18k pwn3d]')
    // The frame is dimmed, the values are not.
    expect(hacker.filter(seg => seg.text === ']─[').every(seg => seg.color === '#8a7fa8')).toBe(true)
    expect(colorOf('hacker', { ...FACTS, cacheMinutes: -1 }, '◷ c0ld')).toBe('#ff5555')
    expect(buttons('hacker')).toEqual(['<summ4riz3>', '<r3st4rt>', '<f0rk>'])
  })

  test('win95: title bar, decimal point, and the helper only when restart lights up', () => {
    // Arrange / Act
    const bar = styledBar('win95', FACTS, 200, 'en')
    // Short of space: the helper leaves before everything else.
    const narrow = line('win95', { ...FACTS, lit: true }, 80)

    // Assert
    expect(line('win95')).toBe('▣ khala.exe │ ⌂ khala ● │ ◷ 3 min │ ¢ 0.06 │ ⇣ 18k')
    expect(bar.segments[0]).toEqual({ text: '▣ khala.exe', color: '#ffffff', backgroundColor: '#000080' })
    expect(bar.base).toEqual({ color: '#000000', backgroundColor: '#c0c0c0' })
    expect(line('win95', { ...FACTS, lit: true })).toContain(TIP)
    expect(narrow).not.toContain(TIP)
    expect(narrow).toContain('⇣ 18k')
  })

  test('mirc: <nick>, #channel, ":::" between fields, and [*restart*] when it lights up', () => {
    // Arrange
    const facts = { ...FACTS, who: WHO, folder: '~/…/p4f/khala', branch: 'main' }

    // Act / Assert
    expect(line('mirc', facts, 300)).toBe('-=[khala]=- <ana@acme> ::: (~/…/p4f/khala@main) ::: #khala ● ::: cache 3m ::: session $0.06 ::: saved ~18k tok/wk (est.) =-')
    expect(buttons('mirc')).toEqual(['[summarize]', '[restart]', '[fork]'])
    expect(buttons('mirc', { ...FACTS, lit: true })[1]).toBe('[*restart*]')
    expect(colorOf('mirc', { ...FACTS, cacheMinutes: -1 }, '*cache cold*')).toBe('#f87171')
    expect(line('mirc', { ...FACTS, up: false })).toContain('#khala ○')
  })

  test('bbs: the blue band, ▓▒░ shading and ║ between fields; a cold cache on red', () => {
    // Arrange
    const facts = { ...FACTS, who: WHO }
    const cold = styledBar('bbs', { ...FACTS, cacheMinutes: -1 }, 300, 'en').segments.find(seg => seg.text === ' ◷ cold ')

    // Act / Assert
    expect(line('bbs', facts)).toBe('▓▒░ ana@acme ║ khala ● ║ cache 3m ║ session $0.06 ║ saved ~18k tok/wk (est.) ░▒▓')
    expect(styledBar('bbs', facts, 200, 'en').base).toEqual({ color: '#ffffff', backgroundColor: '#1e1e8f' })
    expect(cold?.backgroundColor).toBe('#b91c1c')
    expect(buttons('bbs', { ...FACTS, lit: true })).toEqual(['summarize', '▶ restart', 'fork'])
  })

  test('avalanche: ice waves, «names» and ¤ between fields', () => {
    // Arrange
    const facts = { ...FACTS, who: WHO, folder: '~/…/p4f/khala', branch: 'main' }

    // Act / Assert
    expect(line('avalanche', facts, 300)).toBe('¸.·´¯[ khala ]¯`·.¸ «ana@acme» ¤ «~/…/p4f/khala@main» ¤ «khala ●» ¤ cache 3m ¤ session $0.06 ¤ saved ~18k tok/wk (est.)')
    expect(buttons('avalanche')).toEqual(['«summarize»', '«restart»', '«fork»'])
    expect(line('avalanche', { ...FACTS, cacheMinutes: -1 })).toContain('❄ cache froze')
  })

  test('ninja: »»» khala ««« in blood red and × between fields', () => {
    // Arrange / Act / Assert
    expect(line('ninja', { ...FACTS, who: WHO })).toBe('»»» khala ««« ×÷· ana@acme × khala ● × cache 3m × session $0.06 × saved ~18k tok/wk (est.)')
    expect(buttons('ninja')).toEqual(['»summarize«', '»restart«', '»fork«'])
    expect(colorOf('ninja', { ...FACTS, cacheMinutes: -1 }, '✕ cache cold')).toBe('#ef4444')
  })

  test('matrix: digital rain, "wake up" for who is signed in, and the red pill when restart lights up', () => {
    // Arrange
    const facts = { ...FACTS, who: WHO }

    // Act / Assert
    expect(line('matrix', facts)).toBe('ｱ ﾊ ﾐ wake up, ana@acme ░ khala ● ░ cache 3m ░ session $0.06 ░ saved ~18k tok/wk (est.) ﾘ ｸ ｦ')
    expect(styledBar('matrix', facts, 200, 'en').base.color).toBe('#00ff41')
    expect(buttons('matrix', { ...FACTS, lit: true })).toEqual(['summarize', 'red pill', 'fork'])
    expect(colorOf('matrix', { ...FACTS, cacheMinutes: -1 }, 'déjà vu: cache cold')).toBe('#ff3b3b')
  })

  test('messenger: a status dot, "ana (acme) says:", away when the cache went cold, and the nudge', () => {
    // Arrange
    const facts = { ...FACTS, who: WHO }
    const cold = { ...facts, cacheMinutes: -1 }

    // Act / Assert
    expect(line('messenger', facts)).toBe('● ana (acme) says: | at khala ● | cache 3m | session $0.06 | saved ~18k tok/wk (est.) (:')
    expect(line('messenger', cold)).toContain('ana (acme) is away | at khala ● | the cache cooled off')
    expect(colorOf('messenger', facts, '● ')).toBe('#2e8b57')
    expect(colorOf('messenger', cold, '● ')).toBe('#d97706')
    expect(buttons('messenger', { ...facts, lit: true })).toEqual(['summarize', 'nudge', 'fork'])
    // Without an organization the nick is the name alone.
    expect(line('messenger', { ...FACTS, who: { user: 'Ana', org: null } })).toContain('● ana says:')
  })

  test('pager: a flower status, the user and "uh-oh!" when the cache goes cold', () => {
    // Arrange / Act / Assert
    expect(line('pager', { ...FACTS, who: WHO })).toBe('✿ ana@acme · khala ● · cache 3m · session $0.06 · saved ~18k tok/wk (est.)')
    expect(colorOf('pager', { ...FACTS, cacheMinutes: -1 }, 'uh-oh! cache cold')).toBe('#c2410c')
    expect(styledBar('pager', FACTS, 200, 'en').base).toEqual({ color: '#1f2d12', backgroundColor: '#f3f7ee' })
  })

  test('Khala down shows in every style, with or without a project', () => {
    for (const style of BAR_STYLES) {
      // Arrange / Act
      const down = line(style, { ...FACTS, projectId: null, up: false }, 300)

      // Assert: "○" in every style, "0ffl1n3" in the hacker's leet
      expect(down).toMatch(/○|0ffl1n3/)
    }
  })

  test('who is signed in shows in every style, and the part can be turned off', () => {
    for (const style of BAR_STYLES) {
      // Arrange / Act
      const shown = line(style, { ...FACTS, who: WHO }, 300)
      const off = line(style, { ...FACTS, who: WHO, parts: ['project', 'cache', 'saved'] }, 300)

      // Assert
      expect(shown).toMatch(/ana@acme|4n4@4cm3|ana \(acme\)/)
      expect(off).not.toMatch(/ana|4n4/)
    }
    expect(line('hacker', { ...FACTS, who: WHO })).toContain('─[4n4@4cm3]─')
  })

  test('everything comes out lowercase, in every style: text, helper and buttons', () => {
    for (const locale of ['en', 'pt-BR'] as const) {
      for (const style of [...BAR_STYLES, null]) {
        for (const lit of [false, true]) {
          // Arrange / Act
          const bar = styledBar(style, { ...FACTS, projectId: 'Portal-API', who: WHO, lit, cacheMinutes: lit ? -1 : 59 }, 300, locale)
          const all = [...bar.segments.map(seg => seg.text), bar.compact, bar.handoff, bar.fork].join(' ')

          // Assert
          expect(all).toBe(all.toLowerCase())
        }
      }
    }
    expect(line('win95', { ...FACTS, lit: true })).toContain('⌕ it looks like you are looking for a team decision.')
  })

  test('the week number reads as an estimate in every style that spells it out, in both languages', () => {
    // Mainframe, hacker and win95 draw only the number ("⇣ 18k").
    const spelled = BAR_STYLES.filter(style => !['mainframe', 'hacker', 'win95'].includes(style))
    for (const style of spelled) {
      expect({ style, text: line(style, FACTS, 300) }).toEqual({ style, text: expect.stringContaining('saved ~18k tok/wk (est.)') })
      expect({ style, text: line(style, FACTS, 300, 'pt-BR') }).toEqual({ style, text: expect.stringContaining('poupou ~18k tok/sem (est.)') })
    }
  })

  test('the win95 tip talks of a team decision, not of saving tokens', () => {
    expect(line('win95', { ...FACTS, lit: true }, 300)).toContain('⌕ it looks like you are looking for a team decision.')
    expect(line('win95', { ...FACTS, lit: true }, 300, 'pt-BR')).toContain('⌕ parece que você está procurando uma decisão do time.')
  })

  test('a long project name gets short, at the last whole word, in every style', () => {
    // Arrange
    const long = { ...FACTS, projectId: 'acme-billing-services' }

    // Act / Assert
    expect(shortName('khala')).toBe('khala')
    expect(shortName('acme-billing-services')).toBe('acme-billing…')
    expect(shortName('a_very_long_snake_name')).toBe('a_very_long…')
    expect(shortName('supercalifragilistic')).toBe('supercalifragil…')
    expect(line('classic', long)).toContain('acme-billing… ●')
    expect(line('mainframe', long)).toContain('⌂ acme-billing… ●')
    expect(line('hacker', long)).toContain('⌂ 4cm3-billing… ●')
    expect(line('win95', long)).toContain('⌂ acme-billing… ●')
    expect(line('mirc', long)).toContain('#acme-billing… ●')
    for (const style of BAR_STYLES) expect(line(style, long)).not.toMatch(/services|s3rvic3s/)
  })

  test('every style keeps the cache when space runs out; with nothing known, the savings still show', () => {
    for (const style of BAR_STYLES) {
      // Arrange / Act
      const tight = line(style, { ...FACTS, who: WHO }, 10)

      // Assert
      expect(tight).toMatch(/3/)
      expect(tight).not.toMatch(/18k|18K|saved/)
      expect(tight).not.toMatch(/0[.,]06|\.06/)
      expect(tight).not.toMatch(/⌂|khala ●|ana/)
    }
    // Before the first reply, with the ranking read and nothing saved this week: only what is known, the savings at 0.
    const empty = { ...FACTS, projectId: null, up: null, cacheMinutes: null, costUsd: null, savedTokens: 0 }
    expect(line('mainframe', empty)).toBe('ready ▏ ⇣ 0')
    expect(line('hacker', empty)).toBe('┌[k}{4l4]─[⇣ 0 pwn3d]')
    expect(line('classic', empty)).toBe('khala · saved ~0 tok/wk (est.)')
    // The ranking not read yet (or isolated): the savings leave instead of saying 0.
    for (const style of BAR_STYLES) expect(line(style, { ...empty, savedTokens: null })).not.toMatch(/⇣|saved|tok/)
  })

  test('the cache shows only as an alert: never with more than 5 minutes left', () => {
    for (const style of BAR_STYLES) {
      // Arrange / Act
      const warm = line(style, { ...FACTS, cacheMinutes: 42 }, 300)
      const edge = line(style, { ...FACTS, cacheMinutes: 5 }, 300)
      const soon = line(style, { ...FACTS, cacheMinutes: 4 }, 300)

      // Assert
      expect(warm).not.toMatch(/42|cache|◷/)
      expect(edge).not.toMatch(/◷|cache 5/)
      expect(soon).toMatch(/4/)
    }
  })

  test('a cold cache brings what the next message costs to resend the context; warm, it does not show', () => {
    // Arrange
    const cold = { ...FACTS, cacheMinutes: -1, nextCostUsd: 0.9 }

    // Act / Assert
    expect(line('classic', cold)).toBe('khala · khala ● · ❄ cache cold · next msg ~$0.90 · session $0.06 · saved ~18k tok/wk (est.)')
    expect(line('pager', cold)).toContain('uh-oh! cache cold · next $0.90 · session $0.06')
    expect(line('pager', cold, 200, 'pt-BR')).toContain('uh-oh! cache frio · próx $0,90 · sessão $0,06')
    for (const style of BAR_STYLES) {
      expect(line(style, { ...cold, cacheMinutes: 3 }, 300)).not.toMatch(/0[.,]90|\.90/)
      expect(line(style, cold, 300)).toMatch(/0[.,]90|\.90/)
      // With the cache part turned off, no alert at all.
      expect(line(style, { ...cold, parts: ['project', 'cost', 'saved'] }, 300)).not.toMatch(/0[.,]90|\.90|cold|c0ld/)
    }
  })

  test('pt-BR: each style speaks Portuguese, with the decimal comma where it shows cents', () => {
    // Arrange
    const cold = { ...FACTS, cacheMinutes: -1 }
    const team = { ...FACTS, parts: [...BAR_PARTS], sharing: true, rank: 2 }

    // Act / Assert
    expect(line('classic', FACTS, 200, 'pt-BR')).toBe('khala · khala ● · cache 3m · sessão $0,06 · poupou ~18k tok/sem (est.)')
    expect(buttons('classic', FACTS, 'pt-BR')).toEqual(['resumir', 'recomeçar', 'bifurcar'])
    expect(line('win95', FACTS, 200, 'pt-BR')).toBe('▣ khala.exe │ ⌂ khala ● │ ◷ 3 min │ ¢ 0,06 │ ⇣ 18k')
    expect(line('win95', { ...FACTS, costUsd: 0.004 }, 200, 'pt-BR')).toContain('¢ <0,01')
    expect(line('win95', { ...FACTS, lit: true }, 300, 'pt-BR')).toContain('⌕ parece que você está procurando uma decisão do time.')
    expect(line('mainframe', cold, 200, 'pt-BR')).toContain('◷ frio')
    expect(line('hacker', cold, 200, 'pt-BR')).toContain('◷ fr10')
    expect(line('classic', cold, 200, 'pt-BR')).toContain('❄ cache frio')
    expect(line('classic', team, 300, 'pt-BR')).not.toContain('∞ time')
    expect(line('mainframe', { ...team, sharing: false }, 300, 'pt-BR')).toContain('  ⊘ só  ')
    expect(line('win95', { ...FACTS, up: false }, 200, 'pt-BR')).toContain('⌂ khala ○ fora')
    expect(line('mirc', FACTS, 200, 'pt-BR')).toContain('sessão $0,06 ::: poupou ~18k tok/sem (est.)')
    expect(line('mirc', cold, 200, 'pt-BR')).toContain('*cache frio*')
    expect(buttons('matrix', { ...FACTS, lit: true }, 'pt-BR')[1]).toBe('pílula vermelha')
    expect(buttons('messenger', { ...FACTS, lit: true }, 'pt-BR')[1]).toBe('chamar atenção')
    expect(line('messenger', { ...FACTS, who: WHO }, 200, 'pt-BR')).toContain('ana (acme) diz:')
    expect(buttons('avalanche', FACTS, 'pt-BR')).toEqual(['«resumir»', '«recomeçar»', '«bifurcar»'])
  })
})

describe('folder and branch in every style', () => {
  test('every style shows folder + branch as they came (outside the lowercase), before the project', () => {
    // Arrange
    const here = { ...FACTS, folder: '~/…/nodejs/Portal', branch: 'feat/KHALA-12' }

    // Act / Assert
    expect(line('classic', here, 300)).toContain('khala · ~/…/nodejs/Portal (feat/KHALA-12) · khala ●')
    expect(line('mainframe', here, 300)).toContain('ready ▏ ~/…/nodejs/Portal ⎇ feat/KHALA-12  ⌂ khala ●')
    expect(line('hacker', here, 300)).toContain('─[~/…/nodejs/Portal@feat/KHALA-12]─[⌂ kh4l4 ●]')
    expect(line('win95', here, 300)).toContain('│ ~/…/nodejs/Portal ⎇ feat/KHALA-12 │ ⌂ khala ●')
    expect(line('mirc', here, 300)).toContain('(~/…/nodejs/Portal@feat/KHALA-12)')
    for (const style of BAR_STYLES) {
      const text = line(style, here, 300)
      expect(text).toContain('~/…/nodejs/Portal')
      // The canonical order (BAR_PARTS): the folder comes before the project in every style.
      expect(text.indexOf('~/…/nodejs/Portal')).toBeLessThan(text.search(/khala ●|kh4l4 ●/))
    }
    // Without a repository: only the folder.
    expect(line('classic', { ...here, branch: null }, 300)).toContain('khala · ~/…/nodejs/Portal · khala ●')
  })

  test('short of space: the folder leaves before everything (the Khala 95 helper even before it)', () => {
    // Arrange
    const here = { ...FACTS, folder: '~/…/nodejs/portal', branch: 'main' }
    for (const style of BAR_STYLES) {
      // Act
      const full = line(style, here, 300)
      const less = line(style, here, full.length - 1)

      // Assert
      expect(full).toContain('~/…/nodejs/portal')
      expect(less).not.toContain('~/…/nodejs/portal')
      expect(less).toMatch(/18k/)
    }
    const tip = { ...here, lit: true }
    const all = line('win95', tip, 300)
    const one = line('win95', tip, all.length - 1)
    expect(one).toContain('~/…/nodejs/portal')
    expect(one).not.toContain('looks like')
  })
})

describe('bar parts, sharing and ranking (portal Preferences)', () => {
  // The API's default for someone who never chose: every part.
  const TEAM: BarFacts = { ...FACTS, parts: [...BAR_PARTS], sharing: true, rank: 2 }

  // The same texts as the Preferences preview (web/src/features/preferences/constants.ts, SPECS).
  test('the original 4 styles draw the ranking like the portal preview; sharing with the team says nothing', () => {
    // Arrange / Act
    const hacker = styledBar('hacker', TEAM, 300, 'en').segments

    // Assert
    expect(line('classic', TEAM, 300)).toBe('khala · khala ● · cache 3m · session $0.06 · saved ~18k tok/wk (est.) · 🏆 #2')
    expect(line('mainframe', TEAM, 300)).toBe('ready ▏ ⌂ khala ●  ◷ 3m  ¢ .06  ⇣ 18k  ♛ #2')
    expect(line('hacker', TEAM, 300)).toBe('┌[k}{4l4]─[⌂ kh4l4 ●]─[◷ 3m]─[$.06]─[⇣ 18k pwn3d]─[#2 3l1t3]')
    expect(line('win95', TEAM, 300)).toBe('▣ khala.exe │ ⌂ khala ● │ ◷ 3 min │ ¢ 0.06 │ ⇣ 18k │ 🏆 #2')
    for (const style of BAR_STYLES) expect(line(style, TEAM, 300)).not.toMatch(/∞/)
    expect(hacker.find(seg => seg.text === '#2 3l1t3')?.color).toBe('#ff4fd8')
  })

  test('isolated: each style marks it with ⊘, like the preview', () => {
    // Arrange
    const alone = { ...TEAM, sharing: false }

    // Act / Assert
    expect(line('classic', alone, 300)).toContain(' · ⊘ solo · ')
    expect(line('mainframe', alone, 300)).toContain('  ⊘ solo  ')
    expect(line('hacker', alone, 300)).toContain('─[⊘ l0n3r]─')
    expect(line('win95', alone, 300)).toContain(' │ ⊘ solo │ ')
    for (const style of BAR_STYLES) expect(line(style, alone, 300)).toMatch(/⊘/)
  })

  test('a part turned off disappears; with no part at all only the brand stays', () => {
    for (const style of BAR_STYLES) {
      // Arrange / Act / Assert
      expect(line(style, { ...TEAM, parts: ['cache'] }, 300)).toMatch(/3/)
      expect(line(style, { ...TEAM, parts: ['cache'] }, 300)).not.toMatch(/khala ●|kh4l4 ●|∞|#2|\.06|0,06|18k/)
    }
    expect(line('classic', { ...TEAM, parts: [] }, 300)).toBe('khala')
    expect(line('mainframe', { ...TEAM, parts: [] }, 300)).toBe('ready ▏ ')
    // The savings go only when the person turns the part off.
    expect(line('classic', { ...TEAM, parts: BAR_PARTS.filter(part => part !== 'saved') }, 300)).not.toContain('saved')
    expect(line('classic', TEAM, 300)).toContain('saved ~18k tok/wk (est.) · 🏆 #2')
  })

  test('a chosen part without data does not show: sharing unknown, outside the ranking', () => {
    for (const style of BAR_STYLES) {
      // Arrange / Act
      const unknown = line(style, { ...TEAM, sharing: null, rank: null }, 300)

      // Assert
      expect(unknown).not.toMatch(/∞|⊘|#\d|🏆/)
      expect(unknown).toMatch(/3/)
    }
  })

  test('no choice from the API (null): the usual bar, without sharing and ranking, with the savings', () => {
    for (const style of BAR_STYLES) {
      // Arrange / Act / Assert
      expect(line(style, { ...FACTS, parts: null, sharing: true, rank: 2 }, 300)).toBe(line(style, FACTS, 300))
    }
    expect(LEGACY_PARTS).not.toContain('sharing')
    expect(LEGACY_PARTS).not.toContain('rank')
    expect(LEGACY_PARTS).toContain('saved')
  })

  test('short of space: sharing, ranking, cost, project and who leave in that order; the savings last', () => {
    // Arrange: isolated, so the sharing part shows (and the ranking is drawn as if it were known).
    const all = { ...TEAM, who: WHO, sharing: false }
    const widths: string[] = []
    let columns = line('classic', all, 300).length
    // Act: tighten one column at a time and keep each distinct line.
    while (columns > 0) {
      const now = line('classic', all, columns)
      if (widths[widths.length - 1] !== now) widths.push(now)
      columns -= 1
    }
    const gone = (word: RegExp) => widths.findIndex(text => !word.test(text))

    // Assert
    expect(gone(/⊘ solo/)).toBeLessThan(gone(/🏆/))
    expect(gone(/🏆/)).toBeLessThan(gone(/\$0\.06/))
    expect(gone(/\$0\.06/)).toBeLessThan(gone(/khala ●/))
    expect(gone(/khala ●/)).toBeLessThan(gone(/ana@acme/))
    expect(gone(/ana@acme/)).toBeLessThan(gone(/saved/))
    expect(widths[widths.length - 1]).toContain('cache 3m')
  })
})

describe('the plugin version (no longer a part of the line: /khala debug says it)', () => {
  test('a "version" part chosen on the portal draws nothing, in every style', () => {
    for (const style of BAR_STYLES) {
      // Arrange / Act / Assert
      expect(line(style, { ...FACTS, parts: [...BAR_PARTS] }, 300)).not.toMatch(/v\d/)
    }
  })
})

describe('the credential rules', () => {
  test('credentialPair follows the hooks rule: the URL comes with the key, never from another file', () => {
    // Arrange
    const onlyUrl = 'KHALA_URL=http://other-host\n'
    const keyed = 'KHALA_API_KEY=k-file\nKHALA_URL=http://file:4\n'

    // Act / Assert: the environment wins; without a URL there it falls back to the default.
    expect(credentialPair({ envKey: 'k-env', envUrl: 'http://env:1', files: [keyed] })).toEqual({ key: 'k-env', url: 'http://env:1' })
    expect(credentialPair({ envKey: 'k-env', files: ['KHALA_URL=http://file:3\n'] })).toEqual({ key: 'k-env', url: 'https://console.khala.p4f.app/api' })
    // From a file: the first one with a key decides, and only its URL counts.
    expect(credentialPair({ files: [onlyUrl, keyed] })).toEqual({ key: 'k-file', url: 'http://file:4' })
    expect(credentialPair({ files: [onlyUrl, 'KHALA_API_KEY=k-file\n'] })).toEqual({ key: 'k-file', url: 'https://console.khala.p4f.app/api' })
    // A file key never follows the environment URL (a project settings.json can set it).
    expect(credentialPair({ envUrl: 'https://evil.example', files: [keyed] })).toEqual({ key: 'k-file', url: 'http://file:4' })
    expect(credentialPair({ envUrl: 'https://evil.example', files: ['KHALA_API_KEY=k-file\n'] })).toEqual({ key: 'k-file', url: 'https://console.khala.p4f.app/api' })
    // A raw Claude Code placeholder counts as absent, also in a file: the next one decides.
    expect(credentialPair({ files: ['KHALA_API_KEY=${KHALA_API_KEY}\nKHALA_URL=http://a\n', keyed] })).toEqual({ key: 'k-file', url: 'http://file:4' })
    expect(credentialPair({ envKey: '${KHALA_API_KEY}', files: [''] })).toBeNull()
    expect(credentialPair({ files: [] })).toBeNull()
  })

  test('envFileValue reads one key from a .env, quotes stripped', () => {
    // Arrange / Act / Assert
    expect(envFileValue('A=1\nKHALA_URL="http://k:5001"\n', 'KHALA_URL')).toBe('http://k:5001')
    expect(envFileValue('KHALA_URL=\n', 'KHALA_URL')).toBeNull()
    expect(envFileValue('', 'KHALA_URL')).toBeNull()
    // A repeated line: the last one wins, as in the hooks (env-fallback.js).
    expect(envFileValue('KHALA_URL=http://a\nKHALA_URL=http://b\n', 'KHALA_URL')).toBe('http://b')
  })

  test('projectEnvAllowed accepts only 1 or true', () => {
    // Arrange / Act / Assert
    expect(projectEnvAllowed('1')).toBe(true)
    expect(projectEnvAllowed('true')).toBe(true)
    expect(projectEnvAllowed('0')).toBe(false)
    expect(projectEnvAllowed('yes')).toBe(false)
    expect(projectEnvAllowed(undefined)).toBe(false)
  })

  test('Connect pure pieces: the clock decides when to poll, the key is masked', () => {
    // Arrange
    const waiting = { stage: 'waiting', userCode: 'X', link: 'l', deviceCode: 'd', url: 'u', expiresAt: 100, nextPollAt: 50, interval: 5 } as const

    // Act / Assert
    expect(loginStep(null, 0)).toBe('idle')
    expect(loginStep(waiting, 10)).toBe('wait')
    expect(loginStep(waiting, 60)).toBe('poll')
    expect(loginStep(waiting, 100)).toBe('expired')
    expect(maskKey('p4f_live_abcdef')).toBe('p4f_live_…')
    expect(maskKey('sk-ant-secretvalue')).toBe('…')
    expect(unwrap('{"data":{"status":"approved"}}')).toEqual({ status: 'approved' })
    expect(unwrap('not json')).toBeNull()
    expect(needsLogin('none')).toBe(true)
    expect(needsLogin('env')).toBe(false)
    expect(needsLogin(null)).toBe(false)
  })
})

describe('the bar next to its buttons', () => {
  // Every part on, someone signed in and a folder: the widest bar each style draws.
  const FULL: BarFacts = { ...FACTS, who: WHO, folder: '~/…/p4f/khala', branch: 'main', parts: [...BAR_PARTS], sharing: true, rank: 2 }
  const width = (texts: string[]) => texts.reduce((n, text) => n + text.length, 0)

  // Below 72 columns some styles (avalanche in pt-BR with a cold cache first) cannot fit even
  // their shortest line next to two buttons: the known floor of a very narrow terminal.
  test('in every style, language and state, the line and the buttons shown fit from 72 columns up', () => {
    for (const style of BAR_STYLES) {
      for (const locale of ['en', 'pt-BR'] as const) {
        for (const lit of [false, true]) {
          for (const columns of [72, 76, 80, 84, 88, 90, 100, 120, 160]) {
            // Arrange / Act
            const facts = { ...FULL, lit, cacheMinutes: lit ? -1 : 59 }
            const { styled, showFork } = styledWithButtons(style, facts, columns, locale)
            const buttons = [styled.compact, styled.handoff, ...(showFork ? [styled.fork] : [])]

            // Assert
            const used = width(styled.segments.map(seg => seg.text)) + width(buttons) + buttons.length * BUTTON_CHROME_COLUMNS
            expect({ style, locale, lit, columns, used: used <= columns }).toEqual({ style, locale, lit, columns, used: true })
          }
        }
      }
    }
  })

  test('a button turned off takes no room: fork stays and more phrases fit, and what shows still fits', () => {
    const PHRASES = ['status', 'next step', 'tests']
    for (const style of BAR_STYLES) {
      let moreFit = false
      for (let columns = 72; columns <= 200; columns += 2) {
        // Arrange / Act
        const all = styledWithButtons(style, FULL, columns, 'en', null, BUTTON_CHROME_COLUMNS, null, PHRASES)
        const off = styledWithButtons(style, FULL, columns, 'en', null, BUTTON_CHROME_COLUMNS, null, PHRASES, ['restart', 'fork'])
        const none = styledWithButtons(style, FULL, columns, 'en', null, BUTTON_CHROME_COLUMNS, 'update 9.9.9', [], [])

        // Assert
        if (all.showFork) expect({ style, columns, fork: off.showFork }).toEqual({ style, columns, fork: true })
        expect(off.phraseCount).toBeGreaterThanOrEqual(all.phraseCount)
        if (off.phraseCount > all.phraseCount) moreFit = true
        const shown = [off.styled.handoff, ...(off.showFork ? [off.styled.fork] : []), ...PHRASES.slice(0, off.phraseCount)]
        const used = width(off.styled.segments.map(seg => seg.text)) + width(shown) + shown.length * BUTTON_CHROME_COLUMNS
        expect({ style, columns, fits: used <= columns }).toEqual({ style, columns, fits: true })
        expect(none.showFork).toBe(false)
        const usedNone = width(none.styled.segments.map(seg => seg.text)) + 'update 9.9.9'.length + BUTTON_CHROME_COLUMNS
        expect({ style, columns, fits: usedNone <= columns }).toEqual({ style, columns, fits: true })
      }
      expect({ style, moreFit }).toEqual({ style, moreFit: true })
    }
  })

  test('in the desktop app (pills), every style still fits from 72 columns up', () => {
    for (const style of BAR_STYLES) {
      for (const locale of ['en', 'pt-BR'] as const) {
        for (const columns of [72, 80, 90, 100, 120, 160]) {
          // Arrange / Act
          const { styled, showFork } = styledWithButtons(style, FULL, columns, locale, null, PILL_CHROME_COLUMNS)
          const buttons = [styled.compact, styled.handoff, ...(showFork ? [styled.fork] : [])]

          // Assert
          const used = width(styled.segments.map(seg => seg.text)) + width(buttons) + buttons.length * PILL_CHROME_COLUMNS
          expect({ style, locale, columns, used: used <= columns }).toEqual({ style, locale, columns, used: true })
        }
      }
    }
  })

  test('the desktop app keeps the project and the path that the terminal premise cut', () => {
    // Arrange: the widths the desktop app reported in a narrow and in a wide window.
    const text = (columns: number, chrome: number) =>
      styledWithButtons('mainframe', FULL, columns, 'en', null, chrome).styled.segments.map(seg => seg.text).join('')

    // Act / Assert: narrow, the project comes back; wide, the path too.
    expect(text(88, BUTTON_CHROME_COLUMNS)).not.toContain('khala ●')
    expect(text(88, PILL_CHROME_COLUMNS)).toContain('khala ●')
    expect(text(130, BUTTON_CHROME_COLUMNS)).not.toContain('~/…/p4f/khala')
    expect(text(130, PILL_CHROME_COLUMNS)).toContain('~/…/p4f/khala')
  })

  test('the chrome follows CLAUDE_CODE_ENTRYPOINT: border in the terminal, pill elsewhere', () => {
    // Arrange / Act / Assert
    expect(buttonChrome(undefined)).toBe(BUTTON_CHROME_COLUMNS)
    expect(buttonChrome('cli')).toBe(BUTTON_CHROME_COLUMNS)
    expect(buttonChrome(' ')).toBe(BUTTON_CHROME_COLUMNS)
    expect(buttonChrome('claude-desktop')).toBe(PILL_CHROME_COLUMNS)
    expect(buttonChrome('claude-vscode')).toBe(PILL_CHROME_COLUMNS)
  })

  test('fork shows when there is room and leaves first when there is not', () => {
    // Arrange / Act / Assert
    expect(styledWithButtons('classic', FULL, 160, 'en').showFork).toBe(true)
    expect(styledWithButtons('avalanche', { ...FULL, lit: true, cacheMinutes: -1 }, 76, 'pt-BR').showFork).toBe(false)
    expect(styledWithButtons('avalanche', FULL, 160, 'en').showFork).toBe(true)
  })

  test('review buttons: phrases leave first, then fork, then the skills; the alerts stay, and what shows fits', () => {
    const PHRASES = ['status', 'tests']
    const REVIEWS = { alerts: '3 alerts', skills: '5 new skills' }
    for (const style of BAR_STYLES) {
      for (const chrome of [BUTTON_CHROME_COLUMNS, PILL_CHROME_COLUMNS]) {
        const seen = new Set<string>()
        for (let columns = 40; columns <= 260; columns += 2) {
          // Arrange / Act
          const got = styledWithButtons(style, FULL, columns, 'en', null, chrome, null, PHRASES, undefined, REVIEWS)
          seen.add(`${got.phraseCount}/${got.showFork}/${got.showSkills}`)

          // Assert
          if (!got.showSkills) continue
          const names = [got.styled.compact, got.styled.handoff, REVIEWS.alerts, REVIEWS.skills, ...(got.showFork ? [got.styled.fork] : []), ...PHRASES.slice(0, got.phraseCount)]
          const used = width(got.styled.segments.map(seg => seg.text)) + width(names) + names.length * chrome
          expect({ style, columns, fits: used <= columns }).toEqual({ style, columns, fits: true })
        }
        const order = ['0/false/false', '0/false/true', '0/true/true', '1/true/true', '2/true/true']
        expect([...seen]).toEqual(order)
      }
    }
  })

  test('alerts and update: when both do not fit, update waits, then the alerts leave; the bar is never wider than without them', () => {
    const BOTH = ['summarize', 'restart'] as const
    const used = (got: ReturnType<typeof styledWithButtons>) => {
      const names = [got.styled.compact, got.styled.handoff, ...(got.showAlerts ? ['3 alerts'] : []), ...(got.showUpdate ? ['update 0.36.0'] : [])]
      return width(got.styled.segments.map(seg => seg.text)) + width(names) + names.length * BUTTON_CHROME_COLUMNS
    }
    const seen = new Set<string>()
    for (const style of BAR_STYLES) {
      for (const lit of [false, true]) {
        for (let columns = 60; columns <= 200; columns += 2) {
          // Arrange / Act
          const facts = { ...FULL, lit, cacheMinutes: lit ? -1 : 59 }
          const bar = (alerts: string | null) => styledWithButtons(style, facts, columns, 'en', null, BUTTON_CHROME_COLUMNS, 'update 0.36.0', [], BOTH, { alerts, skills: null })
          const got = bar('3 alerts')
          seen.add(`${got.showAlerts}/${got.showUpdate}`)

          // Assert
          expect({ style, lit, columns, fits: used(got) <= Math.max(columns, used(bar(null))) }).toEqual({ style, lit, columns, fits: true })
        }
      }
    }
    expect([...seen].sort()).toEqual(['false/true', 'true/false', 'true/true'])
  })

  test('without anything to review the bar is the one of before', () => {
    const none = styledWithButtons('classic', FULL, 100, 'en', null, BUTTON_CHROME_COLUMNS, null, [], undefined, { alerts: null, skills: null })
    expect(none).toEqual(styledWithButtons('classic', FULL, 100, 'en'))
    expect(none.showSkills).toBe(false)
  })

  test('phrase buttons leave from the last one, then fork; update stays', () => {
    for (const style of BAR_STYLES) {
      for (const chrome of [BUTTON_CHROME_COLUMNS, PILL_CHROME_COLUMNS]) {
        // Arrange
        const names = ['status', 'next step', 'tests']
        const update = 'update 99.0.1'
        const at = (columns: number) => styledWithButtons(style, FULL, columns, 'en', null, chrome, update, names)

        // Act: from a wide window to a narrow one.
        const steps = Array.from({ length: 281 }, (_, i) => at(320 - i))

        // Assert
        expect({ style, chrome, wide: steps[0]?.phraseCount, narrow: steps.at(-1)?.phraseCount }).toEqual({ style, chrome, wide: 3, narrow: 0 })
        steps.forEach(({ styled, showFork, phraseCount }, i) => {
          const before = steps[i - 1]
          if (before) expect(phraseCount).toBeLessThanOrEqual(before.phraseCount)
          if (phraseCount === 0) return
          // Any phrase on the bar: fork is there too, and everything fits.
          const buttons = [styled.compact, styled.handoff, styled.fork, update, ...names.slice(0, phraseCount)]
          expect(showFork).toBe(true)
          expect(width(styled.segments.map(seg => seg.text)) + width(buttons) + buttons.length * chrome).toBeLessThanOrEqual(320 - i)
        })
      }
    }
  })

  test('without phrases the bar is the same as before', () => {
    for (const columns of [60, 80, 120, 200]) {
      // Arrange / Act / Assert
      expect(styledWithButtons('classic', FULL, columns, 'en', null, BUTTON_CHROME_COLUMNS, null, [])).toEqual(styledWithButtons('classic', FULL, columns, 'en'))
    }
  })

  test('while a button works, its busy text takes the buttons room, in every style and language', () => {
    for (const style of BAR_STYLES) {
      for (const locale of ['en', 'pt-BR'] as const) {
        for (const key of ['busyCompact', 'busyHandoff', 'busyFork'] as const) {
          // Arrange
          const busy = barText(locale)(key)

          // Act
          const { styled, showFork } = styledWithButtons(style, FULL, 80, locale, busy)

          // Assert
          expect(showFork).toBe(false)
          expect({ style, locale, key, fits: width(styled.segments.map(seg => seg.text)) + busy.length + 1 <= 80 }).toEqual({ style, locale, key, fits: true })
        }
      }
    }
  })
})

describe('the fork command', () => {
  test('cd into the project folder, then claude with the file read by cat; quotes stay one word', () => {
    // Arrange / Act / Assert
    expect(forkCommand('/home/dev/.khala/tmp/fork-ab.md', '/home/dev/apps/portal')).toBe(
      `cd '/home/dev/apps/portal' && claude "$(cat '/home/dev/.khala/tmp/fork-ab.md')"`,
    )
    expect(forkCommand("/tmp/o'neil.md", null)).toBe(`claude "$(cat '/tmp/o'\\''neil.md')"`)
    // A path that tries to break out of the quotes stays data.
    expect(forkCommand("/tmp/x'; rm -rf ~; '.md", "/work/a'b")).toBe(`cd '/work/a'\\''b' && claude "$(cat '/tmp/x'\\''; rm -rf ~; '\\''.md')"`)
  })

  test('the forked session is told to wait, in both languages', () => {
    // Arrange / Act / Assert
    expect(forkMessage('  - Goal: x  ', 'en')).toBe('Forked from another chat, which goes on by itself:\n\n- Goal: x\n\nDo not continue that work on your own: say in one line what you have, then wait for the instruction.')
    expect(forkMessage('- Goal: x', 'pt-BR')).toContain('espere a instrução')
  })
})

describe("the bar's sentences", () => {
  test('the debug line says version, credential source, context, cache and the last restart, never the key', () => {
    // Arrange / Act
    const said = debugLine({ version: 'v0.1.0', credential: 'env', percent: 38, cache: 'cache 42m', ttl: '1h', handoff: 'none' }, 'en')
    const unread = debugLine({ version: '?', credential: 'none', percent: null, cache: null, ttl: '1h', handoff: 'done' }, 'en')

    // Assert
    expect(said).toBe('Khala v0.1.0 | credential: environment | context: 38% | cache: cache 42m (TTL 1h) | last restart: none this session | prism this session: ~0 tok')
    expect(debugLine({ version: 'v0.1.0', credential: 'env', percent: 38, cache: null, ttl: '1h', handoff: 'none', prism: 15_196 }, 'en')).toContain('prism this session: ~15k tok')
    expect(unread).toContain('credential: none — run /khala:login | context: not read yet | cache: no reply yet')
    expect(unread).toContain('last restart: done: chat cleared and summary sent')
  })

  test('the debug line in pt-BR', () => {
    // Arrange / Act
    const said = debugLine({ version: 'v0.1.0', credential: 'machine', percent: null, cache: 'cache 42m', ttl: '1h', handoff: 'none' }, 'pt-BR')

    // Assert
    expect(said).toBe('Khala v0.1.0 | credencial: credencial da máquina | contexto: ainda não lido | cache: cache 42m (TTL 1h) | último recomeço: nenhum nesta sessão | prisma nesta sessão: ~0 tok')
  })

  test('the handoff message carries the text and the instruction to continue', () => {
    // Arrange / Act / Assert
    expect(handoffMessage('  - Goal: X  ', 'en')).toContain('Handoff from the previous chat:\n\n- Goal: X\n\nContinue with the next step.')
    expect(handoffMessage('  - Objetivo: X  ', 'pt-BR')).toContain('Handoff do chat anterior:\n\n- Objetivo: X\n\nContinue com o próximo passo.')
  })

  test('the connected toast tells whether a project .env hides the key here', () => {
    // Arrange / Act / Assert
    expect(connectedNote(false, 'en')).toBe('It applies to every project on this machine, from the next message.')
    expect(connectedNote(true, 'en')).toContain("this project's .env has another KHALA_API_KEY, which wins here")
    expect(connectedNote(false, 'pt-BR')).toBe('Vale para todo projeto desta máquina, já na próxima mensagem.')
    expect(connectedNote(true, 'pt-BR')).toContain('o .env deste projeto tem outra KHALA_API_KEY, que vence aqui')
  })
})

describe('the bar of a restricted project', () => {
  test('replaces the line in every style and locale with the warning', () => {
    // Arrange
    const facts: BarFacts = { ...FACTS, restricted: true }

    // Act / Assert
    for (const style of BAR_STYLES) {
      expect(line(style, facts, 200, 'pt-BR')).toBe('restrito · sem acesso: peça a um admin · nada desta sessão é guardado')
      expect(line(style, facts, 200, 'en')).toBe('restricted · no access: ask an admin · nothing from this session is saved')
    }
  })

  test('without the flag the bar stays as it was', () => {
    expect(line('classic')).toContain('saved')
  })
})
