#!/usr/bin/env node
"use strict";

// SESSION USAGE hook (Stop / StopFailure / PreCompact / SessionEnd) — tells Khala what the session really spent.
//
// The console's other numbers are estimates of what Khala delivered. This one is what the model
// reported: the hook adds up the `usage` of every request in the session's transcript (see
// usage-transcript.js) and sends the totals per UTC day and model to `POST /metrics/session-usage`.
// NUMBERS ONLY: the model ids, the days, the token counts and the session id. No prompt, no code.
// When the org runs the read gate's control group, the report also says that the session takes
// part (its group) and how many files the gate acted on (read-gate-arm.js). Still no path.
// The report also says the session's group in the memory control group (memory-arm.js; on by
// default) and the ids of the observations the answer from memory and the error recall injected in
// it, so the server counts what each one saved. Ids only, never their text.
// When the org asks for the cost by branch (`costByBranch`, off by default), the report also carries
// the same usage split by git branch, the commits the session made on each branch and the pull
// request it opened there (usage-deliveries.js): branch names and that address, nothing else.
// With the smart quota on (`smartQuota`, off by default), it also carries the same usage split by role,
// activity and account (usage-roles.js): fixed words and a code of the account, never its name.
//
// The same detached process also reports what the agent read of the files the read gate denied in
// this session, after each denial (read-gate-followup.js → `POST /metrics/read-gate/followups`):
// characters, number of reads and whether a whole read happened, per denied file. That is what
// turns a denial's gross saving into the net one. A session without a denial sends nothing.
//
// The report carries the session's totals so far, and the server only ever raises them, so sending
// again is harmless. The hook therefore reports at the end of a turn (`Stop`), at most once every
// KHALA_SESSION_USAGE_INTERVAL_MS (10 minutes) per session, and always on compaction and at the end.
//
// THE SESSION BAR'S COST. Every turn, the same worker also leaves the session's tokens per model in
// the bar state (bar-state.js `usage`), on this machine only: the bar turns them into what the
// session cost so far. A Stop inside the interval starts the worker for that alone (no request).
//
// THE HOOK ONLY DISPATCHES (as session-distill.js does): reading a long transcript and one HTTP call
// do not fit SessionEnd's 1.5 s, so a detached process does the work and the hook returns at once.
//
// On by default; KHALA_SESSION_USAGE=0 turns it off. Any failure is silent: usage is a metric, and
// a turn, a compaction or the end of a session can never break because of it.
//
// Native modules only (hooks/ has no node_modules).

const fs = require("fs");
const path = require("path");
const { spawn } = require("child_process");

const capture = require("./session-capture");
const { learnProjects } = require("./project-id");
const { projectRoot } = require("./session-files");
const { privateTmpDir, ensurePrivateTmpDir } = require("./private-tmp");
const { positiveIntEnv } = require("./env-int");
const { createCollector, feed, MAX_BUCKETS } = require("./usage-transcript");
const { createHomeFinder, deliveriesOf } = require("./usage-deliveries");
const { createRoleCollector, agentTypeReader } = require("./usage-roles");
const { noteAccount, accountCodes } = require("./usage-account");
const memorySettings = require("./memory-settings");
const { followupsOf, MAX_FOLLOWUPS } = require("./read-gate-followup");
// The list the read gate keeps of the files it denied in a session.
const { SEEN_KIND: READ_GATE_SEEN_KIND, SIZES_KIND: READ_GATE_SIZES_KIND } = require("./read-gate");
const sessionSeen = require("./session-seen");
const { armOf, keepDecision, ARMS, WOULD_KIND } = require("./read-gate-arm");
const { projectOfFile, recentRoots } = require("./session-repos");
const { memoryArmOf, keepMemoryDecision, INJECTED_KIND, MAX_INJECTED_IDS } = require("./memory-arm");
const audit = require("./audit-log");
const { isProjectBlocked, isRestrictedResponse, markRestricted } = require("./project-access");
const { sessionConflicts } = require("./project-name-conflict");
const barState = require("./bar-state");

