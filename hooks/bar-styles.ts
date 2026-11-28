import { cacheMinutesText, costLabel, formatTokens, LEGACY_PARTS, memoryLabel, projectLabel, savedLabel } from './bar-format'
import type { BarPart, BarStyle } from './bar-format'
import { barText } from './bar-messages'
import type { BarKey } from './bar-messages'
import type { Locale, Translate } from './bar-i18n'

/**
 * The four bar styles a developer picks on the portal (classic, mainframe, hacker, win95). Each
 * writes the same facts its own way; `styledBar` is the one entry point. Pure: no engine here.
 */

/** What the bar knows now, raw, for each style to write its own way. */
export type BarFacts = {
  /** The current folder, already short (`shortPath`); null before the first read. */
  folder?: string | null
  /** The git branch of the current folder; null outside a repository. */
  branch?: string | null
  projectId: string | null
  /** Did Khala answer /health/ready? null before the first check. */
  up: boolean | null
  /** `cacheMinutesLeft`: null before the first response, -1 cold. */
  cacheMinutes: number | null
  costUsd: number | null
  memory: 'fact' | 'hint' | 'none' | null
  savedTokens: number
  /** The Handoff is lit (the chat is heavy, or it went cold with context to reread). */
  lit: boolean
  /** The parts chosen on the portal; null/absent = `LEGACY_PARTS` (the usual bar). */
  parts?: readonly BarPart[] | null
  /** Sharing with the team (∞) or isolated (⊘); null/absent = the part disappears. */
  sharing?: boolean | null
  /** Position in the weekly ranking; null/absent = the part disappears (isolated or no savings). */
  rank?: number | null
}

/** One piece of the line, in the style's colour. */
export type Segment = {
  text: string
  color?: string
  backgroundColor?: string
  bold?: boolean
  /** Data that is not rewritten (path, branch): it stays out of the bar's lowercase. */
  verbatim?: boolean
}

/** The bar ready to draw: the pieces, the base colour and the labels of the two buttons. */
export type StyledBar = {
  segments: Segment[]
  base: { color?: string; backgroundColor?: string }
  /** Classic: the line is dimmed with a warm cache and lights up when it goes cold. */
  dimWhenWarm: boolean
  compact: string
  handoff: string
}

type Part = { segment: Segment | null; drop?: number }
type T = Translate<BarKey>

/** Was the part chosen? Without a choice from the API, the usual bar applies. */
const shows = (f: BarFacts, part: BarPart) => (f.parts ?? LEGACY_PARTS).includes(part)

/** The part, if chosen; else null (it leaves the line). */
function only<V>(f: BarFacts, part: BarPart, value: V | null): V | null {
  return shows(f, part) ? value : null
}

/** Sharing and ranking: each style's texts, the same as the portal preview's SPECS. */
type SocialText = { team: Segment; alone: Segment; rank: (n: number) => Segment }

/**
 * The new parts, already filtered by the choice and by what is known. Short of space, the
 * order they leave in is folder, sharing (changes little), savings, ranking (the portal shows
 * it whole), cost, project.
 */
function socialParts(f: BarFacts, t: SocialText): { sharing: Part; rank: Part } {
  const sharing = typeof f.sharing === 'boolean' ? (f.sharing ? t.team : t.alone) : null
  const rank = typeof f.rank === 'number' && f.rank > 0 ? t.rank(f.rank) : null
  return { sharing: { segment: only(f, 'sharing', sharing), drop: 0.5 }, rank: { segment: only(f, 'rank', rank), drop: 1.5 } }
}

/**
 * Cuts like `fitParts`, but with coloured pieces: drops parts in `drop` order until the line
 * (prefix, parts with the separator, suffix) fits the columns. A part without `drop` stays.
 */
