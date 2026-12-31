import { describe, expect, test } from 'claude-code/testing'
import {
  BAR_PARTS,
  bottomShown,
  branchOf,
  cacheLabel,
  cacheTtlOf,
  contextNumbers,
  accountOf,
  cacheAlert,
  costLabel,
  freshRanking,
  RANKING_TTL_MS,
  sessionCost,
  sessionCostLabel,
  fitParts,
  formatTokens,
  LEGACY_PARTS,
  handoffLit,
  isReady,
  mostlyCached,
  nextTtl,
  nextTurnCost,
  parseBarLayout,
  parseRank,
  parseSessionBar,
  priceOf,
  projectLabel,
  savedLabel,
  sessionBarFile,
  shortPath,
  whoLabel,
  whoOf,
} from './bar-format'
import { format, interpolate, localeOf, placeholdersOf, resolveLocale } from './bar-i18n'
import { barMessages, barText } from './bar-messages'
import { USAGE } from './bar-test-kit'

/* The pure pieces of the bar (bar-format.ts) and its locale (bar-i18n.ts, bar-messages.ts). */

describe('the cache clock', () => {
  test('reads the TTL the response gave', () => {
    // Arrange / Act / Assert
    expect(cacheTtlOf({ cache_creation: { ephemeral_1h_input_tokens: 9 } })).toBe('1h')
    expect(cacheTtlOf({ cache_creation: { ephemeral_5m_input_tokens: 9 } })).toBe('5m')
    expect(cacheTtlOf(USAGE)).toBeUndefined()
  })

  test('a read-back after more than 5 minutes proves 1h, and a short 5m write never pulls it down', () => {
    // Arrange
    const warm = { ...USAGE, cache_read_input_tokens: 900 }

    // Act / Assert
    expect(mostlyCached(warm)).toBe(true)
    expect(nextTtl('5m', warm, 6 * 60_000)).toBe('1h')
    expect(nextTtl('1h', { ...warm, cache_creation: { ephemeral_5m_input_tokens: 5 } }, 1000)).toBe('1h')
    expect(nextTtl('1h', { cache_creation: { ephemeral_5m_input_tokens: 5 } }, 1000)).toBe('5m')
  })

  test('labels: minutes, under a minute, cold, and nothing before the first reply', () => {
    // Arrange / Act / Assert
    expect(cacheLabel(0, 1000, 'en')).toBeNull()
    expect(cacheLabel(60 * 60_000, 0, 'en')).toBe('cache 59m')
    expect(cacheLabel(30_000, 0, 'en')).toBe('cache <1m')
    expect(cacheLabel(1000, 1000, 'en')).toBe('❄ cache cold')
    expect(cacheLabel(1000, 1000, 'pt-BR')).toBe('❄ cache frio')
  })

  test('context numbers: the % rounded, or derived from tokens and window; tokens derived from the %', () => {
    // Arrange / Act / Assert
    expect(contextNumbers({ percent: 38.4, tokens: 380_000, window: 1_000_000 })).toEqual({ percent: 38, tokens: 380_000 })
    expect(contextNumbers({ tokens: 250_000, window: 1_000_000 })).toEqual({ percent: 25, tokens: 250_000 })
    expect(contextNumbers({ percent: 10, window: 200_000 })).toEqual({ percent: 10, tokens: 20_000 })
    expect(contextNumbers({})).toEqual({ percent: 0, tokens: 0 })
  })

  test('Handoff lights on a heavy chat, or a cold one with context to reread', () => {
    // Arrange / Act / Assert
    expect(handoffLit(null, true)).toBe(false)
    expect(handoffLit(65, false)).toBe(true)
    expect(handoffLit(30, false)).toBe(false)
    expect(handoffLit(30, true)).toBe(true)
    expect(handoffLit(10, true)).toBe(false)
  })
})

