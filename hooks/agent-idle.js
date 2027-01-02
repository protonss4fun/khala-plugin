"use strict";

// SEND ON IDLE: the end of a conversation that never gets a SessionEnd.
//
// In Devin Desktop closing a session's tab fires no SessionEnd; only quitting the app does. A
// person who leaves the app open would keep the last turns of each conversation on the machine
// until the next prompt (Stop sends a part only after 15 minutes or a part's worth of text).
//
// So, for an agent whose adapter sets `idleMs`, the capture worker of each Stop stamps the time of
// the turn and one watcher per session waits: when `idleMs` passes with no newer turn, it runs the
// capture with the event `Idle`, which sends whatever is pending from MIN_PART_CHARS on, like
// SessionEnd. A newer Stop only moves the stamp: the watcher already running waits longer.
// UserPromptSubmit stamps a turn in progress: the watcher waits for its Stop (up to BUSY_MAX_MS), so
// a long turn is not sent half done. SessionEnd removes the stamp, and a watcher that finds it gone
// ends without sending. An Idle capture the server or the lock refused is tried again, up to
// IDLE_RETRIES times, after another `idleMs`.
//
// The watcher holds no lock while it waits: the capture takes the session's own lock as any other.
// Its pid file, touched at least every `idleMs`, says it is alive; one whose process is gone, or
// that was not touched in twice that time (a pid reused after a crash), is taken over.
//
// The same wait serves a HOST that opens the agent once per message (Khala Smart Agents): there every
// answer ends with a SessionEnd, and the conversation goes on in the next process. Such a host sets
// KHALA_IDLE_MINUTES; each SessionEnd then counts as the end of a turn (`turnEnd`), and the session
// ends, for the capture, when it stays quiet that long. The watcher dies with the machine: there the
// stamp also says where the conversation is, and the next answer of the same agent, account
// and project takes over the ones left without a watcher (`adoptOrphans`).
//
// Native modules only (hooks/ has no node_modules).

const fs = require("fs");
const path = require("path");

const { ensurePrivateTmpDir } = require("./private-tmp");
const { positiveIntEnv } = require("./env-int");
const localStore = require("./local-store");
const { projectRoot } = require("./session-files");

// `khala-`: the weekly prune at session start removes the files of sessions that never ended.
const PREFIX = "khala-agent-idle-";
const IDLE_EVENT = "Idle";
// A turn that never reaches its Stop (the agent crashed) stops holding the watcher after this.
const BUSY_MAX_MS = 60 * 60 * 1000;
const IDLE_RETRIES = 3;
const MAX_ADOPTIONS = 3;
const IDLE_ENV = "KHALA_IDLE_MINUTES";
const MAX_IDLE_MINUTES = 120;
const MINUTE_MS = 60 * 1000;

/** How long the host lets a conversation stay quiet before it counts as ended; 0 when it set nothing. */
function idleMsOf(env = process.env) {
    return Math.min(MAX_IDLE_MINUTES, positiveIntEnv(IDLE_ENV, 0, env)) * MINUTE_MS;
}

/** The adapter, waiting as long as the host asked. Without the variable, the adapter as it came. */
function withHostIdle(adapter, env = process.env) {
    const idleMs = idleMsOf(env);
    return adapter && idleMs ? { ...adapter, idleMs } : adapter;
}

/** Under a host that opens the agent once per message, SessionEnd only ends a turn: the event as a Stop. */
function turnEnd(event, env = process.env) {
    return event && event.hook_event_name === "SessionEnd" && idleMsOf(env) ? { ...event, hook_event_name: "Stop" } : event;
}

function safeId(sessionId) {
    return String(sessionId).replace(/[^A-Za-z0-9_-]/g, "_");
}

function turnFile(sessionId, dir) {
    return path.join(dir, `${PREFIX}${safeId(sessionId)}.json`);
}

function watcherFile(sessionId, dir) {
    return path.join(dir, `${PREFIX}${safeId(sessionId)}.pid`);
}

