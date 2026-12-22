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
// SessionEnd removes the stamp, and a watcher that finds it gone ends without sending.
//
// The watcher holds no lock while it waits: the capture takes the session's own lock as any other.
// Its pid file says it is alive; one left by a dead process is taken over.
//
// Native modules only (hooks/ has no node_modules).

const fs = require("fs");
const path = require("path");

const { ensurePrivateTmpDir } = require("./private-tmp");

// `khala-`: the weekly prune at session start removes the files of sessions that never ended.
const PREFIX = "khala-agent-idle-";
const IDLE_EVENT = "Idle";

function safeId(sessionId) {
    return String(sessionId).replace(/[^A-Za-z0-9_-]/g, "_");
}

function turnFile(sessionId, dir) {
    return path.join(dir, `${PREFIX}${safeId(sessionId)}.json`);
}

function watcherFile(sessionId, dir) {
    return path.join(dir, `${PREFIX}${safeId(sessionId)}.pid`);
}

/** Records when the session's last turn ended (tmp file + rename: a reader never sees half of it). */
function markTurn(sessionId, at, dir) {
    const file = turnFile(sessionId, dir);
    const tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify({ at }), { mode: 0o600 });
    fs.renameSync(tmp, file);
}

/** When the session's last turn ended, or undefined when the session ended (or never had one). */
function lastTurn(sessionId, dir) {
    try {
        const at = JSON.parse(fs.readFileSync(turnFile(sessionId, dir), "utf8")).at;
        return Number.isFinite(at) ? at : undefined;
    } catch {
        return undefined;
    }
}

function defaultIsAlive(pid) {
    try {
        process.kill(pid, 0);
        return true;
    } catch (error) {
        return error.code === "EPERM";
    }
}

/** Becomes the session's watcher; false when a live one already is. */
function claimWatcher(sessionId, dir, isAlive) {
    const file = watcherFile(sessionId, dir);
    for (let attempt = 0; attempt < 2; attempt++) {
        try {
            fs.writeFileSync(file, String(process.pid), { mode: 0o600, flag: "wx" });
            return true;
        } catch (error) {
            if (error.code !== "EEXIST") return false;
        }
        const pid = Number(fs.readFileSync(file, "utf8"));
        if (Number.isInteger(pid) && pid > 0 && isAlive(pid)) return false;
        fs.rmSync(file, { force: true });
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

/**
 * As the session's watcher, waits until `idleMs` passed since its last turn. Returns the turn it
 * waited on, or undefined when it is not the watcher or the session ended meanwhile.
 */
async function waitIdle(sessionId, idleMs, { dir, now, sleep, isAlive }) {
    if (!claimWatcher(sessionId, dir, isAlive)) return undefined;
    try {
        for (;;) {
            const last = lastTurn(sessionId, dir);
            if (last === undefined) return undefined;
            const wait = last + idleMs - now();
            if (wait <= 0) return last;
            await sleep(wait);
        }
    } finally {
        releaseWatcher(sessionId, dir);
    }
}

/**
 * Called by the capture worker after its own capture. Stop: stamps the turn and, unless a watcher
 * is already waiting, waits for the session to go idle and captures it. SessionEnd: removes the
 * stamp. Any other event, or an adapter without `idleMs`: nothing. Never throws.
 * @param {object} event - the normalized event (agent-io.js)
 * @param {import("./agent-io").AgentAdapter} adapter
 * @param {object} [env=process.env]
 * @param {{ capture: Function, tmpDir?: string, now?: Function, sleep?: Function, isAlive?: Function }} deps -
 *   `capture(event, adapter, env)`: agent-capture.js `run`
 * @returns {Promise<boolean>} true only when an idle capture was accepted
 */
async function follow(event, adapter, env = process.env, deps) {
    try {
        const name = followed(event, adapter);
        if (!name) return false;
        const dir = deps.tmpDir || ensurePrivateTmpDir();
        if (name === "SessionEnd") {
            fs.rmSync(turnFile(event.session_id, dir), { force: true });
            return false;
        }
        const opts = { dir, now: deps.now || Date.now, sleep: deps.sleep || defaultSleep, isAlive: deps.isAlive || defaultIsAlive };
        markTurn(event.session_id, opts.now(), dir);
        if (!(await quiet(event.session_id, adapter.idleMs, opts))) return false;
        return await deps.capture({ ...event, hook_event_name: IDLE_EVENT }, adapter, env);
    } catch {
        return false;
    }
}

/** The event's name when this module acts on it (Stop or SessionEnd of an adapter with `idleMs`), else "". */
function followed(event, adapter) {
    if (!adapter.idleMs || !event || !event.session_id) return "";
    return ["Stop", "SessionEnd"].includes(event.hook_event_name) ? event.hook_event_name : "";
}

/** True once the session stayed quiet for `idleMs` under this watcher; false when it is not the watcher or the session ended. */
async function quiet(sessionId, idleMs, opts) {
    for (;;) {
        const waited = await waitIdle(sessionId, idleMs, opts);
        if (waited === undefined) return false;
        // A turn that came between the last look and the release found the watcher still there.
        if (lastTurn(sessionId, opts.dir) === waited) return true;
    }
}

function defaultSleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

module.exports = { follow, IDLE_EVENT, PREFIX };
