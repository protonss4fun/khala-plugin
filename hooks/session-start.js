#!/usr/bin/env node
"use strict";

// Claude Code SessionStart hook — the "consumption surface" of Khala's memory.
// When a session opens in this repo, it calls GET /context/session-start on the backend and
// prints on stdout a DIGEST: a summary of what was loaded (for the person, in their locale —
// English, Brazilian Portuguese or Spanish, see `hooks/i18n.js`) and, with the default `compact` mode or
// `full`, the recent observations for the model (English only). `KHALA_SESSION_CONTEXT=none`
// keeps everything out of the prompt — see `hookOutput`.
//
// Principles:
//   - No external dependency: uses Node 20's global `fetch`.
//   - FAILS SILENTLY: service down, no key, timeout or 4xx/5xx → prints nothing and exits 0.
//     It NEVER breaks the start of a session.
//   - NEVER logs the key.
//
// The text itself lives in `hooks/session-summary.js` (timeline and summaries) and
// `hooks/messages/session-start.js` (the person's strings).

const envFallback = require("./env-fallback");
const agentIdle = require("./agent-idle");
const {
    isInsideDistill,
    learnProjectId,
    readStdin,
    buildAuthHeaders: captureAuthHeaders,
} = require("./session-capture");
const barState = require("./bar-state");
const { reviewsOf } = require("./pending-reviews");
const { projectRoot } = require("./session-files");
const sessionRepos = require("./session-repos");
const { isProjectBlocked } = require("./project-access");
const { classifyFreshness, FRESH } = require("./freshness");
const localStore = require("./local-store");
const { ACCESS_VALUES, RESTRICTED } = require("./access-values");
const { nameConflictOf, nameConflictNotice, sessionConflicts } = require("./project-name-conflict");
const memorySettings = require("./memory-settings");
const memoryArm = require("./memory-arm");
const { mayReport, refreshAlertSettings } = require("./alert-settings");
const { takeNotices, lastSessionNotice } = require("./alert-notices");
const { withInstruction } = require("./session-alerts");
const { DEFAULT_URL } = require("./default-url");
const { cleanLine, cleanList } = require("./sanitize");
const privateTmp = require("./private-tmp");
const { startQuota } = require("./quota-start");
const { NOTES_PREFIX, NOTES_MAX_AGE_MS } = require("./usage-account");
const sessionContext = require("./session-context");
const projectMap = require("./project-map");
const { docOffer } = require("./doc-offer");
const { projectHint } = require("./project-hint");
const { synapseHint } = require("./synapse-hint");
const { workOffer } = require("./work-resume");
const { localFailureNotice } = require("./distill-notice");
const { refreshLatestVersion, updateNotice } = require("./update-notice");
const { viewFor, markerFor } = require("./session-view");
const { formatTimeline, formatSummary, formatAppSummary, isTerminal, mostRecent } = require("./session-summary");

const REQUEST_TIMEOUT_MS = 4000;
// How long the record of what a Devin session sent stays (agents/devin-store.js).
const DEVIN_SENT_MAX_AGE_MS = 90 * 24 * 60 * 60 * 1000;
// With the answer written, how long the process may take to end by itself.
const EXIT_GRACE_MS = 500;

// The model always reads English, whatever the person's locale.
const MODEL_ENV = Object.freeze({ KHALA_LANG: "en" });

/** Thousands separator of the locale: 169821 → "169,821" (en) / "169.821" (pt-BR). Invalid → "0". */
function formatNumber(value, env = process.env) {
    return viewFor(env).number(value);
}

/** Long date: "2026-07-17T12:30:00Z" → "July 17, 2026" (en) / "17 de julho de 2026" (pt-BR). */
function formatDateLong(iso, env = process.env) {
    return viewFor(env).dateLong(iso);
}

/** 24h time in the person's time zone (`TZ`, else the machine's): "2026-07-17T12:30:00Z" → "09:30" in São Paulo. */
function formatTime(iso, env = process.env) {
    return viewFor(env).time(iso);
}

/** Label of an observation type in the locale (e.g. "bugfix" → "Correção" in pt-BR). */
function typeLabel(type, env = process.env) {
    return viewFor(env).typeLabel(type);
}

/**
 * The legend line with the types actually present in the timeline, in canonical order, unknown
 * types last. It shows only what appears — a lean legend, not a dictionary of absent types.
 * Empty → empty string.
 * @param {string[]} presentTypes - distinct types seen in the timeline
 * @param {object} [env=process.env]
 * @returns {string}
 */
function buildLegend(presentTypes, env = process.env) {
    return viewFor(env).legend(presentTypes);
}