/** The session's last turn, `{ at, busy, source }`, or undefined when the session ended (or never had one). */
function readTurn(sessionId, dir) {
    try {
        const turn = JSON.parse(fs.readFileSync(turnFile(sessionId, dir), "utf8"));
        return Number.isFinite(turn.at) ? { at: turn.at, busy: turn.busy === true, ...(turn.source ? { source: turn.source } : {}) } : undefined;
    } catch {
        return undefined;
    }
}

/**
 * Records a turn: ended (Stop) or in progress (`busy`, UserPromptSubmit). An older stamp never
 * replaces a newer one: a Stop worker that stamps late does not undo the next prompt. Tmp file +
 * rename: a reader never sees half of it. `source`: see `sourceOf`.
 */
function markTurn(sessionId, at, dir, { busy = false, idleMs = 0, source } = {}) {
    const current = readTurn(sessionId, dir);
    // A stamp further ahead than one idle period came from a clock that went back: it gives way.
    if (current && current.at > at && current.at <= at + idleMs) return;
    const file = turnFile(sessionId, dir);
    const tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify({ at, ...(busy ? { busy } : {}), ...(source ? { source } : {}) }), { mode: 0o600 });
    fs.renameSync(tmp, file);
}

/**
 * Where the conversation is, for whoever takes it over; undefined without the host's variable.
 */
function sourceOf(event, adapter, env) {
    if (!idleMsOf(env) || !event.transcript_path) return undefined;
    return { sessionId: event.session_id, transcript: event.transcript_path, cwd: event.cwd, owner: ownerOf(event, adapter, env) };
}

/**
 * Who may read a conversation left behind: the same agent, with the same login of the AI, the same
 * Khala credential and the same project. The reader works with its own environment, so any
 * difference here would store the conversation in the wrong project or organization.
 */
function ownerOf(event, adapter, env) {
    const khala = localStore.ownerOf({ url: env.KHALA_URL, apiKey: env.KHALA_API_KEY });
    const parts = [adapter.name, env.CLAUDE_CONFIG_DIR, env.CODEX_HOME, khala, env.KHALA_PROJECT, projectRoot(event, env), event.cwd];
    return JSON.stringify(parts.map((part) => part || ""));
}

/** The turns of other conversations of the same owner whose wait is over: a live one is left to its own worker. */
function orphansOf(event, adapter, env, opts) {
    const owner = ownerOf(event, adapter, env);
    const isLeft = ({ at, busy, source }) =>
        source && source.owner === owner && source.sessionId !== event.session_id && at + (busy ? BUSY_MAX_MS : adapter.idleMs) <= opts.now();
    return fs
        .readdirSync(opts.dir)
        .filter((name) => name.startsWith(PREFIX) && name.endsWith(".json"))
        .map((name) => readTurn(name.slice(PREFIX.length, -".json".length), opts.dir))
        .filter((turn) => turn && isLeft(turn) && (turn.source.adopted || 0) < MAX_ADOPTIONS && fs.existsSync(turn.source.transcript));
}

/** One at a time: each may cost a distillation. One that keeps failing is given up after MAX_ADOPTIONS. */
async function adoptOrphans(event, adapter, env, capture, opts) {
    if (!idleMsOf(env)) return;
    for (const { at, busy, source } of orphansOf(event, adapter, env, opts)) {
        const now = readTurn(source.sessionId, opts.dir);
        // Resumed, or read by another worker, while the ones before it were read.
        if (!now || now.at !== at) continue;
        markTurn(source.sessionId, at, opts.dir, { busy, source: { ...source, adopted: (source.adopted || 0) + 1 } });
        await captureWhenIdle({ ...event, session_id: source.sessionId, transcript_path: source.transcript }, adapter, env, capture, opts);
    }
}

/** The pid file's owner is alive only when its process runs as this user (EPERM: someone else's). */
function defaultIsAlive(pid) {
    try {
        process.kill(pid, 0);
        return true;
    } catch {
        return false;
    }
}