describe('the parts, piece by piece', () => {
  test('the price comes from the model name as /model shows it, or as an id', () => {
    // Arrange / Act / Assert
    expect(priceOf('Opus 5.5')).toEqual({ input: 4, cacheRead: 0.2 })
    expect(priceOf('claude-opus-5-5[1m]')).toEqual({ input: 4, cacheRead: 0.2 })
    expect(priceOf('claude-sonnet-5')).toEqual({ input: 2, cacheRead: 0.2 })
    expect(priceOf('claude-fable-5-2')).toEqual({ input: 8, cacheRead: 0.2 })
    expect(priceOf('claude-haiku-4-5-20251001')).toEqual({ input: 1, cacheRead: 0.1 })
    expect(priceOf('gpt-5')).toBeNull()
    // A version outside the table does not inherit its neighbour's price.
    expect(priceOf('claude-opus-5-1')).toBeNull()
    expect(priceOf(null)).toBeNull()
  })

  test('next message: cache read when warm, cache write at the TTL when cold', () => {
    // Arrange: the kit has no toBeCloseTo, so compare in cents.
    const cents = (v: number | null) => (v === null ? null : Math.round(v * 100))

    // Act / Assert
    expect(cents(nextTurnCost(300_000, 'Opus 5.5', false, '1h'))).toBe(6)
    expect(cents(nextTurnCost(300_000, 'Opus 5.5', true, '1h'))).toBe(240)
    expect(cents(nextTurnCost(300_000, 'Opus 5.5', true, '5m'))).toBe(150)
    expect(nextTurnCost(0, 'Opus 5.5', false, '1h')).toBeNull()
    expect(nextTurnCost(300_000, 'unknown', false, '1h')).toBeNull()
    expect(costLabel(0.0613, 'en')).toBe('next msg ~$0.06')
    expect(costLabel(0.004, 'en')).toBe('next msg <$0.01')
    expect(costLabel(0.0613, 'pt-BR')).toBe('próx. msg ~$0.06')
    expect(costLabel(null, 'en')).toBeNull()
  })

  test('the session cost: every meter at its list price, per model', () => {
    // Arrange: the kit has no toBeCloseTo, so compare in cents. Opus 5.5: input $4, read $0.2, output 5 × input.
    const cents = (v: number | null) => (v === null ? null : Math.round(v * 100))
    const opus = { input: 100_000, write5m: 100_000, write1h: 100_000, read: 1_000_000, output: 100_000 }

    // Act / Assert: 0.4 + 0.5 + 0.8 + 0.2 + 2.0 = $3.90
    expect(cents(sessionCost({ 'claude-opus-5-5': opus }))).toBe(390)
    // Two models add up; Haiku 5.5 input $0.1 → 1M input = $0.10.
    expect(cents(sessionCost({ 'claude-opus-5-5': opus, 'claude-haiku-5-5': { input: 1_000_000, write5m: 0, write1h: 0, read: 0, output: 0 } }))).toBe(400)
    // A model outside the table: no number at all (a partial sum would read as the whole).
    expect(sessionCost({ 'claude-opus-5-5': opus, 'claude-opus-5-1': opus })).toBeNull()
    expect(sessionCost({})).toBeNull()
    expect(sessionCost(undefined)).toBeNull()
    expect(sessionCostLabel(3.9, 'en')).toBe('session $3.90')
    expect(sessionCostLabel(0.004, 'en')).toBe('session <$0.01')
    expect(sessionCostLabel(null, 'en')).toBeNull()
  })

  test('the cache shows only as an alert: under 5 minutes, or cold', () => {
    // Act / Assert
    expect(cacheAlert(null)).toBe(false)
    expect(cacheAlert(42)).toBe(false)
    expect(cacheAlert(5)).toBe(false)
    expect(cacheAlert(4)).toBe(true)
    expect(cacheAlert(0)).toBe(true)
    expect(cacheAlert(-1)).toBe(true)
  })

  test('the hook state is read defensively', () => {
    // Arrange / Act / Assert
    // An older hook state still carries "memory": it is ignored.
    expect(parseSessionBar('{"projectId":"khala","memory":{"kind":"hint","at":5},"saved":{"tokens":10,"reads":1}}')).toEqual({
      projectId: 'khala',
      saved: { tokens: 10, reads: 1 },
    })
    expect(parseSessionBar('{"memory":{"kind":"secret"},"saved":{"tokens":-3}}')).toEqual({ projectId: null, saved: { tokens: 0, reads: 0 } })
    expect(parseSessionBar('{"projectId":"khala","access":"none"}')).toEqual({ projectId: 'khala', saved: { tokens: 0, reads: 0 }, access: 'none' })
    expect(parseSessionBar('{"projectId":"khala","access":"open"}')).toEqual({ projectId: 'khala', saved: { tokens: 0, reads: 0 } })
    // The session's usage: known meters, counts only.
    expect(parseSessionBar('{"usage":{"claude-opus-5-5":{"input":3,"read":-1,"output":"x","prompt":"SECRET"},"junk":7}}')).toEqual({
      projectId: null,
      saved: { tokens: 0, reads: 0 },
      usage: { 'claude-opus-5-5': { input: 3, write5m: 0, write1h: 0, read: 0, output: 0 } },
    })
    expect(parseSessionBar('{"usage":[1,2]}')).toEqual({ projectId: null, saved: { tokens: 0, reads: 0 } })
    // What waits for an admin: a count and a page, each on its own.
    expect(parseSessionBar('{"alerts":{"pending":3,"url":"https://a.example/alerts","title":"x"},"skillSuggestions":{"pending":0,"url":"https://a.example/drusa"}}')).toEqual({
      projectId: null,
      saved: { tokens: 0, reads: 0 },
      alerts: { pending: 3, url: 'https://a.example/alerts' },
    })
    expect(parseSessionBar('{"alerts":{"pending":3},"skillSuggestions":7}')).toEqual({ projectId: null, saved: { tokens: 0, reads: 0 } })
    expect(parseSessionBar('not json')).toBeNull()
    expect(parseSessionBar('null')).toBeNull()
    expect(sessionBarFile('/h/.khala/bar/', '../x y')).toBe('/h/.khala/bar/___x_y.json')
  })

  test('labels', () => {
    // Arrange / Act / Assert
    expect(formatTokens(950)).toBe('950')
    expect(formatTokens(18_400)).toBe('18k')
    expect(formatTokens(1_250_000)).toBe('1.3M')
    // The savings always show, zero included, so they never hide.
    // The week's savings: zero included once known.
    expect(savedLabel(0, 'en')).toBe('saved ~0 tok/wk (est.)')
    expect(savedLabel(18_400, 'en')).toBe('saved ~18k tok/wk (est.)')
    expect(projectLabel('khala', true, 'en')).toBe('khala ●')
    expect(projectLabel('khala', false, 'en')).toBe('khala ○ offline')
    expect(projectLabel(null, false, 'en')).toBe('Khala ○ offline')
    expect(projectLabel('khala', null, 'en')).toBe('khala')
    expect(projectLabel(null, true, 'en')).toBeNull()
  })

  test('labels in pt-BR', () => {
    // Arrange / Act / Assert
    expect(savedLabel(18_400, 'pt-BR')).toBe('poupou ~18k tok/sem (est.)')
    expect(sessionCostLabel(1.234, 'pt-BR')).toBe('sessão $1,23')
    expect(projectLabel('khala', false, 'pt-BR')).toBe('khala ○ fora')
    expect(projectLabel(null, false, 'pt-BR')).toBe('Khala ○ fora')
  })

  test('fitParts drops by rank until it fits, and never the unranked parts', () => {
    // Arrange
    const parts = [{ text: 'Khala' }, { text: 'proj ●', drop: 3 }, { text: 'cache 5m' }, { text: 'next msg ~$0.06', drop: 2 }, { text: null }, { text: 'saved ~1k tok', drop: 1 }]

    // Act / Assert
    expect(fitParts(parts, 200)).toBe('Khala · proj ● · cache 5m · next msg ~$0.06 · saved ~1k tok')
    expect(fitParts(parts, 50)).toBe('Khala · proj ● · cache 5m · next msg ~$0.06')
    expect(fitParts(parts, 30)).toBe('Khala · proj ● · cache 5m')
    expect(fitParts(parts, 5)).toBe('Khala · cache 5m')
  })
})

