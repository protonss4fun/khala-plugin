"use strict";

// WHAT THIS SESSION HAS ALREADY SEEN — per-session state shared by the hooks.
//
// Each hook runs in a fresh process, so "did I already show this in this session?" only has an
// answer if it is written somewhere. The read gate used to keep this on its own; the memory answer
// needed the same (not injecting the same fact twice). A single module, so the two copies do not
// diverge at the first fix.
//
// One file per (session, kind) in the user's private scratch directory (`~/.khala/tmp`, 0700 —
// see private-tmp.js): `khala-<kind>-<session>.json`, holding the keys already seen. Mode 0600 —
// the content says what the person read and asked.
//
// Tolerant: a missing, corrupt or unreadable file counts as "nothing seen"; a write failure is
// swallowed. A mistake here costs at most a repetition, and a hook can never break because of it.
//
// Native modules only (the hooks/ directory has no node_modules).

const fs = require("fs");
const path = require("path");
const { privateTmpDir, ensurePrivateTmpDir } = require("./private-tmp");
const { withLock } = require("./file-lock");

/** Only letters, digits, `_` and `-` go in the file name — the id comes from outside. */
function sanitize(value, fallback) {
    const text = String(value || "").replace(/[^A-Za-z0-9_-]/g, "_");
    return text || fallback;
}

/**
 * Path of one kind's state, in this session.
 * @param {string} sessionId
 * @param {string} kind - e.g. "read-gate", "memory-answer"
 * @param {string} [dir=privateTmpDir()]
 */
function seenPath(sessionId, kind, dir = privateTmpDir()) {
    return path.join(dir, `khala-${sanitize(kind, "seen")}-${sanitize(sessionId, "nosession")}.json`);
}

function defaultReadFile(file) {
    return fs.readFileSync(file, "utf8");
}

function defaultWriteFile(file, text) {
    // Atomic (tmp + rename): a reader that does not take the lock never sees a half-written file.
    const tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, text, { encoding: "utf8", mode: 0o600 });
    // `mode` only applies on creation: an older, more open file is closed here.
    fs.chmodSync(tmp, 0o600);
    fs.renameSync(tmp, file);
}

/**
 * The keys already seen. Any problem → empty list.
 * @param {string} sessionId
 * @param {string} kind
 * @param {{ dir?: string, readFile?: Function }} [opts]
 * @returns {string[]}
 */
function loadSeen(sessionId, kind, opts = {}) {
    try {
        const list = JSON.parse((opts.readFile || defaultReadFile)(seenPath(sessionId, kind, opts.dir)));
        return Array.isArray(list) ? list.filter((k) => typeof k === "string") : [];
    } catch {
        return [];
    }
}

/** Has the key already been seen in this session? */
function hasSeen(sessionId, kind, key, opts = {}) {
    return loadSeen(sessionId, kind, opts).includes(String(key));
}

/**
 * Records the key. Idempotent; never throws.
 * @returns {boolean} whether it wrote
 */
function markSeen(sessionId, kind, key, opts = {}) {
    return markAllSeen(sessionId, kind, [key], opts);
}

/**
 * Records several keys in one write, under one lock. Idempotent; never throws.
 * @param {string} sessionId
 * @param {string} kind
 * @param {Array<string>} keys
 * @param {{ dir?: string, readFile?: Function, writeFile?: Function }} [opts]
 * @returns {boolean} whether they are recorded
 */
function markAllSeen(sessionId, kind, keys, opts = {}) {
    const apply = () => {
        const seen = loadSeen(sessionId, kind, opts);
        const added = [...new Set(keys.map(String))].filter((key) => !seen.includes(key));
        if (added.length > 0) (opts.writeFile || defaultWriteFile)(seenPath(sessionId, kind, opts.dir), JSON.stringify([...seen, ...added]));
        return true;
    };
    try {
        return lockedWrite(seenPath(sessionId, kind, opts.dir), apply, opts);
    } catch {
        return false;
    }
}

/**
 * Runs a read-modify-write of `file` under a cross-process lock (parallel tool calls run parallel
 * hooks). An injected writer (tests) runs without it.
 */
function lockedWrite(file, apply, opts) {
    if (opts.writeFile) return apply();
    // Only the default scratch directory is created here; a missing custom directory stays an error.
    if (path.dirname(file) === privateTmpDir()) ensurePrivateTmpDir();
    return withLock(`${file}.lock`, apply);
}

/**
 * The per-key counts of this session (`{ key: { count, ...data } }`). A missing or corrupt file,
 * or one that is not an object → `{}`. Uses the same per-(session, kind) file as the seen keys,
 * under a kind of its own (e.g. "error-recall").
 * @param {string} sessionId
 * @param {string} kind
 * @param {{ dir?: string, readFile?: Function }} [opts]
 * @returns {Object<string, { count: number }>}
 */
function loadCounts(sessionId, kind, opts = {}) {
    try {
        const value = JSON.parse((opts.readFile || defaultReadFile)(seenPath(sessionId, kind, opts.dir)));
        return value && typeof value === "object" && !Array.isArray(value) ? value : {};
    } catch {
        return {};
    }
}

/**
 * Adds one occurrence of the key and stores `data` (the most recent data) with it. Never throws.
 * @param {string} sessionId
 * @param {string} kind
 * @param {string} key
 * @param {object} [data]
 * @param {{ dir?: string, readFile?: Function, writeFile?: Function }} [opts]
 * @returns {number} the new count; 0 when it could not write (the caller does not act)
 */
function bumpCount(sessionId, kind, key, data = {}, opts = {}) {
    const apply = () => {
        const counts = loadCounts(sessionId, kind, opts);
        const k = String(key);
        const previous = counts[k] && Number.isInteger(counts[k].count) ? counts[k].count : 0;
        const next = { ...counts, [k]: { ...data, count: previous + 1 } };
        (opts.writeFile || defaultWriteFile)(seenPath(sessionId, kind, opts.dir), JSON.stringify(next));
        return previous + 1;
    };
    try {
        return lockedWrite(seenPath(sessionId, kind, opts.dir), apply, opts);
    } catch {
        return 0;
    }
}

module.exports = { seenPath, loadSeen, hasSeen, markSeen, markAllSeen, loadCounts, bumpCount };
