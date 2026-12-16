"use strict";

// USAGE IN OTHER CODING AGENTS: what each model request reported → `POST /metrics/session-usage`.
//
// Claude Code's usage comes from its transcript (session-usage.js). Codex hands each request's
// usage to a hook instead (`PostModelRequest.token_usage`), so this module adds those numbers up:
//   - PostModelRequest: the request's meters (adapter.tokenUsage) are kept on this machine, one
//     entry per request and attempt, under the session; no network;
//   - Stop (at most once every KHALA_SESSION_USAGE_INTERVAL_MS), PreCompact and SessionEnd: a
//     detached worker sends the session's totals per UTC day and model, the same report
//     session-usage.js sends. The server keeps the highest value it saw, so sending again is harmless.
// Copilot gives hooks no usage but writes each request's in its transcript (`session.usage_record`),
// and Grok's TUI each turn's in a usage.json of its own (adapter.usagePath): for an adapter with
// `transcriptUsage`, the worker first keeps the requests it finds there.
// NUMBERS ONLY: model ids, days, token counts and the session id. KHALA_SESSION_USAGE=0 turns it
// off, like in Claude Code. Silent without a credential; never throws.
//
// Native modules only (hooks/ has no node_modules).

const fs = require("fs");

const capture = require("./session-capture");
const audit = require("./audit-log");
const { isProjectBlocked } = require("./project-access");
const sessionSeen = require("./session-seen");
const sessionUsage = require("./session-usage");
const agentCapture = require("./agent-capture");
const { ensurePrivateTmpDir } = require("./private-tmp");
const { MAX_BUCKETS } = require("./usage-transcript");

const STATE_KIND = "agent-usage";
const REQUEST_EVENT = "PostModelRequest";
// Events that always report; `Stop` reports only when the interval has passed.
const ALWAYS = new Set(["SessionEnd", "PreCompact"]);
const METERS = ["inputTokens", "cacheWrite5mTokens", "cacheWrite1hTokens", "cacheReadTokens", "outputTokens"];
// A model id as the server accepts it (usage-transcript.js keeps the same rule).
const MODEL_PATTERN = /^[a-z0-9][a-z0-9._[\]-]{0,63}$/i;

/** One request's key: the same request retried is another attempt, and each one cost tokens. */
function requestKey(event) {
    const id = typeof event.request_id === "string" && event.request_id ? event.request_id : event.response_id;
    return id ? `${id}#${Number.isInteger(event.attempt_number) ? event.attempt_number : 0}` : null;
}

/**
 * Keeps one model request's meters under its session. Never throws.
 * @param {object} event - the normalized PostModelRequest (agent-io.js), with `request_id`,
 *   `attempt_number` and `response_id` from the payload
 * @param {import("./agent-io").AgentAdapter} adapter - must have `tokenUsage`
 * @param {{ seenOpts?: object, now?: number }} [deps]
 * @returns {boolean} true when the request was kept
 */
function record(event, adapter, deps = {}) {
    const meters = typeof adapter.tokenUsage === "function" ? adapter.tokenUsage(event.token_usage) : null;
    const key = requestKey(event);
    const model = typeof event.model === "string" ? event.model.toLowerCase() : "";
    if (!meters || !key || !event.session_id || !MODEL_PATTERN.test(model)) return false;
    const date = new Date(deps.now || Date.now()).toISOString().slice(0, 10);
    return sessionSeen.bumpCount(event.session_id, STATE_KIND, key, { date, model, meters }, deps.seenOpts || {}) > 0;
}

/**
 * The session's totals per (day, model), oldest day first, at most what one report takes.
 * @param {string} sessionId
 * @param {object} [seenOpts]
 * @returns {Array<object>}
 */
function bucketsOf(sessionId, seenOpts = {}) {
    const totals = new Map();
    for (const { date, model, meters } of Object.values(sessionSeen.loadCounts(sessionId, STATE_KIND, seenOpts))) {
        if (typeof date !== "string" || typeof model !== "string" || !meters || typeof meters !== "object") continue;
        const k = `${date} ${model}`;
        if (!totals.has(k)) totals.set(k, { date, model, ...Object.fromEntries(METERS.map((m) => [m, 0])), requests: 0 });
        const total = totals.get(k);
        for (const meter of METERS) total[meter] += Number.isInteger(meters[meter]) && meters[meter] > 0 ? meters[meter] : 0;
        total.requests += 1;
    }
    const sorted = [...totals.values()].sort((a, b) => a.date.localeCompare(b.date) || a.model.localeCompare(b.model));
    // The newest days are the ones still moving: those go when a session outgrows one report.
    return sorted.slice(-MAX_BUCKETS);
}

/** Is a report due for this event? */
function isDue(event, deps = {}) {
    if (ALWAYS.has(event.hook_event_name)) return true;
    return !sessionUsage.reportedRecently(event.session_id, { dir: deps.tmpDir, now: deps.now });
}

/**
 * The hook side: keeps a request's usage, or hands the report to a detached worker when it is due.
 * @param {object} event - the normalized event
 * @param {import("./agent-io").AgentAdapter} adapter
 * @param {object} [env=process.env]
 * @param {{ seenOpts?: object, tmpDir?: string, now?: number, dispatch?: Function, markFile?: Function }} [deps]
 * @returns {boolean} true when a request was kept or a report dispatched
 */