export function fitSegments(prefix: Segment[], parts: Part[], separator: Segment, suffix: Segment[], columns: number): Segment[] {
  let kept = parts.filter((p): p is { segment: Segment; drop?: number } => p.segment !== null)
  const fixed = [...prefix, ...suffix].reduce((n, seg) => n + seg.text.length, 0)
  const width = () => fixed + kept.reduce((n, p) => n + p.segment.text.length, 0) + Math.max(0, kept.length - 1) * separator.text.length
  const order = kept.filter(p => p.drop !== undefined).sort((a, b) => (a.drop ?? 0) - (b.drop ?? 0))
  for (const victim of order) {
    if (width() <= columns) break
    kept = kept.filter(p => p !== victim)
  }
  const body = kept.flatMap((p, i) => (i === 0 ? [p.segment] : [separator, p.segment]))
  return [...prefix, ...body, ...suffix]
}

/**
 * "kh4l4": movie leet, only on a/e/o. The `i` stays: a `1` next to an `l` becomes a smudge
 * ("b1ll1ng") and the project name stops being readable.
 */
export function leet(text: string): string {
  return text.replace(/[aeo]/gi, c => ({ a: '4', e: '3', o: '0' })[c.toLowerCase()] ?? c)
}

/** How long the project name gets before it turns into "…": "acme-billing" fits, not the whole repo. */
export const PROJECT_NAME_MAX = 16

/**
 * The project name, short: above the cap it cuts at the last whole word (`-`, `_` or `.`) and
 * adds "…" ("acme-billing-services" → "acme-billing…"); with nowhere to break, it cuts flat.
 */
export function shortName(name: string, max = PROJECT_NAME_MAX): string {
  if (name.length <= max) return name
  const head = name.slice(0, max)
  const cut = Math.max(head.lastIndexOf('-'), head.lastIndexOf('_'), head.lastIndexOf('.'))
  return `${cut >= 4 ? head.slice(0, cut) : head.slice(0, max - 1)}…`
}

/** The mainframe's ¢: ".06", "<.01", "1.20". */
function mainframeCents(usd: number): string {
  if (usd < 0.01) return '<.01'
  return usd < 1 ? `.${Math.round(usd * 100).toString().padStart(2, '0')}` : usd.toFixed(2)
}

/** "~/…/nodejs/portal ⎇ main": folder and branch, as data (outside the lowercase). */
function whereText(f: BarFacts, branchMark: (branch: string) => string): string | null {
  if (!f.folder) return null
  return f.branch ? `${f.folder}${branchMark(f.branch)}` : f.folder
}

/** Folder + branch in the retro styles: `⎇` marks the branch, as in terminal prompts. */
function retroWhere(f: BarFacts): Segment | null {
  const text = whereText(f, branch => ` ⎇ ${branch}`)
  return text ? { text, verbatim: true } : null
}

/** The cache minutes of the retro styles: "◷ 59m", "◷ <1m", or the style's cold segment. */
function retroCache(f: BarFacts, cold: Segment, unit: string): Segment | null {
  if (f.cacheMinutes === null) return null
  if (f.cacheMinutes < 0) return cold
  return { text: `◷ ${f.cacheMinutes === 0 ? '<1' : f.cacheMinutes}${unit}` }
}

/** The project of the retro styles: the style's offline segment, "⌂ name ●", "⌂ name", or null when nothing is known. */
function retroProject(f: BarFacts, name: string, down: Segment, color?: string): Segment | null {
  if (f.up === false) return down
  if (!f.projectId && !f.up) return null
  const text = `⌂ ${name}${f.up ? ' ●' : ''}`
  return color ? { text, color } : { text }
}

/** What the memory gave, in the retro style's words; null before the first prompt. */
function retroMemory(f: BarFacts, words: Record<'fact' | 'hint' | 'none', string>): Segment | null {
  return f.memory ? { text: words[f.memory] } : null
}

/** The session savings of the retro styles, when the read gate saved anything. */
function retroSaved(f: BarFacts, segment: (tokens: string) => Segment): Segment | null {
  return f.savedTokens > 0 ? segment(formatTokens(f.savedTokens)) : null
}

