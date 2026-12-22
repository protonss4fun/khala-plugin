import {
  DROP,
  fitSegments,
  isCold,
  mePart,
  only,
  plainSocial,
  savedTokensText,
  shortCost,
  shortName,
  socialParts,
  coldNextPart,
  wherePart,
} from './bar-style-kit'
import type { BarFacts, Segment, StyledBar, T } from './bar-style-kit'

/**
 * The bar styles from the IRC-script era and geek culture: mirc, bbs, avalanche, ninja,
 * matrix, messenger (the MSN years) and pager (the ICQ years). Homages to the look of the time,
 * with no product names or logos. Pure: no engine here.
 *
 * Keep them in step with the portal preview (Preferences,
 * `web/src/features/preferences/constants.ts`, `SPECS`) in the khala repository.
 */

/**
 * The project as an IRC channel: "#khala ●", "#khala ○" (Khala down, with or without a project,
 * like the original styles), or null with nothing known.
 */
function channel(f: BarFacts, prefix = '#'): string | null {
  const name = shortName(f.projectId || 'khala')
  if (f.up === false) return `${prefix}${name} ○`
  if (!f.projectId && !f.up) return null
  return `${prefix}${name}${f.up ? ' ●' : ''}`
}

/** "cache 59m" / "cache <1m"; the cold case is each style's own; null before a response. */
function warmCache(f: BarFacts): string | null {
  if (f.cacheMinutes === null || f.cacheMinutes < 0) return null
  return `cache ${f.cacheMinutes === 0 ? '<1' : f.cacheMinutes}m`
}

/** The cache part: warm text in `warm` colour, or the style's cold segment. */
function cachePart(f: BarFacts, cold: Segment, warm?: Segment): Segment | null {
  if (isCold(f)) return cold
  const text = warmCache(f)
  return text ? { color: warm?.color, bold: warm?.bold, text } : null
}

// mIRC: the 16-colour palette on a dark screen, "-=[khala]=-", nicks in <>, ":::" between fields.
const MIRC = { gray: '#6b7280', dim: '#4b5563', teal: '#2dd4bf', yellow: '#facc15', cyan: '#67e8f9', green: '#4ade80', red: '#f87171', pink: '#f472b6', orange: '#fb923c', light: '#9ca3af' }

export function mircBar(f: BarFacts, columns: number, t: T): StyledBar {
  const project = channel(f)
  const social = socialParts(f, plainSocial(t, MIRC.light))
  const segments = fitSegments(
    [{ text: '-=[', color: MIRC.gray }, { text: 'Khala', color: MIRC.teal, bold: true }, { text: ']=- ', color: MIRC.gray }],
    [
      mePart(f, label => ({ text: `<${label}>`, color: MIRC.yellow })),
      wherePart(f, branch => `@${branch}`, text => `(${text})`, MIRC.light),
      { segment: only(f, 'project', project ? { text: project, color: f.up === false ? MIRC.red : MIRC.cyan } : null), drop: DROP.project },
      social.sharing,
      { segment: only(f, 'cache', cachePart(f, { text: t('mircCold'), color: MIRC.red, bold: true }, { text: '', color: MIRC.green })) },
      coldNextPart(f, t, MIRC.red),
      { segment: only(f, 'cost', shortCost(f, t) ? { text: shortCost(f, t) as string, color: MIRC.pink } : null), drop: DROP.cost },
      { segment: only(f, 'saved', { text: t('savedShort', { tokens: savedTokensText(f) }), color: MIRC.orange, bold: true }), drop: DROP.saved },
      social.rank,
    ],
    { text: ' ::: ', color: MIRC.dim },
    [{ text: ' =-', color: MIRC.gray }],
    columns,
  )
  return {
    segments,
    base: {},
    dimWhenWarm: false,
    compact: `[${t('compactButton')}]`,
    handoff: f.lit ? `[*${t('restartButton')}*]` : `[${t('restartButton')}]`,
    fork: `[${t('forkButton')}]`,
  }
}

// BBS: the blue band of an ANSI door screen, "▓▒░" shading, "║" between fields.
const BBS = { band: '#1e1e8f', cyan: '#67e8f9', yellow: '#fde047', indigo: '#818cf8', light: '#c7d2fe', white: '#ffffff', alarm: '#b91c1c' }