describe('isReady: the connection dot reads the /health/ready status', () => {
  const degraded = (checks: Record<string, string>) =>
    JSON.stringify({ status: 'DEGRADED', checks: Object.fromEntries(Object.entries(checks).map(([k, v]) => [k, { status: v }])) })

  test('UP is ready; DOWN, SHUTTING_DOWN and anything else are not, even with 200', () => {
    // Arrange / Act / Assert
    expect(isReady({ ok: true, text: JSON.stringify({ status: 'UP' }) })).toBe(true)
    expect(isReady({ ok: true, text: JSON.stringify({ status: 'DOWN' }) })).toBe(false)
    expect(isReady({ ok: true, text: JSON.stringify({ status: 'SHUTTING_DOWN' }) })).toBe(false)
  })

  test('DEGRADED with the knowledge OpenSearch or MySQL down is not ready (the memory stopped)', () => {
    // Arrange / Act / Assert
    expect(isReady({ ok: true, text: degraded({ knowledgeIndex: 'DOWN', mysql: 'UP' }) })).toBe(false)
    expect(isReady({ ok: true, text: degraded({ knowledgeIndex: 'UP', mysql: 'DOWN' }) })).toBe(false)
    expect(isReady({ ok: true, text: JSON.stringify({ status: 'DEGRADED' }) })).toBe(false)
  })

  test('DEGRADED by something else (Redis) with the search and MySQL UP is ready: the memory works', () => {
    // Arrange / Act / Assert
    expect(isReady({ ok: true, text: degraded({ redis: 'DOWN', knowledgeIndex: 'UP', mysql: 'UP' }) })).toBe(true)
  })

  test('a 200 without a status in the body (older Khala, a proxy) still counts as ready', () => {
    // Arrange / Act / Assert
    expect(isReady({ ok: true, text: '{}' })).toBe(true)
    expect(isReady({ ok: true, text: 'pong' })).toBe(true)
    expect(isReady({ ok: true, text: 'null' })).toBe(true)
  })

  test('no response or a non-2xx is never ready', () => {
    // Arrange / Act / Assert
    expect(isReady(null)).toBe(false)
    expect(isReady(undefined)).toBe(false)
    expect(isReady({ ok: false, text: JSON.stringify({ status: 'UP' }) })).toBe(false)
  })
})

