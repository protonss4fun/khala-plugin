import { barText } from './bar-messages'
import type { Locale } from './bar-i18n'

/**
 * The pure pieces of the session bar: the cache clock, the next-message cost, what the command
 * hooks left (`hooks/bar-state.js`), the portal preferences read from `GET /me`, and the
 * `/health/ready` verdict. Nothing here touches the engine (`$`): that stays in `session-bar.tsx`,
 * because `claude plugin validate` does not follow `$` through an import.
 */

// ── The cache clock ───────────────────────────────────────────────────────────

// The cache lives this long after the last read or write. Until a response says which TTL it
// got, assume 1h: 99% of the writes in real Claude Code use (effortless' measurement).
export const CACHE_TTL = { '5m': 5 * 60_000, '1h': 60 * 60_000 } as const
export type CacheTtl = keyof typeof CACHE_TTL
// From here on the Handoff lights up: the chat is heavy, and every message rereads a lot of context.
export const HANDOFF_AT_PERCENT = 60

/** The TTL the response gave its cache writes, when it says. */
export function cacheTtlOf(usage: unknown): CacheTtl | undefined {
  const c = (usage as { cache_creation?: { ephemeral_1h_input_tokens?: number; ephemeral_5m_input_tokens?: number } } | null)
    ?.cache_creation
  if ((c?.ephemeral_1h_input_tokens ?? 0) > 0) return '1h'
  if ((c?.ephemeral_5m_input_tokens ?? 0) > 0) return '5m'
  return undefined
}

/** Most of the prompt came from the cache: it was still warm. */
export function mostlyCached(usage: unknown): boolean {
  const u = (usage ?? {}) as { input_tokens?: number; cache_read_input_tokens?: number; cache_creation_input_tokens?: number }
  const hit = u.cache_read_input_tokens ?? 0
  const all = hit + (u.input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0)
  return all > 0 && hit / all > 0.5
}

/**
 * The TTL after a response. When the response does not say, the cache itself tells: read back
 * after more than 5 min, it is 1h. And once 1h was seen, a short 5m write does not pull the
 * clock down (effortless showed "cold" with a warm cache because of that).
 */
export function nextTtl(current: CacheTtl, usage: unknown, sinceLastMs: number | undefined): CacheTtl {
  const said = cacheTtlOf(usage) ?? (sinceLastMs !== undefined && sinceLastMs > CACHE_TTL['5m'] && mostlyCached(usage) ? '1h' : undefined)
  if (!said || said === current) return current
  if (said === '5m' && current === '1h' && mostlyCached(usage)) return current
  return said
}

/**
 * Whole minutes the cache is still good for: null before the first response, -1 cold, 0 for
 * "under a minute". Rounds down, like effortless' clock.
 */
export function cacheMinutesLeft(expires: number, now: number): number | null {
  if (!expires) return null
  const left = expires - now
  if (left <= 0) return -1
  const minutes = Math.ceil(left / 60_000)
  return minutes <= 1 ? 0 : minutes - 1
}

/** The cache part for `cacheMinutesLeft`: "cache 42m", "cache <1m", "❄ cache cold", or null before the first response. */
export function cacheMinutesText(minutes: number | null, locale: Locale): string | null {
  const t = barText(locale)
  if (minutes === null) return null
  if (minutes < 0) return t('cacheCold')
  return minutes === 0 ? t('cacheUnderMinute') : t('cacheMinutes', { minutes })
}

/** Under this many minutes left, the cache shows on the bar: it is about to go cold. */
export const CACHE_ALERT_MINUTES = 5

/** Does the cache show? Only as an alert: under `CACHE_ALERT_MINUTES` left, or cold. Never before the first response. */
export function cacheAlert(minutes: number | null): boolean {
  return minutes !== null && minutes < CACHE_ALERT_MINUTES
}

/** What the bar writes about the cache at `now`. */
export function cacheLabel(expires: number, now: number, locale: Locale): string | null {
  return cacheMinutesText(cacheMinutesLeft(expires, now), locale)
}