function classicBar(f: BarFacts, columns: number, t: T, locale: Locale): StyledBar {
  const seg = (text: string | null): Segment | null => (text ? { text } : null)
  const where = whereText(f, branch => ` (${branch})`)
  const social = socialParts(f, { team: { text: t('team') }, alone: { text: t('alone') }, rank: n => ({ text: `🏆 #${n}` }) })
  const segments = fitSegments(
    [],
    [
      { segment: { text: 'Khala' } },
      // The same leaving order as before, with the folder going first.
      { segment: only(f, 'folder', where ? { text: where, verbatim: true } : null), drop: 0 },
      { segment: only(f, 'project', seg(projectLabel(f.projectId ? shortName(f.projectId) : null, f.up, locale))), drop: 3 },
      social.sharing,
      { segment: only(f, 'cache', seg(cacheMinutesText(f.cacheMinutes, locale))) },
      { segment: only(f, 'cost', seg(costLabel(f.costUsd, locale))), drop: 2 },
      { segment: only(f, 'memory', seg(memoryLabel(f.memory ? { kind: f.memory, at: 0 } : null, locale))) },
      { segment: only(f, 'saved', seg(savedLabel({ tokens: f.savedTokens, reads: 0 }, locale))), drop: 1 },
      social.rank,
    ],
    { text: ' · ' },
    [],
    columns,
  )
  return { segments, base: {}, dimWhenWarm: true, compact: t('compactButton'), handoff: 'Handoff' }
}

// The green phosphor of the IBM 3270; a cold cache turns amber (the screen's "alarm").
const GREEN = '#33ff66'
const AMBER = '#ffb000'

function mainframeBar(f: BarFacts, columns: number, t: T): StyledBar {
  const name = shortName(f.projectId || 'khala').toUpperCase()
  const project = retroProject(f, name, { text: `⌂ ${name} ○ OFF` })
  const cache = retroCache(f, { text: t('mainframeCold'), color: AMBER, bold: true }, 'M')
  const memory = retroMemory(f, { fact: '⛁ 1✓', hint: '⛁ ~', none: '⛁ –' })
  const social = socialParts(f, { team: { text: t('mainframeTeam') }, alone: { text: t('mainframeAlone') }, rank: n => ({ text: `♛ #${n}` }) })
  const segments = fitSegments(
    [{ text: 'READY ▏ ' }],
    [
      { segment: only(f, 'folder', retroWhere(f)), drop: 0 },
      { segment: only(f, 'project', project), drop: 3 },
      social.sharing,
      { segment: only(f, 'cache', cache) },
      { segment: only(f, 'cost', f.costUsd === null ? null : { text: `¢ ${mainframeCents(f.costUsd)}` }), drop: 2 },
      { segment: only(f, 'memory', memory) },
      { segment: only(f, 'saved', retroSaved(f, tokens => ({ text: `⇣ ${tokens.toUpperCase()}` }))), drop: 1 },
      social.rank,
    ],
    // 3270 fields separated by a wide space: with a single one, "● ◷ 58M ¢ .05" turns into soup.
    { text: '  ' },
    [],
    columns,
  )
  return { segments, base: { color: GREEN }, dimWhenWarm: false, compact: 'PF3⤓', handoff: 'PF4⇄' }
}

// The neon of a 90s hacker movie.
const MAGENTA = '#ff4fd8'
const CYAN = '#33ffff'
const RED = '#ff5555'
// The "::" in a dim tone: it separates without competing with the values.
const HACKER_DIM = '#8a7fa8'

/** The hacker's dollars: "$.06", "$<.01", "$1.20", in magenta. */
function hackerCost(usd: number | null): Segment | null {
  if (usd === null) return null
  return { text: usd < 0.01 ? '$<.01' : `$${usd.toFixed(2).replace(/^0/, '')}`, color: MAGENTA }
}