const EVENT_PREFIX = "khala-usage-";
const MARK_PREFIX = "khala-usage-last-";
const SENT_PREFIX = "khala-usage-sent-";
const DEFAULT_INTERVAL_MS = 10 * 60 * 1000;
const REPORT_TIMEOUT_MS = 10000;
// Events that always report; `Stop` reports only when the interval has passed.
const ALWAYS = new Set(["SessionEnd", "PreCompact"]);
// The worker's mode when the report is not due: only the bar's numbers, no request.
const BAR_ONLY = "bar";

const isEnabled = (env) => env.KHALA_SESSION_USAGE !== "0";
const intervalMs = () => positiveIntEnv("KHALA_SESSION_USAGE_INTERVAL_MS", DEFAULT_INTERVAL_MS);

/** Only letters, digits, `_` and `-` go in a file name: the id comes from outside. */
const safe = (value) => String(value || "").replace(/[^A-Za-z0-9_-]/g, "_") || "nosession";

/** The file whose modification time says when this session was last reported. */
function markPath(sessionId, dir = privateTmpDir()) {
    return path.join(dir, `${MARK_PREFIX}${safe(sessionId)}`);
}

/** Was this session reported less than the interval ago? An unreadable mark counts as no. */
function reportedRecently(sessionId, { dir, now = Date.now(), stat = fs.statSync } = {}) {
    try {
        return now - stat(markPath(sessionId, dir)).mtimeMs < intervalMs();
    } catch {
        return false;
    }
}

/** Marks the session as reported now. A failure only means the next turn reports again. */
function markReported(sessionId, { dir, writeFile } = {}) {
    try {
        const write = writeFile || ((p) => fs.writeFileSync(p, "", { mode: 0o600 }));
        write(markPath(sessionId, dir || ensurePrivateTmpDir()));
    } catch {
        // no mark: at worst one extra report, which the server absorbs
    }
}

/** The file whose modification time says up to when Khala has this session's usage by role (the smart quota's cap of the day). */
const sentPath = (sessionId, dir = privateTmpDir()) => path.join(dir, `${SENT_PREFIX}${safe(sessionId)}`);

/** Khala took what the transcript had at `readAt`. A failure only makes the cap count that spending twice until the next report. */
function markSent(sessionId, readAt, dir) {
    try {
        const file = sentPath(sessionId, dir || ensurePrivateTmpDir());
        fs.writeFileSync(file, "", { mode: 0o600 });
        fs.utimesSync(file, new Date(readAt), new Date(readAt));
    } catch {
        // no mark
    }
}

// The bar's worker: one per session at a time. A lock older than this is from a worker that died.
const BAR_LOCK_PREFIX = "khala-bar-usage-";
const BAR_LOCK_STALE_MS = 2 * 60 * 1000;

/**
 * Takes the bar's turn for the session: the lock file, or null while another bar worker of the
 * session runs (its lock under 2 minutes). The worker deletes it when done.
 */
function takeBarTurn(sessionId, { dir, now = Date.now(), stat = fs.statSync, writeFile } = {}) {
    const file = path.join(dir, `${BAR_LOCK_PREFIX}${safe(sessionId)}`);
    try {
        if (now - stat(file).mtimeMs < BAR_LOCK_STALE_MS) return null;
        fs.rmSync(file, { force: true }); // a dead worker's lock
    } catch {
        // no lock: the turn is free
    }
    try {
        // `wx`: of two hooks at the same moment, only one takes the turn.
        (writeFile || ((p) => fs.writeFileSync(p, "", { mode: 0o600, flag: "wx" })))(file);
        return file;
    } catch {
        return null;
    }
}

/** Frees the bar's turn: only a lock of ours, by its name, in the private temp folder. */
function freeBarTurn(file, dir = privateTmpDir()) {
    if (typeof file !== "string" || path.dirname(file) !== dir || !path.basename(file).startsWith(BAR_LOCK_PREFIX)) return;
    try {
        fs.rmSync(file, { force: true });
    } catch {
        // the lock goes stale in 2 minutes
    }
}

/** Does the event name a session and its transcript? */
const hasTranscript = (event) =>
    Boolean(event) && typeof event.session_id === "string" && typeof event.transcript_path === "string" && Boolean(event.session_id && event.transcript_path);

/** Should this event start a report? */
function shouldReport(event, opts = {}) {
    if (!hasTranscript(event)) return false;
    if (ALWAYS.has(event.hook_event_name)) return true;
    return !reportedRecently(event.session_id, opts);
}