function handle(event, adapter, env = process.env, deps = {}) {
    try {
        if (!sessionUsage.isEnabled(env) || !capture.resolveAuth(env) || !event || !event.session_id) return false;
        return event.hook_event_name === REQUEST_EVENT ? record(event, adapter, deps) : startReport(event, adapter, deps);
    } catch {
        return false;
    }
}

/** The file the agent writes its usage in: the adapter's (Grok's TUI), else the event's transcript (Copilot). */
function usageFileOf(event, adapter) {
    return typeof adapter.usagePath === "function" ? adapter.usagePath(event) : event.transcript_path;
}

/** Does the agent write each request's usage in a file this event leads to (Copilot, Grok's TUI)? */
function readsTranscript(event, adapter) {
    const file = usageFileOf(event, adapter);
    return typeof adapter.transcriptUsage === "function" && typeof file === "string" && file !== "";
}

/**
 * Keeps the requests the transcript reports that the session has not kept yet. The worker does it,
 * so the hook never reads the whole transcript. Never throws.
 * @returns {number} how many requests were kept
 */
function recordTranscript(event, adapter, deps = {}) {
    try {
        const text = (deps.readFile || ((file) => fs.readFileSync(file, "utf8")))(usageFileOf(event, adapter));
        const known = sessionSeen.loadCounts(event.session_id, STATE_KIND, deps.seenOpts || {});
        let kept = 0;
        for (const { key, date, model, meters } of adapter.transcriptUsage(text)) {
            const id = String(model).toLowerCase();
            if (Object.prototype.hasOwnProperty.call(known, key) || !MODEL_PATTERN.test(id)) continue;
            if (sessionSeen.bumpCount(event.session_id, STATE_KIND, key, { date, model: id, meters }, deps.seenOpts || {}) > 0) kept += 1;
        }
        return kept;
    } catch {
        return 0;
    }
}

/**
 * Marks the session as reported and starts the worker, when a report is due and the session has
 * usage (or a transcript the worker will read it from).
 */
function startReport(event, adapter, deps) {
    const hasUsage = readsTranscript(event, adapter) || bucketsOf(event.session_id, deps.seenOpts).length > 0;
    if (!hasUsage || !isDue(event, deps)) return false;
    const dir = deps.tmpDir || ensurePrivateTmpDir();
    (deps.markFile || ((file) => fs.writeFileSync(file, "", { mode: 0o600 })))(sessionUsage.markPath(event.session_id, dir));
    return Boolean((deps.dispatch || agentCapture.dispatch)(event, adapter.name, { hook: "usage", tmpDir: dir }));
}

/**
 * The worker side: sends the session's totals and writes one audit line. Never throws.
 * @param {object} event - the normalized event the hook handed over
 * @param {import("./agent-io").AgentAdapter} adapter
 * @param {object} [env=process.env]
 * @param {{ seenOpts?: object, postUsage?: Function, audit?: Function, readFile?: Function }} [deps]
 * @returns {Promise<boolean>} true when the server recorded the report
 */
async function report(event, adapter, env = process.env, deps = {}) {
    const trail = deps.audit || ((entry) => audit.record(entry, env));
    const base = { hook: "usage", step: "report", agent: adapter.name, session: event && event.session_id };
    try {
        if (readsTranscript(event, adapter)) recordTranscript(event, adapter, deps);
        const result = await sendTotals(event, env, deps);
        trail({ ...base, ...result });
        return result.outcome === "recorded";
    } catch (error) {
        trail({ ...base, outcome: "failed", reason: audit.errorLabel(error) });
        return false;
    }
}

/** Sends the session's totals; the outcome says how it ended, for the audit trail. */
async function sendTotals(event, env, deps) {
    const auth = capture.resolveAuth(env);
    if (!auth) return { outcome: "skipped", reason: "no credential" };
    const projectId = await capture.learnProjectId(event.cwd, env);
    if (!projectId) return { outcome: "skipped", reason: "no project" };
    if (isProjectBlocked(projectId, { ...auth, store: deps.store })) return { project: projectId, outcome: "skipped", reason: "restricted" };
    const buckets = bucketsOf(event.session_id, deps.seenOpts);
    if (buckets.length === 0) return { project: projectId, outcome: "empty", count: 0 };
    // The session's memory group and the observations injected in it (memory-arm.js), as in Claude Code.
    const memory = sessionUsage.memoryOf(event.session_id, env, auth, deps);
    const post = (more) => (deps.postUsage || sessionUsage.postUsage)({ ...auth, projectId, sessionId: event.session_id, ...more, buckets });
    let result = await post(memory);
    // A server that does not know those fields refuses the whole report: the usage goes without them.
    if (Object.keys(memory).length && result.outcome === "rejected" && result.status === 400) {
        result = await post({});
        if (result.outcome === "recorded") result = { ...result, reason: "sent without the memory group" };
    }
    return { project: projectId, ...result, count: buckets.length };
}

module.exports = { handle, record, recordTranscript, report, bucketsOf, isDue, STATE_KIND };
