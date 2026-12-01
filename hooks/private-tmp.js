"use strict";

/**
 * A per-user scratch directory for hook state: `~/.khala/tmp` (next to the machine credentials),
 * created 0700. The system tmp directory is shared by every user on the machine and its file names
 * are predictable, so another user could read what a session saw or plant a file the hook would
 * trust. Files here are short-lived; `pruneOld` removes the ones older than a week.
 *
 * When that directory cannot be written (credentials mounted read-only, for example), the hooks
 * fall back to `<system tmp>/khala-<uid>`, which is accepted only as a real directory owned by
 * this user and closed to everyone else.
 *
 * Native modules only (hooks/ has no node_modules).
 */

const fs = require("fs");
const os = require("os");
const path = require("path");
const { credentialsPathFor } = require("./machine-credentials");

const DIR_MODE = 0o700;
const WEEK_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * Where the scratch directory lives for this environment (no side effects).
 * @param {object} [env=process.env]
 * @returns {string}
 */
function privateTmpDir(env = process.env) {
    const primary = primaryDir(env);
    return writable(primary) ? primary : fallbackDir(env);
}

/** `tmp` next to the machine credentials. */
function primaryDir(env) {
    return path.join(path.dirname(credentialsPathFor(env)), "tmp");
}

/** `<system tmp>/khala-<uid>`: per user, never shared. `TMPDIR` is read from `env` like the rest. */
function fallbackDir(env) {
    const owner = typeof process.getuid === "function" ? process.getuid() : os.userInfo().username;
    return path.join((env && env.TMPDIR) || os.tmpdir(), `khala-${owner}`);
}

/** True when `dir` exists as a writable directory, or its nearest existing parent is writable. */
function writable(dir) {
    let probe = dir;
    for (;;) {
        try {
            fs.accessSync(probe, fs.constants.W_OK);
            return probe === dir ? fs.statSync(dir).isDirectory() : true;
        } catch (error) {
            if (!error || error.code !== "ENOENT") return false;
        }
        const parent = path.dirname(probe);
        if (parent === probe) return false;
        probe = parent;
    }
}

/**
 * Refuses a fallback directory someone else could have planted in the shared tmp: it must be a
 * real directory (not a symlink) owned by this user.
 */
function assertOwnDirectory(dir, fsImpl) {
    const stat = fsImpl.lstatSync(dir);
    const ownUid = typeof process.getuid === "function" ? process.getuid() : null;
    if (!stat.isDirectory() || stat.isSymbolicLink() || (ownUid !== null && stat.uid !== ownUid)) {
        throw new Error(`refusing an unsafe scratch directory: ${dir}`);
    }
}

/**
 * Creates the scratch directory when missing and tightens its mode when it is looser.
 * @param {object} [env=process.env]
 * @param {typeof fs} [fsImpl=fs]
 * @returns {string} the directory
 * @throws when the fallback directory exists but is not this user's own directory
 */
function ensurePrivateTmpDir(env = process.env, fsImpl = fs) {
    const dir = privateTmpDir(env);
    const isFallback = dir !== primaryDir(env);
    try {
        // The fallback sits in the shared tmp: created alone, never through a planted parent.
        fsImpl.mkdirSync(dir, { recursive: !isFallback, mode: DIR_MODE });
    } catch (error) {
        if (!isFallback || !error || error.code !== "EEXIST") throw error;
    }
    if (isFallback) assertOwnDirectory(dir, fsImpl);
    // `mode` only applies on creation: an older, looser directory is closed here.
    fsImpl.chmodSync(dir, DIR_MODE);
    return dir;
}

/**
 * Removes files whose name starts with `prefix` and that were last changed more than `maxAgeMs`
 * ago. Never throws: a missing directory or a file that vanishes midway is not an error.
 * @param {string} prefix
 * @param {{ env?: object, now?: Function, maxAgeMs?: number, fsImpl?: typeof fs }} [opts]
 * @returns {number} how many files were removed
 */
function pruneOld(prefix, opts = {}) {
    const fsImpl = opts.fsImpl || fs;
    const dir = privateTmpDir(opts.env || process.env);
    const now = (opts.now || Date.now)();
    const maxAgeMs = opts.maxAgeMs || WEEK_MS;
    let removed = 0;
    let names;
    try {
        names = fsImpl.readdirSync(dir);
    } catch {
        return 0;
    }
    for (const name of names) {
        if (!name.startsWith(prefix)) continue;
        const file = path.join(dir, name);
        try {
            if (now - fsImpl.statSync(file).mtimeMs > maxAgeMs) {
                fsImpl.rmSync(file, { force: true, recursive: true });
                removed += 1;
            }
        } catch {
            // a file that vanishes midway does not stop the sweep
        }
    }
    return removed;
}

module.exports = { privateTmpDir, ensurePrivateTmpDir, pruneOld, DIR_MODE, WEEK_MS };
