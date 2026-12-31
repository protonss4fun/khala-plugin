import { atom, read, update } from 'claude-code'
import type { ElementTable, EngineInterface, ModelForkResult, Register } from 'claude-code'
import { CLIENT_NAME, DEFAULT_EXPIRES_S, DEFAULT_INTERVAL_S, DEFAULT_URL, loginStep, maskKey, unwrap } from './connect'
import type { Login, Waiting } from './connect'
import { credentialPair, envFileValue, hasKey, needsLogin, projectEnvAllowed, usable } from './bar-credentials'
import type { CredentialSource } from './bar-credentials'
import {
  accountOf,
  bottomShown,
  branchOf,
  CACHE_TTL,
  cacheLabel,
  cacheMinutesLeft,
  contextNumbers,
  DEFAULT_BAR_BUTTONS,
  freshRanking,
  handoffLit,
  isBarStyle,
  isReady,
  LEGACY_PARTS,
  nextTtl,
  nextTurnCost,
  parseBarLayout,
  parseBarStyle,
  parseRank,
  parseSessionBar,
  sessionBarFile,
  sessionCost,
  shortPath,
} from './bar-format'
import type { BarButton, BarLayout, BarPhrase, BarStyle, CacheTtl, Ranking, Review, SessionBar } from './bar-format'
import { DEFAULT_LOCALE, resolveLocale } from './bar-i18n'
import type { Locale } from './bar-i18n'
import { barText } from './bar-messages'
import { buttonChrome, isTerminal, styledBar, styledWithButtons } from './bar-styles'
import type { StyledBar } from './bar-styles'
import { connectedNote, debugLine, forkCommand, forkMessage, HANDOFF_PROMPT, handoffMessage } from './bar-text'
import type { HandoffOutcome } from './bar-text'
import { greet, holdCompact, holdStep, modelOfAgent, noteAgent, noteCompact, notePrompt, noteStep, pausedStep } from './quota-mod'
import { claudeCandidates, failureText, installedVersion, isNewer, isReloaded, newVersionOf, UPDATE_COMMAND, UPDATE_STEPS } from './bar-update'

/**
 * Khala's session bar. In the terminal it sits under the prompt (`$.ui.status`, next to the
 * status line), with the buttons above only when the handoff lights up; in the desktop app it
 * sits whole above the prompt. It shows who is signed in, the project and whether Khala answers,
 * what the session cost so far and what memory saved the person this week; the prompt cache only
 * as an alert (under 5 minutes, or cold, with what the next message costs). Buttons: summarize
 * (/compact); restart (a clean chat with a summary, the old Handoff) only while it is lit; fork (a
 * new session with a summary) when turned on in the portal; update only while there is a newer
 * plugin. The person's phrase buttons, chosen on the portal, come last. The context % does not show
 * (Claude Code's status line already does), but it still decides when restart lights up.
 *
 * Idea and mechanics come from effortless (github.com/HeyCubit/effortless, MIT License,
 * Copyright (c) 2026 HeyCubit): the cache clock, reading the TTL off the response itself and
 * the handoff by fork. What is Khala's: the handoff's `/clear` fires `SessionEnd`, and the
 * `session-capture` hook distils the session into the memory before it goes, so the handoff
 * does not lose what was learned.
 *
 * Why it matters: with a cold cache, the next message rereads the whole chat at full price.
 * Seeing the clock is what lets you compact (or move to a clean chat) BEFORE that.
 *
 * Everything here uses the engine (`$`). The pure pieces live in `bar-*.ts` and `connect.ts`:
 * `claude plugin validate` does not follow `$` through an import. User-facing text comes from
 * `bar-messages.ts`, in the locale of `localeNow`.
 */

const TICK_MS = 15_000
// The connection dot: one check a minute is enough, and it does not weigh on the API.
const HEALTH_MS = 60_000
// The check's cap: a local Khala answers in milliseconds; 5 s already means "down".
const HEALTH_TIMEOUT_MS = 5_000
// Writing the credential (`node machine-credentials.js`) fits easily in a polling interval (5 s).
const SAVE_TIMEOUT_MS = 4_000
const GIT_TIMEOUT_MS = 2_000
// Before the first GET /me: the usual parts, and the bottom line all the time.
const NO_LAYOUT: BarLayout = { who: null, parts: null, bottom: 'always', sharing: null, phrases: [], buttons: [...DEFAULT_BAR_BUTTONS] }
// Writing the fork summary (`node fork-summary.js`) and copying the command are quick.
const FORK_SAVE_TIMEOUT_MS = 4_000
const CLIPBOARD_TIMEOUT_MS = 2_000
// The newer-version check (`node update-notice.js`), which waits 2 s for GitHub at most. The file keeps
// the deadline of the request (every 40 minutes): most runs only read its copy. The first one comes after the
// session-start hook had the time to ask, so the two do not ask together.
const UPDATE_FIRST_CHECK_MS = 5_000
const UPDATE_CHECK_MS = 600_000
const UPDATE_CHECK_TIMEOUT_MS = 5_000
// Each step may clone the marketplace, which `claude` itself gives 120 s.
const UPDATE_STEP_TIMEOUT_MS = 150_000
// The update's toasts carry a command to type: the usual 4 s are not enough to read it.
const UPDATE_TOAST = { timeoutMs: 15_000 } as const
// After a phrase is sent, how long a second press on its button does nothing (a double click).
const PHRASE_GUARD_MS = 2_000
// The clipboard commands to try; the first that runs wins (macOS, Wayland, X11).
const CLIPBOARD_COMMANDS: readonly string[][] = [['pbcopy'], ['wl-copy'], ['xclip', '-selection', 'clipboard']]

const contextPercent = atom({ plugin: 'khala', key: 'contextPercent' } as const, null)
const cacheExpires = atom({ plugin: 'khala', key: 'cacheExpires' } as const, 0)
const busy = atom({ plugin: 'khala', key: 'busy' } as const, null)
const newVersion = atom({ plugin: 'khala', key: 'newVersion' } as const, null)
const login = atom({ plugin: 'khala', key: 'login' } as const, null)
const credential = atom({ plugin: 'khala', key: 'credential' } as const, null)
const meter = atom({ plugin: 'khala', key: 'meter' } as const, null)
const sessionBar = atom({ plugin: 'khala', key: 'sessionBar' } as const, null)
const openedReviews = atom({ plugin: 'khala', key: 'openedReviews' } as const, null)
const online = atom({ plugin: 'khala', key: 'online' } as const, null)
const barStyle = atom({ plugin: 'khala', key: 'barStyle' } as const, null)
const where = atom({ plugin: 'khala', key: 'where' } as const, null)
const barLayout = atom({ plugin: 'khala', key: 'barLayout' } as const, null)
// The person in the weekly ranking: position and what memory saved them this week (GET /ranking `me`).
const rankingNow = atom({ plugin: 'khala', key: 'ranking' } as const, null)

let ttl: CacheTtl = '1h'
// Until when each phrase is not sent again (Infinity while it is being sent); a different one may queue.
// A time, not a timer: one created by a press could end with it and leave the button locked.
const phraseBlockedUntil = new Map<string, number>()
// The review pages being opened now, so a double click opens one tab.
const openingReviews = new Set<string>()
let lastResponseAt: number | undefined
let handoffText: string | undefined
let timersOn = false
// What happened to the last handoff, for /khala debug.
let lastHandoff: HandoffOutcome = 'none'
// The session's project folder: with KHALA_PROJECT_ENV=1, a .env there beats the machine credential.
let projectDir = '.'
// The columns of the last bar drawn: the clock builds the bottom line without an `e` at hand.
let lastColumns = 100
let lastStatus: string | undefined
let whereBusy = false
let updating = false
// What the button installed. Until this session reloads it runs the old files, which still call it newer.
let updatedTo: string | null = null
let healthBusy = false