/** A live watcher: its process runs and it touched the file within twice `idleMs`. */
function watcherAlive(file, idleMs, { now, isAlive }) {
    try {
        const pid = Number(fs.readFileSync(file, "utf8"));
        const fresh = now() - fs.statSync(file).mtimeMs <= 2 * idleMs;
        return Number.isInteger(pid) && pid > 0 && fresh && isAlive(pid);
    } catch {
        return false;
    }
}

/** Creates the pid file whole or not at all (a link fails when it exists): never read empty. */
function createPidFile(file) {
    const tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, String(process.pid), { mode: 0o600 });
    try {
        fs.linkSync(tmp, file);
    } finally {
        fs.rmSync(tmp, { force: true });
    }
}

/**
 * Becomes the session's watcher; false when a live one already is. A dead one's file is first
 * renamed aside; should two takers move one after the other, the loser of the next link finds the
 * winner, and a watcher that lost its file ends at its next look (`stillWatcher`).
 */
function claimWatcher(sessionId, idleMs, opts) {
    const file = watcherFile(sessionId, opts.dir);
    for (let attempt = 0; attempt < 2; attempt++) {
        try {
            createPidFile(file);
            return true;
        } catch (error) {
            if (error.code !== "EEXIST" || watcherAlive(file, idleMs, opts)) return false;
        }
        const aside = `${file}.${process.pid}.stale`;
        try {
            fs.renameSync(file, aside);
            fs.rmSync(aside, { force: true });
        } catch {
            // another process took it over first: the next attempt finds its file
        }
    }
    return false;
}

function releaseWatcher(sessionId, dir) {
    const file = watcherFile(sessionId, dir);
    try {
        if (fs.readFileSync(file, "utf8") === String(process.pid)) fs.rmSync(file, { force: true });
    } catch {
        // already gone
    }
}

/** Touches the pid file while this process still owns it; false once another watcher took it over. */
function stillWatcher(sessionId, opts) {
    const file = watcherFile(sessionId, opts.dir);
    try {
        if (fs.readFileSync(file, "utf8") !== String(process.pid)) return false;
        const at = new Date(opts.now());
        fs.utimesSync(file, at, at);
        return true;
    } catch {
        return false;
    }
}

/**
 * As the session's watcher, waits until its last turn ended `idleMs` ago (a turn in progress: until
 * BUSY_MAX_MS after it began). Returns the stamp it waited on, or undefined when it is not the
 * watcher or the session ended meanwhile.
 */
async function waitIdle(sessionId, idleMs, opts) {
    if (!claimWatcher(sessionId, idleMs, opts)) return undefined;
    try {
        for (;;) {
            // Taken over (this process slept past twice idleMs, the machine with it): the new owner watches.
            if (!stillWatcher(sessionId, opts)) return undefined;
            const turn = readTurn(sessionId, opts.dir);
            if (!turn) return undefined;
            const wait = turn.at + (turn.busy ? BUSY_MAX_MS : idleMs) - opts.now();
            if (wait <= 0) return turn.at;
            await opts.sleep(Math.min(wait, idleMs));
        }
    } finally {
        releaseWatcher(sessionId, opts.dir);
    }
}

/**
 * Called by the capture worker after its own capture. Stop: stamps the turn and, unless a watcher
 * is already waiting, waits for the session to go idle and captures it. SessionEnd: removes the
 * stamp. Any other event, or an adapter without `idleMs`: nothing. Never throws.
 * @param {object} event - the normalized event (agent-io.js)
 * @param {import("./agent-io").AgentAdapter} adapter
 * @param {object} [env=process.env]
 * @param {{ capture: Function, at?: number, tmpDir?: string, now?: Function, sleep?: Function, isAlive?: Function }} deps -
 *   `capture(event, adapter, env, deps)`: agent-capture.js `run`; `at`: when the turn's Stop came
 * @returns {Promise<boolean>} true only when an idle capture was accepted
 */