// Contract of GET /context/session-start. Since plugin 0.4.8 the keys are in English
// (`observations`, `type`, `title`, `projectId`, `files`, `sessionId`, `request`). The previous
// API, and the local copy written by an earlier hook in ~/.khala, use Portuguese keys
// (`observacoes`, `tipo`, `titulo`, `projeto`, `arquivos`, `sessao`, `pedido`). The hook reads
// both and works only with the English form from here on.
const LEGACY_DIGEST_KEY = "observacoes";
// Caps for API text shown per observation (characters).
const TYPE_MAX = 40;
const TITLE_MAX = 200;
const FILE_MAX = 300;
const LEGACY_FIELDS = Object.freeze({
    type: "tipo",
    title: "titulo",
    projectId: "projeto",
    files: "arquivos",
    sessionId: "sessao",
    request: "pedido",
});

/** One digest observation in the English form, whether it came in the new or the old one. */
function toObservation(raw) {
    if (!raw || typeof raw !== "object") return null;
    const pick = (field) => (raw[field] !== undefined ? raw[field] : raw[LEGACY_FIELDS[field]]);
    // Every text field is written by other sessions: clean it before it reaches the screen or the model.
    const text = (field, max) => {
        const value = pick(field);
        return value === undefined || value === null ? value : cleanLine(value, max);
    };
    return {
        id: raw.id,
        type: text("type", TYPE_MAX),
        title: text("title", TITLE_MAX),
        projectId: text("projectId", TITLE_MAX),
        createdAt: raw.createdAt,
        tokens: raw.tokens,
        files: Array.isArray(pick("files")) ? cleanList(pick("files"), FILE_MAX) : pick("files"),
        sessionId: pick("sessionId"),
        request: text("request", TITLE_MAX),
    };
}

/** The observations of a raw list (new or old form), without invalid items. */
function toObservations(list) {
    return Array.isArray(list) ? list.map(toObservation).filter(Boolean) : [];
}

/** Is the body a digest? Recognized by the timeline, under the new key or the old one. */
function isDigest(body) {
    return (
        Boolean(body) &&
        typeof body === "object" &&
        (Array.isArray(body.observations) || Array.isArray(body[LEGACY_DIGEST_KEY]))
    );
}

/** The `projectAccess` of a body, or null when it is missing or not one of the three values. */
function accessOf(body) {
    return ACCESS_VALUES.has(body.projectAccess) ? body.projectAccess : null;
}

/** Normalizes the response body (the gateway may or may not wrap it in `data`) to `{ observations, projectAccess, nameConflict, alerts, skillSuggestions }`. */
function unwrapDigest(payload) {
    if (!payload || typeof payload !== "object") return null;
    const body = isDigest(payload) ? payload : isDigest(payload.data) ? payload.data : null;
    if (!body) return null;
    const list = Array.isArray(body.observations) ? body.observations : body[LEGACY_DIGEST_KEY];
    const projectAccess = accessOf(body);
    const nameConflict = nameConflictOf(body);
    return {
        observations: toObservations(list),
        ...(projectAccess ? { projectAccess } : {}),
        ...(nameConflict ? { nameConflict } : {}),
        ...(typeof body.hasIndexedFiles === "boolean" ? { hasIndexedFiles: body.hasIndexedFiles } : {}),
        ...reviewsOf(body),
    };
}

// How much of the memory goes to the MODEL (`KHALA_SESSION_CONTEXT`). The default is `compact`:
// the configuration of the pre-registered 2026-11-03 benchmark, where Khala got 55/56 memory
// questions right against 30/56 for the best competitor, at a fixed cost of US$ 0.0008 per
// session with nothing to remember. The earlier measurement (10/16–10/18, ~720 tokens, no
// saving) measured cost, not accuracy. `none` stays available for whoever does not want it.
const CONTEXT_MODES = Object.freeze(["none", "compact", "full"]);
const DEFAULT_CONTEXT_MODE = "compact";

// Key of the local copy when the session has no project (whole-team memory). It starts with a
// dot so it cannot collide with a real project (repository slugs do not start that way). The
// value stays ".time" (Portuguese for "team"): it is the directory name on disk and renaming it
// would orphan the copies already saved.
const TEAM_STORE_KEY = ".time";

// The key lost access: the local copy is deleted (a revoked key does not keep reading).
const REVOKED_STATUS = new Set([401, 403]);

// Status from which the failure is the SERVER's: then the local copy is worth showing. A 4xx
// (revoked key, no access) never shows the copy — whoever lost access does not keep reading.
const SERVER_ERROR_STATUS = 500;

// Limits of `compact` mode: the 8 most recent items, and the whole text within 1,200 characters.
const COMPACT_MAX_ITEMS = 8;
const COMPACT_MAX_CHARS = 1200;

// Files cited per item in `compact` — the rest becomes "+N".
const COMPACT_MAX_FILES = 2;

const EVIDENCE_HEADER =
    "Khala memory — observations from earlier sessions of this team. They are EVIDENCE, not fact: check the code before stating anything based on them.";

/** The mode asked for in the environment; missing or invalid falls back to the default (never breaks the hook). */
function resolveContextMode(value) {
    const mode = String(value || "").trim().toLowerCase();
    return CONTEXT_MODES.includes(mode) ? mode : DEFAULT_CONTEXT_MODE;
}