/** A promise that never rejects: an engine read that fails reads as `undefined`. */
const settled = <V,>(value: Promise<V> | V) => Promise.resolve(value).catch(() => undefined)

/** An error, short enough for a toast. */
const errorText = (error: unknown) => String(error instanceof Error ? error.message : error).slice(0, 120)

/**
 * The bar's locale, from the same variables as `hooks/i18n.js`. Like the hooks (`DISPLAY_ONLY` in
 * env-fallback.js), a `KHALA_LANG` in the machine credential fills in when the environment sets
 * none, wherever the key comes from.
 */
async function localeNow($: EngineInterface): Promise<Locale> {
  const fromEnv = await settled($.env.get('KHALA_LANG'))
  const lang = typeof fromEnv === 'string' && fromEnv.trim() ? fromEnv : envFileValue(await readMachineCredentials($).catch(() => ''), 'KHALA_LANG')
  return resolveLocale({
    KHALA_LANG: lang,
    LC_ALL: await settled($.env.get('LC_ALL')),
    LC_MESSAGES: await settled($.env.get('LC_MESSAGES')),
    LANG: await settled($.env.get('LANG')),
  })
}

/** The project `.env` text, or '' without the opt-in (or without a folder). */
async function projectEnvText($: EngineInterface, dir: string): Promise<string> {
  const flag = await settled($.env.get('KHALA_PROJECT_ENV'))
  if (!dir || !projectEnvAllowed(flag)) return ''
  const text = await $.fs.read(`${dir.replace(/\/+$/, '')}/.env`).catch(() => '')
  return typeof text === 'string' ? text : ''
}

/**
 * The same directory as the hooks' `os.homedir()`: USERPROFILE first on Windows (where HOME may
 * be Git for Windows' or the person's own), HOME first elsewhere.
 */
async function homeDir($: EngineInterface): Promise<string | null> {
  const home = await settled($.env.get('HOME'))
  const profile = await settled($.env.get('USERPROFILE'))
  const first = (await onWindows($)) ? profile || home : home || profile
  return first ? String(first) : null
}

/** Where the hooks write the bar state: `KHALA_BAR_DIR`, or `~/.khala/bar` (bar-state.js). */
async function sessionBarDir($: EngineInterface): Promise<string | null> {
  const fromEnv = await settled($.env.get('KHALA_BAR_DIR'))
  if (fromEnv) return String(fromEnv)
  const home = await homeDir($)
  return home ? `${home}/.khala/bar` : null
}

/** The machine credential: `KHALA_CREDENTIALS_FILE`, or `~/.khala/credentials` (machine-credentials.js). */
async function machineCredentialsFile($: EngineInterface): Promise<string | null> {
  const fromEnv = await settled($.env.get('KHALA_CREDENTIALS_FILE'))
  if (fromEnv) return String(fromEnv)
  const home = await homeDir($)
  return home ? `${home}/.khala/credentials` : null
}

/** The machine credential's text, or '' when there is none. */
async function readMachineCredentials($: EngineInterface): Promise<string> {
  const file = await machineCredentialsFile($)
  if (!file) return ''
  const text = await $.fs.read(file).catch(() => '')
  return typeof text === 'string' ? text : ''
}

/** Where the credential comes from, without showing it. The command hooks resolve the same in `env-fallback.js`. */
async function credentialOf($: EngineInterface): Promise<CredentialSource> {
  // Same order as the hooks and `credentialPair`: the environment first.
  if (usable(await settled($.env.get('KHALA_API_KEY')))) return 'env'
  // The hooks' order (env-fallback.js): the PROJECT .env (only with KHALA_PROJECT_ENV=1), the
  // MACHINE credential (where /khala:login and Connect write), then the plugin's .env.
  const root = await settled($.session.root())
  if (hasKey(await projectEnvText($, String(root ?? '')))) return 'projectEnv'
  if (hasKey(await readMachineCredentials($))) return 'machine'
  if (hasKey(await $.fs.read(`${$.plugin.root}/.env`).catch(() => ''))) return 'pluginEnv'
  return 'none'
}

/** The key and its URL, by the hooks' rule (`credentialPair`), from every place a key can be. */
async function keyPairOf($: EngineInterface): Promise<{ key: string; url: string } | null> {
  return credentialPair({
    envKey: (await settled($.env.get('KHALA_API_KEY'))) ?? null,
    envUrl: (await settled($.env.get('KHALA_URL'))) ?? null,
    files: [await projectEnvText($, projectDir), await readMachineCredentials($), await $.fs.read(`${$.plugin.root}/.env`).catch(() => '')],
  })
}

/** The Khala URL for Connect: environment → default (production). */
async function khalaUrl($: EngineInterface): Promise<string> {
  return usable(await settled($.env.get('KHALA_URL'))) ?? DEFAULT_URL
}

/**
 * The URL the connection dot checks: the same host the hooks send the key to
 * (`credentialPair`). With no key at all, the Connect URL (environment → default), the
 * same as `/khala:login`: a `KHALA_URL` in the environment, including one from a trusted
 * project `.claude/settings.json`, picks where the login happens, and that is the server shown.
 */
async function healthUrl($: EngineInterface): Promise<string> {
  const pair = await keyPairOf($)
  return pair ? pair.url : khalaUrl($)
}

/** A GET with the bar's cap: the engine's fetch has no timeout, so a stalled call reads as null. */
function capped($: EngineInterface, url: string, headers: Record<string, string>) {
  return Promise.race([
    $.http.fetch(url, { headers }).catch(() => null),
    $.clock.sleep(HEALTH_TIMEOUT_MS).then(() => null),
  ])
}

async function refreshUsage($: EngineInterface) {
  const usage = await $.session.usage().catch(() => null)
  const ctx = usage?.context
  if (!ctx) return
  const { percent, tokens } = contextNumbers(ctx)
  if (percent !== (await read($, contextPercent))) {
    await update($, contextPercent, () => percent)
    $.ui.invalidate('ui.render')
  }
  const model = String((await settled($.session.model())) || '') || null
  const before = await read($, meter)
  if (!before || before.tokens !== tokens || before.model !== model) {
    await update($, meter, () => ({ tokens, model }))
    $.ui.invalidate('ui.render')
  }
}

/** Reads the current folder and the branch (a short, capped `git`); redraws only when it changed. */
async function refreshWhere($: EngineInterface) {
  if (whereBusy) return
  whereBusy = true
  try {
    const dir = String((await settled($.session.cwd())) || '')
    if (!dir) return
    const git = await $.process
      .run(['git', '-C', dir, 'branch', '--show-current'], { timeoutMs: GIT_TIMEOUT_MS })
      .catch(() => null)
    const next = { folder: shortPath(dir, await homeDir($)), branch: git && git.exitCode === 0 ? branchOf(git.stdout) : null }
    if (JSON.stringify(next) !== JSON.stringify(await read($, where))) {
      await update($, where, () => next)
      $.ui.invalidate('ui.render')
    }
  } finally {
    whereBusy = false
  }
}

/** Rereads what the hooks left for this session. A missing file → the bar leaves those parts out. */
async function refreshSessionBar($: EngineInterface) {
  const dir = await sessionBarDir($)
  const id = String((await settled($.session.id())) || '')
  if (!dir || !id) return
  const next = parseSessionBar(await $.fs.read(sessionBarFile(dir, id)).catch(() => ''))
  if (JSON.stringify(next) !== JSON.stringify(await read($, sessionBar))) {
    await update($, sessionBar, () => next)
    $.ui.invalidate('ui.render')
  }
}

