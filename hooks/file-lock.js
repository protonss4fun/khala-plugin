"use strict";

/**
 * A cross-process lock built on `mkdir`, which is atomic on every local file system: the process
 * that creates the lock directory holds the lock. Hooks run as separate processes and often at the
 * same time, so every read-modify-write of a shared state file goes through `withLock`.
 *
 * A lock older than its stale age was left behind by a dead process and is taken over.
 *
 * Native modules only (hooks/ has no node_modules).
 */

const crypto = require("crypto");
const fs = require("fs");
const path = require("path");

const LOCK_MODE = 0o700;
// A write lock guards a few milliseconds of work: wait up to WAIT_MS for it, and treat one older
// than STALE_MS as abandoned.
const WAIT_MS = 2000;
const STALE_MS = 10 * 1000;
const RETRY_MS = 25;

const sleepBuffer = new Int32Array(new SharedArrayBuffer(4));

/** Blocks the (single-threaded) hook for `ms` without burning CPU. */
function sleepSync(ms) {
    Atomics.wait(sleepBuffer, 0, 0, ms);
}

/** True when `lockDir` exists and was last changed more than `staleMs` ago. */
function isStale(lockDir, staleMs) {
    try {
        return Date.now() - fs.statSync(lockDir).mtimeMs > staleMs;
    } catch {
        return false;
    }
}

// The token each lock directory holds while this process owns it. `unlock` only removes a lock
// whose token is still ours: a lock taken over by another process after it went stale stays.
const OWNER_FILE = "owner";
const ownTokens = new Map();

/** Creates the lock directory and writes this process's token into it. */
function create(lockDir) {
    fs.mkdirSync(lockDir, { mode: LOCK_MODE });
    const token = `${process.pid}-${crypto.randomBytes(8).toString("hex")}`;
    try {
        fs.writeFileSync(path.join(lockDir, OWNER_FILE), token, { mode: 0o600 });
    } catch {
        // without the token the lock still excludes others; only the ownership check is lost
    }
    ownTokens.set(lockDir, token);
    return true;
}

/**
 * Takes over a stale lock. The stale directory is first renamed to a name only this process
 * knows (rename is atomic: of two processes racing, one gets ENOENT). If what was moved turns
 * out to be fresh — another process took it over between our check and our rename — it is put
 * back and this process gives up.
 */
function takeOver(lockDir, staleMs) {
    const moved = `${lockDir}.stale-${process.pid}-${crypto.randomBytes(4).toString("hex")}`;
    try {
        fs.renameSync(lockDir, moved);
    } catch {
        return false;
    }
    if (!isStale(moved, staleMs)) {
        try {
            fs.renameSync(moved, lockDir);
        } catch {
            fs.rmSync(moved, { recursive: true, force: true });
        }
        return false;
    }
    fs.rmSync(moved, { recursive: true, force: true });
    try {
        return create(lockDir);
    } catch {
        return false;
    }
}

/**
 * Tries to take the lock once. A stale lock is taken over.
 * @param {string} lockDir
 * @param {number} [staleMs=STALE_MS]
 * @returns {boolean} true when this process now holds the lock
 */
function tryLock(lockDir, staleMs = STALE_MS) {
    try {
        return create(lockDir);
    } catch (error) {
        if (!error || error.code !== "EEXIST") throw error;
    }
    return isStale(lockDir, staleMs) ? takeOver(lockDir, staleMs) : false;
}

/**
 * Releases the lock if this process still owns it; never throws (a lock that cannot be removed
 * turns stale and is taken over later).
 */
function unlock(lockDir) {
    const token = ownTokens.get(lockDir);
    ownTokens.delete(lockDir);
    try {
        const current = fs.readFileSync(path.join(lockDir, OWNER_FILE), "utf8");
        if (token && current !== token) return;
    } catch {
        // no token file: an older lock or a failed token write — remove it as before
    }
    try {
        fs.rmSync(lockDir, { recursive: true, force: true });
    } catch {
        // taken over once it is stale
    }
}

/** Marks a long-held lock as alive, so no one takes it over while the work goes on. */
function touch(lockDir) {
    try {
        const now = new Date();
        fs.utimesSync(lockDir, now, now);
    } catch {
        // the lock may be gone; the caller finds out on release
    }
}

/**
 * Runs `fn` while holding the lock, waiting for it up to `waitMs`.
 * @template T
 * @param {string} lockDir
 * @param {() => T} fn
 * @param {{ waitMs?: number, staleMs?: number }} [opts]
 * @returns {T}
 * @throws when the lock cannot be taken in time
 */
function withLock(lockDir, fn, opts = {}) {
    const deadline = Date.now() + (opts.waitMs === undefined ? WAIT_MS : opts.waitMs);
    while (!tryLock(lockDir, opts.staleMs || STALE_MS)) {
        if (Date.now() > deadline) throw new Error(`lock timeout: ${lockDir}`);
        sleepSync(RETRY_MS);
    }
    try {
        return fn();
    } finally {
        unlock(lockDir);
    }
}

module.exports = { tryLock, unlock, touch, withLock, WAIT_MS, STALE_MS };