/**
 * The session's tokens per model, from the report's (day, model) totals, in the bar state's shape.
 * @param {Array<{ model: string, inputTokens: number, cacheWrite5mTokens: number, cacheWrite1hTokens: number, cacheReadTokens: number, outputTokens: number }>} buckets
 * @returns {Record<string, { input: number, write5m: number, write1h: number, read: number, output: number }>}
 */
function barUsageOf(buckets) {
    const usage = {};
    for (const b of buckets) {
        const m = usage[b.model] || (usage[b.model] = { input: 0, write5m: 0, write1h: 0, read: 0, output: 0 });
        m.input += b.inputTokens;
        m.write5m += b.cacheWrite5mTokens;
        m.write1h += b.cacheWrite1hTokens;
        m.read += b.cacheReadTokens;
        m.output += b.outputTokens;
    }
    return usage;
}

/** Leaves the session's tokens for the bar. Never throws: the bar just keeps the last numbers. */
function recordBarUsage(sessionId, buckets, deps) {
    try {
        if (buckets.length) (deps.recordUsage || barState.recordUsage)(sessionId, barUsageOf(buckets));
    } catch {
        // the bar keeps the last cost it had
    }
}

/** How a usage post ended; a 404 PROJECT_RESTRICTED makes the account forget the project. */
async function outcomeOfResponse(response, { projectId, url, apiKey }, started) {
    const ms = Date.now() - started;
    if (response.ok) return { outcome: "recorded", status: response.status, ms };
    if (await isRestrictedResponse(response)) {
        markRestricted(projectId, { url, apiKey });
        return { outcome: "restricted", status: response.status, ms };
    }
    return { outcome: "rejected", status: response.status, ms };
}

/** Whether Khala kept the usage by role of a report it took: it can leave only that part out. In doubt, no. */
async function keptRoles(response) {
    try {
        return (await response.json()).byRole === true;
    } catch {
        return false;
    }
}

/**
 * Sends the totals. Never throws: the answer says how it ended, for the audit trail.
 * @returns {Promise<{ outcome: "recorded"|"rejected"|"failed", status?: number, reason?: string, byRole?: boolean, ms: number }>}
 *   `byRole` only when the report carries the roles and was taken
 */
async function postUsage({ url, apiKey, projectId, sessionId, arm, gateFiles, memoryArm, injectedObservationIds, branches, roles, buckets }) {
    const started = Date.now();
    try {
        const response = await fetch(`${url.replace(/\/+$/, "")}/metrics/session-usage`, {
            method: "POST",
            headers: { "content-type": "application/json", accept: "application/json", ...capture.buildAuthHeaders({ apiKey }) },
            body: JSON.stringify({
                projectId,
                sessionId,
                ...(arm ? { arm, gateFiles } : {}),
                ...(memoryArm ? { memoryArm } : {}),
                ...(injectedObservationIds && injectedObservationIds.length ? { injectedObservationIds } : {}),
                buckets,
                ...(branches ? { branches } : {}),
                ...(roles ? { roles } : {}),
            }),
            signal: AbortSignal.timeout(REPORT_TIMEOUT_MS),
        });
        const result = await outcomeOfResponse(response, { projectId, url, apiKey }, started);
        return roles && result.outcome === "recorded" ? { ...result, byRole: await keptRoles(response) } : result;
    } catch (error) {
        return { outcome: "failed", reason: audit.errorLabel(error), ms: Date.now() - started };
    }
}

/**
 * Sends what the agent read after the read gate's denials. Never throws.
 * @returns {Promise<{ outcome: "recorded"|"rejected"|"failed", status?: number, reason?: string, ms: number }>}
 */
async function postFollowups({ url, apiKey, projectId, sessionId, followups }) {
    const started = Date.now();
    try {
        const response = await fetch(`${url.replace(/\/+$/, "")}/metrics/read-gate/followups`, {
            method: "POST",
            headers: { "content-type": "application/json", accept: "application/json", ...capture.buildAuthHeaders({ apiKey }) },
            body: JSON.stringify({ projectId, sessionId, followups }),
            signal: AbortSignal.timeout(REPORT_TIMEOUT_MS),
        });
        return await outcomeOfResponse(response, { projectId, url, apiKey }, started);
    } catch (error) {
        return { outcome: "failed", reason: audit.errorLabel(error), ms: Date.now() - started };
    }
}