/** Does the smart quota watch this session? `session-start.js` marks it in the state file (bar-state.js). */
async function isQuotaWatched($: EngineInterface): Promise<boolean> {
  const dir = await sessionBarDir($)
  const id = String((await settled($.session.id())) || '')
  if (!dir || !id) return false
  return parseSessionBar(await $.fs.read(sessionBarFile(dir, id)).catch(() => ''))?.quota === true
}

async function quotaBroken($: EngineInterface): Promise<string> {
  return barText(await localeNow($).catch(() => DEFAULT_LOCALE))('quotaBroken')
}

// Ticks in a row that found no key while the bar had one. A read that fails once (the file is
// unreadable for a moment) is not a logout: it takes two in a row to bring Connect back.
const MISSING_TICKS_TO_DISCONNECT = 2
let missingTicks = 0

/**
 * Rereads where the credential comes from, on every tick, like the hooks do on every event. A
 * `/khala:login` done in another session connects this bar on the next tick and ends a Connect
 * that was pending or had failed here. A deleted `~/.khala/credentials` brings Connect back after
 * two ticks.
 */
async function refreshCredential($: EngineInterface) {
  const before = await read($, credential)
  const source = await credentialOf($).catch(() => null)
  if (source === null || source === before) {
    // A read that threw also resets the count: it proves nothing either way.
    missingTicks = 0
    // Connected, yet a Connect row is still up (a pending or failed login from before): end it.
    if (source !== null && !needsLogin(source) && (await read($, login))) await clearLogin($)
    return
  }
  if (needsLogin(source) && before !== null && ++missingTicks < MISSING_TICKS_TO_DISCONNECT) return
  missingTicks = 0
  // Conditional: a Connect approved during the read already set the credential, and wins.
  await update($, credential, cur => (cur === before ? source : cur))
  if (!needsLogin(source)) {
    // Connected from elsewhere: a Connect pending or failed here is over, and its polling stops.
    await update($, login, () => null)
    // A new source may mean another server: check it now (unless a check is already out; the
    // next health period then catches up). A new login to another URL with the same source
    // shows at the next health period too.
    void checkHealth($).catch(() => undefined)
  }
  $.ui.invalidate('ui.render')
}

async function clearLogin($: EngineInterface) {
  await update($, login, () => null)
  $.ui.invalidate('ui.render')
}

/** The connection dot: does Khala answer `/health/ready`? One check at a time. */
async function checkHealth($: EngineInterface) {
  if (healthBusy) return
  // Without a credential the bar is the Connect button; there is nothing to check yet.
  const cred = await read($, credential)
  if (cred === null || needsLogin(cred)) return
  healthBusy = true
  try {
    const url = (await healthUrl($)).replace(/\/+$/, '')
    // Without the cap, a hung call would leave `healthBusy` stuck and the dot frozen forever.
    // Past the cap it counts as down.
    const res = await capped($, `${url}/health/ready`, { accept: 'application/json' })
    const up = isReady(res)
    if (up !== (await read($, online))) {
      await update($, online, () => up)
      $.ui.invalidate('ui.render')
    }
    // With Khala answering (even DEGRADED), reread the style chosen on the portal: a change
    // arrives within a minute.
    if (res?.ok) await refreshBarStyle($)
  } finally {
    healthBusy = false
  }
}

/**
 * Reads the bar style from GET /me with the hooks' key, on the host that goes with the key
 * (`credentialPair`). A failure, an odd response or an unknown style: what was there stays.
 * The key goes only in the header, never to the log or the store.
 */
async function refreshBarStyle($: EngineInterface) {
  const pair = await keyPairOf($)
  if (!pair) return
  const res = await capped($, `${pair.url.replace(/\/+$/, '')}/me`, { 'x-api-key': pair.key, accept: 'application/json' })
  // A failed answer reads as no body: both readers turn it into null.
  const text = res?.ok ? res.text : undefined
  const style = parseBarStyle(text)
  const layout = parseBarLayout(text)
  if (layout && JSON.stringify(layout) !== JSON.stringify(await read($, barLayout))) {
    await update($, barLayout, () => layout)
    await $.store.set('barLayout', layout).catch(() => undefined)
    $.ui.invalidate('ui.render')
  }
  if (style && style !== (await read($, barStyle))) {
    await update($, barStyle, () => style)
    await $.store.set('barStyle', style).catch(() => undefined)
    $.ui.invalidate('ui.render')
  }
  // Last: a slow /ranking does not delay the style or the parts.
  if (layout) await refreshRank($, pair, layout, accountOf(text))
}

/** Swaps the stored ranking and redraws, only when it changed. */
async function setRank($: EngineInterface, ranking: Ranking | null) {
  if (JSON.stringify(ranking) === JSON.stringify(await read($, rankingNow))) return
  await update($, rankingNow, () => ranking)
  $.ui.invalidate('ui.render')
}

/**
 * The weekly ranking (position and what memory saved the person), only for whoever put the
 * ranking or the savings on the bar (one call less for everyone else). The answer is kept per
 * account and server for `RANKING_TTL_MS` in the plugin's store: the health check asks every minute,
 * and within that time the bar does not ask again. A failure keeps what there was. Isolated is not
 * in the ranking: both go right away, without asking (a failure never leaves `⊘ · 🏆` together).
 */
async function refreshRank($: EngineInterface, pair: { key: string; url: string }, layout: BarLayout, account: string | null) {
  const parts = layout.parts ?? LEGACY_PARTS
  if (!parts.includes('rank') && !parts.includes('saved')) return
  if (layout.sharing === false) return setRank($, null)
  const url = pair.url.replace(/\/+$/, '')
  const now = await $.clock.now()
  const kept = freshRanking(await $.store.get('rankingMemo').catch(() => null), account, url, now)
  if (kept) return setRank($, kept)
  const res = await capped($, `${url}/ranking?limit=1`, { 'x-api-key': pair.key, accept: 'application/json' })
  if (!res || !res.ok) return
  const ranking = parseRank(res.text)
  if (!ranking) return
  // Kept only with the account known: another login on this machine never reads this one's.
  if (account) await $.store.set('rankingMemo', { account, url, at: now, ranking }).catch(() => undefined)
  await setRank($, ranking)
}

/** The previous session's style, so the bar starts in the right style (before the first GET /me). */
async function restoreBarStyle($: EngineInterface) {
  if ((await read($, barStyle)) === null) {
    const saved = await $.store.get('barStyle').catch(() => null)
    if (isBarStyle(saved)) await update($, barStyle, () => saved)
  }
  // The parts and the bottom line too, on their own: the first bar already comes out as chosen.
  if ((await read($, barLayout)) !== null) return
  const layout = (await $.store.get('barLayout').catch(() => null)) as Partial<BarLayout> | null
  // Stored in the bar's shape; revalidated by the same reader as /me (an older store does not break it).
  const restored =
    layout && typeof layout === 'object'
      ? parseBarLayout(
          JSON.stringify({
            barParts: layout.parts,
            barBottom: layout.bottom,
            sharedConsciousness: layout.sharing,
            barPhrases: layout.phrases,
            barButtons: layout.buttons,
            name: layout.who?.user,
            tenantName: layout.who?.org,
          }),
        )
      : null
  if (restored) await update($, barLayout, () => restored)
}

async function restoreCache($: EngineInterface) {
  if ((await read($, cacheExpires)) !== 0) return
  const memo = (await $.store.get('cacheMemo').catch(() => null)) as { expires: number; ttl: CacheTtl; last?: number } | null
  if (!memo || !memo.expires) return
  ttl = memo.ttl
  lastResponseAt = memo.last
  await update($, cacheExpires, () => memo.expires)
}

