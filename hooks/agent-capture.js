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
const audit = require("./audit-log");
const sessionSeen = require("./session-seen");
const { distilledOffset, distilledAt, recordDistilled, readTranscriptFrom } = require("./distill-transcript");
const { settingsOf, dueReason, MIN_PART_CHARS } = require("./capture-parts");
const { privateTmpDir, ensurePrivateTmpDir } = require("./private-tmp");
const { tryLock, unlock } = require("./file-lock");

// The API reads at most 40,000 characters of `/observations/infer`: the most recent ones are kept.
const MAX_SENT_CHARS = 40000;
// Events after which nothing more of the session may come: what is left goes, whatever its size.
const FINAL_EVENTS = new Set(["SessionEnd", "PreCompact"]);
const EVENT_PREFIX = "agent-capture-";
// A worker holds the session for the read and the request (8 s); one that died frees it later.
const LOCK_STALE_MS = 60 * 1000;
const LOCK_WAIT_MS = 30 * 1000;
const LOCK_POLL_MS = 250;
const WORKER_ENV = "KHALA_AGENT_CAPTURE_WORKER";
const EVENT_FILE_ENV = "KHALA_AGENT_CAPTURE_EVENT_FILE";

/**
 * Is a capture due for this event? Cheap first: the byte count alone rules out most turns.
 * @param {object} event - the normalized event (agent-io.js)
 * @param {number} newChars - characters of conversation text since the last capture
 * @param {{ env?: object, deps?: object, now?: number }} [opts]
 * @returns {boolean}
 */
function isDue(event, newChars, { env = process.env, deps = {}, now = Date.now() } = {}) {
    if (FINAL_EVENTS.has(event.hook_event_name)) return newChars >= MIN_PART_CHARS;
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
    const { text: raw, size } = readTranscriptFrom(event.transcript_path, offset, deps.fsImpl ? { fsImpl: deps.fsImpl } : {});
    const conversation = adapter.transcriptText(raw);
    if (!isDue(event, conversation.length, { env, deps, now: (deps.now || Date.now)() })) return { outcome: "skipped", reason: "not due" };
    const projectId = capture.resolveProjectId(event.cwd, env);
    if (!projectId) return { outcome: "skipped", reason: "no project" };
    let result = {};
    const post = deps.postInference || capture.postInference;
    const transcript = conversation.slice(-MAX_SENT_CHARS);
    const delivered = await post({ ...auth, projectId, transcript, sessionId: event.session_id, onResult: (seen) => (result = seen) });
    if (delivered) recordDistilled(event.session_id, size, deps);
    return { outcome: delivered ? "accepted" : "rejected", ...result };
}

/**
 * Captures what is new in the agent's transcript, when it is due.
 * @param {object} event - the normalized event: `session_id`, `transcript_path`, `cwd`, `hook_event_name`
 * @param {import("./agent-io").AgentAdapter} adapter - must have `transcriptText`
 * @param {object} [env=process.env]
 * @param {{ postInference?: Function, tmpDir?: string, seenOpts?: object, now?: Function, lockWaitMs?: number, audit?: Function }} [deps]
 * @returns {Promise<boolean>} true only when the server accepted a part
 */
async function run(event, adapter, env = process.env, deps = {}) {
    const trail = deps.audit || ((entry) => audit.record(entry, env));
    const base = { hook: "agent-capture", agent: adapter.name, session: event && event.session_id };
    const skip = (reason) => {
        trail({ ...base, outcome: "skipped", reason });
        return false;
    };
    const auth = capture.resolveAuth(env);
    if (!auth) return skip("no credential");
    if (!event || !event.session_id || !event.transcript_path || typeof adapter.transcriptText !== "function") return skip("no transcript");
    const release = await lockSession(event.session_id, deps);
    if (!release) return skip("busy");
    try {
        const how = await sendNew(event, adapter, auth, env, deps);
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

module.exports = { run, dispatch, readEventFile, isDue, MAX_SENT_CHARS, WORKER_ENV, EVENT_FILE_ENV, EVENT_PREFIX };