/**
 * The rounded context % and the context tokens from `session.usage().context`. Without a %, it
 * comes from tokens over the window; without tokens, from the % of the window.
 */
export function contextNumbers(ctx: { percent?: number; window?: number; tokens?: number }): { percent: number; tokens: number } {
  const percent = ctx.percent || (ctx.window ? ((ctx.tokens ?? 0) / ctx.window) * 100 : 0)
  return { percent: Math.round(percent), tokens: ctx.tokens ?? Math.round((percent / 100) * (ctx.window ?? 0)) }
}

/** The Handoff lights up when the chat is heavy, or when the cache went cold with context to reread. */
export function handoffLit(percent: number | null, cold: boolean): boolean {
  if (percent === null) return false
  return percent >= HANDOFF_AT_PERCENT || (cold && percent >= 20)
}

// ── Next-message cost ─────────────────────────────────────────────────────────

/**
 * US$ per million input tokens: base price and cache read (Anthropic's table of 2026-11-03).
 * A cache write is base × 1.25 (5m TTL) or × 2 (1h TTL). Where the table has no read price, the
 * old 0.1 × base rule applies. A model outside the table → the bar does not estimate.
 */
export const MODEL_PRICES: Record<string, { input: number; cacheRead: number }> = {
  'fable-5-2': { input: 8, cacheRead: 0.2 },
  'mythos-5-2': { input: 8, cacheRead: 0.2 },
  'fable-5-1': { input: 10, cacheRead: 1 },
  'mythos-5-1': { input: 10, cacheRead: 1 },
  'fable-5': { input: 10, cacheRead: 1 },
  'opus-5-5': { input: 4, cacheRead: 0.2 },
  'opus-5': { input: 5, cacheRead: 0.5 },
  'opus-4-8': { input: 5, cacheRead: 0.5 },
  'opus-4-7': { input: 5, cacheRead: 0.5 },
  'opus-4-6': { input: 5, cacheRead: 0.5 },
  'sonnet-5-5': { input: 2, cacheRead: 0.1 },
  'sonnet-5': { input: 2, cacheRead: 0.2 },
  'sonnet-4-6': { input: 3, cacheRead: 0.3 },
  'haiku-5-5': { input: 0.1, cacheRead: 0.01 },
  'haiku-4-5': { input: 1, cacheRead: 0.1 },
}
const CACHE_WRITE_FACTOR: Record<CacheTtl, number> = { '5m': 1.25, '1h': 2 }
// Output is 5 × the base input price in every model of the table (Anthropic's list prices).
const OUTPUT_FACTOR = 5

/** The model's price, from its name as `/model` shows it ("Opus 5.5", "claude-opus-5-5[1m]"). */
export function priceOf(model: string | null | undefined): { input: number; cacheRead: number } | null {
  const name = String(model ?? '').toLowerCase().replace(/[\s.]+/g, '-')
  const m = /(fable|mythos|opus|sonnet|haiku)-(\d+)(?:-(\d{1,2})(?!\d))?/.exec(name)
  if (!m) return null
  const [, family, major, minor] = m
  // A version the table lacks (opus-5-1) does not inherit its neighbour's price: the part disappears.
  return MODEL_PRICES[minor ? `${family}-${major}-${minor}` : `${family}-${major}`] ?? null
}

/**
 * What RESENDING the context costs on the next message, in US$: the read price with a warm
 * cache; the write price when cold (the whole context is written again). It leaves out the
 * output and the new text: it is the floor, and it is what changes when the cache goes cold.
 */
export function nextTurnCost(tokens: number | null | undefined, model: string | null | undefined, cold: boolean, ttl: CacheTtl): number | null {
  const price = priceOf(model)
  if (!price || !tokens || tokens <= 0) return null
  const perMillion = cold ? price.input * CACHE_WRITE_FACTOR[ttl] : price.cacheRead
  return (tokens / 1_000_000) * perMillion
}

/** A session's tokens for one model, as the hooks leave them (`bar-state.js` `usage`). */
export type UsageMeters = { input: number; write5m: number; write1h: number; read: number; output: number }

