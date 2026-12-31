import { cacheMinutesText, costLabel, projectLabel, savedLabel, sessionCostLabel } from './bar-format'
import { BAR_BUTTONS } from './bar-format'
import type { BarButton, BarStyle } from './bar-format'
import { barText } from './bar-messages'
import type { Locale } from './bar-i18n'
import {
  coldNextPart,
  DROP,
  fitSegments,
  isCold,
  leet,
  mePart,
  only,
  retroCache,
  retroProject,
  savedTokensText,
  shortName,
  socialParts,
  wherePart,
} from './bar-style-kit'
import type { BarFacts, StyledBar, T } from './bar-style-kit'
import { avalancheBar, bbsBar, matrixBar, messengerBar, mircBar, ninjaBar, pagerBar } from './bar-styles-irc'

export { fitSegments, leet, PROJECT_NAME_MAX, shortName } from './bar-style-kit'
export type { BarFacts, Segment, StyledBar } from './bar-style-kit'

/**
 * The bar styles a developer picks on the portal. The first four are the originals (classic,
 * mainframe, hacker, win95); the rest come from the IRC-script era and geek culture
 * (`bar-styles-irc.ts`). Each writes the same facts its own way; `styledBar` is the one entry
 * point. Pure: no engine here.
 */

function classicBar(f: BarFacts, columns: number, t: T, locale: Locale): StyledBar {
  const seg = (text: string | null) => (text ? { text } : null)
  const social = socialParts(f, { team: { text: t('team') }, alone: { text: t('alone') }, rank: n => ({ text: `🏆 #${n}` }) })
  const segments = fitSegments(
    [],
    [
      { segment: { text: 'Khala' } },
      mePart(f, label => ({ text: label })),
      wherePart(f, branch => ` (${branch})`),
      { segment: only(f, 'project', seg(projectLabel(f.projectId ? shortName(f.projectId) : null, f.up, locale))), drop: DROP.project },
      social.sharing,
      { segment: only(f, 'cache', seg(cacheMinutesText(f.cacheMinutes, locale))) },
      { segment: only(f, 'cache', seg(isCold(f) ? costLabel(f.nextCostUsd ?? null, locale) : null)), drop: DROP.cost },
      { segment: only(f, 'cost', seg(sessionCostLabel(f.costUsd, locale))), drop: DROP.cost },
      { segment: only(f, 'saved', { text: savedLabel(f.savedTokens ?? 0, locale) }), drop: DROP.saved },
      social.rank,
    ],
    { text: ' · ' },
    [],
    columns,
  )
  return { segments, base: {}, dimWhenWarm: true, compact: t('compactButton'), handoff: t('restartButton'), fork: t('forkButton') }
}

// The green phosphor of the IBM 3270; a cold cache turns amber (the screen's "alarm").
const GREEN = '#33ff66'
const AMBER = '#ffb000'

/** The mainframe's ¢: ".06", "<.01", "1.20". */
function mainframeCents(usd: number): string {
  if (usd < 0.01) return '<.01'
  return usd < 1 ? `.${Math.round(usd * 100).toString().padStart(2, '0')}` : usd.toFixed(2)
}

function mainframeBar(f: BarFacts, columns: number, t: T): StyledBar {
  const name = shortName(f.projectId || 'khala').toUpperCase()
  const project = retroProject(f, name, { text: `⌂ ${name} ○ OFF` })
  const cache = retroCache(f, { text: t('mainframeCold'), color: AMBER, bold: true }, 'M')
  const social = socialParts(f, { team: { text: t('mainframeTeam') }, alone: { text: t('mainframeAlone') }, rank: n => ({ text: `♛ #${n}` }) })
  const segments = fitSegments(
    [{ text: 'READY ▏ ' }],
    [
      mePart(f, label => ({ text: label })),
      wherePart(f, branch => ` ⎇ ${branch}`),
      { segment: only(f, 'project', project), drop: DROP.project },
      social.sharing,
      { segment: only(f, 'cache', cache) },
      coldNextPart(f, t, AMBER),
      { segment: only(f, 'cost', f.costUsd === null ? null : { text: `¢ ${mainframeCents(f.costUsd)}` }), drop: DROP.cost },
      { segment: only(f, 'saved', { text: `⇣ ${savedTokensText(f).toUpperCase()}` }), drop: DROP.saved },
      social.rank,
    ],
    // 3270 fields separated by a wide space: with a single one, "● ◷ 58M ¢ .05" turns into soup.
    { text: '  ' },
    [],
    columns,
  )
  return {
    segments,
    base: { color: GREEN },
    dimWhenWarm: false,
    compact: `PF3 ${t('compactButton')}`,
    handoff: `PF4 ${t('restartButton')}`,
    fork: `PF5 ${t('forkButton')}`,
  }
}