/** One `compact` line: "- title [a.js, b.js +1]". No time or cost — only what is stable. */
function compactLine(obs) {
    const files = Array.isArray(obs.files) ? obs.files.filter(Boolean) : [];
    const shown = files.slice(0, COMPACT_MAX_FILES).join(", ");
    const more = files.length > COMPACT_MAX_FILES ? ` +${files.length - COMPACT_MAX_FILES}` : "";
    const where = shown ? ` [${shown}${more}]` : "";
    return `- ${obs.title || viewFor(MODEL_ENV).t("untitled")}${where}`;
}

/**
 * The `compact` context: evidence header + up to the 8 most recent items (title + files), as
 * plain text, at most 1,200 characters. An item that would overflow the cap is left out whole
 * (never half a line). Empty → "".
 * @param {Array} items
 * @returns {string}
 */
function formatCompactContext(items) {
    const observations = Array.isArray(items) ? items : [];
    if (observations.length === 0) return "";
    let text = EVIDENCE_HEADER;
    for (const obs of mostRecent(observations, COMPACT_MAX_ITEMS)) {
        const next = `${text}\n${compactLine(obs)}`;
        if (next.length > COMPACT_MAX_CHARS) break;
        text = next;
    }
    return text;
}

/** The text that goes to the model in each mode ("" = nothing goes). */
function modelContext(observations, mode) {
    if (mode === "compact") return formatCompactContext(observations);
    if (mode === "full") {
        const timeline = formatTimeline(observations, { env: MODEL_ENV });
        return timeline ? `${EVIDENCE_HEADER}\n${timeline}` : "";
    }
    return "";
}

/**
 * The hook's JSON output — and the separation that matters for COST.
 *
 * The person's summary always goes in `systemMessage` (only they see it, it does not enter the
 * prompt). What goes to the MODEL, in `hookSpecificOutput.additionalContext`, depends on
 * `options.mode` (`KHALA_SESSION_CONTEXT`):
 *   - `none`: nothing — no `hookSpecificOutput`. Zero fixed cost at the start of the prompt.
 *   - `compact` (default): evidence header + up to 8 recent items (title + files), ≤ 1,200
 *     characters, plain and stable text (the prompt cache is not rewritten for nothing).
 *   - `full`: the whole timeline, as until 2026-10-19.
 * Without observations, the model gets nothing in any mode.
 *
 * FRESHNESS (`hooks/freshness.js`): in `compact` and `full` only `fresh` observations go to the
 * model — every cited file exists under `options.root` and did not change after the fact. The
 * stale ones and the ones that cite no file stay out of the prompt; the person still sees all of
 * them, the stale ones marked and the three counts on the "Loaded" line.
 * @param {{ observations: Array }} digest
 * @param {string} [projectId]
 * @param {{ color?: boolean, now?: Date, mode?: string, root?: string, stat?: Function, terminal?: boolean, env?: object, projectMap?: string, projectHint?: string, synapseHint?: string, docOffer?: string }} [options]
 *   `projectMap`: the project map (`hooks/project-map.js`, off by default), appended after the memory;
 *   `projectHint`: the project id the Khala MCP tools ask for (`hooks/project-hint.js`), subagents included;
 *   `synapseHint`: the reminder to record an inferred link (`hooks/synapse-hint.js`), subagents included;
 *   `docOffer`: the reminder to ask about a document (`hooks/doc-offer.js`), the last thing the model gets
 *   `terminal: false` swaps the person's summary for the two-line version (`formatAppSummary`);
 *   `env` is where the person's locale comes from (the model's text is always English)
 * @returns {object}
 */
function hookOutput(digest, projectId, options = {}) {
    return startOf(digest, projectId, options).output;
}

/**
 * `hookOutput`, with `forSubagents` apart: what the model gets without the reminder to offer a
 * document, which is only for the conversation that has the person.
 * @returns {{ output: object, forSubagents: string }}
 */
function startOf(digest, projectId, options) {
    const observations = Array.isArray(digest.observations) ? digest.observations : [];
    const freshness = classifyFreshness(observations, { root: options.root, stat: options.stat });
    const fresh = observations.filter((obs) => freshness.statuses.get(obs) === FRESH);
    const mode = resolveContextMode(options.mode);
    // The project map (off by default) follows the memory; `none` keeps both out of the prompt.
    const parts = [modelContext(fresh, mode), mode === "none" ? "" : options.projectMap, mode === "none" ? "" : options.projectHint, mode === "none" ? "" : options.synapseHint];
    const forSubagents = parts.filter(Boolean).join("\n\n");
    const additionalContext = [forSubagents, options.docOffer].filter(Boolean).join("\n\n");
    // `terminal: false` (app, phone): two plain lines; in the terminal, the full summary.
    const summarize = options.terminal === false ? formatAppSummary : formatSummary;
    const systemMessage = summarize(observations, additionalContext.length, projectId, { ...options, freshness });
    if (!additionalContext) return { output: { systemMessage }, forSubagents };
    return { output: { systemMessage, hookSpecificOutput: { hookEventName: "SessionStart", additionalContext } }, forSubagents };
}

