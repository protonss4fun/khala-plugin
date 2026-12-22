import { cacheAlert, formatTokens, LEGACY_PARTS, whoLabel } from './bar-format'
import type { BarPart, Who } from './bar-format'
import type { BarKey } from './bar-messages'
import type { Translate } from './bar-i18n'

/**
 * What every bar style shares: the facts it draws, the segment and bar shapes, and the small
 * helpers (fitting the line, leet, short names, the common parts). Pure: no engine here.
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
  /** `cacheMinutesLeft`: null before the first response, -1 cold. The cache part shows only as an alert (`cacheAlert`). */
  cacheMinutes: number | null
  /** What the session cost so far, at list price (`sessionCost`); null before a reading or with a model outside the table. */
  costUsd: number | null
  /** What the next message costs to resend the context; shown only next to a cold cache. */
  nextCostUsd?: number | null
  /** What memory saved this person this week (`/ranking` `me.savedTokens`); null = not known (isolated, not read yet): the part leaves. */
  savedTokens: number | null
  /** Restart is lit (the chat is heavy, or it went cold with context to reread). */
  lit: boolean
  /** The parts chosen on the portal; null/absent = `LEGACY_PARTS` (the usual bar). */
  parts?: readonly BarPart[] | null
  /** Sharing with the team (∞) or isolated (⊘); null/absent = the part disappears. */
  sharing?: boolean | null
  /** Position in the weekly ranking; null/absent = the part disappears (isolated or no savings). */
  rank?: number | null
  /** Who is signed in (GET /me); null/absent = the part disappears. */
  who?: Who | null
  /** The project is restricted for this person: the line is the warning, in every style. */
  restricted?: boolean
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

/** The bar ready to draw: the pieces, the base colour and the labels of the three buttons. */
export type StyledBar = {
  segments: Segment[]
  base: { color?: string; backgroundColor?: string }
  /** Classic: the line is dimmed with a warm cache and lights up when it goes cold. */
  dimWhenWarm: boolean
  /** /compact in place. */
  compact: string
  /** A clean chat with a summary (the handoff); its label may change when it lights up. */
  handoff: string
  /** A new session with a summary; this one stays as it is. */
  fork: string
}

export type Part = { segment: Segment | null; drop?: number }
export type T = Translate<BarKey>

/**
 * The order parts leave in when the line is short: folder first, then sharing (changes little),
 * ranking (the portal shows it whole), cost, project, who, and the savings last. The cache
 * alert never leaves.
 */
export const DROP = Object.freeze({ folder: 0, sharing: 0.5, rank: 1, cost: 1.5, project: 2, me: 2.5, saved: 3 })

/** Was the part chosen? Without a choice from the API, the usual bar applies. */
const shows = (f: BarFacts, part: BarPart) => (f.parts ?? LEGACY_PARTS).includes(part)

/**
 * Is there something to show for the part now? The cache only as an alert (under 5 minutes, or cold),
 * the week's savings only once known; the rest whenever it has a value.
 */
function due(f: BarFacts, part: BarPart): boolean {
  if (part === 'cache') return cacheAlert(f.cacheMinutes)
  if (part === 'saved') return typeof f.savedTokens === 'number'
  return true
}

/** The part, if chosen and due; else null (it leaves the line). */
export function only<V>(f: BarFacts, part: BarPart, value: V | null): V | null {
  return shows(f, part) && due(f, part) ? value : null
}

/** Sharing and ranking: each style's texts, the same as the portal preview's SPECS. */
export type SocialText = { team: Segment; alone: Segment; rank: (n: number) => Segment }

/**
 * The sharing and ranking parts, already filtered by the choice and by what is known. Sharing with
 * the team is the usual state and says nothing: only "isolated" shows.
 */