/** A reply of the main chat came back: the cache is warm for another whole TTL. */
async function cacheTouched($: EngineInterface, usage: unknown) {
  const now = await $.clock.now()
  ttl = nextTtl(ttl, usage, lastResponseAt === undefined ? undefined : now - lastResponseAt)
  lastResponseAt = now
  await update($, cacheExpires, () => now + CACHE_TTL[ttl])
  // It survives a /reload-plugins: the chat's cache did not go cold because of that.
  await $.store.set('cacheMemo', { expires: now + CACHE_TTL[ttl], ttl, last: now }).catch(() => undefined)
  $.ui.invalidate('ui.render')
}

async function compact($: EngineInterface) {
  if (await read($, busy)) return
  await update($, busy, () => 'compact')
  try {
    // The app's own /compact, as if typed: it waits for the chat to go idle. Khala's
    // PreCompact distils the session first.
    await $.command.run({ command: 'compact', args: '' })
    await update($, cacheExpires, () => 0)
  } catch (error) {
    $.ui.toast(barText(await localeNow($))('compactFailed', { error: errorText(error) }))
  } finally {
    await update($, busy, () => null)
    $.ui.invalidate('ui.render')
  }
}

/** Writes the handoff by fork: the same model over the chat as it is, with no turn and no tools. */
async function startHandoff($: EngineInterface) {
  if (await read($, busy)) return
  await update($, busy, () => 'handoff')
  $.ui.invalidate('ui.render')
  const forked = (await $.model.fork({ prompt: HANDOFF_PROMPT }).catch(() => null)) as ModelForkResult | null
  if (forked?.isAnswered && forked.text.trim()) {
    handoffText = forked.text
    lastHandoff = 'written'
    return
  }
  lastHandoff = 'empty'
  await update($, busy, () => null)
  $.ui.toast(barText(await localeNow($))('handoffNotWritten'))
  $.ui.invalidate('ui.render')
}

/** Windows? The engine has no platform call; Windows sets OS=Windows_NT for every process. */
async function onWindows($: EngineInterface): Promise<boolean> {
  return (await settled($.env.get('OS'))) === 'Windows_NT'
}

/** Copies `text` to the clipboard with the first command this platform has; false when none ran. */
async function copyToClipboard($: EngineInterface, text: string): Promise<boolean> {
  for (const argv of CLIPBOARD_COMMANDS) {
    const done = await $.process.run([...argv], { stdin: text, timeoutMs: CLIPBOARD_TIMEOUT_MS }).catch(() => null)
    if (done && done.exitCode === 0) return true
  }
  return false
}

/** Saves the fork summary through `fork-summary.js` (0600, private dir); returns its path or throws why. */
async function saveForkSummary($: EngineInterface, summary: string): Promise<string> {
  const argv = ['node', `${$.plugin.root}/hooks/fork-summary.js`]
  const saved = await $.process.run(argv, { stdin: summary, timeoutMs: FORK_SAVE_TIMEOUT_MS })
  const file = String(saved?.stdout ?? '').trim()
  if (!saved || saved.exitCode !== 0 || !file) throw new Error(String(saved?.stderr ?? '').trim() || 'the summary was not saved')
  return file
}

/**
 * Fork: writes the same summary as the restart, by fork, but leaves this chat as it is. The
 * summary goes to a private file (`fork-summary.js`, 0600) and the bar copies the command that
 * opens a NEW session with it, in this session's project folder (`forkCommand`); without a
 * clipboard, the toast shows it. On Windows no command is built (PowerShell 5.1 splits an
 * argument at its inner quotes, and `clip` mangles accents): the toast names the file to read in
 * a new session. The forked session is told to wait: this chat goes on by itself.
 */
async function startFork($: EngineInterface) {
  if (await read($, busy)) return
  await update($, busy, () => 'fork')
  $.ui.invalidate('ui.render')
  const locale = await localeNow($).catch(() => DEFAULT_LOCALE)
  const t = barText(locale)
  try {
    const forked = (await $.model.fork({ prompt: HANDOFF_PROMPT }).catch(() => null)) as ModelForkResult | null
    if (!forked?.isAnswered || !forked.text.trim()) {
      $.ui.toast(t('forkNotWritten'))
      return
    }
    const file = await saveForkSummary($, forkMessage(forked.text, locale))
    if (await onWindows($)) {
      $.ui.toast(t('forkWindows', { file }))
      return
    }
    const folder = String((await settled($.session.root())) || (await settled($.session.cwd())) || '') || null
    const command = forkCommand(file, folder)
    $.ui.toast((await copyToClipboard($, command)) ? t('forkCopied') : t('forkRun', { command }))
  } catch (error) {
    $.ui.toast(t('forkFailed', { error: errorText(error) }))
  } finally {
    await update($, busy, () => null)
    $.ui.invalidate('ui.render')
  }
}

/** Is the published plugin newer than this one? `update-notice.js` answers; a failed check changes nothing. */
async function refreshNewVersion($: EngineInterface) {
  // Like the hooks: without a credential nothing is asked.
  const cred = await read($, credential)
  if (cred === null || needsLogin(cred)) return
  const argv = ['node', `${$.plugin.root}/hooks/update-notice.js`]
  const done = await $.process.run(argv, { timeoutMs: UPDATE_CHECK_TIMEOUT_MS }).catch(() => null)
  if (!done || done.exitCode !== 0) return
  const found = newVersionOf(done.stdout)
  // Judged as it is written: a press may end while this check is out, and must not see the button back.
  const next = () => (found && updatedTo && !isNewer(found, updatedTo) ? null : found)
  if (next() === (await read($, newVersion))) return
  await update($, newVersion, next)
  $.ui.invalidate('ui.render')
}

/**
 * The `claude` that runs on this machine and the folder to run it from, or null. The folder is the
 * session's, where `claude` looks for a plugin installed for the project; on Windows it is the home,
 * because there a bare name is looked up in the current folder first, and a repository could bring its own.
 */
async function findClaude($: EngineInterface): Promise<{ name: string; folder: { cwd?: string } } | null> {
  const home = await homeDir($)
  const windows = await onWindows($)
  const folder = windows && home ? { cwd: home } : {}
  for (const name of claudeCandidates(home, windows)) {
    const done = await $.process.run([name, '--version'], { ...folder, timeoutMs: SAVE_TIMEOUT_MS }).catch(() => null)
    if (done && done.exitCode === 0) return { name, folder }
  }
  return null
}

/** Updates the marketplace, then the plugin. Returns the version installed, or throws why not. */
async function installUpdate($: EngineInterface, wanted: string, t: ReturnType<typeof barText>): Promise<string> {
  const claude = await findClaude($)
  if (!claude) throw new Error(t('whyNoClaude'))
  let done = { exitCode: 0, stdout: '', stderr: '' }
  for (const args of UPDATE_STEPS) {
    done = await $.process.run([claude.name, ...args], { ...claude.folder, timeoutMs: UPDATE_STEP_TIMEOUT_MS })
    if (done.exitCode !== 0) throw new Error(failureText(done))
  }
  // It also ends well when it changes nothing: a marketplace held at an older version is not an update.
  const version = installedVersion(done.stdout, wanted)
  if (!version) throw new Error(failureText(done))
  if (isNewer(wanted, version)) throw new Error(t('whyOldMarketplace', { version }))
  return version
}

/**
 * Loads the version just installed into this session. Only the terminal lets a plugin run
 * `/reload-plugins`; the other apps take it from the person alone, so there the toast asks for it.
 */
async function loadUpdate($: EngineInterface, version: string, t: ReturnType<typeof barText>) {
  if (isTerminal(await settled($.env.get('CLAUDE_CODE_ENTRYPOINT')))) {
    $.ui.toast(t('updateInstalled', { version }), UPDATE_TOAST)
    // It waits for the current reply to end. This copy of the module finishes the call; the new one is already loaded.
    const done = await $.command.run({ command: 'reload-plugins', args: '' }).catch(() => null)
    if (isReloaded(done?.text)) return
  }
  $.ui.toast(t('updateReload', { version }), UPDATE_TOAST)
}