export function bbsBar(f: BarFacts, columns: number, t: T): StyledBar {
  const project = channel(f, '')
  const social = socialParts(f, plainSocial(t, BBS.light))
  const segments = fitSegments(
    [{ text: '▓▒░ ', color: BBS.cyan }],
    [
      mePart(f, label => ({ text: label, color: BBS.yellow, bold: true })),
      wherePart(f, branch => `·${branch}`, text => text, BBS.light),
      { segment: only(f, 'project', project ? { text: project, color: BBS.white, bold: true } : null), drop: DROP.project },
      social.sharing,
      { segment: only(f, 'cache', cachePart(f, { text: t('bbsCold'), color: BBS.white, backgroundColor: BBS.alarm, bold: true }, { text: '', color: BBS.white })) },
      coldNextPart(f, t, BBS.white),
      { segment: only(f, 'cost', shortCost(f, t) ? { text: shortCost(f, t) as string, color: BBS.white } : null), drop: DROP.cost },
      { segment: only(f, 'saved', { text: t('savedShort', { tokens: savedTokensText(f) }), color: BBS.yellow, bold: true }), drop: DROP.saved },
      social.rank,
    ],
    { text: ' ║ ', color: BBS.indigo },
    [{ text: ' ░▒▓', color: BBS.cyan }],
    columns,
  )
  return {
    segments,
    base: { color: BBS.white, backgroundColor: BBS.band },
    dimWhenWarm: false,
    compact: t('compactButton'),
    handoff: f.lit ? `▶ ${t('restartButton')}` : t('restartButton'),
    fork: t('forkButton'),
  }
}

// Avalanche: ice on deep navy, the "¸.·´¯" waves of the old scripts, «» around names, ¤ between.
const ICE = { wave: '#7dd3fc', white: '#ffffff', frost: '#e0f2fe', pale: '#bae6fd', blue: '#93c5fd', sky: '#38bdf8', lilac: '#c4b5fd' }

export function avalancheBar(f: BarFacts, columns: number, t: T): StyledBar {
  const project = channel(f, '')
  const social = socialParts(f, plainSocial(t, ICE.pale))
  const cost = shortCost(f, t)
  const segments = fitSegments(
    [{ text: '¸.·´¯[', color: ICE.wave }, { text: ' Khala ', color: ICE.white, bold: true }, { text: ']¯`·.¸ ', color: ICE.wave }],
    [
      mePart(f, label => ({ text: `«${label}»`, color: ICE.frost })),
      wherePart(f, branch => `@${branch}`, text => `«${text}»`, ICE.blue),
      { segment: only(f, 'project', project ? { text: `«${project}»`, color: ICE.pale } : null), drop: DROP.project },
      social.sharing,
      { segment: only(f, 'cache', cachePart(f, { text: t('avalancheCold'), color: ICE.white, bold: true }, { text: '', color: ICE.frost })) },
      coldNextPart(f, t, ICE.white),
      { segment: only(f, 'cost', cost ? { text: cost, color: ICE.lilac } : null), drop: DROP.cost },
      { segment: only(f, 'saved', { text: t('savedShort', { tokens: savedTokensText(f) }), color: ICE.white, bold: true }), drop: DROP.saved },
      social.rank,
    ],
    { text: ' ¤ ', color: ICE.sky },
    [],
    columns,
  )
  return {
    segments,
    base: {},
    dimWhenWarm: false,
    compact: `«${t('compactButton')}»`,
    handoff: `«${t('restartButton')}»`,
    fork: `«${t('forkButton')}»`,
  }
}

// Ninja: black and blood red, "»»» khala «««" and "×" between fields.
const NINJA = { red: '#ef4444', blood: '#7f1d1d', white: '#ffffff', rose: '#fca5a5', gray: '#a3a3a3', paper: '#f5f5f5' }

export function ninjaBar(f: BarFacts, columns: number, t: T): StyledBar {
  const project = channel(f, '')
  const social = socialParts(f, plainSocial(t, NINJA.gray))
  const cost = shortCost(f, t)
  const segments = fitSegments(
    [{ text: '»»» Khala «««', color: NINJA.red, bold: true }, { text: ' ×÷· ', color: NINJA.blood }],
    [
      mePart(f, label => ({ text: label, color: NINJA.white })),
      wherePart(f, branch => `@${branch}`, text => text, NINJA.gray),
      { segment: only(f, 'project', project ? { text: project, color: NINJA.rose } : null), drop: DROP.project },
      social.sharing,
      { segment: only(f, 'cache', cachePart(f, { text: t('ninjaCold'), color: NINJA.red, bold: true }, { text: '', color: NINJA.paper })) },
      coldNextPart(f, t, NINJA.red),
      { segment: only(f, 'cost', cost ? { text: cost, color: NINJA.paper } : null), drop: DROP.cost },
      { segment: only(f, 'saved', { text: t('savedShort', { tokens: savedTokensText(f) }), color: NINJA.red, bold: true }), drop: DROP.saved },
      social.rank,
    ],
    { text: ' × ', color: NINJA.blood },
    [],
    columns,
  )
  return {
    segments,
    base: {},
    dimWhenWarm: false,
    compact: `»${t('compactButton')}«`,
    handoff: `»${t('restartButton')}«`,
    fork: `»${t('forkButton')}«`,
  }
}

// Matrix: digital rain on black, half-width katakana at the edges, the red pill when restart lights up.
const RAIN = { green: '#00ff41', dim: '#0f6b2a', bright: '#b6ffc8', mid: '#3ddc6a', red: '#ff3b3b' }