describe('portal preferences: parts, ranking and the bottom line', () => {
  test('parseBarLayout: parts in bar order, an unknown part ignored, bottom line and sharing', () => {
    // Arrange
    const body = { barStyle: 'classic', barParts: ['rank', 'cache', 'hologram', 'sharing'], barBottom: 'never', sharedConsciousness: false }

    // Act / Assert
    expect(parseBarLayout(JSON.stringify(body))).toEqual({ who: null, parts: ['sharing', 'cache', 'rank'], bottom: 'never', sharing: false, phrases: [], buttons: ['summarize', 'restart'] })
    // An empty list counts: the bar keeps only the brand and the buttons.
    expect(parseBarLayout(JSON.stringify({ barParts: [], barBottom: 'alerts', sharedConsciousness: true }))).toEqual({
      who: null,
      parts: [],
      bottom: 'alerts',
      sharing: true,
      phrases: [],
      buttons: ['summarize', 'restart'],
    })
    // An API older than barParts/barBottom: the usual bar, with the bottom line all the time.
    expect(parseBarLayout(JSON.stringify({ barStyle: 'hacker' }))).toEqual({ who: null, parts: null, bottom: 'always', sharing: null, phrases: [], buttons: ['summarize', 'restart'] })
    expect(parseBarLayout(JSON.stringify({ barParts: 'cache', barBottom: 'sometimes', sharedConsciousness: 'yes' }))).toEqual({
      who: null,
      parts: null,
      bottom: 'always',
      sharing: null,
      phrases: [],
      buttons: ['summarize', 'restart'],
    })
    for (const junk of ['<html>', 'null', '42', undefined]) expect(parseBarLayout(junk)).toBeNull()
  })

  test('parseBarLayout: the buttons turned on, in bar order; without the field, summarize and restart', () => {
    // Arrange
    const buttons = (barButtons: unknown) => parseBarLayout(JSON.stringify({ barButtons }))?.buttons

    // Act / Assert
    expect(buttons(undefined)).toEqual(['summarize', 'restart'])
    expect(buttons('fork')).toEqual(['summarize', 'restart'])
    // The API returns the default for who never chose; a null from an older API: the same default (fork is opt-in).
    expect(buttons(null)).toEqual(['summarize', 'restart'])
    expect(buttons(['summarize', 'restart', 'fork'])).toEqual(['summarize', 'restart', 'fork'])
    expect(buttons(['fork', 'hologram', 'summarize'])).toEqual(['summarize', 'fork'])
    expect(buttons([])).toEqual([])
  })

  test('parseBarLayout: up to 3 phrase buttons, in one line each, and only the usable ones', () => {
    // Arrange
    const phrases = (barPhrases: unknown) => parseBarLayout(JSON.stringify({ barPhrases }))?.phrases
    const ok = { label: 'Status', text: 'where do we stand?' }

    // Act / Assert
    expect(phrases([{ label: ' Status ', text: 'where do\n  we stand?' }])).toEqual([ok])
    const four = ['a', 'b', 'c', 'd'].map(label => ({ label, text: `say ${label}` }))
    expect(phrases(four)).toEqual(four.slice(0, 3))
    expect(phrases([{ label: 'x'.repeat(14), text: 'y'.repeat(500) }])).toHaveLength(1)
    const bad = [
      { label: 'x'.repeat(15), text: 'b' },
      { label: 'a', text: 'y'.repeat(501) },
      { label: 'a', text: ' /compact' },
      { label: 'a\u001b[31m', text: 'b' },
      { label: 'ok\u202Elive', text: 'b' },
      { label: ' ', text: 'b' },
      { label: 'a', text: 7 },
      { label: 'a' },
      'status',
      null,
    ]
    expect(phrases([...bad, ok])).toEqual([ok])
    // An older API, or an odd value: no buttons.
    for (const odd of [undefined, null, 'status', {}]) expect(phrases(odd)).toEqual([])
  })

  test('the old "memory" part is gone: a stored choice with it keeps the rest, and "me" leads the bar', () => {
    // Arrange
    const body = { barParts: ['memory', 'saved', 'me', 'cache'] }

    // Act / Assert
    expect(BAR_PARTS[0]).toBe('me')
    expect(BAR_PARTS).not.toContain('memory' as never)
    expect(parseBarLayout(JSON.stringify(body))?.parts).toEqual(['me', 'cache', 'saved'])
    expect(LEGACY_PARTS).toEqual(['me', 'folder', 'project', 'cache', 'cost', 'saved'])
  })

  test('the plugin version is the last part and survives parsing', () => {
    // Arrange
    const body = { barParts: ['version', 'cache'] }

    // Act / Assert
    expect(BAR_PARTS[BAR_PARTS.length - 1]).toBe('version')
    expect(parseBarLayout(JSON.stringify(body))?.parts).toEqual(['cache', 'version'])
  })

  test('who is signed in: first name (else the e-mail before @) and the organization, from GET /me', () => {
    // Arrange / Act / Assert
    const who = parseBarLayout(JSON.stringify({ name: 'Ana Souza', email: 'ana.souza@acme.dev', tenantName: 'Acme' }))?.who
    expect(who).toEqual({ user: 'Ana', org: 'Acme' })
    expect(whoLabel(who)).toBe('Ana@Acme')
    expect(whoOf({ email: 'ana.souza@acme.dev' })).toEqual({ user: 'ana.souza', org: null })
    expect(whoLabel(whoOf({ email: 'ana.souza@acme.dev' }))).toBe('ana.souza')
    // An org name with spaces becomes one word; a long one gets short.
    expect(whoOf({ name: 'Ana', tenantName: 'Acme Engenharia de Software' })).toEqual({ user: 'Ana', org: 'Acme-Engenharia…' })
    // Nothing usable: no one.
    expect(whoOf({ name: '  ', email: '@x' })).toBeNull()
    expect(whoOf({ name: 42, email: null, tenantName: 'Acme' })).toBeNull()
    expect(whoLabel(null)).toBeNull()
  })

  test("parseRank: the developer's own whole, positive position and what memory saved them this week", () => {
    // Arrange / Act / Assert
    expect(parseRank(JSON.stringify({ data: [], me: { rank: 2, savedTokens: 900 } }))).toEqual({ rank: 2, savedTokens: 900 })
    // No savings this week: `me` comes back null → no position, 0 saved.
    expect(parseRank(JSON.stringify({ data: [], me: null }))).toEqual({ rank: null, savedTokens: 0 })
    for (const rank of [0, -1, 1.5, '2', null]) expect(parseRank(JSON.stringify({ me: { rank, savedTokens: 5 } }))).toEqual({ rank: null, savedTokens: 5 })
    for (const savedTokens of [-3, '9', null, Infinity]) expect(parseRank(JSON.stringify({ me: { rank: 1, savedTokens } }))).toEqual({ rank: 1, savedTokens: 0 })
    // Unreadable, or a body without `me` (not a ranking): the bar keeps what it had.
    expect(parseRank(JSON.stringify({ error: 'x' }))).toBeNull()
    expect(parseRank('<html>')).toBeNull()
    expect(parseRank(undefined)).toBeNull()
  })

  test('the kept ranking: only this account, this server, inside the 5 minutes', () => {
    // Arrange
    const ranking = { rank: 2, savedTokens: 900 }
    const memo = { account: 'u1', url: 'https://k', at: 1_000, ranking }

    // Act / Assert
    expect(freshRanking(memo, 'u1', 'https://k', 1_000 + RANKING_TTL_MS - 1)).toEqual(ranking)
    expect(freshRanking(memo, 'u1', 'https://k', 1_000 + RANKING_TTL_MS)).toBeNull()
    expect(freshRanking(memo, 'u2', 'https://k', 1_001)).toBeNull()
    expect(freshRanking(memo, 'u1', 'https://other', 1_001)).toBeNull()
    expect(freshRanking(memo, null, 'https://k', 1_001)).toBeNull()
    // A clock that went back does not trust the copy.
    expect(freshRanking(memo, 'u1', 'https://k', 999)).toBeNull()
    for (const junk of [null, 'x', { ...memo, ranking: { rank: '2', savedTokens: 1 } }, { ...memo, at: 'now' }]) expect(freshRanking(junk, 'u1', 'https://k', 1_001)).toBeNull()
    expect(accountOf(JSON.stringify({ userId: 'u1', tenantId: 't1' }))).toBe('u1@t1')
    // The same person in another org is another account: the ranking is the org's.
    expect(accountOf(JSON.stringify({ userId: 'u1', tenantId: 't2' }))).toBe('u1@t2')
    expect(accountOf(JSON.stringify({ userId: 'u1' }))).toBe('u1@')
    expect(accountOf(JSON.stringify({ userId: 7, tenantId: 3 }))).toBe('7@3')
    expect(accountOf(JSON.stringify({ userId: 1.5 }))).toBeNull()
    expect(accountOf(JSON.stringify({ tenantId: 't1' }))).toBeNull()
    expect(accountOf('<html>')).toBeNull()
  })

  test('bottomShown: never, always, and only on alerts (cold cache, heavy chat, Khala down)', () => {
    // Arrange
    const calm = { cold: false, lit: false, up: true }

    // Act / Assert
    expect(bottomShown('never', { cold: true, lit: true, up: false })).toBe(false)
    expect(bottomShown('always', calm)).toBe(true)
    expect(bottomShown('alerts', calm)).toBe(false)
    expect(bottomShown('alerts', { ...calm, up: null })).toBe(false)
    expect(bottomShown('alerts', { ...calm, cold: true })).toBe(true)
    expect(bottomShown('alerts', { ...calm, lit: true })).toBe(true)
    expect(bottomShown('alerts', { ...calm, up: false })).toBe(true)
  })
})