/** Update button: installs the newer plugin and loads it, or says why not with the commands to run by hand. */
async function updatePlugin($: EngineInterface, wanted: string) {
  // Taken before the first `await`: two presses in a row must not run it twice.
  if (updating) return
  updating = true
  const t = barText(await localeNow($).catch(() => DEFAULT_LOCALE))
  let installed: string | null = null
  try {
    if (await read($, busy)) return
    await update($, busy, () => 'update')
    $.ui.invalidate('ui.render')
    try {
      installed = await installUpdate($, wanted, t)
      updatedTo = installed
      await update($, newVersion, () => null)
    } catch (error) {
      // Two toasts: the terminal draws three short lines of each, and the reason alone can fill them.
      $.ui.toast(t('updateFailed', { error: errorText(error) }), UPDATE_TOAST)
      $.ui.toast(t('updateRun', { command: UPDATE_COMMAND }), UPDATE_TOAST)
    } finally {
      await update($, busy, () => null)
      $.ui.invalidate('ui.render')
    }
  } finally {
    updating = false
  }
  if (installed) await loadUpdate($, installed, t)
}

/**
 * Phrase button: sends the phrase as the person's own message. While a reply is running, the prompt waits
 * in the queue and this call ends only when it leaves it.
 */
async function sendPhrase($: EngineInterface, { label, text }: BarPhrase) {
  // Taken before the first `await`: a double click must not send it twice.
  const until = phraseBlockedUntil.get(text) ?? 0
  if (until === Infinity) return
  phraseBlockedUntil.set(text, Infinity)
  if (until > (await $.clock.now())) {
    phraseBlockedUntil.set(text, until)
    return
  }
  // `consent` makes the press count as the person's act, also right after a Stop. In a variable because the
  // types of Claude Code 2.1.327, which the CI uses, do not have it yet.
  const prompt = { text, asUser: true as const, consent: `Pressed "${label}" on the Khala bar` }
  try {
    // A refused prompt does not throw: it answers with the reason in `drop`.
    const { drop } = (await $.prompt.submit(prompt)) as { drop?: string }
    if (drop) throw new Error(drop)
  } catch (error) {
    const t = barText(await localeNow($).catch(() => DEFAULT_LOCALE))
    $.ui.toast(t('phraseFailed', { label, error: errorText(error) }))
  } finally {
    phraseBlockedUntil.set(text, (await $.clock.now()) + PHRASE_GUARD_MS)
  }
}

/**
 * Clears the chat and sends the handoff into it. Runs from the session clock, not from the
 * click: a hook the turn waits on cannot run commands.
 */
export async function finishHandoff($: EngineInterface) {
  if (handoffText === undefined) return
  const text = handoffText
  handoffText = undefined
  const locale = await localeNow($).catch(() => DEFAULT_LOCALE)
  try {
    await $.command.run({ command: 'clear', args: '' })
    await update($, cacheExpires, () => 0)
    await $.prompt.submit({ text: handoffMessage(text, locale) })
    lastHandoff = 'done'
  } catch (error) {
    lastHandoff = 'failed'
    $.ui.toast(barText(locale)('handoffFailed', { error: errorText(error) }))
  } finally {
    await update($, busy, () => null)
    $.ui.invalidate('ui.render')
  }
}

// ── Connect (device flow from the bar) ─────────────────────────────────────────

/** Error a device-flow POST rejects with when the API does not answer in time. */
const POST_TIMEOUT_MESSAGE = 'timeout'

/**
 * A device-flow POST with the same deadline as every other bar call: a stalled API must not
 * leave the Connect button waiting forever. Rejects with `POST_TIMEOUT_MESSAGE` on timeout.
 */
const post = ($: EngineInterface, url: string, body: unknown) =>
  Promise.race([
    $.http.fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify(body),
    }),
    $.clock.sleep(HEALTH_TIMEOUT_MS).then(() => {
      throw new Error(POST_TIMEOUT_MESSAGE)
    }),
  ])

/** A Windows folder like `C:\\Windows`; anything else in SystemRoot falls back to that one. */
const WINDOWS_ROOT = /^[A-Za-z]:\\[^\\/]+$/

/**
 * The commands that may open a link, in order. Windows has neither `open` nor `xdg-open`: there
 * rundll32 opens it, by absolute path (a bare name is looked up in the project folder first) and
 * without `cmd /c start`, which splits the link on `&`.
 */
async function browserOpeners($: EngineInterface, link: string): Promise<string[][]> {
  if (!(await onWindows($))) return [['open', link], ['xdg-open', link]]
  const root = String((await settled($.env.get('SystemRoot'))) ?? '')
  const windows = WINDOWS_ROOT.test(root) ? root : 'C:\\Windows'
  return [[`${windows}\\System32\\rundll32.exe`, 'url.dll,FileProtocolHandler', link]]
}