// The neon of a 90s hacker movie, in a two-bracket prompt frame.
const MAGENTA = '#ff4fd8'
const CYAN = '#33ffff'
const RED = '#ff5555'
// The frame in a dim tone: it separates without competing with the values.
const HACKER_DIM = '#8a7fa8'

/** The hacker's dollars: "$.06", "$<.01", "$1.20", in magenta. */
function hackerCost(usd: number | null) {
  if (usd === null) return null
  return { text: usd < 0.01 ? '$<.01' : `$${usd.toFixed(2).replace(/^0/, '')}`, color: MAGENTA }
}

function hackerBar(f: BarFacts, columns: number, t: T): StyledBar {
  const name = leet(shortName(f.projectId || 'khala'))
  const project = retroProject(f, name, { text: `⌂ ${name} 0ffl1n3`, color: RED }, CYAN)
  const cache = retroCache(f, { text: t('hackerCold'), color: RED, bold: true }, 'm')
  const social = socialParts(f, {
    team: { text: '∞ h1v3', color: CYAN },
    alone: { text: '⊘ l0n3r', color: CYAN },
    rank: n => ({ text: `#${n} 3l1t3`, color: MAGENTA }),
  })
  const segments = fitSegments(
    [{ text: '┌[K}{4L4]', color: MAGENTA }, { text: '─[', color: HACKER_DIM }],
    [
      mePart(f, label => ({ text: leet(label), color: CYAN })),
      wherePart(f, branch => `@${branch}`),
      { segment: only(f, 'project', project), drop: DROP.project },
      social.sharing,
      { segment: only(f, 'cache', cache) },
      coldNextPart(f, t, RED),
      { segment: only(f, 'cost', hackerCost(f.costUsd)), drop: DROP.cost },
      { segment: only(f, 'saved', { text: `⇣ ${savedTokensText(f)} pwn3d`, color: CYAN }), drop: DROP.saved },
      social.rank,
    ],
    { text: ']─[', color: HACKER_DIM },
    [{ text: ']', color: HACKER_DIM }],
    columns,
  )
  return {
    segments,
    base: { color: '#e5e5e5' },
    dimWhenWarm: false,
    compact: `<${leet(t('compactButton'))}>`,
    handoff: `<${leet(t('restartButton'))}>`,
    fork: `<${leet(t('forkButton'))}>`,
  }
}

// Windows 95 grey, a navy title bar and the helper nobody called.
const WIN_GRAY = '#c0c0c0'
const WIN_NAVY = '#000080'
const WIN_MAROON = '#800000'

/** The win95 cents, with the locale's decimal separator: "¢ 0.06" / "¢ 0,06", "¢ <0.01". */
function win95Cost(usd: number | null, t: T): string | null {
  if (usd === null) return null
  const separator = t('decimalSeparator')
  return usd < 0.01 ? `¢ <0${separator}01` : `¢ ${usd.toFixed(2).replace('.', separator)}`
}