/**
 * What the usage report says about the read gate's experiment: the session's group and the files
 * the gate acted on so far (denied, or would have denied in the control group). The count is
 * comparable between the groups only as "none or some": after a first denial the agent behaves
 * differently. Empty when the session takes no part, or when it cannot be worked out: the usage
 * still goes.
 */
function experimentOf(sessionId, env, auth, deps) {
    try {
        const arm = (deps.armOf || armOf)(sessionId, env, auth);
        // The session is alive: its kept decision must outlive the cleanup of old state files.
        (deps.keepDecision || keepDecision)(sessionId);
        if (!arm) return {};
        const kind = arm === ARMS.CONTROL ? WOULD_KIND : READ_GATE_SEEN_KIND;
        return { arm, gateFiles: (deps.gateFiles || ((id, list) => sessionSeen.loadSeen(id, list).length))(sessionId, kind) };
    } catch {
        return {};
    }
}

/**
 * What the usage report says about memory: the session's group in the memory control group, and
 * the observations injected in it (the latest MAX_INJECTED_IDS; the server counts each once per
 * session, and earlier reports already carried the older ones). Empty when there is neither, or when
 * it cannot be worked out: the usage still goes.
 * @returns {{ memoryArm?: string, injectedObservationIds?: Array<string> }}
 */
function memoryOf(sessionId, env, auth, deps) {
    try {
        const memoryArm = (deps.memoryArmOf || memoryArmOf)(sessionId, env, auth);
        // The session is alive: its kept decision and ids must outlive the cleanup of old state files.
        (deps.keepMemoryDecision || keepMemoryDecision)(sessionId);
        const ids = (deps.injectedIds || ((id) => sessionSeen.loadSeen(id, INJECTED_KIND)))(sessionId);
        const latest = [...new Set(ids)].slice(-MAX_INJECTED_IDS);
        return { ...(memoryArm ? { memoryArm } : {}), ...(latest.length ? { injectedObservationIds: latest } : {}) };
    } catch {
        return {};
    }
}

/**
 * What the session spent, read from its transcript in one pass: the totals per day and model and,
 * when the org asks for the cost by branch, the same usage per git branch with what the session
 * delivered on each (commits, pull request); with the smart quota on, the usage per role too.
 * @param {string} transcriptPath - the main agent's `.jsonl`
 * @param {string} sessionId - only lines of this session count
 * @param {{ byBranch?: boolean, byRole?: { accountAt?: (ms: number) => string }, now?: number, fs?: object, stateDir?: string }} [opts] - `now`, `fs` and `stateDir` for tests
 * @returns {Promise<{ buckets: Array<object>, branches: (Array<object>|null), roles?: (Array<object>|null) }>} `roles` only with `byRole`
 */
async function readUsage(transcriptPath, sessionId, { byBranch = false, byRole, now, fs: fsImpl, stateDir } = {}) {
    const usage = createCollector(sessionId, { now });
    const home = byBranch ? createHomeFinder(sessionId) : null;
    const work = byRole ? createRoleCollector(sessionId, { typeOf: agentTypeReader(transcriptPath, fsImpl), accountAt: byRole.accountAt, now }) : null;
    await feed(transcriptPath, [usage, home, work].filter(Boolean), fsImpl);
    const split = work ? { roles: work.roles(usage.requests(), { byBranch }) } : {};
    if (!home) return { buckets: usage.buckets(), branches: null, ...split };
    // Noted by the hooks around each Bash call, in the repository the session was opened in.
    const delivered = deliveriesOf(sessionId, home.home(), { dir: stateDir });
    const branches = usage.branches().map((entry) => {
        const made = entry.scope === "branch" ? delivered.get(entry.branch) : null;
        return { ...entry, ...(made && made.commits > 0 ? { commits: made.commits } : {}), ...(made && made.prUrl ? { prUrl: made.prUrl } : {}) };
    });
    return { buckets: usage.buckets(), branches: branches.length ? branches : null, ...split };
}