/**
 * What the session cost so far, in US$ at list price, from its tokens per model: input, cache
 * writes (5m and 1h), cache reads and output. For a subscription it is what the same use costs on
 * the API, like the portal's "real cost". A model outside the table → null (the part disappears:
 * a partial sum would read as the whole).
 */
export function sessionCost(usage: Record<string, UsageMeters> | null | undefined): number | null {
  const models = Object.entries(usage ?? {})
  if (models.length === 0) return null
  let usd = 0
  for (const [model, m] of models) {
    const price = priceOf(model)
    if (!price) return null
    const perMillion =
      m.input * price.input +
      m.write5m * price.input * CACHE_WRITE_FACTOR['5m'] +
      m.write1h * price.input * CACHE_WRITE_FACTOR['1h'] +
      m.read * price.cacheRead +
      m.output * price.input * OUTPUT_FACTOR
    usd += perMillion / 1_000_000
  }
  return usd
}

/** "session $1.23" / "sessão $1,23"; under a cent, "session <$0.01"; null before a reading. */
export function sessionCostLabel(usd: number | null, locale: Locale): string | null {
  if (usd === null) return null
  const t = barText(locale)
  return usd < 0.01 ? t('sessionUnderCent') : t('sessionCost', { usd: usd.toFixed(2).replace('.', t('decimalSeparator')) })
}

/** "next msg ~$0.03"; under a cent, "next msg <$0.01". */
export function costLabel(usd: number | null, locale: Locale): string | null {
  if (usd === null) return null
  const t = barText(locale)
  return usd < 0.01 ? t('nextMessageUnderCent') : t('nextMessageCost', { usd: usd.toFixed(2) })
}

// ── What the hooks left (hooks/bar-state.js) ──────────────────────────────────

/** What waits for this admin on the console: how many, and the page that reviews them. */
export type Review = { pending: number; url: string }

export type SessionBar = {
  projectId: string | null
  /** What the read gate (Prism) saved this session: shown by `/khala debug`, not on the line. */
  saved: { tokens: number; reads: number }
  /** The session's tokens per model so far; absent before the first turn ends. */
  usage?: Record<string, UsageMeters>
  /** "none": the project is restricted for this person (the bar warns). Absent otherwise. */
  access?: 'none'
  /** The smart quota watches this session (quota-mod.ts). */
  quota?: true
  /** Alerts nobody reviewed yet; absent without any, or for who does not review them. */
  alerts?: Review
  /** Skill suggestions nobody decided yet; same rule. */
  skillSuggestions?: Review
}

/** Reads the session state JSON; anything odd becomes null (the bar just leaves those parts out). */
export function parseSessionBar(text: unknown): SessionBar | null {
  let raw: unknown
  try {
    raw = JSON.parse(String(text))
  } catch {
    return null
  }
  if (!raw || typeof raw !== 'object') return null
  const r = raw as { projectId?: unknown; saved?: { tokens?: unknown; reads?: unknown }; access?: unknown; quota?: unknown; usage?: unknown; alerts?: unknown; skillSuggestions?: unknown }
  const n = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? Math.floor(v) : 0)
  const usage = usageOf(r.usage, n)
  return {
    projectId: typeof r.projectId === 'string' && r.projectId ? r.projectId : null,
    saved: { tokens: n(r.saved?.tokens), reads: n(r.saved?.reads) },
    ...(r.access === 'none' ? { access: 'none' as const } : {}),
    ...(r.quota === true ? { quota: true as const } : {}),
    ...(usage ? { usage } : {}),
    ...reviewsOf(r, n),
  }
}

/** What waits for this admin; a kind with nothing usable is left out. */
function reviewsOf(raw: { alerts?: unknown; skillSuggestions?: unknown }, n: (v: unknown) => number): Pick<SessionBar, 'alerts' | 'skillSuggestions'> {
  const alerts = reviewOf(raw.alerts, n)
  const skillSuggestions = reviewOf(raw.skillSuggestions, n)
  return { ...(alerts ? { alerts } : {}), ...(skillSuggestions ? { skillSuggestions } : {}) }
}

