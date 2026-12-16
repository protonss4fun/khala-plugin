#!/usr/bin/env node
"use strict";

// REPEATED-ERROR RECALL (PostToolUseFailure and Bash PostToolUse) — when the same failure comes
// back, Khala says how it was resolved before.
//
// Two doors for the same failure: PostToolUseFailure (the tool exited with an error) and the
// PostToolUse of a Bash that exited 0 but whose output announces a failure — `npm test 2>&1 |
// tail -40` exits with the `tail` code. Both use the same normalization and the same count
// (`error-signature.js`).
//
// "Repeated" means across sessions: the 1st time the failure shows up in this session, it asks
// the team's memory whether an earlier session already resolved it. Waiting for the 2nd time in
// the same session does not work — the agent runs the test once and goes to read the code. Noise
// (a typo, a test that does not exist yet) has no recorded fix and stops at the score gate. The
// search is kNN (no LLM), filtered by the api-key's tenant and by the project, and what comes
// back enters the turn as `additionalContext`, with the fix's files.
//
// The signature comes from `error-signature.js` (the error without path, line, time, id or
// credential). The count lives in the session state (`session-seen.js`, kind "error-recall") —
// only signature, count and tool, NEVER the error text. The distillation reads the session's
// signatures from there and takes the text from the transcript itself (`session-distill.js`).
//
// Where the error text goes: only to the Khala search (redacted, best-effort; the API does not log
// it). Disk and the distiller prompt receive no new copy of it.
//
// OFF BY DEFAULT: KHALA_ERROR_RECALL=1 turns it on. Not measured yet.
// Silent without credentials, short timeout, never throws, never blocks.
// Native modules only (the hooks/ directory has no node_modules).

const path = require("path");
const { positiveIntEnv } = require("./env-int");
const capture = require("./session-capture");
const { isProjectBlocked } = require("./project-access");
const { runNoting } = require("./usage-deliveries");
const files = require("./session-files");
const sessionRepos = require("./session-repos");
const sessionSeen = require("./session-seen");
const { describeFailure, describeOutputFailure, ERROR_STATE_KIND } = require("./error-signature");
const gate = require("./confidence-gate");
const { cleanLine, cleanList } = require("./sanitize");
const memorySettings = require("./memory-settings");
const memoryArm = require("./memory-arm");

const STATE_KIND = ERROR_STATE_KIND;

// The search happens on the failure's 1st occurrence in the session. "Repeated" means ACROSS
// sessions: the fix only exists if an earlier session recorded it, and the agent usually runs the
// test once and goes to read the code — waiting for the 2nd occurrence in the same session would
// arrive late or never (smoke test of 11-06). After the 1st it does not repeat (already said).
// The sharp/split gate holds back the noise.
const SEARCH_AT = 1;

// The agent is idle waiting for the tool result: a slow search is worse than none.
// Read when used, not when the module loads: the `.env` fallback fills `process.env` only
// after every module is required, and a value set there must still apply.
const DEFAULT_REQUEST_TIMEOUT_MS = 3000;
const requestTimeoutMs = () => positiveIntEnv("KHALA_ERROR_RECALL_TIMEOUT_MS", DEFAULT_REQUEST_TIMEOUT_MS);

// Sharp/split gate (`confidence-gate.js`, calibration there): ≥ sharp injects the fix; in the
// split band, only the hint to consult the MCP. The recall already ships off, so the band ships
// open. KHALA_ERROR_RECALL_SHARP / _SPLIT (and the old name _MIN_SCORE, as sharp) adjust it.
const THRESHOLD_DEFAULTS = Object.freeze({ sharp: 0.78, split: 0.71 });
// The default threshold; `run` and `searchFixes` read the live one (readThresholds) on every call.
const MIN_SCORE = THRESHOLD_DEFAULTS.sharp;
const liveMinScore = () => gate.readThresholds(process.env, "KHALA_ERROR_RECALL", THRESHOLD_DEFAULTS).sharp;

// Candidates searched and cap on the injected text (it stays in the history and is reread on every request).
const CANDIDATES = 3;
const MAX_CHARS = 600;
const MAX_FILES = 4;
// Caps for the observation type and title shown in the recall (characters).
const TYPE_MAX = 40;
const TITLE_MAX = 200;

/**
 * Off by default. `KHALA_ERROR_RECALL` on the machine wins (`1` on, `0` off); without it, the
 * org's setting saved at session start for this account.
 * @param {object} env
 * @param {({ url: string, apiKey: string }|null)} [auth]
 */
function isEnabled(env, auth = null) {
    return memorySettings.isOn("errorRecall", env, auth);
}