/** Does the org (or this machine) ask for this split? In doubt, no: nothing extra is sent. */
function wants(setting, env, auth, deps) {
    try {
        return (deps.isOn || memorySettings.isOn)(setting, env, auth);
    } catch {
        return false;
    }
}

/** Was the report refused for its shape (a server that does not know the experiment yet)? */
const refusedShape = (result) => result.outcome === "rejected" && result.status === 400;

// The optional parts of a report other than the memory fields, the newest first: the order they
// are left out in.
const OTHER_PARTS = Object.freeze([
    ["roles", "the roles"],
    ["branches", "the branches"],
    ["experiment", "the experiment"],
]);
const MEMORY_LABEL = "the memory group";
const NO_PARTS = Object.freeze({ experiment: {}, memory: {}, branches: null, roles: null });

/** The outcome, saying what was left out when the usage went through without it. */
const leftOut = (result, dropped) => (dropped.length && result.outcome === "recorded" ? { ...result, reason: `sent without ${dropped.join(" and ")}` } : result);

/**
 * Sends the report and, to a server that refuses its shape (400: an unknown field refuses the whole
 * report), sends the usage again without what it may not know. The memory fields go first, alone:
 * if that is not enough, they come back, and the other parts are left out one at a time (the newest
 * first), so a 400 caused by another part never costs the memory group. Only when all of that is
 * refused too does the usage go alone. The outcome says what was left out (the audit line). Only a
 * refusal of the first report tells that: by then the first was already taken.
 * @param {(parts: { experiment: object, memory: object, branches: (Array<object>|null), roles: (Array<object>|null) }) => Promise<object>} send
 * @param {{ experiment: object, memory: object, branches: (Array<object>|null), roles: (Array<object>|null) }} parts - `{}`/null when absent
 * @returns {Promise<object>} the outcome of the last attempt
 */
async function sendDroppingRefused(send, parts) {
    const refusedAtOnce = (result) => refusedShape(result) && result.count === 0;
    const present = (value) => Boolean(value) && Object.keys(value).length > 0;
    let result = await send(parts);
    if (!refusedAtOnce(result)) return result;
    const withMemory = present(parts.memory);
    if (withMemory) {
        result = await send({ ...parts, memory: {} });
        if (!refusedAtOnce(result)) return leftOut(result, [MEMORY_LABEL]);
    }
    let current = parts;
    const dropped = [];
    for (const [key, label] of OTHER_PARTS) {
        if (!present(current[key])) continue;
        dropped.push(label);
        current = { ...current, [key]: NO_PARTS[key] };
        result = await send(current);
        if (!refusedAtOnce(result)) return leftOut(result, dropped);
    }
    // Last resort: the usage alone (the attempt without the memory fields was this already when there was nothing else).
    if (withMemory && dropped.length) result = leftOut(await send(NO_PARTS), [MEMORY_LABEL, ...dropped]);
    return result;
}

/** The session's totals: read the transcript, add up, send, write one audit line. */
async function reportUsage(target, env, record, deps) {
    const { auth, projectId, sessionId } = target;
    const readAt = Date.now();
    const byRole = wants("smartQuota", env, auth, deps) ? { byRole: { accountAt: await (deps.accountCodes || accountCodes)(sessionId, env, auth) } } : {};
    const { buckets, branches, roles = null } = await (deps.readUsage || readUsage)(target.transcriptPath, sessionId, { byBranch: wants("costByBranch", env, auth, deps), ...byRole });
    recordBarUsage(sessionId, buckets, deps);
    if (buckets.length === 0) {
        // Said in the trail: a session that never reports would otherwise leave no clue.
        record({ hook: "usage", step: "report", session: sessionId, project: projectId, outcome: "empty", count: 0 });
        return;
    }
    // The session's part in the read gate's experiment, when the org runs one (read-gate-arm.js),
    // and in the memory control group (memory-arm.js), with the observations injected.
    const experiment = experimentOf(sessionId, env, auth, deps);
    const memory = memoryOf(sessionId, env, auth, deps);
    // The server checks the roles against the totals it has: with totals still to come in another report, it would refuse them.
    const fitsOneReport = buckets.length <= MAX_BUCKETS;
    // The groups go in every report of the batch; the split by branch and the ids only with the first.
    const send = async (parts) => {
        const { injectedObservationIds, ...group } = parts.memory;
        const first = { ...(parts.branches ? { branches: parts.branches } : {}), ...(parts.roles ? { roles: parts.roles } : {}), ...(injectedObservationIds ? { injectedObservationIds } : {}) };
        const sent = await sendInBatches({ auth, projectId, sessionId, rows: buckets, size: MAX_BUCKETS, field: "buckets", extra: { ...parts.experiment, ...group }, first }, deps.postUsage || postUsage);
        // Left out by the server, the roles are not in its total of the day: this machine has to keep counting them.
        if (parts.roles && sent.byRole) markSent(sessionId, readAt, deps.tmpDir);
        return sent;
    };
    const result = await sendDroppingRefused(send, { experiment, memory, branches, roles: fitsOneReport ? roles : null });
    record({ hook: "usage", step: "report", session: sessionId, project: projectId, ...result });
}