function hackerBar(f: BarFacts, columns: number, t: T): StyledBar {
  const name = leet(shortName(f.projectId || 'khala'))
  const project = retroProject(f, name, { text: `⌂ ${name} 0ffl1n3`, color: RED }, CYAN)
  const cache = retroCache(f, { text: t('hackerCold'), color: RED, bold: true }, 'm')
  const memory = retroMemory(f, { fact: '⛁ h1t', hint: '⛁ m4yb3', none: '⛁ m155' })
  const cost = hackerCost(f.costUsd)
  const social = socialParts(f, {
    team: { text: '∞ h1v3', color: CYAN },
    alone: { text: '⊘ l0n3r', color: CYAN },
    rank: n => ({ text: `#${n} 3l1t3`, color: MAGENTA }),
  })
  const segments = fitSegments(
    [{ text: '[K}{4L4]', color: MAGENTA }, { text: ' :: ', color: HACKER_DIM }],
    [
      { segment: only(f, 'folder', retroWhere(f)), drop: 0 },
      { segment: only(f, 'project', project), drop: 3 },
      social.sharing,
      { segment: only(f, 'cache', cache) },
      { segment: only(f, 'cost', cost), drop: 2 },
      { segment: only(f, 'memory', memory) },
      { segment: only(f, 'saved', retroSaved(f, tokens => ({ text: `⇣ ${tokens} pwn3d`, color: CYAN }))), drop: 1 },
      social.rank,
    ],
    { text: ' :: ', color: HACKER_DIM },
    [],
    columns,
  )
  return { segments, base: { color: '#e5e5e5' }, dimWhenWarm: false, compact: '<⤓>', handoff: '<⇄>' }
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
  const memory = retroMemory(f, { fact: '⛁ 1 ✓', hint: '⛁ ~', none: '⛁ –' })
  const social = socialParts(f, { team: { text: t('team') }, alone: { text: t('alone') }, rank: n => ({ text: `🏆 #${n}` }) })
  const segments = fitSegments(
    [{ text: '▣ Khala.exe', color: '#ffffff', backgroundColor: WIN_NAVY }, { text: ' │ ' }],
    [
      { segment: only(f, 'folder', retroWhere(f)), drop: 0 },
      { segment: only(f, 'project', project), drop: 3 },
      social.sharing,
      { segment: only(f, 'cache', cache) },
      { segment: only(f, 'cost', cost ? { text: cost } : null), drop: 2 },
      { segment: only(f, 'memory', memory) },
      { segment: only(f, 'saved', retroSaved(f, tokens => ({ text: `⇣ ${tokens}` }))), drop: 1 },
      social.rank,
      // The tip only when the Handoff lights up, and it is the first to go when space runs short.
      { segment: f.lit ? { text: t('win95Tip'), color: WIN_NAVY } : null, drop: -1 },
    ],
    { text: ' │ ' },
    [],
    columns,
  )
  return { segments, base: { color: '#000000', backgroundColor: WIN_GRAY }, dimWhenWarm: false, compact: '⤓', handoff: '⇄' }
}

function barOf(style: BarStyle | null | undefined, facts: BarFacts, columns: number, locale: Locale): StyledBar {
  const t = barText(locale)
  switch (style) {
    case 'mainframe':
      return mainframeBar(facts, columns, t)
    case 'hacker':
      return hackerBar(facts, columns, t)
    case 'win95':
      return win95Bar(facts, columns, t)
    default:
      return classicBar(facts, columns, t, locale)
  }
}

/**
 * The bar in the chosen style. An unknown style (a newer API) falls back to classic.
 * Everything comes out lowercase, in every style, text and buttons: the bar stays quiet next
 * to the prompt, and capitals shout (the owner's request).
 */
export function styledBar(style: BarStyle | null | undefined, facts: BarFacts, columns: number, locale: Locale): StyledBar {
  const bar = barOf(style, facts, columns, locale)
  return {
    ...bar,
    // Path and branch are data (like the login code): they stay as they came.
    segments: bar.segments.map(seg => (seg.verbatim ? seg : { ...seg, text: seg.text.toLowerCase() })),
    compact: bar.compact.toLowerCase(),
    handoff: bar.handoff.toLowerCase(),
  }
}
