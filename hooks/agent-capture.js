"use strict";

// CAPTURE IN OTHER CODING AGENTS: the agent's transcript → `POST /observations/infer`.
//
// In Claude Code the capture distills the session locally with `claude -p` (session-distill.js).
// Other agents have no `claude -p`, so their adapter turns the agent's own transcript (Codex's
// rollout JSONL, Copilot's events.jsonl, Grok's transcript) into `role: text` blocks and the
// server distills them, through the same endpoint Claude Code falls back to.
//
// When a capture is due (the same yardstick as the capture in parts, capture-parts.js):
//   - SessionEnd and PreCompact: whatever came since the last capture, from MIN_PART_CHARS on;
//   - Idle (agent-idle.js, for an adapter with `idleMs`): the same, once the session went quiet;
//   - Stop (every turn): a part's worth of text (KHALA_CAPTURE_PART_CHARS), or MIN_PART_CHARS
//     once the interval passed (KHALA_CAPTURE_PART_MINUTES). Some agents have no transcript at
//     SessionEnd, so Stop is their only door; it is not gated on the org's "capture in parts".
// Each session's offset is kept like Claude Code's (`distill-transcript.js`): a stretch is never
// sent twice. A capture that fails leaves the offset where it was, and the next one retries it.
//
// The hook only dispatches: a detached worker reads and sends, so a short SessionEnd deadline
// never cuts the request. Silent without a credential; never throws.
//
// Native modules only (hooks/ has no node_modules).

const fs = require("fs");
const path = require("path");
const { spawn } = require("child_process");

const capture = require("./session-capture");
const { projectRoot, gitSignal } = require("./session-files");
const { serverWatch } = require("./alert-notices");
const audit = require("./audit-log");
const { isProjectBlocked } = require("./project-access");
const { sessionConflicts } = require("./project-name-conflict");
const sessionSeen = require("./session-seen");
const { distilledOffset, distilledAt, recordDistilled, readTranscriptFrom } = require("./distill-transcript");
const { settingsOf, dueReason, MIN_PART_CHARS } = require("./capture-parts");
const { privateTmpDir, ensurePrivateTmpDir } = require("./private-tmp");
const { tryLock, unlock } = require("./file-lock");
const { idleMsOf } = require("./agent-idle");

// The API reads at most 40,000 characters of `/observations/infer`: the most recent ones are kept.
const MAX_SENT_CHARS = 40000;
// Events after which nothing more of the session may come: what is left goes, whatever its size.
const FINAL_EVENTS = new Set(["SessionEnd", "PreCompact"]);
// The session went quiet (agent-idle.js): sent like a final event, but more of it may come.
const IDLE_EVENT = "Idle";
// See `minChars`.
const MIN_QUIET_CHARS = 200;
// `khala-`: the weekly prune at session start removes the files a dead worker never read.
const EVENT_PREFIX = "khala-agent-capture-";
// A worker holds the session for the read and the request (8 s, or 45 s when the server looks for
// alerts too); one that died frees it later. The last capture of a session waits for a whole request.
const LOCK_STALE_MS = 90 * 1000;
const LOCK_WAIT_MS = 60 * 1000;
const LOCK_POLL_MS = 250;
const WORKER_ENV = "KHALA_AGENT_CAPTURE_WORKER";
const EVENT_FILE_ENV = "KHALA_AGENT_CAPTURE_EVENT_FILE";
// Session state kind that remembers the last part tried, so a failed part waits before a retry.
const ATTEMPT_KIND = "agent-capture-attempt";

/**
 * Is the capture on? `KHALA_AGENT_CAPTURE=0` (or `false`) on the machine turns it off.
 * @param {object} [env=process.env]
 * @returns {boolean}
 */
function isEnabled(env = process.env) {
    const value = String(env.KHALA_AGENT_CAPTURE || "").trim().toLowerCase();
    return value !== "0" && value !== "false";
}

/**
 * True when a part tried from this same offset failed less than the interval ago and less than a
 * part's worth of text came since: Stop does not resend it every turn (same rule as capture-parts.js).
 */