/** The size each denied file had at its denial, as the gate recorded it (`<bytes>:<path>`). */
function deniedSizes(sessionId) {
    const sizes = Object.create(null);
    for (const entry of sessionSeen.loadSeen(sessionId, READ_GATE_SIZES_KIND)) {
        const at = entry.indexOf(":");
        const bytes = Number(entry.slice(0, at));
        const file = entry.slice(at + 1);
        // The largest wins: a smaller entry for the same path must not shrink "the whole file".
        if (at > 0 && Number.isInteger(bytes) && bytes > 0) sizes[file] = Math.max(bytes, sizes[file] || 0);
    }
    return sizes;
}

/**
 * The follow-ups per project, each with the path the gate reported at the denial: the server finds
 * the denial by both.
 * @returns {Map<string, Array<object>>}
 */
function followupsByProject(followups, root, env) {
    const byProject = new Map();
    for (const row of followups) {
        const { projectId, rel } = projectOfFile(path.resolve(root, row.path), root, env);
        byProject.set(projectId, [...(byProject.get(projectId) || []), { ...row, path: rel }]);
    }
    return byProject;
}

/**
 * What the agent read of the files the read gate denied in this session, after each denial (see
 * read-gate-followup.js). A session without a denial sends nothing and writes no line.
 */
async function reportFollowups(target, event, env, record, deps) {
    const { auth, sessionId } = target;
    const root = projectRoot(event, env);
    const files = (deps.deniedFiles || ((id) => sessionSeen.loadSeen(id, READ_GATE_SEEN_KIND)))(sessionId);
    if (files.length === 0) return;
    const followups = await (deps.followupsOf || followupsOf)(target.transcriptPath, sessionId, {
        root,
        files,
        sizes: (deps.deniedSizes || deniedSizes)(sessionId),
        subagents: env.KHALA_READ_GATE_SUBAGENTS === "1",
    });
    for (const [projectId, rows] of followupsByProject(followups, root, env)) {
        if (isProjectBlocked(projectId, { ...auth, store: deps.store })) continue;
        const result = await sendInBatches({ auth, projectId, sessionId, rows, size: MAX_FOLLOWUPS, field: "followups" }, deps.postFollowups || postFollowups);
        record({ hook: "read-gate", step: "followup", session: sessionId, project: projectId, ...result });
    }
}

/** Why nothing of the project may be sent, or "". */
function blockedReason({ projectId, auth }, sessionId, deps) {
    if (isProjectBlocked(projectId, { ...auth, store: deps.store })) return "restricted";
    return sessionConflicts(sessionId, auth).has(projectId) ? "name-taken" : "";
}

/**
 * The work, in the detached process: the session's totals, then the read gate's follow-ups. Each
 * is on its own: one failing does not stop the other.
 * @param {string} raw - the hook's raw event
 * @param {object} [env=process.env]
 * @param {object} [deps] - `readUsage`, `isOn`, `postUsage`, `deniedFiles`, `deniedSizes`, `followupsOf`, `postFollowups`, `audit` (tests)
 */