function win95Bar(f: BarFacts, columns: number, t: T): StyledBar {
  const name = shortName(f.projectId || 'khala')
  const project = retroProject(f, name, { text: `⌂ ${t('projectDown', { name })}` })
  const cache = retroCache(f, { text: t('win95Cold'), color: WIN_MAROON, bold: true }, ' min')
  const cost = win95Cost(f.costUsd, t)
  const social = socialParts(f, { team: { text: t('team') }, alone: { text: t('alone') }, rank: n => ({ text: `🏆 #${n}` }) })
  const segments = fitSegments(
    [{ text: '▣ Khala.exe', color: '#ffffff', backgroundColor: WIN_NAVY }, { text: ' │ ' }],
    [
      mePart(f, label => ({ text: label })),
      wherePart(f, branch => ` ⎇ ${branch}`),
      { segment: only(f, 'project', project), drop: DROP.project },
      social.sharing,
      { segment: only(f, 'cache', cache) },
      coldNextPart(f, t, WIN_MAROON),
      { segment: only(f, 'cost', cost ? { text: cost } : null), drop: DROP.cost },
      { segment: only(f, 'saved', { text: `⇣ ${savedTokensText(f)}` }), drop: DROP.saved },
      social.rank,
      // The tip only when restart lights up, and it is the first to go when space runs short.
      { segment: f.lit ? { text: t('win95Tip'), color: WIN_NAVY } : null, drop: -1 },
    ],
    { text: ' │ ' },
    [],
    columns,
  )
  return {
    segments,
    base: { color: '#000000', backgroundColor: WIN_GRAY },
    dimWhenWarm: false,
    compact: t('compactButton'),
    handoff: t('restartButton'),
    fork: t('forkButton'),
  }
}

type StyleOf = (facts: BarFacts, columns: number, t: T, locale: Locale) => StyledBar

/** Each style's renderer; classic is the fallback for an unknown style (a newer API). */
const STYLES: Record<BarStyle, StyleOf> = {
  classic: classicBar,
  mainframe: mainframeBar,
  hacker: hackerBar,
  win95: win95Bar,
  mirc: mircBar,
  bbs: bbsBar,
  avalanche: avalancheBar,
  ninja: ninjaBar,
  matrix: matrixBar,
  messenger: messengerBar,
  pager: pagerBar,
}

function barOf(style: BarStyle | null | undefined, facts: BarFacts, columns: number, locale: Locale): StyledBar {
  const render = (style && Object.prototype.hasOwnProperty.call(STYLES, style) ? STYLES[style] : null) ?? classicBar
  return render(facts, columns, barText(locale), locale)
}

// What a button takes besides its label (border, padding and the gap), in columns: a premise,
// not a measurement (two buttons with 14 columns of labels used to fit in 28 + a margin).
export const BUTTON_CHROME_COLUMNS = 8
// Outside the terminal (desktop app, editors) the buttons are narrow pills in a proportional
// font: in the desktop app a 13-letter label took about 13 columns, plus the gap. Reserving the
// terminal's 8 there cut the path, the project and the ranking with a third of the row empty.
export const PILL_CHROME_COLUMNS = 2
// The terminal entrypoints, as `session-summary.js` reads them (unset = the plain CLI).
const TERMINAL_ENTRYPOINTS = new Set(['', 'cli'])

/** Is this session in the terminal, by its `CLAUDE_CODE_ENTRYPOINT`? */
export const isTerminal = (entrypoint: string | null | undefined): boolean => TERMINAL_ENTRYPOINTS.has(String(entrypoint ?? '').trim())

/** What a button takes besides its label, by `CLAUDE_CODE_ENTRYPOINT`: the terminal's, or a pill's. */
export function buttonChrome(entrypoint: string | null | undefined): number {
  return isTerminal(entrypoint) ? BUTTON_CHROME_COLUMNS : PILL_CHROME_COLUMNS
}

// The least the line keeps for its own text when nothing else fits.
const MIN_TEXT_COLUMNS = 20

const lineWidth = (bar: StyledBar) => bar.segments.reduce((n, seg) => n + seg.text.length, 0)
const roomOf = (labels: string[], chrome: number) => labels.reduce((n, label) => n + label.length + chrome, 0)

/** The labels of the review buttons; null when there is nothing to review. */
export type ReviewLabels = { alerts: string | null; skills: string | null }
const NO_REVIEWS: ReviewLabels = { alerts: null, skills: null }

/** The line, and which of the buttons that may leave show next to it. */
export type FittedBar = { styled: StyledBar; showFork: boolean; showSkills: boolean; showAlerts: boolean; showUpdate: boolean; phraseCount: number }