function backingOff(event, { offset, newChars, now, settings, deps }) {
    if (FINAL_EVENTS.has(event.hook_event_name) || event.hook_event_name === IDLE_EVENT) return false;
    const attempt = sessionSeen.loadCounts(event.session_id, ATTEMPT_KIND, deps.seenOpts || {}).last;
    if (!attempt || attempt.offset !== offset || !Number.isFinite(attempt.at)) return false;
    return now - attempt.at < settings.intervalMs && newChars < (Number(attempt.chars) || 0) + settings.chars;
}

/** The complete lines of a read: a last line still being written waits for the next capture. */
function completeLines(text, size) {
    const end = text.lastIndexOf("\n") + 1;
    return { text: text.slice(0, end), size: size - Buffer.byteLength(text.slice(end)) };
}

/**
 * The least conversation worth sending. Under a host that opens the agent once per message, the quiet
 * conversation is the whole of it: a few short messages count.
 */
function minChars(event, env) {
    return event.hook_event_name === IDLE_EVENT && idleMsOf(env) ? MIN_QUIET_CHARS : MIN_PART_CHARS;
}

/**
 * Is a capture due for this event, given the conversation text that came since the last one?
 * @param {object} event - the normalized event (agent-io.js)
 * @param {number} newChars - characters of conversation text since the last capture
 * @param {{ env?: object, deps?: object, now?: number }} [opts]
 * @returns {boolean}
 */
function isDue(event, newChars, { env = process.env, deps = {}, now = Date.now() } = {}) {
    if (FINAL_EVENTS.has(event.hook_event_name) || event.hook_event_name === IDLE_EVENT) return newChars >= minChars(event, env);
    const last = distilledAt(event.session_id, deps);
    const sinceMs = last === undefined ? 0 : now - last;
    return dueReason({ newChars, sinceMs, settings: settingsOf(env) }) !== null;
}

/** Waits for the session's lock, up to LOCK_WAIT_MS. `null` when another worker kept it. */
async function lockSession(sessionId, deps) {
    const dir = deps.tmpDir || ensurePrivateTmpDir();
    const lockDir = `${sessionSeen.seenPath(sessionId, "agent-capture", dir)}.lock`;
    const deadline = Date.now() + (deps.lockWaitMs === undefined ? LOCK_WAIT_MS : deps.lockWaitMs);
    for (;;) {
        if (tryLock(lockDir, LOCK_STALE_MS)) return () => unlock(lockDir);
        if (Date.now() >= deadline) return null;
        await new Promise((resolve) => setTimeout(resolve, LOCK_POLL_MS));
    }
}

/**
 * The work of one capture, under the session's lock. Never throws.
 * @returns {Promise<{ outcome: string, reason?: string, status?: number, count?: number }>}
 */
async function sendNew(event, adapter, auth, env, deps) {
    // The interval of a session never captured counts from the first time it is seen.
    if (distilledAt(event.session_id, deps) === undefined) recordDistilled(event.session_id, 0, deps);
    const offset = distilledOffset(event.session_id, deps);
    const now = (deps.now || Date.now)();
    const projectId = await capture.learnProjectId(event.cwd, env);
    const blocked = skipBlocked(event, adapter, { projectId, offset, auth }, deps);
    if (blocked) return { outcome: "skipped", reason: blocked };
    const fresh = readNew(event, adapter, offset, env, deps);
    const reason = skipReason(event, fresh, { offset, now, env, deps });
    if (reason) return { outcome: "skipped", reason };
    if (!projectId) return { outcome: "skipped", reason: "no project" };
    // Recorded before the request: a timeout that kills it still counts as an attempt.
    sessionSeen.bumpCount(event.session_id, ATTEMPT_KIND, "last", { offset, chars: fresh.conversation.length, at: now }, deps.seenOpts || {});
    let result = {};
    const post = deps.postInference || capture.postInference;
    const transcript = fresh.conversation.slice(-MAX_SENT_CHARS);
    const watch = serverWatch({ auth, projectId, sessionProjectId: capture.resolveProjectId(projectRoot(event, env), env), env, store: deps.store });
    const delivered = await post({ ...auth, projectId, transcript, sessionId: event.session_id, git: gitSignal(event.cwd, env), ...watch, onResult: (seen) => (result = seen) });
    if (delivered) advance(event, adapter, fresh.size, deps);
    return { outcome: delivered ? "accepted" : "rejected", ...result };
}