async function report(raw, env = process.env, deps = {}) {
    try {
        const event = JSON.parse(raw);
        // Only the bar's numbers, read on this machine: nothing goes out.
        const barOnly = async () => {
            const { buckets } = await (deps.readUsage || readUsage)(event.transcript_path, event.session_id);
            recordBarUsage(event.session_id, buckets, deps);
        };
        if (env.KHALA_USAGE_MODE === BAR_ONLY) {
            // Not due yet.
            try {
                await barOnly();
            } finally {
                freeBarTurn(env.KHALA_BAR_LOCK, deps.tmpDir);
            }
            return;
        }
        const record = deps.audit || ((entry) => audit.record(entry, env));
        const target = await targetOf(event, env);
        if (!target) {
            // In practice: no project (the hook already checked the credential and the session). Said
            // in the trail, since the session is already marked as reported for the next 10 minutes.
            record({ hook: "usage", step: "report", session: event && event.session_id, outcome: "skipped", reason: "no project" });
            await barOnly();
            return;
        }
        // No access to a restricted project, or a name the API refused: no request, and only the bar's
        // numbers on this machine.
        const blocked = blockedReason(target, event.session_id, deps);
        if (blocked) {
            record({ hook: "usage", step: "report", session: event.session_id, project: target.projectId, outcome: "skipped", reason: blocked });
            await barOnly();
            return;
        }
        for (const step of [() => reportUsage(target, env, record, deps), () => reportFollowups(target, event, env, record, deps)]) {
            try {
                await step();
            } catch {
                // Silence: a metric never breaks anything, nor the next one.
            }
        }
    } catch {
        // Silence: a metric never breaks anything.
    }
}

/**
 * Sends the rows in reports of at most `size` (what the server takes in one), in order, and stops
 * at the first that does not go through: the next report sends everything again.
 * @param {{ auth: object, projectId: string, sessionId: string, rows: Array<object>, size: number, field: string, extra?: object, first?: object }} params -
 *   `field` is the name the rows go under in the body; `extra` goes in every report, `first` only in the first
 * @returns {Promise<object>} the outcome of the last report sent, with `count` = the rows sent in reports the server accepted
 */
async function sendInBatches({ auth, projectId, sessionId, rows, size, field, extra = {}, first = {} }, send) {
    let result = { outcome: "failed", reason: "nothing sent", ms: 0 };
    let count = 0;
    for (let from = 0; from < rows.length; from += size) {
        const batch = rows.slice(from, from + size);
        result = await send({ ...auth, projectId, sessionId, ...extra, ...(from === 0 ? first : {}), [field]: batch });
        if (result.outcome !== "recorded") break;
        count += batch.length;
    }
    return { ...result, count };
}

/** Where a report goes and what it is about; null without a credential, a session or a project. */
async function targetOf(event, env) {
    const auth = capture.resolveAuth(env);
    if (!auth || !event || !event.transcript_path || !event.session_id) return null;
    const root = projectRoot(event, env);
    // In a folder that holds repositories, also the ones it worked in lately: the lookups of the next
    // turns, which cannot wait, then name each one right.
    await learnProjects({ home: root, others: recentRoots(event, env) }, env);
    const projectId = capture.resolveProjectId(root, env);
    return projectId ? { auth, projectId, sessionId: event.session_id, transcriptPath: event.transcript_path } : null;
}

/** True when `file` is an event file this hook could have written (see session-distill.js). */
function isEventFile(file, dir = privateTmpDir()) {
    if (typeof file !== "string" || !file) return false;
    const resolved = path.resolve(file);
    const name = path.basename(resolved);
    return path.dirname(resolved) === path.resolve(dir) && name.startsWith(EVENT_PREFIX) && !name.startsWith(MARK_PREFIX);
}

/** The detached process reads the event from the file, and deletes it. */
function readEventFile(file, deps = {}) {
    if (!isEventFile(file, deps.tmpDir)) return "";
    try {
        return (deps.readFile || ((p) => fs.readFileSync(p, "utf8")))(file);
    } finally {
        try {
            (deps.remove || ((p) => fs.rmSync(p, { force: true })))(file);
        } catch {
            // already gone
        }
    }
}