/**
 * `POST /knowledge/search`, project observations only. `null` on any failure.
 * @param {{ url: string, apiKey: string, query: string, projectId?: string, includeGroup?: boolean, minScore?: number, fetchImpl?: Function }} params
 * @returns {Promise<(Array<object>|null)>}
 */
async function searchFixes({ url, apiKey, query, projectId, includeGroup, minScore = liveMinScore(), sessionId, fetchImpl = fetch }) {
    try {
        const response = await fetchImpl(`${String(url).replace(/\/+$/, "")}/knowledge/search`, {
            method: "POST",
            headers: { "Content-Type": "application/json", ...capture.buildAuthHeaders({ apiKey }) },
            body: JSON.stringify({ query, projectId, ...(includeGroup ? { includeGroup } : {}), kind: "observation", limit: CANDIDATES, minScore, ...(sessionId ? { sessionId } : {}) }),
            signal: AbortSignal.timeout(requestTimeoutMs()),
        });
        if (!response.ok) return null;
        const body = await response.json();
        const data = body && body.data && !Array.isArray(body.data) ? body.data.data : body && body.data;
        return Array.isArray(data) ? data : null;
    } catch {
        return null;
    }
}

/**
 * The injected text: the fix as EVIDENCE, with the files to check.
 * @param {object} hit - observation returned by the search
 * @param {{ tool: string, normalized: string }} failure
 * @param {(rel: string, hit: object) => string} [show] - how the model should see a file of the fix
 * @returns {string}
 */
function formatRecall(hit, failure, show = (rel) => rel) {
    const fileList = [...new Set([...cleanList(hit.filesModified), ...cleanList(hit.filesRead)])].slice(0, MAX_FILES).map((rel) => show(rel, hit));
    const body = cleanLine(hit.text, MAX_CHARS);
    return [
        `Khala: this error (${failure.tool}) has been seen in this project before. The team recorded a fix`,
        "for something similar — it is EVIDENCE, check it before applying:",
        `- [${cleanLine(hit.type, TYPE_MAX) || "observation"}] ${cleanLine(hit.title, TITLE_MAX) || "(untitled)"}${body ? ` — ${body}` : ""}`,
        ...(fileList.length ? [`Fix files: ${fileList.join(", ")}`] : []),
    ].join("\n");
}

// Success event: the failure, if any, is in the output. Any other is PostToolUseFailure.
const SUCCESS_EVENT = "PostToolUse";

/** The failure the event describes, by the door it came through. */
function describeEvent(event) {
    return event.hook_event_name === SUCCESS_EVENT ? describeOutputFailure(event) : describeFailure(event);
}

/** The event name in the hook's response: the same one that fired it. */
function responseEventName(event) {
    return event && event.hook_event_name === SUCCESS_EVENT ? SUCCESS_EVENT : "PostToolUseFailure";
}

/**
 * Counts this session's failure and returns it ONLY when it reaches the search occurrence. A
 * subagent, an interruption, an event without an error or a state that does not write → null.
 * @param {object} event
 * @param {object} deps
 * @returns {({ tool: string, normalized: string, signature: string }|null)}
 */
function failureAtSearch(event, deps) {
    // A subagent is left out, as in the read gate: not measured.
    if (!event || event.agent_id) return null;
    const failure = describeEvent(event);
    if (!failure) return null;
    const stateOpts = { dir: deps.stateDir, readFile: deps.readFile, writeFile: deps.writeFile };
    // Only the signature, the count and the tool: the error text is already in the transcript, and
    // the session state keeps no copy of it (the distillation recomputes it from there).
    const data = { tool: failure.tool };
    const count = sessionSeen.bumpCount(event.session_id, STATE_KIND, failure.signature, data, stateOpts);
    return count === SEARCH_AT ? failure : null;
}

/**
 * The project to ask: the session's own; in a folder of repositories, the one the tool worked in,
 * else the last one the session did.
 * @returns {{ projectId: string, show: (rel: string, hit: object) => string, includeGroup?: boolean }} `show`: a
 *   file of that project as the model should see it; `includeGroup`: no repository is known, so the
 *   error may be of any project of the folder's group
 */
function projectOfFailure(event, env) {
    const root = path.resolve(files.projectRoot(event, env));
    const home = { projectId: capture.resolveProjectId(root, env), show: (rel) => rel };
    if (!sessionRepos.isFolderSession(root, env)) return home;
    const [used] = sessionRepos.reposOfCall({ name: event.tool_name, input: event.tool_input }, event.cwd || root, { folder: root });
    const repo = used ? { root: used, projectId: sessionRepos.foreignProjectId(used, env) } : sessionRepos.recentRepos(event, env)[0];
    // A fix of another project of the group: its files are told with that project's name.
    const inProject = (rel, hit) => (hit.projectId && hit.projectId !== home.projectId ? `${cleanLine(hit.projectId)}/${rel}` : rel);
    if (!repo) return { projectId: home.projectId, show: inProject, includeGroup: true };
    return { projectId: repo.projectId, show: (rel) => sessionRepos.shownPath(root, repo.root, rel) };
}