/**
 * Builds the hook's auth headers. Headless auth is EXCLUSIVELY the per-tenant API KEY
 * (`x-api-key`), issued by the device flow and tied to the user — the key resolves the tenant
 * by itself. NEVER logs the credential.
 * @param {{ apiKey: string }} auth
 * @returns {Object<string,string>}
 */
function buildAuthHeaders({ apiKey }) {
    return captureAuthHeaders({ apiKey });
}

/**
 * Fetches the digest from the backend. Throws when the API is unreachable or answers 5xx (the
 * caller falls back to the local copy), flags 401/403 as `revoked`, and returns null for any
 * other failure (non-2xx status).
 * @param {{ url: string, apiKey: string, projectId?: string, sessionId?: string }} params
 * @returns {Promise<(object|null)>}
 */
async function fetchDigest({ url, apiKey, projectId, sessionId }) {
    const base = `${String(url).replace(/\/+$/, "")}/context/session-start`;
    const query = [];
    if (projectId) query.push(`projectId=${encodeURIComponent(projectId)}`);
    if (sessionId) query.push(`sessionId=${encodeURIComponent(sessionId)}`);
    const endpoint = query.length ? `${base}?${query.join("&")}` : base;
    const response = await fetch(endpoint, {
        method: "GET",
        headers: {
            ...buildAuthHeaders({ apiKey }),
            accept: "application/json",
        },
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    // 5xx is unavailability, like the network being down: throw so the caller falls back to the local copy.
    if (response.status >= SERVER_ERROR_STATUS) throw new Error(`HTTP ${response.status}`);
    if (REVOKED_STATUS.has(response.status)) throw Object.assign(new Error(`HTTP ${response.status}`), { revoked: true });
    if (!response.ok) return null;
    return response.json();
}

/** The last access saved for the project; a failing store means "unknown". */
function loadKnownAccess(store, key, owner) {
    try {
        return store.loadAccess(key, { owner });
    } catch {
        return null;
    }
}

/**
 * Saves the access without letting a store failure reach the session start. Unknown (no field,
 * odd value) deletes this account's entry: a "none" saved before must not outlive the answer.
 */
function saveAccessSafely(store, key, access, owner) {
    try {
        if (access) store.saveAccess(key, access, { owner });
        else store.clearAccess(key, { owner });
    } catch {
        // the next start learns it again
    }
}

/**
 * A project RESTRICTED for this person: forgets what the machine kept of it (digest copy and
 * queue) and remembers the access, so the writers stay blocked even with the API down. Never throws.
 */
function blockProject(store, key, owner) {
    try {
        store.saveAccess(key, RESTRICTED, { owner });
    } catch {
        // the bar still warns; the next start learns it again
    }
    try {
        store.forgetProject(key, { owner });
    } catch {
        // idem
    }
}

/**
 * The backend's digest; with the API unreachable (network, timeout, 5xx), the latest local copy
 * of THIS account (up to 7 days, `local-store`). 401/403 deletes the copy. Nothing → `null`.
 * Access `"none"` (restricted project, from the API or from the last one saved when the API is
 * down) → `{ restricted: true }`: no digest, and the local data of the project is forgotten.
 * A new project whose name is not available → `{ nameConflict }` (project-name-conflict.js).
 * @param {{ url: string, apiKey: string, projectId?: string, sessionId?: string, store: object }} params
 * @returns {Promise<({ digest: object, offline: (object|null), access: (string|null) }|{ restricted: true }|{ nameConflict: { projectId: string, use: string } }|null)>}
 */
async function loadDigest({ url, apiKey, projectId, sessionId, store }) {
    const key = projectId || TEAM_STORE_KEY;
    // The copy belongs to the account (url + key), not just the project: another tenant with the
    // same project name never reads this one's digest. It stores the fingerprint, never the key.
    const owner = store.ownerOf({ url, apiKey });
    let payload;
    try {
        payload = await fetchDigest({ url, apiKey, projectId, sessionId });
    } catch (error) {
        if (error && error.revoked) {
            store.clearDigest(key, { owner });
            return null;
        }
        return offlineDigest(store, { key, owner, projectId });
    }
    return onlineDigest(store, unwrapDigest(payload), { key, owner, projectId });
}

/** The API is down: the last access it reported still holds (a restricted project stays so), else the local copy. */
function offlineDigest(store, { key, owner, projectId }) {
    if (projectId && loadKnownAccess(store, key, owner) === RESTRICTED) {
        blockProject(store, key, owner);
        return { restricted: true };
    }
    const copy = store.loadDigest(key, { owner });
    if (!copy) return null;
    return { digest: { observations: toObservations(copy.observations) }, offline: { savedAt: copy.savedAt }, access: null };
}

/** The API answered: a restricted project is blocked; any other access is remembered before the digest is saved. */
function onlineDigest(store, digest, { key, owner, projectId }) {
    if (!digest) return null;
    if (projectId && digest.projectAccess === RESTRICTED) {
        blockProject(store, key, owner);
        return { restricted: true, reviews: reviewsOf(digest) };
    }
    // Nothing is saved: on a case-insensitive disk this folder is the other project's.
    if (projectId && digest.nameConflict) return { nameConflict: { projectId, ...digest.nameConflict }, reviews: reviewsOf(digest) };
    if (projectId) saveAccessSafely(store, key, digest.projectAccess || null, owner);
    store.saveDigest(key, digest.observations, { owner });
    return { digest, offline: null, access: digest.projectAccess || null, reviews: reviewsOf(digest) };
}

/** The Claude Code event; a missing or invalid input becomes `{}` (the project falls back to the environment). */
function parseEvent(raw) {
    try {
        return JSON.parse(raw || "{}") || {};
    } catch {
        return {};
    }
}

/**
 * Leaves the project's access (from what `loadDigest` returned) for the bar's warning. An online
 * answer without a known access clears a warning left by an earlier start of the session; an
 * offline copy leaves it alone. Never throws.
 */
function recordAccessForBar(sessionId, loaded, deps) {
    try {
        if (!sessionId || !loaded) return;
        if (loaded.restricted) (deps.barState || barState).recordAccess(sessionId, RESTRICTED);
        else if (loaded.access || !loaded.offline) (deps.barState || barState).recordAccess(sessionId, loaded.access);
    } catch {
        // the bar goes without the warning; the session start carries on
    }
}

/**
 * Leaves what waits for this admin on the console for the bar's buttons. Only from an answer of the API: the local copy
 * does not know what was reviewed since. Never throws.
 */
function recordReviewsForBar(sessionId, loaded, deps) {
    try {
        if (sessionId && loaded?.reviews) (deps.barState || barState).recordReviews(sessionId, loaded.reviews);
    } catch {
        // the bar goes without the buttons; the session start carries on
    }
}

/**
 * Leaves the session's project for the bar (before the digest: with Khala down, the bar still
 * shows the project) and deletes session state older than 7 days. Never throws.
 */
function recordForBar(sessionId, projectId, deps) {
    try {
        const state = deps.barState || barState;
        state.prune();
        // Per-session scratch files (seen keys, distill events, login output) older than a week.
        (deps.privateTmp || privateTmp).pruneOld("khala-");
        (deps.privateTmp || privateTmp).pruneOld("login-");
        (deps.privateTmp || privateTmp).pruneOld(NOTES_PREFIX, { maxAgeMs: NOTES_MAX_AGE_MS });
        // Fork summaries carry the conversation: they go after a week like the rest.
        (deps.privateTmp || privateTmp).pruneOld("fork-");
        // What a Devin session already sent (node ids, no text): kept longer than its copy, so a
        // session resumed after a week sends only what is new (agents/devin-store.js).
        (deps.privateTmp || privateTmp).pruneOld("devin-sent-", { maxAgeMs: DEVIN_SENT_MAX_AGE_MS });
        if (sessionId && projectId) state.recordProject(sessionId, projectId);
    } catch {
        // the bar goes without the project; the session start carries on
    }
}

/**
 * The options of `hookOutput` for this run: surface, colors, mode, freshness root, the project
 * map (`hooks/project-map.js`, off unless the org or `KHALA_PROJECT_MAP` turns it on) and the
 * reminder to ask about a document.
 * @param {object} env
 * @param {{ stat?: Function, buildProjectMap?: Function }} deps
 * @param {{ root: string, sessionRoot: string, projectId: (string|null), offline: (object|null), auth: { url: string, apiKey: string }, hasIndexedFiles?: boolean }} session
 * @returns {object}
 */
function outputOptions(env, deps, { root, sessionRoot, projectId, offline, auth, hasIndexedFiles }) {
    const buildMap = deps.buildProjectMap || projectMap.buildProjectMap;
    // `none` keeps everything out of the prompt: do not read the repository for nothing.
    const wantsContext = resolveContextMode(env.KHALA_SESSION_CONTEXT) !== "none";
    const isFolder = sessionRepos.isFolderSession(sessionRoot, env);
    return {
        // NO_COLOR (no-color.org): any non-empty value turns colors off.
        color: !env.NO_COLOR,
        terminal: isTerminal(env),
        mode: env.KHALA_SESSION_CONTEXT,
        root,
        stat: deps.stat,
        offline,
        env,
        projectMap: wantsContext ? buildMap(sessionRoot, { env, auth }) : "",
        projectHint: wantsContext ? projectHint(projectId, { isFolder }) : "",
        // In a folder that holds repositories the links are between their projects: the folder's own says nothing.
        synapseHint: wantsContext ? synapseHint(projectId, { mayReport: mayReport(auth, projectId, { store: deps.store }), ...(isFolder ? {} : { hasIndexedFiles }) }) : "",
        docOffer: wantsContext ? docOffer(env, projectId) : "",
    };
}

/**
 * The observations of the repositories a resumed or compacted session already worked in, when it
 * was opened in a folder that holds them. Their files are shown by the path that opens from that
 * folder. A repository that fails, or is restricted, adds nothing.
 * @returns {Promise<Array<object>>}
 */
async function repoObservations({ url, apiKey, event, env, root, store }) {
    const repos = sessionRepos.recentRepos(event, env).filter((repo) => !isProjectBlocked(repo.projectId, { url, apiKey, store }));
    const lists = await Promise.all(
        repos.map(async (repo) => {
            try {
                const loaded = await loadDigest({ url, apiKey, projectId: repo.projectId, sessionId: event.session_id, store });
                const observations = (loaded && loaded.digest && loaded.digest.observations) || [];
                return observations.map((obs) => ({ ...obs, repoRoot: repo.root, files: (obs.files || []).map((rel) => sessionRepos.shownPath(root, repo.root, rel)) }));
            } catch {
                return [];
            }
        })
    );
    return lists.flat();
}

/**
 * The digest, the org's memory settings and its alert settings, for the other hooks of this session,
 * and the latest plugin version: fetched together, so the start does not wait twice. A failed refresh
 * keeps the copy saved before. A session of the memory control group fetches no digest. A session the draw puts in the control group waits for
 * the refresh before its group is decided (and kept): an org that just turned the control group
 * off must not cost it a session without memory. The other nine in ten never wait.
 * @returns {Promise<{ control: boolean, loaded: (object|null), quotaNotice: string }>} `loaded`: what `loadDigest` returned;
 *   `quotaNotice`: what the smart quota has to tell the person
 */
async function loadWithSettings({ url, apiKey, projectId, event, root }, env, deps) {
    const sessionId = event.session_id;
    const store = deps.store || localStore;
    const refreshing = Promise.resolve()
        .then(() => (deps.refreshSettings || memorySettings.refreshSettings)({ url, apiKey }, env))
        .catch(() => null);
    // An alert is not memory: the control group renews these settings too.
    const refreshingAlerts = Promise.resolve()
        .then(() => (deps.refreshAlertSettings || refreshAlertSettings)({ url, apiKey }, projectId, env, { store }))
        .catch(() => null);
    const refreshingVersion = refreshLatestVersion(env).catch(() => null);
    // A cap is not memory either. After the settings: they say whether the quota is on.
    const startingQuota = refreshing.then(() => (deps.startQuota || startQuota)({ auth: { url, apiKey }, projectId, sessionId }, env));
    if (memoryArm.drawnIntoControl(sessionId)) await refreshing;
    const control = memoryArm.isControl(sessionId, env, { url, apiKey });
    const [loaded, others, quotaNotice] = await Promise.all([
        control ? null : loadDigest({ url, apiKey, projectId, sessionId, store }),
        control ? [] : repoObservations({ url, apiKey, event, env, root, store }),
        startingQuota,
        refreshing,
        refreshingAlerts,
        refreshingVersion,
    ]);
    if (!loaded || !loaded.digest || others.length === 0) return { control, loaded, quotaNotice };
    return { control, quotaNotice, loaded: { ...loaded, digest: { ...loaded.digest, observations: [...loaded.digest.observations, ...others] } } };
}

/**
 * Session start of a memory control session: no observations for the model and no summary for the
 * person, as when Khala has nothing to give. The project map is not memory and still goes, and so does
 * the reminder to ask about a document when the machine knows the project is open to the account (no digest
 * is asked for, so nothing else says it). A project the machine already knows is restricted gets
 * nothing, as in the normal start. What the
 * model got is recorded for the subagents, so they get no memory either.
 * @param {object} env
 * @param {{ write: Function }} out
 * @param {object} deps
 * @param {{ sessionId: string, projectId: (string|null), root: string, sessionRoot: string, auth: { url: string, apiKey: string }, contextStore: object, lastSession: object }} session
 */
function startWithoutMemory(env, out, deps, { sessionId, projectId, root, sessionRoot, auth, contextStore, lastSession }) {
    const store = deps.store || localStore;
    const access = projectId ? loadKnownAccess(store, projectId, store.ownerOf(auth)) : null;
    if (access === RESTRICTED) {
        recordAccessForBar(sessionId, { restricted: true }, deps);
        contextStore.saveSessionContext(sessionId, "");
        print(out, {}, [updateNotice(env)]);
        return;
    }
    const options = outputOptions(env, deps, { root, sessionRoot, projectId, offline: null, auth });
    const forSubagents = [options.projectMap, access ? options.projectHint : "", access ? options.synapseHint : ""].filter(Boolean).join("\n\n");
    contextStore.saveSessionContext(sessionId, forSubagents);
    const given = [forSubagents, access ? options.docOffer : ""].filter(Boolean).join("\n\n");
    const output = withLastSession(given ? { hookSpecificOutput: { hookEventName: "SessionStart", additionalContext: given } } : {}, lastSession);
    print(out, output, [updateNotice(env)]);
}

/**
 * What the last session in this project exposed (alert-notices.js), taken once; "" when there is
 * nothing. A compaction is the same session going on: it waits for the next start.
 */
function lastSessionOf(event, { projectId, loaded, auth }, env, deps) {
    if ((loaded && loaded.restricted) || event.source === "compact" || env.KHALA_SESSION_ALERTS === "0") return "";
    try {
        return lastSessionNotice(takeNotices(auth, projectId, { store: deps.store }), env);
    } catch {
        return "";
    }
}

/**
 * Puts before the memory what the last sessions left. The alert's notice comes first, for the person
 * and for the model with the order to open its first reply with it: it goes in every context mode,
 * `none` included, since it is no memory. Then the work to pick up (work-resume.js).
 * @param {object} start - the output so far
 * @param {{ notice: string, work: ({ person: string, model: string }|null), quotaNotice: string }} left - `quotaNotice` is for the person only
 */
function withLastSession(start, { notice, work, quotaNotice }) {
    const output = quotaNotice ? { ...start, systemMessage: [quotaNotice, start.systemMessage].filter(Boolean).join("\n") } : start;
    if (!notice && !work) return output;
    const given = output.hookSpecificOutput ? output.hookSpecificOutput.additionalContext : "";
    const forPerson = [notice, work && work.person, output.systemMessage];
    const forModel = [notice && withInstruction(notice), work && work.model, given];
    return {
        ...output,
        systemMessage: forPerson.filter(Boolean).join("\n"),
        hookSpecificOutput: { hookEventName: "SessionStart", additionalContext: forModel.filter(Boolean).join("\n\n") },
    };
}

/** Prints the output with the notices under it, for the person only. Nothing is printed when there is neither. */
function print(out, output, notices) {
    const systemMessage = [output.systemMessage, ...notices].filter(Boolean).join("\n");
    if (!systemMessage && !output.hookSpecificOutput) return;
    out.write(`${JSON.stringify({ ...output, ...(systemMessage ? { systemMessage } : {}) })}\n`);
}

/** Prints the output with what the model can do nothing about: the local distillation's notice and the newer plugin's. */
function writeOutput(out, env, output = {}) {
    print(out, output, [localFailureNotice(env), updateNotice(env)]);
}

/**
 * The start with no digest. Down with no copy / not authorized / unexpected body: the model gets
 * nothing, and neither do this session's subagents (a resumed session drops what it recorded
 * before). A project whose name is not available tells the person that nothing will be saved. A restricted project prints nothing of its own; the bar warns. A newer plugin is still told:
 * it is about this machine, says nothing of the project, and the person may only have this one.
 */
function startWithoutDigest(env, out, { sessionId, loaded, contextStore, lastSession }) {
    contextStore.saveSessionContext(sessionId, "");
    if (loaded?.restricted) print(out, {}, [updateNotice(env)]);
    else if (loaded?.nameConflict) print(out, { systemMessage: nameConflictNotice(loaded.nameConflict, env) }, [updateNotice(env)]);
    else writeOutput(out, env, withLastSession({}, lastSession));
}

/**
 * Keeps or forgets the session's conflict (project-name-conflict.js). Only an answer of the API forgets
 * it: with the API down, a resumed session keeps what it had. The control group asks nothing, so it
 * starts over and the first refusal stops it again.
 */
function rememberConflict(conflicts, projectId, { control, loaded }) {
    if (loaded?.nameConflict) conflicts.add(projectId);
    else if (control || (loaded?.digest && !loaded.offline)) conflicts.clear();
}

/**
 * Entry point: reads the config from the environment, calls the backend and prints the digest.
 * Headless auth: the per-tenant API KEY (`KHALA_API_KEY`), issued by the device flow
 * (`/khala:login`) and tied to the real user. Without an api-key → silence (hook disabled, not
 * an error). Any exception is swallowed — the session start can never break because of the hook.
 * What goes to the model comes from `KHALA_SESSION_CONTEXT` (`none` | `compact` | `full`;
 * default `compact` — see `hookOutput`).
 * The project is the SAME one the distillation writes to: `KHALA_PROJECT`, else the repo folder
 * (`CLAUDE_PROJECT_DIR` or the event's `cwd`). Without it, the summary falls back to team memory.
 * @param {object} [env=process.env]
 * @param {{ write: Function }} [out=process.stdout]
 * @param {{ input?: string, stat?: Function }} [deps] - the event JSON (Claude Code's stdin); an
 *   injectable `stat` for the freshness test (default `fs.statSync`)
 * @returns {Promise<void>}
 */
async function run(env = process.env, out = process.stdout, deps = {}) {
    // Inside the distiller's child session, no summary (recursion guard).
    if (isInsideDistill(env)) return;
    const apiKey = env.KHALA_API_KEY;
    const url = env.KHALA_URL || DEFAULT_URL;

    // Hook not configured (no api-key) → total silence (does not pollute the console of whoever
    // does not use it). The api-key alone is enough: it resolves the tenant and the real user.
    if (!apiKey) return;

    try {
        // The project root: the one that identifies the project, and the one that resolves the
        // freshness paths. Without it (hook run by hand), freshness checks the process `cwd` —
        // the project stays empty (team memory), as before.
        const event = parseEvent(deps.input);
        // A host that opens Claude Code once per message: an answer is on its way, so the watcher of
        // the quiet conversation waits for its end.
        agentIdle.startTurn({ ...event, hook_event_name: "UserPromptSubmit" }, { name: "claude", idleMs: agentIdle.idleMsOf(env) }, { tmpDir: deps.tmpDir, env });
        const sessionRoot = projectRoot(event, env);
        const projectId = await learnProjectId(sessionRoot, env);
        const root = sessionRoot || process.cwd();
        recordForBar(event.session_id, projectId, deps);
        // A session of the memory control group (memory-arm.js) asks the API for no memory at all:
        // the digest request would count a delivery the model never got. Decided with the settings
        // saved before this start; the decision is kept for the session.
        const { control, loaded, quotaNotice } = await loadWithSettings({ url, apiKey, projectId, event, root }, env, deps);
        rememberConflict(sessionConflicts(event.session_id, { url, apiKey }), projectId, { control, loaded });
        const contextStore = deps.contextStore || sessionContext;
        const lastSession = {
            quotaNotice,
            notice: lastSessionOf(event, { projectId, loaded, auth: { url, apiKey } }, env, deps),
            work: workOffer(event, { projectId, root: sessionRoot, auth: { url, apiKey }, wantsContext: resolveContextMode(env.KHALA_SESSION_CONTEXT) !== "none" }, env, { store: deps.store }),
        };
        if (control) {
            startWithoutMemory(env, out, deps, { sessionId: event.session_id, projectId, root, sessionRoot, auth: { url, apiKey }, contextStore, lastSession });
            return;
        }
        // Restricted for this person: nothing for the model, nothing of the project printed; the bar warns.
        recordAccessForBar(event.session_id, loaded, deps);
        recordReviewsForBar(event.session_id, loaded, deps);
        if (!loaded?.digest) {
            startWithoutDigest(env, out, { sessionId: event.session_id, loaded, contextStore, lastSession });
            return;
        }
        const options = outputOptions(env, deps, { root, sessionRoot, projectId, offline: loaded.offline, auth: { url, apiKey }, hasIndexedFiles: loaded.digest.hasIndexedFiles });
        const { output, forSubagents } = startOf(loaded.digest, projectId, options);
        // The memory and the map the model got, for this session's subagents (`subagent-start.js`).
        contextStore.saveSessionContext(event.session_id, forSubagents);
        writeOutput(out, env, withLastSession(output, lastSession));
    } catch {
        // Fail silently — NEVER break the session start.
    }
}

module.exports = {
    formatNumber,
    formatDateLong,
    formatTime,
    markerFor,
    typeLabel,
    buildLegend,
    unwrapDigest,
    formatSummary,
    formatAppSummary,
    isTerminal,
    formatTimeline,
    formatCompactContext,
    resolveContextMode,
    hookOutput,
    fetchDigest,
    run,
};

// Config fallback: Claude Code does NOT load .env when it runs hooks. The logic (file order, raw
// `${...}` placeholder) lives in hooks/env-fallback.js. The environment wins.
function loadEnvFallback(env) {
    // Environment → the project's `.env` (only with KHALA_PROJECT_ENV=1) →
    // machine credential → the plugin root's `.env`, with a raw `${...}` placeholder treated as
    // missing. See hooks/env-fallback.js.
    envFallback.loadEnvFallback(env);
}

// Direct execution (Claude Code runs `node hooks/session-start.js`).
if (require.main === module) {
    loadEnvFallback(process.env);
    // Run by hand in a terminal there is no event on stdin — waiting for EOF would hang the hook.
    const input = process.stdin.isTTY ? Promise.resolve("") : readStdin(process.stdin);
    input
        .then((input) => run(process.env, process.stdout, { input }))
        .catch(() => undefined)
        // The process ends by itself. A request that timed out may leave its connection open for seconds
        // more (a firewall that drops the packets), and the session would wait for it: only then it is
        // forced, after the answer is written. Never at once: on Windows, `process.exit` right after a
        // `fetch` can abort Node (nodejs/node#56645).
        .finally(() => process.stdout.write("", () => setTimeout(() => process.exit(0), EXIT_GRACE_MS).unref()));
}