/** Writes the event where only this user reads it, and returns the file. */
function writeEvent(raw, dir, deps) {
    // `wx`: never follow or overwrite a file someone else planted under the same name.
    const writeFile = deps.writeFile || ((p, text) => fs.writeFileSync(p, text, { encoding: "utf8", mode: 0o600, flag: "wx" }));
    const file = path.join(dir, `${EVENT_PREFIX}${process.pid}-${Date.now()}.json`);
    writeFile(file, raw);
    return file;
}

/** Starts the detached process that reads the transcript and sends the report (or, with the bar's lock, only updates the bar). */
function startWorker(file, env, deps, barLock = null) {
    const mode = barLock ? { KHALA_USAGE_MODE: BAR_ONLY, KHALA_BAR_LOCK: barLock } : { KHALA_USAGE_MODE: "report", KHALA_BAR_LOCK: "" };
    const child = (deps.spawn || spawn)(process.execPath, [__filename], {
        detached: true,
        stdio: "ignore",
        env: { ...env, KHALA_USAGE_WORKER: "1", KHALA_USAGE_EVENT_FILE: file, ...mode },
    });
    if (child && typeof child.unref === "function") child.unref();
}

/**
 * Which worker this event starts: the report when due; else, for the bar's cost alone, one per
 * session at a time (its lock); null when that one is still running.
 */
function workerTurn(event, dir, deps) {
    if (shouldReport(event, { dir, now: deps.now, stat: deps.stat })) return { due: true, barLock: null };
    const barLock = takeBarTurn(event.session_id, { dir, now: deps.now, stat: deps.stat, writeFile: deps.markFile });
    return barLock ? { due: false, barLock } : null;
}

/** Notes the account the turn ends with, while the smart quota is on (usage-account.js). */
const noteTurnEnd = (event, env, dir, deps) => (deps.noteAccount || noteAccount)(event.session_id, env, capture.resolveAuth(env), { dir });

/**
 * The hook: decides whether to report and hands the event to a detached process.
 * @param {string} raw - the hook's raw event
 * @param {object} [env=process.env]
 * @param {object} [deps] - `spawn`, `writeFile`, `tmpDir`, `stat`, `now` (tests)
 * @returns {(string|null)} the event file, or null when nothing was dispatched
 */
function dispatch(raw, env = process.env, deps = {}) {
    try {
        if (!raw || !isEnabled(env) || capture.isInsideDistill(env) || !capture.resolveAuth(env)) return null;
        const event = JSON.parse(raw);
        if (!hasTranscript(event)) return null;
        const dir = deps.tmpDir || ensurePrivateTmpDir();
        noteTurnEnd(event, env, dir, deps);
        const turn = workerTurn(event, dir, deps);
        if (!turn) return null;
        const file = writeEvent(raw, dir, deps);
        if (turn.due) markReported(event.session_id, { dir, writeFile: deps.markFile });
        startWorker(file, env, deps, turn.barLock);
        return file;
    } catch {
        return null; // Silence: the turn goes on.
    }
}

/**
 * Direct execution: the detached worker does the work; the hook only dispatches and returns.
 * @param {object} [env=process.env]
 * @param {object} [deps] - `readEvent`, `report`, `loadEnv`, `readStdin`, `dispatch` (tests)
 * @returns {Promise<unknown>}
 */
function main(env = process.env, deps = {}) {
    if (env.KHALA_USAGE_WORKER === "1") {
        // It inherits the credential the hook already resolved (and the mode, in KHALA_USAGE_MODE).
        let input = "";
        try {
            input = (deps.readEvent || readEventFile)(env.KHALA_USAGE_EVENT_FILE);
        } catch {
            input = "";
        }
        return input ? (deps.report || report)(input, env) : Promise.resolve(undefined);
    }
    (deps.loadEnv || capture.loadEnvFallback)(env);
    return (deps.readStdin || (() => capture.readStdin(process.stdin)))()
        .then((raw) => (deps.dispatch || dispatch)(raw, env))
        .catch(() => undefined);
}

module.exports = { main, dispatch, report, readUsage, barUsageOf, takeBarTurn, postUsage, memoryOf, postFollowups, deniedSizes, shouldReport, reportedRecently, markPath, sentPath, isEventFile, readEventFile, isEnabled, DEFAULT_INTERVAL_MS };

// Direct execution (Claude Code runs `node hooks/session-usage.js`).
if (require.main === module) main();