async function follow(event, adapter, env = process.env, deps) {
    try {
        const name = followed(event, adapter, ["Stop", "SessionEnd"]);
        if (!name) return false;
        const dir = deps.tmpDir || ensurePrivateTmpDir();
        if (name === "SessionEnd") {
            fs.rmSync(turnFile(event.session_id, dir), { force: true });
            return false;
        }
        const opts = { dir, now: deps.now || Date.now, sleep: deps.sleep || defaultSleep, isAlive: deps.isAlive || defaultIsAlive };
        markTurn(event.session_id, Number.isFinite(deps.at) ? deps.at : opts.now(), dir, { idleMs: adapter.idleMs, source: sourceOf(event, adapter, env) });
        const orphans = adoptOrphans(event, adapter, env, deps.capture, opts).catch(() => undefined);
        const sent = await captureWhenIdle(event, adapter, env, deps.capture, opts);
        await orphans;
        return sent;
    } catch {
        return false;
    }
}

/**
 * UserPromptSubmit (in the hook itself, not a worker): stamps a turn in progress, so the watcher
 * waits for its Stop. Cheap and silent; never throws.
 * @param {object} event - the normalized event
 * @param {import("./agent-io").AgentAdapter} adapter
 * @param {{ tmpDir?: string, now?: Function, env?: object }} [deps]
 */
function startTurn(event, adapter, deps = {}) {
    try {
        if (!followed(event, adapter, ["UserPromptSubmit"])) return;
        markTurn(event.session_id, (deps.now || Date.now)(), deps.tmpDir || ensurePrivateTmpDir(), { busy: true, source: sourceOf(event, adapter, deps.env || process.env) });
    } catch {
        // without the stamp the watcher only measures from the last Stop
    }
}

/** The event's name when it is one of `names` for an adapter with `idleMs`, else "". */
function followed(event, adapter, names) {
    if (!adapter.idleMs || !event || !event.session_id) return "";
    return names.includes(event.hook_event_name) ? event.hook_event_name : "";
}

/** Waits for the session to go quiet and captures it; tries again a capture that was refused. */
async function captureWhenIdle(event, adapter, env, capture, opts) {
    for (let attempt = 0; ; attempt++) {
        const waited = await quiet(event.session_id, adapter.idleMs, opts);
        if (waited === undefined) return false;
        let seen = {};
        const sent = await capture({ ...event, hook_event_name: IDLE_EVENT }, adapter, env, { onOutcome: (entry) => (seen = entry) });
        if (sent || !refused(seen)) {
            forget(event.session_id, waited, env, opts.dir);
            return sent;
        }
        if (attempt >= IDLE_RETRIES) return sent;
        // As if a turn ended now, unless a real one came during the capture (its stamp, busy or not, stays):
        // the next try comes after another quiet `idleMs`.
        const turn = readTurn(event.session_id, opts.dir);
        if (turn && turn.at === waited) markTurn(event.session_id, opts.now(), opts.dir, { source: turn.source });
    }
}

/** A conversation already read leaves no stamp, or every later answer would take it over again. */
function forget(sessionId, waited, env, dir) {
    const turn = idleMsOf(env) ? readTurn(sessionId, dir) : undefined;
    if (turn && turn.at === waited) fs.rmSync(turnFile(sessionId, dir), { force: true });
}

/** Was the capture refused by the server, by an error or by the session's lock (worth a retry)? */
function refused(entry) {
    return entry.outcome === "rejected" || entry.outcome === "failed" || entry.reason === "busy";
}

/**
 * The stamp the session stayed quiet after, under this watcher; undefined when it is not the
 * watcher or the session ended.
 */
async function quiet(sessionId, idleMs, opts) {
    for (;;) {
        const waited = await waitIdle(sessionId, idleMs, opts);
        if (waited === undefined) return undefined;
        // A turn that came between the last look and the release found the watcher still there.
        const turn = readTurn(sessionId, opts.dir);
        if (turn && turn.at === waited) return waited;
    }
}

function defaultSleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

module.exports = { follow, startTurn, idleMsOf, withHostIdle, turnEnd, IDLE_ENV, IDLE_EVENT, PREFIX, BUSY_MAX_MS, IDLE_RETRIES };