/**
 * The bar fitted next to its buttons. While a button works, its busy text takes their place.
 * Otherwise the line is cut to leave room for the three buttons; when even the shortest line of
 * the style and the three do not fit, fork (the newest button) leaves before the bar breaks in two.
 * `chrome`: what each button takes besides its label (`buttonChrome`). `update`: the label of the
 * update button while there is a newer plugin; it keeps its place, and fork leaves before it.
 * `phrases`: the names of the person's phrase buttons; they leave first, from the last one, then fork.
 * `turnedOn`: summarize, restart and fork as the person chose them on the portal; one turned off takes no room.
 * `reviews`: the labels of what waits for an admin. The skills leave after fork. When the alerts and update do not fit
 * together, update waits; the alerts leave last, when the bar would break in two with them.
 */
export function styledWithButtons(
  style: BarStyle | null | undefined,
  facts: BarFacts,
  columns: number,
  locale: Locale,
  busy: string | null = null,
  chrome: number = BUTTON_CHROME_COLUMNS,
  update: string | null = null,
  phrases: string[] = [],
  turnedOn: readonly BarButton[] = BAR_BUTTONS,
  reviews: ReviewLabels = NO_REVIEWS,
): FittedBar {
  if (busy) {
    const styled = styledBar(style, facts, Math.max(MIN_TEXT_COLUMNS, columns - busy.length - 1), locale)
    return { styled, showFork: false, showSkills: false, showAlerts: false, showUpdate: false, phraseCount: 0 }
  }
  const labels = styledBar(style, facts, columns, locale)
  const on = (button: BarButton, label: string) => (turnedOn.includes(button) ? [label] : [])
  const some = (isShown: boolean, label: string | null) => (isShown && label ? [label] : [])
  // What shows, from everything to the least: the first that fits wins.
  const all = { showFork: turnedOn.includes('fork'), showSkills: reviews.skills !== null, showAlerts: reviews.alerts !== null, showUpdate: update !== null }
  const noFork = { ...all, showFork: false }
  const noSkills = { ...noFork, showSkills: false }
  const steps = [
    ...phrases.map((_, i) => ({ ...all, phraseCount: phrases.length - i })),
    ...[all, noFork, noSkills, ...(all.showAlerts ? [{ ...noSkills, showUpdate: false }, { ...noSkills, showAlerts: false }] : [])].map(shown => ({ ...shown, phraseCount: 0 })),
  ]
  let last: FittedBar | undefined
  for (const step of steps) {
    const names = [
      ...on('summarize', labels.compact),
      ...on('restart', labels.handoff),
      ...some(step.showAlerts, reviews.alerts),
      ...some(step.showSkills, reviews.skills),
      ...some(step.showFork, labels.fork),
      ...some(step.showUpdate, update),
      ...phrases.slice(0, step.phraseCount),
    ]
    const room = roomOf(names, chrome)
    last = { ...step, styled: styledBar(style, facts, Math.max(MIN_TEXT_COLUMNS, columns - room), locale) }
    if (lineWidth(last.styled) + room <= columns) return last
  }
  return last as FittedBar
}

/**
 * The bar in the chosen style. An unknown style (a newer API) falls back to classic.
 * Everything comes out lowercase, in every style, text and buttons: the bar stays quiet next
 * to the prompt, and capitals shout (the owner's request).
 */
export function styledBar(style: BarStyle | null | undefined, facts: BarFacts, columns: number, locale: Locale): StyledBar {
  const bar = barOf(style, facts, columns, locale)
  // A restricted project: the warning replaces the line, so it cannot be dropped to fit.
  const segments = facts.restricted ? [{ text: barText(locale)('restricted') }] : bar.segments
  return {
    ...bar,
    // Path and branch are data (like the login code): they stay as they came.
    segments: segments.map(seg => (seg.verbatim ? seg : { ...seg, text: seg.text.toLowerCase() })),
    compact: bar.compact.toLowerCase(),
    handoff: bar.handoff.toLowerCase(),
    fork: bar.fork.toLowerCase(),
  }
}