export function socialParts(f: BarFacts, t: SocialText): { sharing: Part; rank: Part } {
  const sharing = f.sharing === false ? t.alone : null
  const rank = typeof f.rank === 'number' && f.rank > 0 ? t.rank(f.rank) : null
  return { sharing: { segment: only(f, 'sharing', sharing), drop: DROP.sharing }, rank: { segment: only(f, 'rank', rank), drop: DROP.rank } }
}

/** The usual sharing and ranking words ("∞ team", "⊘ solo", "🏆 #2"), in one colour. */
export function plainSocial(t: T, color?: string): SocialText {
  return {
    team: { text: t('team'), color },
    alone: { text: t('alone'), color },
    rank: n => ({ text: `🏆 #${n}`, color }),
  }
}

/** Who is signed in as a part: the style's segment for "ana@acme", or nothing. */
export function mePart(f: BarFacts, render: (label: string, who: Who) => Segment): Part {
  const label = whoLabel(f.who)
  return { segment: only(f, 'me', label && f.who ? render(label, f.who) : null), drop: DROP.me }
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

/** "~/…/nodejs/portal ⎇ main": folder and branch, as data (outside the lowercase). */
export function whereText(f: BarFacts, branchMark: (branch: string) => string): string | null {
  if (!f.folder) return null
  return f.branch ? `${f.folder}${branchMark(f.branch)}` : f.folder
}

/** Folder + branch as a part: the style wraps the text; it stays verbatim (data). */
export function wherePart(f: BarFacts, branchMark: (branch: string) => string, wrap: (text: string) => string = text => text, color?: string): Part {
  const text = whereText(f, branchMark)
  return { segment: only(f, 'folder', text ? { text: wrap(text), verbatim: true, color } : null), drop: DROP.folder }
}

/** Is the cache cold (gone past its TTL)? */
export const isCold = (f: BarFacts) => f.cacheMinutes !== null && f.cacheMinutes < 0

/** The cache minutes of the retro styles: "◷ 59m", "◷ <1m", or the style's cold segment. */
export function retroCache(f: BarFacts, cold: Segment, unit: string): Segment | null {
  if (f.cacheMinutes === null) return null
  if (f.cacheMinutes < 0) return cold
  return { text: `◷ ${f.cacheMinutes === 0 ? '<1' : f.cacheMinutes}${unit}` }
}

/** The project of the retro styles: the style's offline segment, "⌂ name ●", "⌂ name", or null when nothing is known. */
export function retroProject(f: BarFacts, name: string, down: Segment, color?: string): Segment | null {
  if (f.up === false) return down
  if (!f.projectId && !f.up) return null
  const text = `⌂ ${name}${f.up ? ' ●' : ''}`
  return color ? { text, color } : { text }
}

/** "18k": the week's savings (0 included once known). */
export const savedTokensText = (f: BarFacts) => formatTokens(f.savedTokens ?? 0)

/** Dollars with the locale's decimal separator: "1.23" / "1,23". */
const usdText = (usd: number, t: T) => usd.toFixed(2).replace('.', t('decimalSeparator'))

/** The session's cost in the newer styles: "session $1.23" / "sessão $1,23", "session <$0.01"; null before a reading. */
export function shortCost(f: BarFacts, t: T): string | null {
  if (f.costUsd === null) return null
  if (f.costUsd < 0.01) return t('sessionUnderCent')
  return t('sessionCost', { usd: usdText(f.costUsd, t) })
}

/**
 * Next to a cold cache, what the next message costs to resend the whole context: "next $0.90" /
 * "próx $0,90". Only while cold, and only with the cache part chosen; it goes with the cost when short.
 */
export function coldNextPart(f: BarFacts, t: T, color?: string): Part {
  const usd = isCold(f) ? f.nextCostUsd : null
  const text = typeof usd === 'number' ? (usd < 0.01 ? t('nextShortUnderCent') : t('nextShort', { usd: usdText(usd, t) })) : null
  return { segment: only(f, 'cache', text ? { text, color } : null), drop: DROP.cost }
}