export function matrixBar(f: BarFacts, columns: number, t: T): StyledBar {
  const project = channel(f, '')
  const social = socialParts(f, plainSocial(t, RAIN.mid))
  const cost = shortCost(f, t)
  const segments = fitSegments(
    [{ text: 'ｱ ﾊ ﾐ ', color: RAIN.dim }],
    [
      mePart(f, label => ({ text: t('matrixWake', { who: label }), color: RAIN.bright, bold: true })),
      wherePart(f, branch => `@${branch}`, text => text, RAIN.mid),
      { segment: only(f, 'project', project ? { text: project } : null), drop: DROP.project },
      social.sharing,
      { segment: only(f, 'cache', cachePart(f, { text: t('matrixCold'), color: RAIN.red, bold: true })) },
      coldNextPart(f, t, RAIN.red),
      { segment: only(f, 'cost', cost ? { text: cost } : null), drop: DROP.cost },
      { segment: only(f, 'saved', { text: t('savedShort', { tokens: savedTokensText(f) }), color: RAIN.bright, bold: true }), drop: DROP.saved },
      social.rank,
    ],
    { text: ' ░ ', color: RAIN.dim },
    [{ text: ' ﾘ ｸ ｦ', color: RAIN.dim }],
    columns,
  )
  return {
    segments,
    base: { color: RAIN.green },
    dimWhenWarm: false,
    compact: t('compactButton'),
    handoff: f.lit ? t('matrixLit') : t('restartButton'),
    fork: t('forkButton'),
  }
}

// Messenger (the MSN years): a pale blue window, a status dot, "ana (acme) says:" and the nudge.
const MSN = { ink: '#1e3a5f', paper: '#eaf3fc', online: '#2e8b57', away: '#d97706', navy: '#0b3d91', muted: '#5b7fa6', rule: '#7aa7d6', warn: '#b45309' }

export function messengerBar(f: BarFacts, columns: number, t: T): StyledBar {
  const cold = isCold(f)
  const project = channel(f, '')
  const social = socialParts(f, plainSocial(t, MSN.muted))
  const cost = shortCost(f, t)
  const nick = (label: string, org: string | null, user: string) => (org ? `${user} (${org})` : label)
  const segments = fitSegments(
    [{ text: '● ', color: cold ? MSN.away : MSN.online, bold: true }],
    [
      mePart(f, (label, who) => ({ text: t(cold ? 'messengerAway' : 'messengerSays', { who: nick(label, who.org, who.user) }), color: MSN.navy, bold: true })),
      wherePart(f, branch => `@${branch}`, text => text, MSN.muted),
      { segment: only(f, 'project', project ? { text: t('messengerAt', { name: project }), color: MSN.navy } : null), drop: DROP.project },
      social.sharing,
      { segment: only(f, 'cache', cachePart(f, { text: t('messengerCold'), color: MSN.warn, bold: true })) },
      coldNextPart(f, t, MSN.warn),
      { segment: only(f, 'cost', cost ? { text: cost } : null), drop: DROP.cost },
      { segment: only(f, 'saved', { text: `${t('savedShort', { tokens: savedTokensText(f) })} (:`, color: MSN.navy, bold: true }), drop: DROP.saved },
      social.rank,
    ],
    { text: ' | ', color: MSN.rule },
    [],
    columns,
  )
  return {
    segments,
    base: { color: MSN.ink, backgroundColor: MSN.paper },
    dimWhenWarm: false,
    compact: t('compactButton'),
    handoff: f.lit ? t('messengerLit') : t('restartButton'),
    fork: t('forkButton'),
  }
}

// Pager (the ICQ years): a pale green window, a flower status, a user number and "uh-oh!".
const PAGER = { ink: '#1f2d12', paper: '#f3f7ee', online: '#3f8f1f', alarm: '#c2410c', muted: '#6b7f57', rule: '#9fb98a', bold: '#2f6b16' }

export function pagerBar(f: BarFacts, columns: number, t: T): StyledBar {
  const cold = isCold(f)
  const project = channel(f, '')
  const social = socialParts(f, plainSocial(t, PAGER.muted))
  const cost = shortCost(f, t)
  const segments = fitSegments(
    [{ text: '✿ ', color: cold ? PAGER.alarm : PAGER.online, bold: true }],
    [
      mePart(f, label => ({ text: label, bold: true })),
      wherePart(f, branch => `@${branch}`, text => text, PAGER.muted),
      { segment: only(f, 'project', project ? { text: project } : null), drop: DROP.project },
      social.sharing,
      { segment: only(f, 'cache', cachePart(f, { text: t('pagerCold'), color: PAGER.alarm, bold: true }, { text: '', color: PAGER.online })) },
      coldNextPart(f, t, PAGER.alarm),
      { segment: only(f, 'cost', cost ? { text: cost } : null), drop: DROP.cost },
      { segment: only(f, 'saved', { text: t('savedShort', { tokens: savedTokensText(f) }), color: PAGER.bold, bold: true }), drop: DROP.saved },
      social.rank,
    ],
    { text: ' · ', color: PAGER.rule },
    [],
    columns,
  )
  return {
    segments,
    base: { color: PAGER.ink, backgroundColor: PAGER.paper },
    dimWhenWarm: false,
    compact: t('compactButton'),
    handoff: t('restartButton'),
    fork: t('forkButton'),
  }
}