/**
 * The conversation since `offset`, in complete lines, and the byte it reaches; null at Stop when
 * too few bytes came to hold a part (a byte carries at most a character), so the file is not read.
 */
function readNew(event, adapter, offset, env, deps) {
    const newBytes = (deps.fsImpl || fs).statSync(event.transcript_path).size - offset;
    if (!FINAL_EVENTS.has(event.hook_event_name) && newBytes >= 0 && newBytes < minChars(event, env)) return null;
    const read = readTranscriptFrom(event.transcript_path, offset, deps.fsImpl ? { fsImpl: deps.fsImpl } : {});
    // After SessionEnd or PreCompact no later capture may come: the last line goes as it is.
    const { text, size } = FINAL_EVENTS.has(event.hook_event_name) ? read : completeLines(read.text, read.size);
    return { conversation: adapter.transcriptText(text), size };
}

/**
 * Restricted project without access, or a name the API refused in this session? Checked before anything is turned into conversation or
 * judged due: on EVERY capture while blocked, the text written so far is skipped, so none of it
 * goes out once the access is released.
 * @returns {string} why it is blocked (the offset already moved past that text), or ""
 */
function skipBlocked(event, adapter, { projectId, offset, auth }, deps) {
    if (!projectId) return "";
    const restricted = isProjectBlocked(projectId, { ...auth, store: deps.store });
    if (!restricted && !sessionConflicts(event.session_id, auth, deps.seenOpts).has(projectId)) return "";
    advance(event, adapter, endOfCompleteLines(event, offset, deps), deps);
    return restricted ? "restricted" : "name-taken";
}

/**
 * Moves the session's offset to `bytes`. An adapter that keeps its own record of what went
 * (`recordSent`, Devin's: its copy can be pruned) records it too.
 */
function advance(event, adapter, bytes, deps) {
    recordDistilled(event.session_id, bytes, deps);
    if (typeof adapter.recordSent === "function") adapter.recordSent(event, bytes);
}

/**
 * The byte where the transcript's complete lines end (after SessionEnd or PreCompact, its end), the
 * same boundary `readNew` keeps. The text is not parsed: only the position matters.
 */
function endOfCompleteLines(event, offset, deps) {
    const read = readTranscriptFrom(event.transcript_path, offset, deps.fsImpl ? { fsImpl: deps.fsImpl } : {});
    return FINAL_EVENTS.has(event.hook_event_name) ? read.size : completeLines(read.text, read.size).size;
}

/** Why this capture is not sent now, or "" when it is. */
function skipReason(event, fresh, { offset, now, env, deps }) {
    if (!fresh || !isDue(event, fresh.conversation.length, { env, deps, now })) return "not due";
    const settings = settingsOf(env);
    return backingOff(event, { offset, newChars: fresh.conversation.length, now, settings, deps }) ? "backing off" : "";
}

/** The audit step: `idle` for a capture agent-idle.js started, none otherwise. */
function stepOf(event) {
    return event && event.hook_event_name === IDLE_EVENT ? "idle" : undefined;
}

/** Does the event point at a transcript this adapter can read, or can the adapter make one (`syncTranscript`)? */
function hasTranscript(event, adapter) {
    const source = event && (event.transcript_path || typeof adapter.syncTranscript === "function");
    return Boolean(event && event.session_id && source && typeof adapter.transcriptText === "function");
}

/**
 * The event with its transcript: an agent that keeps its conversation in a store of its own (Devin)
 * brings its local copy up to date first, under the session's lock; the copy is then read like any
 * transcript. `{ reason }` when the adapter could not.
 */
function synced(event, adapter, env, deps) {
    return typeof adapter.syncTranscript === "function" ? adapter.syncTranscript(event, env, deps) : { event };
}