describe('current folder and branch', () => {
  test('shortPath: ~ for the home and, too deep, only the last two folders', () => {
    // Arrange / Act / Assert
    expect(shortPath('/Users/dev/apps/acme/nodejs/portal', '/Users/dev')).toBe('~/…/nodejs/portal')
    expect(shortPath('/Users/dev/apps/acme/khala/', '/Users/dev/')).toBe('~/apps/acme/khala')
    expect(shortPath('/Users/dev', '/Users/dev')).toBe('~')
    // Outside the home (and a home that is only a prefix of the name does not count).
    expect(shortPath('/Users/developer/x', '/Users/dev')).toBe('/Users/developer/x')
    expect(shortPath('/srv/a/b/c/d', null)).toBe('/…/c/d')
    expect(shortPath('/', '/Users/dev')).toBe('/')
  })

  test('branchOf: the branch name, or null without a branch', () => {
    // Arrange / Act / Assert
    expect(branchOf('main\n')).toBe('main')
    expect(branchOf('feat/x')).toBe('feat/x')
    expect(branchOf('')).toBeNull()
    expect(branchOf(undefined)).toBeNull()
    expect(branchOf('fatal: not a git repository')).toBeNull()
  })
})

describe('the bar locale mirrors hooks/i18n.js', () => {
  // The same table as tests/i18n.test.js (resolveLocale).
  const TABLE: [Record<string, string>, string][] = [
    [{}, 'en'],
    [{ KHALA_LANG: 'pt-BR' }, 'pt-BR'],
    [{ KHALA_LANG: 'pt' }, 'pt-BR'],
    [{ KHALA_LANG: 'en', LANG: 'pt_BR.UTF-8' }, 'en'],
    [{ LANG: 'pt_BR.UTF-8' }, 'pt-BR'],
    [{ LANG: 'pt_PT.UTF-8' }, 'pt-BR'],
    [{ LANG: 'en_US.UTF-8' }, 'en'],
    [{ LC_ALL: 'en_US.UTF-8', LANG: 'pt_BR.UTF-8' }, 'en'],
    [{ LC_MESSAGES: 'pt_BR', LANG: 'en_US' }, 'pt-BR'],
    [{ LC_ALL: 'C', LANG: 'pt_BR.UTF-8' }, 'pt-BR'],
    [{ LC_ALL: 'C.UTF-8' }, 'en'],
    [{ LANG: 'fr_FR.UTF-8' }, 'en'],
    [{ KHALA_LANG: 'xx', LANG: 'pt_BR' }, 'pt-BR'],
    [{ LANG: 'portuguese' }, 'en'],
  ]

  test('resolveLocale picks KHALA_LANG, then LC_ALL, LC_MESSAGES and LANG, else English', () => {
    for (const [vars, expected] of TABLE) {
      // Arrange / Act / Assert
      expect(`${JSON.stringify(vars)} → ${resolveLocale(vars)}`).toBe(`${JSON.stringify(vars)} → ${expected}`)
    }
  })

  test('localeOf skips C and POSIX, and names only the supported languages', () => {
    // Arrange / Act / Assert
    expect(localeOf('POSIX')).toBeNull()
    expect(localeOf('c')).toBeNull()
    expect(localeOf('')).toBeNull()
    expect(localeOf(undefined)).toBeNull()
    expect(localeOf('pt@euro')).toBe('pt-BR')
    expect(localeOf('EN-gb')).toBe('en')
  })

  test('format falls back to English, then to the key; a placeholder without a value stays', () => {
    // Arrange
    const catalog = { en: { only: 'english {n}', both: 'en' }, 'pt-BR': { both: 'pt' } } as never

    // Act / Assert
    expect(format(catalog, 'pt-BR', 'both')).toBe('pt')
    expect(format(catalog, 'pt-BR', 'only', { n: 2 })).toBe('english 2')
    expect(format(catalog, 'en', 'missing' as never)).toBe('missing')
    expect(interpolate('{a} and {b}', { a: 1 })).toBe('1 and {b}')
  })
})