/** One pending review of the state file (`pending-reviews.js` already checked it); anything odd → null. */
function reviewOf(raw: unknown, n: (v: unknown) => number): Review | null {
  const { pending, url } = (raw ?? {}) as { pending?: unknown; url?: unknown }
  return n(pending) > 0 && typeof url === 'string' && url ? { pending: n(pending), url } : null
}

/** The usage of the state file: known meters only, as counts; nothing usable → null. */
function usageOf(raw: unknown, n: (v: unknown) => number): Record<string, UsageMeters> | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const out: Record<string, UsageMeters> = {}
  for (const [model, value] of Object.entries(raw as Record<string, unknown>)) {
    if (!value || typeof value !== 'object') continue
    const m = value as Record<string, unknown>
    out[model] = { input: n(m.input), write5m: n(m.write5m), write1h: n(m.write1h), read: n(m.read), output: n(m.output) }
  }
  return Object.keys(out).length ? out : null
}

/** The session state file name (the same cleanup as `bar-state.js`). */
export function sessionBarFile(dir: string, sessionId: string): string {
  return `${dir.replace(/\/+$/, '')}/${sessionId.replace(/[^A-Za-z0-9_-]/g, '_') || 'nosession'}.json`
}

/** 950 → "950"; 18_400 → "18k"; 1_250_000 → "1.3M". */
export function formatTokens(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`
  if (n >= 1_000) return `${Math.round(n / 1_000)}k`
  return String(Math.round(n))
}

/** "saved ~18k tok/wk (est.)": what memory saved this person in the week, "~0" included once known. */
export function savedLabel(tokens: number, locale: Locale): string {
  return barText(locale)('saved', { tokens: formatTokens(tokens) })
}

/** "khala ●" (answered), "khala ○ offline" (did not answer), "khala" (not checked yet). */
export function projectLabel(projectId: string | null | undefined, up: boolean | null, locale: Locale): string | null {
  const name = projectId || null
  if (up === false) return barText(locale)('projectDown', { name: name ?? 'Khala' })
  if (!name) return null
  return up ? `${name} ●` : name
}

/**
 * Cuts the line to fit: drops parts in `drop` order (1 goes first) until the text fits the
 * columns. Parts without `drop` never go. The separator is " · ".
 */
export function fitParts(parts: Array<{ text: string | null; drop?: number }>, columns: number): string {
  let kept = parts.filter((p): p is { text: string; drop?: number } => Boolean(p.text))
  const width = () => kept.map(p => p.text).join(' · ').length
  const order = kept.filter(p => p.drop !== undefined).sort((a, b) => (a.drop ?? 0) - (b.drop ?? 0))
  for (const victim of order) {
    if (width() <= columns) break
    kept = kept.filter(p => p !== victim)
  }
  return kept.map(p => p.text).join(' · ')
}

// ── Portal preferences (GET /me, GET /ranking) ────────────────────────────────

/**
 * The bar styles, each developer's preference (`users.bar_style`, chosen in Preferences on the
 * portal). "classic" is the usual bar; the others are old-terminal satires that use icons in
 * place of words to fit more on the line. Mirrors the API's `BAR_STYLES`.
 */
export const BAR_STYLES = ['classic', 'mainframe', 'hacker', 'win95', 'mirc', 'bbs', 'avalanche', 'ninja', 'matrix', 'messenger', 'pager'] as const
export type BarStyle = (typeof BAR_STYLES)[number]

export const isBarStyle = (value: unknown): value is BarStyle => (BAR_STYLES as readonly unknown[]).includes(value)

/** The `barStyle` of a GET /me body; anything odd becomes null (the bar stays as it is). */
export function parseBarStyle(text: unknown): BarStyle | null {
  try {
    const value = (JSON.parse(String(text)) as { barStyle?: unknown } | null)?.barStyle
    return isBarStyle(value) ? value : null
  } catch {
    return null
  }
}

/** The parts of the upper bar, in the order they appear. Mirrors the API's `BAR_PARTS`. */
export const BAR_PARTS = ['me', 'folder', 'project', 'sharing', 'cache', 'cost', 'saved', 'rank', 'version'] as const
export type BarPart = (typeof BAR_PARTS)[number]

/**
 * The parts for when the API does not say which yet (a version before `barParts`): the usual
 * bar, without the new parts. Someone who never chose on the portal gets the API's own default.
 */
export const LEGACY_PARTS: readonly BarPart[] = ['me', 'folder', 'project', 'cache', 'cost', 'saved']

/** When the line under the prompt shows. Mirrors the API's `BAR_BOTTOMS`. */
export const BAR_BOTTOMS = ['never', 'alerts', 'always'] as const
export type BarBottom = (typeof BAR_BOTTOMS)[number]

/** Who is signed in, as the bar shows it: the user's short name and the organization's. */
export type Who = { user: string; org: string | null }

/** A phrase button: the name on it, and what one press sends as the person's message. */
export type BarPhrase = { label: string; text: string }

/** The limits of a phrase button. Mirrors the API's `BAR_PHRASES`. */
const PHRASES_MAX = 3
const PHRASE_LABEL_MAX = 14
const PHRASE_TEXT_MAX = 500

/** One line of at most `max` characters, without what could change the terminal or hide text; else null. */
function plainLine(value: unknown, max: number): string | null {
  const line = typeof value === 'string' ? value.replace(/\s+/g, ' ').trim() : ''
  return line && line.length <= max && !/[\p{Cc}\p{Bidi_Control}\u200B]/u.test(line) ? line : null
}

/** The buttons the person can turn off on the portal, in bar order. */
export const BAR_BUTTONS = ['summarize', 'restart', 'fork'] as const
export type BarButton = (typeof BAR_BUTTONS)[number]

/** The buttons for whoever never chose: fork is turned on in the portal. Mirrors the API's `DEFAULT_BAR_BUTTONS`. */
export const DEFAULT_BAR_BUTTONS: readonly BarButton[] = ['summarize', 'restart']

/** The buttons turned on; without a list (an API before `barButtons`), the default. */
function buttonsOf(value: unknown): BarButton[] {
  return Array.isArray(value) ? BAR_BUTTONS.filter(button => value.includes(button)) : [...DEFAULT_BAR_BUTTONS]
}

/** The usable phrase buttons of a GET /me body, in order; an older API, without the field, has none. */
function phrasesOf(value: unknown): BarPhrase[] {
  if (!Array.isArray(value)) return []
  return (value as ({ label?: unknown; text?: unknown } | null)[])
    .map(item => ({ label: plainLine(item?.label, PHRASE_LABEL_MAX), text: plainLine(item?.text, PHRASE_TEXT_MAX) }))
    .filter((item): item is BarPhrase => item.label !== null && item.text !== null && !item.text.startsWith('/'))
    .slice(0, PHRASES_MAX)
}

/** What GET /me says about the look of the bar, besides the style. */
export type BarLayout = {
  /** Who is signed in (`name`/`email` and `tenantName`); null = the API did not say. */
  who: Who | null
  /** The chosen parts, in canonical order; null = the API did not say (`LEGACY_PARTS` applies). */
  parts: BarPart[] | null
  /** The bottom line; without the field (an older API) it stays as it always was: all the time. */
  bottom: BarBottom
  /** Sharing with the team? null = the API did not say (the part does not show). */
  sharing: boolean | null
  /** The person's phrase buttons, in the order of the bar; empty without any. */
  phrases: BarPhrase[]
  /** summarize, restart and fork, the ones turned on; without the field in the API, `DEFAULT_BAR_BUTTONS`. */
  buttons: BarButton[]
}

/**
 * Parts, bottom line, sharing and phrase buttons from a GET /me body. An unknown part (a newer API) is
 * ignored; an unreadable body becomes null (the bar stays as it is).
 */
export function parseBarLayout(text: unknown): BarLayout | null {
  let body: { barParts?: unknown; barBottom?: unknown; sharedConsciousness?: unknown; barPhrases?: unknown; barButtons?: unknown; name?: unknown; email?: unknown; tenantName?: unknown } | null
  try {
    body = JSON.parse(String(text))
  } catch {
    return null
  }
  if (!body || typeof body !== 'object') return null
  const chosen = Array.isArray(body.barParts) ? (body.barParts as unknown[]) : null
  return {
    who: whoOf(body),
    parts: chosen ? BAR_PARTS.filter(part => chosen.includes(part)) : null,
    bottom: (BAR_BOTTOMS as readonly unknown[]).includes(body.barBottom) ? (body.barBottom as BarBottom) : 'always',
    sharing: typeof body.sharedConsciousness === 'boolean' ? body.sharedConsciousness : null,
    phrases: phrasesOf(body.barPhrases),
    buttons: buttonsOf(body.barButtons),
  }
}

/** How long a user or organization name gets in the bar before it turns into "…". */
const WHO_NAME_MAX = 16

/** A name as one bar word: trimmed, inner spaces as "-", short. Empty → null. */
function barWord(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const word = value.trim().replace(/\s+/g, '-')
  if (!word) return null
  return word.length > WHO_NAME_MAX ? `${word.slice(0, WHO_NAME_MAX - 1)}…` : word
}

/**
 * Who is signed in, from GET /me: the first name (else the e-mail before the `@`) and the
 * organization's name (`tenantName`, absent in an older API). Nothing usable → null.
 */
export function whoOf(body: { name?: unknown; email?: unknown; tenantName?: unknown }): Who | null {
  const first = typeof body.name === 'string' ? body.name.trim().split(/\s+/)[0] : ''
  const local = typeof body.email === 'string' ? body.email.split('@')[0] : ''
  const user = barWord(first) ?? barWord(local)
  return user ? { user, org: barWord(body.tenantName) } : null
}

/** "ana@acme", or "ana" without an organization; null without anyone. */
export function whoLabel(who: Who | null | undefined): string | null {
  if (!who) return null
  return who.org ? `${who.user}@${who.org}` : who.user
}

/** The person in the weekly ranking: the position (null outside it) and what memory saved them this week. */
export type Ranking = { rank: number | null; savedTokens: number }

/**
 * The person's line of GET /ranking (`me`): position and `savedTokens`. `me: null` (nothing saved
 * in the week) → no position and 0 saved; an unreadable body → null (the bar keeps what it had).
 */
export function parseRank(text: unknown): Ranking | null {
  let body: { me?: { rank?: unknown; savedTokens?: unknown } | null } | null
  try {
    body = JSON.parse(String(text))
  } catch {
    return null
  }
  if (!body || typeof body !== 'object' || !('me' in body)) return null
  return { rank: positionOf(body.me?.rank), savedTokens: tokensOf(body.me?.savedTokens) }
}

/** A whole, positive position; else null. */
const positionOf = (rank: unknown): number | null => (typeof rank === 'number' && Number.isInteger(rank) && rank > 0 ? rank : null)

/** A token count: positive and finite, rounded down; else 0. */
const tokensOf = (value: unknown): number => (typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.floor(value) : 0)

/** How long the bar keeps the ranking it read: the server keeps its sums 5 minutes too. */
export const RANKING_TTL_MS = 5 * 60_000

/** The ranking the bar keeps between reads, per account and server. */
export type RankingMemo = { account: string; url: string; at: number; ranking: Ranking }

/**
 * The account from a GET /me body, to keep the ranking per account: the person (`userId`) and the
 * organization (`tenantId`), for the same person may sign in to two orgs. Null without the person.
 */
export function accountOf(text: unknown): string | null {
  try {
    const me = JSON.parse(String(text)) as { userId?: unknown; tenantId?: unknown } | null
    const user = idText(me?.userId)
    return user ? `${user}@${idText(me?.tenantId) ?? ''}` : null
  } catch {
    return null
  }
}

/** An id as text: a non-empty string, or a whole number (older APIs); else null. */
const idText = (id: unknown): string | null =>
  (typeof id === 'string' && id) || (typeof id === 'number' && Number.isSafeInteger(id)) ? String(id) : null

/** The kept ranking, when it is this account's, from this server and still within `RANKING_TTL_MS`; else null. */
export function freshRanking(memo: unknown, account: string | null, url: string, now: number): Ranking | null {
  const m = memo as Partial<RankingMemo> | null
  if (!account || !m || typeof m !== 'object' || m.account !== account || m.url !== url) return null
  return withinTtl(m.at, now) ? keptRanking(m.ranking) : null
}

/** Was it kept less than `RANKING_TTL_MS` ago (and not in the future: a clock that went back does not trust it)? */
const withinTtl = (at: unknown, now: number): boolean => typeof at === 'number' && now >= at && now - at < RANKING_TTL_MS

/** The kept ranking in its shape; anything else → null. */
function keptRanking(value: unknown): Ranking | null {
  const r = value as Partial<Ranking> | null | undefined
  if (!r || typeof r.savedTokens !== 'number' || !(r.rank === null || typeof r.rank === 'number')) return null
  return { rank: r.rank, savedTokens: r.savedTokens }
}

/**
 * Does the line under the prompt show now? `alerts` only with something to do: cold cache,
 * heavy chat (the Handoff lit) or Khala down.
 */
export function bottomShown(mode: BarBottom, alert: { cold: boolean; lit: boolean; up: boolean | null; restricted?: boolean }): boolean {
  if (mode === 'never') return false
  if (mode === 'always') return true
  return alert.cold || alert.lit || alert.up === false || alert.restricted === true
}

// ── Where the session is ──────────────────────────────────────────────────────

/**
 * The current folder, short: `~` for the home and, too deep, only the last two folders
 * (`/Users/x/apps/acme/nodejs/portal` → `~/…/nodejs/portal`). What the terminal status line
 * shows; the desktop app does not draw the status line, so the bar carries the path.
 */
export function shortPath(dir: string, home: string | null): string {
  const clean = dir.replace(/\/+$/, '') || '/'
  const base = home ? home.replace(/\/+$/, '') : ''
  const inHome = base !== '' && (clean === base || clean.startsWith(`${base}/`))
  const root = inHome ? '~' : ''
  const rest = (inHome ? clean.slice(base.length) : clean).split('/').filter(Boolean)
  if (rest.length <= 3) return rest.length ? `${root}/${rest.join('/')}` : root || '/'
  return `${root}/…/${rest.slice(-2).join('/')}`
}

/** The branch from `git branch --show-current`; empty (detached HEAD) or outside a repository → null. */
export function branchOf(stdout: unknown): string | null {
  const name = String(stdout ?? '').trim()
  return name && !/\s/.test(name) ? name : null
}

// ── Readiness ─────────────────────────────────────────────────────────────────

/** The `/health/ready` checks the memory depends on: the search (OpenSearch) and the control plane. */
const MEMORY_CHECKS = ['knowledgeIndex', 'mysql'] as const

/**
 * Is Khala ready for the memory? `/health/ready` without `?strict` also answers 200 when it is
 * DEGRADED: the 200 alone left the dot green with the search down. The body decides:
 * - `UP` → ready;
 * - `DEGRADED` with the search and MySQL UP (something else fell, e.g. Redis) → ready: the memory works;
 * - `DEGRADED` with one of them down, or without the checks, and any other status → down;
 * - no `status` (an older Khala, a proxy) → the 200 decides.
 */
export function isReady(res: { ok?: boolean; text?: unknown } | null | undefined): boolean {
  if (!res?.ok) return false
  let body: { status?: unknown; checks?: Record<string, { status?: unknown } | undefined> } | null
  try {
    body = JSON.parse(String(res.text))
  } catch {
    return true
  }
  const status = body?.status
  if (typeof status !== 'string') return true
  if (status === 'UP') return true
  if (status !== 'DEGRADED') return false
  return MEMORY_CHECKS.every(name => body?.checks?.[name]?.status === 'UP')
}