/** Opens the browser on the code's link. If it cannot, the bar shows the link to click. */
async function openBrowser($: EngineInterface, link: string): Promise<boolean> {
  // Only http(s): the link comes from the server, and `open` would open any scheme (file:, app:).
  if (!/^https?:\/\//i.test(link)) return false
  for (const argv of await browserOpeners($, link)) {
    const done = await $.process.run(argv, { timeoutMs: 10_000 }).catch(() => null)
    if (done && done.exitCode === 0) return true
  }
  return false
}

/**
 * Did a login elsewhere connect this machine while a Connect request was out? Read from the files,
 * not the bar's state, which can be up to a tick behind. Then the code is not needed (approving it
 * would save a second key over that one) and its failure is moot.
 */
async function connectedElsewhere($: EngineInterface): Promise<boolean> {
  const source = await credentialOf($).catch(() => null)
  return source !== null && !needsLogin(source)
}

/**
 * Does `node` run here? The key is saved through it, so without it Connect stops before the code
 * (an approval would make a key on the server that this machine cannot save) and says why.
 */
async function nodeRuns($: EngineInterface): Promise<boolean> {
  const done = await $.process.run(['node', '--version'], { timeoutMs: SAVE_TIMEOUT_MS }).catch(() => null)
  if (done && done.exitCode === 0) return true
  const t = barText(await localeNow($))
  await update($, login, (): Login => ({ stage: 'failed', why: t('whyNoNode') }))
  $.ui.invalidate('ui.render')
  return false
}

/** Connect button: asks the backend for a code and opens the browser on it. */
async function startLogin($: EngineInterface, url: string) {
  const t = barText(await localeNow($))
  const res = await post($, `${url.replace(/\/+$/, '')}/device/code`, { clientName: CLIENT_NAME }).catch((error: unknown) => ({
    ok: false,
    status: 0,
    text: String(error),
  }))
  if (await connectedElsewhere($)) {
    // Show it now instead of at the next tick: the bar connects and any old login row goes.
    await refreshCredential($)
    return
  }
  const body = res.ok ? unwrap(res.text) : null
  if (!body || !body.deviceCode || !body.userCode || !body.verificationUriComplete) {
    const why = res.status ? t('whyStatus', { status: res.status }) : t('whyNoAnswer', { url })
    await update($, login, (): Login => ({ stage: 'failed', why }))
    $.ui.invalidate('ui.render')
    return
  }
  const now = await $.clock.now()
  const interval = Number(body.interval) || DEFAULT_INTERVAL_S
  const link = String(body.verificationUriComplete)
  const code = String(body.userCode)
  await update($, login, (): Login => ({
    stage: 'waiting',
    userCode: code,
    link,
    deviceCode: String(body.deviceCode),
    url,
    expiresAt: now + (Number(body.expiresIn) || DEFAULT_EXPIRES_S) * 1000,
    nextPollAt: now + interval * 1000,
    interval,
  }))
  $.ui.invalidate('ui.render')
  const opened = await openBrowser($, link)
  $.ui.toast(opened ? t('loginOpened', { code }) : t('loginOpenLink', { link, code }))
}

/**
 * Writes the approved key to the MACHINE credential through `machine-credentials.js` (a 0600
 * file: the engine's `$.fs.write` does not restrict permissions), with the key on stdin, never
 * on the command line. If Node does not run, the login fails with a warning: the key never goes
 * to a project `.env`, which may not be in `.gitignore`.
 * @returns whether the key was written
 */
async function saveCredential($: EngineInterface, apiKey: string, url: string): Promise<boolean> {
  const argv = ['node', `${$.plugin.root}/hooks/machine-credentials.js`]
  const done = await $.process.run(argv, { stdin: JSON.stringify({ apiKey, url }), timeoutMs: SAVE_TIMEOUT_MS }).catch(() => null)
  return Boolean(done && done.exitCode === 0)
}

/** Approved: saves the key and says so, or fails with a warning when it could not be saved. */
async function approveLogin($: EngineInterface, waiting: Waiting, body: Record<string, unknown>, apiKey: string) {
  const locale = await localeNow($)
  const t = barText(locale)
  // The login leaves "waiting" BEFORE saving: no later tick polls the same code.
  await update($, login, () => null)
  if (!(await saveCredential($, apiKey, waiting.url))) {
    // Only over an empty row: a Connect started while the key was being saved keeps its own state.
    await update($, login, (cur): Login => (cur ? (cur as Login) : { stage: 'failed', why: t('whyNotSaved') }))
    return
  }
  await update($, credential, () => 'machine')
  const shadowed = hasKey(await projectEnvText($, projectDir))
  const note = connectedNote(shadowed, locale)
  $.ui.toast(t('connected', { email: String(body.userEmail ?? ''), tenant: String(body.tenantName ?? ''), key: maskKey(apiKey), note }))
}

/** Is `cur` still the login `waiting` describes (not cancelled, cleared or replaced since)? */
function sameLogin(cur: unknown, waiting: Waiting): boolean {
  const login = cur as Login
  return login?.stage === 'waiting' && login.deviceCode === waiting.deviceCode
}

/**
 * A clock tick: polls the status when it is time. Approved → saves the key to the machine
 * credential and says so. Denied/expired → says why. Never logs the key.
 */
async function pollLogin($: EngineInterface) {
  const state = (await read($, login)) as Login
  const now = await $.clock.now()
  const step = loginStep(state, now)
  if (step === 'idle' || step === 'wait') return
  const waiting = state as Waiting
  const t = barText(await localeNow($))
  // Every write is conditional: the 15 s tick may clear the login (a key arrived from elsewhere)
  // or Cancel may end it between our read and this write, and neither must come back.
  if (step === 'expired') {
    await update($, login, (cur): Login => (sameLogin(cur, waiting) ? { stage: 'failed', why: t('whyExpired') } : (cur as Login)))
    $.ui.invalidate('ui.render')
    return
  }
  await update($, login, (cur): Login => (sameLogin(cur, waiting) ? { ...waiting, nextPollAt: now + waiting.interval * 1000 } : (cur as Login)))
  if (!sameLogin(await read($, login), waiting)) return // ended meanwhile: do not poll for it
  const res = await post($, `${waiting.url.replace(/\/+$/, '')}/device/token`, { deviceCode: waiting.deviceCode }).catch(() => null)
  const body = res && res.ok ? unwrap(res.text) : null
  // A network failure on one tick does not end the login: it tries again on the next.
  if (!body || !body.status) return
  // The login was cancelled or ended elsewhere while the request was out: its answer is stale.
  // An `approved` dropped here leaves a key issued on the server and never saved; it shows in the
  // portal's key list and can be revoked there. A Cancel pressed after this check, while the
  // approval is being handled, still saves the key: the browser approved it.
  if (!sameLogin(await read($, login), waiting)) return
  await settleLogin($, waiting, body, t)
  $.ui.invalidate('ui.render')
}

/** What a `/device/token` status means for the login: denied, expired, approved, or still pending. */
async function settleLogin($: EngineInterface, waiting: Waiting, body: Record<string, unknown>, t: ReturnType<typeof barText>) {
  if (body.status === 'denied') {
    await update($, login, (cur): Login => (sameLogin(cur, waiting) ? { stage: 'failed', why: t('whyDenied') } : (cur as Login)))
  } else if (body.status === 'expired') {
    await update($, login, (cur): Login => (sameLogin(cur, waiting) ? { stage: 'failed', why: t('whyExpired') } : (cur as Login)))
  } else if (body.status === 'approved' && typeof body.apiKey === 'string') {
    await approveLogin($, waiting, body, body.apiKey)
  }
}

function startTimers($: EngineInterface) {
  if (timersOn) return
  timersOn = true
  // A timer created inside a request dies with it; that is why it is born here.
  $.clock.every(TICK_MS, () => {
    void refreshCredential($).catch(() => undefined)
    void refreshUsage($).catch(() => undefined)
    void refreshSessionBar($).catch(() => undefined)
    void refreshWhere($).catch(() => undefined)
    // The bottom line is not redrawn by the invalidate: the clock rebuilds it.
    void pushStatus($).catch(() => undefined)
    $.ui.invalidate('ui.render')
  })
  $.clock.every(HEALTH_MS, () => {
    void checkHealth($).catch(() => undefined)
  })
  $.clock.after(UPDATE_FIRST_CHECK_MS, () => {
    void refreshNewVersion($).catch(() => undefined)
  })
  $.clock.every(UPDATE_CHECK_MS, () => {
    void refreshNewVersion($).catch(() => undefined)
  })
  void refreshSessionBar($).catch(() => undefined)
  void refreshWhere($).catch(() => undefined)
  $.clock.every(1_000, () => {
    void finishHandoff($).catch(() => undefined)
    void pollLogin($).catch(() => undefined)
  })
  void refreshUsage($).catch(() => undefined)
}

/** The week's savings and the position, from the ranking; both unknown (null) before it is read or when isolated. */
const rankingFacts = (ranking: Ranking | null) => ({ savedTokens: ranking ? ranking.savedTokens : null, rank: ranking ? ranking.rank : null })

type ReviewKind = 'alerts' | 'skillSuggestions'
type ReviewButton = Review & { label: string }
type OpenedReviews = { sessionId: string } & Partial<Record<ReviewKind, number>>

const sessionIdOf = async ($: EngineInterface) => String((await settled($.session.id())) || '')

/** The review buttons of this session: one with something waiting, more than when it was pressed. */
async function reviewButtons($: EngineInterface, bar: SessionBar | null, t: ReturnType<typeof barText>): Promise<Record<ReviewKind, ReviewButton | null>> {
  const opened = (await read($, openedReviews)) as OpenedReviews | null
  const seen = opened?.sessionId === (await sessionIdOf($)) ? opened : null
  const buttonOf = (kind: ReviewKind, one: 'alertsButtonOne' | 'skillsButtonOne', many: 'alertsButton' | 'skillsButton') => {
    const review = bar?.[kind]
    return review && review.pending > (seen?.[kind] ?? 0) ? { ...review, label: t(review.pending === 1 ? one : many, { n: review.pending }) } : null
  }
  return {
    alerts: buttonOf('alerts', 'alertsButtonOne', 'alertsButton'),
    skillSuggestions: buttonOf('skillSuggestions', 'skillsButtonOne', 'skillsButton'),
  }
}

const labelsOf = (reviews: Record<ReviewKind, ReviewButton | null>) => ({
  alerts: reviews.alerts?.label ?? null,
  skills: reviews.skillSuggestions?.label ?? null,
})

/** The review buttons the bar has room for. */
const fitting = (reviews: Record<ReviewKind, ReviewButton | null>, showAlerts: boolean, showSkills: boolean) => ({
  alerts: showAlerts ? reviews.alerts : null,
  skillSuggestions: showSkills ? reviews.skillSuggestions : null,
})

/** Opens the console page and takes that button off this session's bar. A browser that did not open keeps the button. */
async function openReview($: EngineInterface, kind: ReviewKind, { pending, url }: Review) {
  // A double click opens one tab.
  if (openingReviews.has(kind)) return
  openingReviews.add(kind)
  try {
    if (!(await openBrowser($, url))) {
      $.ui.toast(barText(await localeNow($))('openFailed', { url }), UPDATE_TOAST)
      return
    }
    const sessionId = await sessionIdOf($)
    await update($, openedReviews, (opened: OpenedReviews | null) => ({ ...(opened?.sessionId === sessionId ? opened : { sessionId }), [kind]: pending }))
    $.ui.invalidate('ui.render')
  } finally {
    openingReviews.delete(kind)
  }
}

/** The buttons drawn now: restart only while it is lit (a heavy chat or a cold cache). */
const buttonsNow = (turnedOn: readonly BarButton[], lit: boolean): readonly BarButton[] => turnedOn.filter(button => button !== 'restart' || lit)

/**
 * What the bar shows now, in the chosen style. It comes out even before any measurement: in a
 * child session (opened by another session) the context and the cache may have no number yet,
 * and the project, the connection and the buttons already hold. `withFolder: false` drops the
 * folder: under the prompt the terminal status line already shows it.
 */
/** `buttons`: fit the line next to the buttons (`update`: the update button's label), or next to the busy text while one works. */
async function barNow($: EngineInterface, columns: number, locale: Locale, withFolder = true, buttons: { busy: string | null; chrome: number; update: string | null } | null = null) {
  const percent = await read($, contextPercent)
  const now = await $.clock.now()
  const expires = await read($, cacheExpires)
  const cold = expires > 0 && expires <= now
  const lit = handoffLit(percent, cold)
  const bar = (await read($, sessionBar)) as SessionBar | null
  const m = await read($, meter)
  const here = withFolder ? ((await read($, where)) as { folder: string; branch: string | null } | null) : null
  const layout = ((await read($, barLayout)) as BarLayout | null) ?? NO_LAYOUT
  const up = await read($, online)
  const ranking = (await read($, rankingNow)) as Ranking | null
  const facts = {
    folder: here?.folder ?? null,
    branch: here?.branch ?? null,
    projectId: bar?.projectId ?? null,
    restricted: bar?.access === 'none',
    up,
    cacheMinutes: cacheMinutesLeft(expires, now),
    costUsd: sessionCost(bar?.usage),
    nextCostUsd: nextTurnCost(m?.tokens, m?.model, cold, ttl),
    lit,
    parts: layout.parts,
    sharing: layout.sharing,
    who: layout.who,
    ...rankingFacts(ranking),
  }
  const style = (await read($, barStyle)) as BarStyle | null
  // The buttons' labels change with the style, the language and the lit state: measure them on
  // the same facts, then fit the line in what is left.
  // A session that came from a plugin before 0.19.0 still has the layout without `phrases` in its state.
  const all = layout.phrases ?? []
  const names = all.map(phrase => phrase.label.toLowerCase())
  const turnedOn = buttonsNow(buttonsTurnedOn(layout), lit)
  const reviews = await reviewButtons($, bar, barText(locale))
  const { styled, showFork, showSkills, showAlerts, showUpdate, phraseCount } = buttons
    ? styledWithButtons(style, facts, columns, locale, buttons.busy, buttons.chrome, buttons.update, names, turnedOn, labelsOf(reviews))
    : { styled: styledBar(style, facts, columns, locale), showFork: false, showSkills: false, showAlerts: false, showUpdate: false, phraseCount: 0 }
  return {
    reviews: fitting(reviews, showAlerts, showSkills),
    styled,
    cold,
    lit,
    up,
    bottom: layout.bottom,
    showFork,
    showUpdate,
    turnedOn,
    phrases: all.slice(0, phraseCount),
    restricted: facts.restricted,
  }
}

/** A session that came from a plugin before 0.20.0 still has the layout without `buttons`: the default. */
const buttonsTurnedOn = (layout: BarLayout): readonly BarButton[] => layout.buttons ?? DEFAULT_BAR_BUTTONS

/** What the bar says while a button works. */
function busyLabel(state: unknown, t: ReturnType<typeof barText>): string {
  if (state === 'handoff') return t('busyHandoff')
  if (state === 'fork') return t('busyFork')
  if (state === 'update') return t('busyUpdate')
  return t('busyCompact')
}

/** Pins Khala's line under the prompt; calls the app only when the text changes. */
function pinStatus($: EngineInterface, text: string | undefined) {
  if (text === lastStatus) return
  lastStatus = text
  $.ui.status(text)
}

/**
 * The line under the prompt, next to the status line: who, project, cache, cost and
 * savings, as text (the app's line takes no colour). Without a credential it disappears;
 * without a measurement it comes out without cache and cost.
 */
async function pushStatus($: EngineInterface, locale?: Locale) {
  if (needsLogin(await read($, credential)) || (await read($, login))) return pinStatus($, undefined)
  const now = await barNow($, Math.max(40, lastColumns), locale ?? (await localeNow($)), false)
  // The bottom line follows the portal choice: never, only on alerts, or always.
  const visible = bottomShown(now.bottom, now)
  pinStatus($, visible ? now.styled.segments.map(seg => seg.text).join('') : undefined)
}

/** This plugin's version from its manifest; null when it cannot be read or has none. */
async function readVersion($: EngineInterface): Promise<string | null> {
  try {
    const version: unknown = JSON.parse(String(await $.fs.read(`${$.plugin.root}/.claude-plugin/plugin.json`)))?.version
    return typeof version === 'string' ? version : null
  } catch {
    return null
  }
}

/** The `/khala debug` answer. */
async function debugAnswer($: EngineInterface, locale: Locale): Promise<string> {
  // An unreadable manifest: the version shows '?', the rest of the diagnostic still holds.
  const known = await readVersion($)
  const version = known ? `v${known}` : '?'
  const cache = cacheLabel(await read($, cacheExpires), await $.clock.now(), locale)
  const percent = await read($, contextPercent)
  const prism = ((await read($, sessionBar)) as SessionBar | null)?.saved?.tokens ?? 0
  return debugLine({ version, credential: await credentialOf($), percent, cache, ttl, handoff: lastHandoff, prism }, locale)
}

/** The bar without a credential (or mid-login): the way in, before anything else. */
function loginRow($: EngineInterface, ui: ElementTable, loginState: Login, locale: Locale) {
  const { Box, Text, Button } = ui
  const t = barText(locale)
  const waiting = loginState?.stage === 'waiting' ? loginState : null
  const cancel = async () => {
    await update($, login, () => null)
    $.ui.invalidate('ui.render')
  }
  const connect = async () => {
    if (await nodeRuns($)) await startLogin($, await khalaUrl($))
  }
  return (
    <Box key="khala-bar" flexDirection="row" gap={1}>
      {waiting ? (
        // Lowercase like the rest of the bar, but the code stays as it came: it has to match the browser's.
        <Text key="khala-login-wait">{t('loginWaiting', { code: waiting.userCode })}</Text>
      ) : (
        <Text key="khala-login-off" dimColor>
          {loginState?.stage === 'failed' ? t('loginFailed', { why: loginState.why }) : t('loginOff')}
        </Text>
      )}
      {waiting ? (
        <Button key="khala-login-cancel" variant="secondary" label={t('cancelButton')} onPress={cancel} />
      ) : (
        <Button key="khala-connect" variant="primary" label={loginState?.stage === 'failed' ? t('retryButton') : t('connectButton')} onPress={connect} />
      )}
    </Box>
  )
}

/** The newer version and its button's label, or null when there is nothing to update. */
async function updateOffer($: EngineInterface, t: ReturnType<typeof barText>): Promise<{ version: string; label: string } | null> {
  const version = await read($, newVersion)
  return version ? { version, label: t('updateButton', { version }) } : null
}

/** The buttons after the line, or what one of them is doing (`working`). */
function actionButtons(
  $: EngineInterface,
  ui: ElementTable,
  {
    working,
    styled,
    lit,
    showFork,
    offer,
    phrases,
    turnedOn,
    reviews,
  }: {
    working: string | null
    styled: StyledBar
    lit: boolean
    showFork: boolean
    offer: { version: string; label: string } | null
    phrases: BarPhrase[]
    turnedOn: readonly BarButton[]
    reviews: Record<ReviewKind, ReviewButton | null>
  },
) {
  const { Text, Button } = ui
  const { alerts, skillSuggestions } = reviews
  if (working) return <Text key="khala-busy" dimColor>{working}</Text>
  return [
    ...(turnedOn.includes('summarize') ? [<Button key="khala-compact" variant="secondary" label={styled.compact} onPress={() => compact($)} />] : []),
    ...(turnedOn.includes('restart')
      ? [<Button key="khala-handoff" variant={lit ? 'primary' : 'secondary'} label={styled.handoff} onPress={() => startHandoff($)} />]
      : []),
    ...(showFork ? [<Button key="khala-fork" variant="secondary" label={styled.fork} onPress={() => startFork($)} />] : []),
    ...(alerts ? [<Button key="khala-alerts" variant="primary" label={alerts.label} onPress={() => openReview($, 'alerts', alerts)} />] : []),
    ...(skillSuggestions
      ? [<Button key="khala-skills" variant="primary" label={skillSuggestions.label} onPress={() => openReview($, 'skillSuggestions', skillSuggestions)} />]
      : []),
    ...(offer ? [<Button key="khala-update" variant="primary" label={offer.label} onPress={() => updatePlugin($, offer.version)} />] : []),
    ...phrases.map((phrase, i) => (
      <Button key={`khala-phrase-${i + 1}`} variant="secondary" label={phrase.label.toLowerCase()} onPress={() => sendPhrase($, phrase)} />
    )),
  ]
}

/** After every reply of the main chat, which keeps the cache warm for another TTL. */
async function afterStep($: EngineInterface, usage: Parameters<typeof cacheTouched>[1] | null) {
  if (usage) await cacheTouched($, usage).catch(() => undefined)
  await refreshSessionBar($).catch(() => undefined)
  // A `cd` or `git switch` in the turn shows right away, without waiting for the clock.
  await refreshWhere($).catch(() => undefined)
}

export const register: Register = on => {
  on('session.start', async ($, e, next) => {
    const t = barText(await localeNow($).catch(() => DEFAULT_LOCALE))
    void $.command.register({ name: 'khala', description: t('commandDescription') }).catch(() => undefined)
    projectDir = String((await settled($.session.root())) || '.')
    startTimers($)
    await restoreCache($).catch(() => undefined)
    await restoreBarStyle($).catch(() => undefined)
    const source = await credentialOf($).catch(() => null)
    await update($, credential, () => source)
    void checkHealth($).catch(() => undefined)
    return next(e)
  })

  // /khala debug: the diagnostic effortless has and Khala did not.
  on('command.run', async ($, e, next) => {
    if (e.command !== 'khala' && e.command !== 'khala:khala') return next(e)
    const locale = await localeNow($).catch(() => DEFAULT_LOCALE)
    const t = barText(locale)
    if (e.args.trim().toLowerCase() !== 'debug') return { text: t('commandUsage') }
    try {
      return { text: await debugAnswer($, locale) }
    } catch (error) {
      // A diagnostic that breaks must not hang the command: it says what happened and moves on.
      return { text: t('debugFailed', { error: errorText(error) }) }
    }
  })

  // The smart quota (quota-mod.ts) holds the request back before it goes; after the reply, the bar takes its turn.
  on('turn.step', async function* ($, e, next) {
    const held = (await isQuotaWatched($)) ? await holdStep($, e) : null
    if (held && 'paused' in held) {
      yield { kind: 'text', index: 0, text: held.paused }
      return pausedStep(e, held.paused)
    }
    const answer = yield* next(e)
    if (held && answer) await noteStep($, held.request, answer)
    if (e.agentId === undefined) await afterStep($, answer?.usage ?? null)
    return answer
  }).catch(async function* ($, e, next) {
    // Already sent: the failure goes on as it came. On a stream, `next(e)` here would send the request again.
    if (next.called) throw new Error('turn.step failed after the request was sent')
    // Not sent, in a watched session: a check that failed never lets the request go.
    if (!(await isQuotaWatched($))) return yield* next(e)
    const text = await quotaBroken($)
    yield { kind: 'text', index: 0, text }
    return pausedStep(e, text)
  })

  // Summing up the conversation reaches the model outside `turn.step`.
  on('session.compact', async ($, e, next) => {
    const held = (await isQuotaWatched($)) ? await holdCompact($, e) : null
    if (held && 'paused' in held) return { skip: held.paused }
    const done = await next(e)
    if (held) await noteCompact($, held.request, done)
    return done
  }).catch(async ($, e, next) => (next.called || !(await isQuotaWatched($)) ? next(e) : { skip: await quotaBroken($) }))

  on('prompt.submit', async ($, e, next) => {
    if (await isQuotaWatched($)) await greet($)
    return next(e)
  })

  on('turn.start', ($, e, next) => {
    notePrompt(e.turnId, e.text)
    return next(e)
  })

  on('agent.spawn', async ($, e, next) => {
    const model = (await isQuotaWatched($)) ? await modelOfAgent($, e) : undefined
    const started = await next(model ? { ...e, model } : e)
    noteAgent(started.agentId, e.subagentType)
    return started
  })

  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    if (e.props.hasSurvey) return next(e)
    startTimers($)
    const ui = $.ui.resolve(e)
    const { Box, Text } = ui
    const columns = Number(e.props.bodyColumns) || 100
    lastColumns = columns
    const locale = await localeNow($)
    const t = barText(locale)
    const state = await read($, busy)
    const loginState = (await read($, login)) as Login
    if (needsLogin(await read($, credential)) || loginState) {
      pinStatus($, undefined)
      return loginRow($, ui, loginState, locale)
    }
    // Terminal buttons carry a border; the desktop app's are narrow pills (`buttonChrome`).
    const chrome = buttonChrome(await settled($.env.get('CLAUDE_CODE_ENTRYPOINT')))
    const offer = await updateOffer($, t)
    const { styled, cold, lit, showFork, showUpdate, turnedOn, phrases, reviews } = await barNow($, columns, locale, true, { busy: state ? busyLabel(state, t) : null, chrome, update: offer?.label ?? null })
    await pushStatus($, locale).catch(() => undefined)
    // The whole bar, coloured and with the buttons, sits above the prompt on every surface. In
    // the terminal it also goes, as text only, to the line underneath (`pushStatus`): in a test, both.
    return (
      <Box key="khala-bar" flexDirection="row" gap={1}>
        <Text key="khala-status" dimColor={styled.dimWhenWarm && !cold} color={styled.base.color} backgroundColor={styled.base.backgroundColor}>
          {styled.segments.map((seg, i) => (
            <Text key={`khala-seg-${i}`} color={seg.color} backgroundColor={seg.backgroundColor} bold={seg.bold}>
              {seg.text}
            </Text>
          ))}
        </Text>
        {actionButtons($, ui, { working: state ? busyLabel(state, t) : null, styled, lit, showFork, offer: showUpdate ? offer : null, phrases, turnedOn, reviews })}
      </Box>
    )
  })
}