describe('the bar catalog', () => {
  test('both locales have the same keys, the same kinds and the same placeholders', () => {
    // Arrange
    const en = barMessages.en
    const pt = barMessages['pt-BR']

    // Act
    const shape = (entries: Record<string, unknown>) =>
      Object.keys(entries)
        .sort()
        .map(key => `${key}:${typeof entries[key]}:${placeholdersOf(entries[key] as never).join(',')}`)

    // Assert
    expect(shape(pt)).toEqual(shape(en))
    expect(Object.keys(en).length).toBeGreaterThan(0)
  })

  test('no entry is empty', () => {
    for (const locale of ['en', 'pt-BR'] as const) {
      // Arrange / Act / Assert
      const empty = Object.entries(barMessages[locale]).filter(([, message]) => typeof message === 'string' && !message.trim())
      expect(empty).toEqual([])
    }
  })
})

describe('the restricted project warning', () => {
  test('says it in the three locales and shows it even on the alerts-only bottom line', () => {
    // Arrange / Act / Assert
    expect(barText('pt-BR')('restricted')).toBe('restrito · sem acesso: peça a um admin · nada desta sessão é guardado')
    expect(barText('en')('restricted')).toBe('restricted · no access: ask an admin · nothing from this session is saved')
    expect(barText('es')('restricted')).toBe('restringido · sin acceso: pide a un admin · nada de esta sesión se guarda')
    expect(bottomShown('alerts', { cold: false, lit: false, up: true, restricted: true })).toBe(true)
    expect(bottomShown('never', { cold: false, lit: false, up: true, restricted: true })).toBe(false)
    expect(bottomShown('alerts', { cold: false, lit: false, up: true })).toBe(false)
  })
})