/**
 * Captures what is new in the agent's transcript, when it is due.
 * @param {object} event - the normalized event: `session_id`, `transcript_path`, `cwd`, `hook_event_name`
 * @param {import("./agent-io").AgentAdapter} adapter - must have `transcriptText`; with
 *   `syncTranscript`, the event needs no `transcript_path`: the adapter makes one
 * @param {object} [env=process.env]
 * @param {{ postInference?: Function, tmpDir?: string, seenOpts?: object, now?: Function, lockWaitMs?: number, audit?: Function, onOutcome?: Function }} [deps]
 * @returns {Promise<boolean>} true only when the server accepted a part
 */
async function run(event, adapter, env = process.env, deps = {}) {
    const record = deps.audit || ((entry) => audit.record(entry, env));
    // `onOutcome`: agent-idle.js tries again a capture that was refused.
    const trail = (entry) => {
        if (deps.onOutcome) deps.onOutcome(entry);
        record(entry);
    };
    const base = { hook: "agent-capture", step: stepOf(event), agent: adapter.name, session: event && event.session_id };
    const skip = (reason) => {
        trail({ ...base, outcome: "skipped", reason });
        return false;
    };
    const auth = capture.resolveAuth(env);
    const missing = !isEnabled(env) ? "off" : !auth ? "no credential" : !hasTranscript(event, adapter) ? "no transcript" : "";
    if (missing) return skip(missing);
    const release = await lockSession(event.session_id, deps);
    if (!release) return skip("busy");
    try {
        const ready = synced(event, adapter, env, deps);
        if (ready.reason) return skip(ready.reason);
        const how = await sendNew(ready.event, adapter, auth, env, deps);
        trail({ ...base, ...how });
        return how.outcome === "accepted";
    } catch (error) {
        trail({ ...base, outcome: "failed", reason: audit.errorLabel(error) });
        return false;
    } finally {
        release();
    }
}

/**
 * The hook side: hands the event to a detached worker and returns at once.
 * @param {object} event - the normalized event
 * @param {string} agent - the `--agent` value, passed on to the worker
 * @param {{ tmpDir?: string, spawn?: Function, writeFile?: Function, script?: string, hook?: string }} [deps] -
 *   `hook`: the agent-hook.js hook the worker runs (`capture` by default, `usage` for agent-usage.js)
 * @returns {string|null} the event file handed over, or null when nothing was dispatched
 */
function dispatch(event, agent, deps = {}) {
    try {
        const dir = deps.tmpDir || ensurePrivateTmpDir();
        const file = path.join(dir, `${EVENT_PREFIX}${process.pid}-${Date.now()}.json`);
        (deps.writeFile || ((p, text) => fs.writeFileSync(p, text, { mode: 0o600 })))(file, JSON.stringify(event));
        const script = deps.script || path.join(__dirname, "agent-hook.js");
        const child = (deps.spawn || spawn)(process.execPath, [script, deps.hook || "capture", "--agent", agent], {
            detached: true,
            stdio: "ignore",
            env: { ...process.env, [WORKER_ENV]: "1", [EVENT_FILE_ENV]: file },
        });
        if (child && typeof child.unref === "function") child.unref();
        return file;
    } catch {
        return null;
    }
}

/**
 * The worker side: reads the event file the hook wrote (and deletes it). Only a file directly in
 * the private scratch directory, with this prefix, is ever read.
 * @param {string} file
 * @param {{ tmpDir?: string }} [deps]
 * @returns {object|null}
 */
function readEventFile(file, deps = {}) {
    if (typeof file !== "string" || !file) return null;
    const resolved = path.resolve(file);
    const inside = path.dirname(resolved) === path.resolve(deps.tmpDir || privateTmpDir());
    if (!inside || !path.basename(resolved).startsWith(EVENT_PREFIX)) return null;
    try {
        return JSON.parse(fs.readFileSync(resolved, "utf8"));
    } catch {
        return null;
    } finally {
        fs.rmSync(resolved, { force: true });
    }
}

module.exports = { run, dispatch, readEventFile, isDue, isEnabled, MAX_SENT_CHARS, WORKER_ENV, EVENT_FILE_ENV, EVENT_PREFIX };