/**
 * Looks up the failure's fix in the project it happened in and decides by the gate: the fix text
 * (sharp), the hint to consult the MCP (split) or null.
 * @returns {Promise<({ text: string, id?: string }|null)>} `id`: the observation injected (the fix, never the hint)
 */
async function findFix({ event, env, auth, failure, deps }) {
    const { projectId, show, includeGroup } = projectOfFailure(event, env);
    if (!projectId) return null;
    // Restricted project without access: the error never leaves, as when no memory is found.
    if (isProjectBlocked(projectId, { ...auth, store: deps.store })) return null;
    const thresholds = gate.readThresholds(env, "KHALA_ERROR_RECALL", THRESHOLD_DEFAULTS);
    const query = `${failure.tool}: ${failure.normalized}`;
    const hits = (await (deps.search || searchFixes)({ ...auth, query, projectId, ...(includeGroup ? { includeGroup } : {}), minScore: thresholds.split, sessionId: event.session_id })) || [];
    const sharp = pickFix(hits, thresholds);
    if (sharp) return { text: formatRecall(sharp, failure, show), ...(sharp.id ? { id: String(sharp.id) } : {}) };
    return hits.some((h) => gate.classify(h.score, thresholds) === "split") ? { text: gate.SPLIT_HINT } : null;
}

// The observation type that records a fix. Among the hits that pass the sharp cutoff, it beats the
// others even with a lower score: the distance between them is kNN noise, and the recall is only
// useful if it brings the fix. In the 11-09 smoke test a `discovery` that cited the same script as
// the error beat the `bugfix` with the batch by 0.009 (0.869 vs 0.860), and the agent got the hint
// without the batch.
const FIX_TYPE = "bugfix";

/**
 * The hit to inject: the 1st `bugfix` among those that pass the sharp cutoff; with none, the 1st
 * sharp. It only looks at the sharp band — a `bugfix` in the split band does not beat a sharp of
 * another type.
 * @param {Array<object>} hits - in search order (descending score)
 * @param {{ sharp: number, split: number }} thresholds
 * @returns {(object|null)}
 */
function pickFix(hits, thresholds) {
    const sharp = hits.filter((h) => gate.classify(h.score, thresholds) === "sharp");
    return sharp.find((h) => h.type === FIX_TYPE) || sharp[0] || null;
}

/**
 * Entry point: counts the failure; on the session's 1st occurrence, searches and injects the fix. Never throws.
 * @param {object} [env=process.env]
 * @param {{ write: Function }} [out=process.stdout]
 * @param {object} [deps] - `input`, `search`, `stateDir`, `readFile`, `writeFile` (tests)
 * @returns {Promise<void>}
 */
async function run(env = process.env, out = process.stdout, deps = {}) {
    if (capture.isInsideDistill(env)) return;
    const auth = capture.resolveAuth(env);
    if (!isEnabled(env, auth)) return;
    if (!auth) return;
    try {
        const raw = typeof deps.input === "string" ? deps.input : await capture.readStdin(process.stdin);
        const event = JSON.parse(raw);
        const failure = failureAtSearch(event, deps);
        if (!failure) return;
        const stateOpts = { dir: deps.stateDir, readFile: deps.readFile, writeFile: deps.writeFile };
        // A session of the memory control group gets no memory (memory-arm.js): no search either.
        if (memoryArm.isControl(event.session_id, env, auth, stateOpts)) return;
        const recall = await findFix({ event, env, auth, failure, deps });
        if (!recall) return;
        // The observation that went in, for the usage report: the server counts what it saved.
        if (recall.id) sessionSeen.markAllSeen(event.session_id, memoryArm.INJECTED_KIND, [recall.id], stateOpts);
        const hookEventName = responseEventName(event);
        out.write(`${JSON.stringify({ hookSpecificOutput: { hookEventName, additionalContext: recall.text } })}\n`);
    } catch {
        // Silence: a tool failure never gets worse because of memory.
    }
}

module.exports = { isEnabled, searchFixes, formatRecall, pickFix, run, STATE_KIND, SEARCH_AT, MIN_SCORE, MAX_CHARS, FIX_TYPE };

if (require.main === module) {
    capture.loadEnvFallback(process.env);
    // The same event also tells the usage report what a Bash call delivered (usage-deliveries.js).
    runNoting(run);
}
