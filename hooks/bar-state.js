"use strict";

// WHAT THE SESSION BAR SHOWS THAT ONLY THE COMMAND HOOKS KNOW.
//
// The bar (`session-bar.tsx`) runs inside the app; each hook runs in a fresh process. The
// session's project, what the memory delivered on the last request (`memory-answer.js`) and how
// much the read gate saved (`read-gate.js`) only exist on the hooks' side — this file is the bridge.
//
// One JSON per session at `~/.khala/bar/<session>.json` (same root as `local-store.js`):
//
//   { projectId, memory: { kind, at }, saved: { tokens, reads }, access? }
//
//   memory.kind → "fact" (a verified fact came in), "hint" (only the possible-memory notice),
//                 "none" (the search ran and nothing was relevant). Only the LAST request counts.
//   access      → "none" only: the project is restricted for this person (the bar warns).
//   saved       → session total: tokens the read gate avoided (file − summary) and how many reads
//                 it swapped for a summary. It is an ESTIMATE (chars / 3.5).
//
// Rules: never stores a secret nor user text; dir 0700, file 0600; atomic write (tmp + rename);
// a missing or corrupt file counts as empty; never throws — a mistake here costs at most one
// number less on the bar. Files older than 7 days are deleted at session start (`prune`).
//
// Native modules only (the hooks/ directory has no node_modules).

const fs = require("fs");
const os = require("os");
const path = require("path");
const { withLock } = require("./file-lock");

const DIR_MODE = 0o700;
const FILE_MODE = 0o600;
const WEEK_MS = 7 * 24 * 60 * 60 * 1000;
const MEMORY_KINDS = new Set(["fact", "hint", "none"]);
// Only the restricted access matters to the bar (it warns); every other value clears it.
const ACCESS_VALUES = new Set(["open", "member", "none"]);
const RESTRICTED = "none";

/** Default directory: `~/.khala/bar`; `KHALA_BAR_DIR` overrides it (the test suite points it at a temp dir). */
function defaultDir() {
    return process.env.KHALA_BAR_DIR || path.join(os.homedir(), ".khala", "bar");
}

/** Only letters, digits, `_` and `-` go in the file name — the id comes from outside. */
function sanitize(value) {
    return String(value || "").replace(/[^A-Za-z0-9_-]/g, "_") || "nosession";
}

/** Path of a session's state. */
function statePath(sessionId, dir = defaultDir()) {
    return path.join(dir, `${sanitize(sessionId)}.json`);
}

function empty() {
    return { projectId: null, memory: null, saved: { tokens: 0, reads: 0 } };
}

function defaultReadFile(file) {
    return fs.readFileSync(file, "utf8");
}

function defaultWriteFile(file, text) {
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: DIR_MODE });
    const tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, text, { encoding: "utf8", mode: FILE_MODE });
    fs.renameSync(tmp, file);
    // `mode` only applies on creation: an older, more open file is closed here.
    fs.chmodSync(file, FILE_MODE);
}

/** A non-negative integer, or 0. */
function count(value) {
    const n = Number(value);
    return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
}

/** Normalizes what came from disk: only the known fields, with the right types. */
function normalize(raw) {
    const state = empty();
    if (!raw || typeof raw !== "object") return state;
    if (typeof raw.projectId === "string" && raw.projectId) state.projectId = raw.projectId;
    const memory = raw.memory;
    if (memory && MEMORY_KINDS.has(memory.kind)) state.memory = { kind: memory.kind, at: count(memory.at) };
    if (raw.access === RESTRICTED) state.access = RESTRICTED;
    if (raw.saved && typeof raw.saved === "object") state.saved = { tokens: count(raw.saved.tokens), reads: count(raw.saved.reads) };
    return state;
}

/**
 * The session state. Any problem → empty.
 * @param {string} sessionId
 * @param {{ dir?: string, readFile?: Function }} [opts]
 */
function load(sessionId, opts = {}) {
    try {
        return normalize(JSON.parse((opts.readFile || defaultReadFile)(statePath(sessionId, opts.dir))));
    } catch {
        return empty();
    }
}

/** Reads, applies `change` and writes. Never throws. @returns {boolean} whether it wrote */
function mutate(sessionId, change, opts = {}) {
    const apply = () => {
        const next = change(load(sessionId, opts));
        if (!next) return false;
        (opts.writeFile || defaultWriteFile)(statePath(sessionId, opts.dir), JSON.stringify(next));
        return true;
    };
    try {
        // Parallel tool calls run parallel hooks: without the lock, two reads of the same state
        // each add their own count and the second write drops the first one.
        if (opts.writeFile) return apply();
        const file = statePath(sessionId, opts.dir);
        fs.mkdirSync(path.dirname(file), { recursive: true, mode: DIR_MODE });
        return withLock(`${file}.lock`, apply);
    } catch {
        return false;
    }
}

const withProject = (state, projectId) => (typeof projectId === "string" && projectId ? { ...state, projectId } : state);

/**
 * What the memory delivered on the last request.
 * @param {string} sessionId
 * @param {{ projectId?: string, kind: "fact"|"hint"|"none" }} entry
 * @param {{ dir?: string, readFile?: Function, writeFile?: Function, now?: Function }} [opts]
 */
function recordMemory(sessionId, { projectId, kind }, opts = {}) {
    if (!MEMORY_KINDS.has(kind)) return false;
    const at = (opts.now || Date.now)();
    return mutate(sessionId, (state) => ({ ...withProject(state, projectId), memory: { kind, at } }), opts);
}

/**
 * Adds one read swapped for a summary by the read gate.
 * @param {string} sessionId
 * @param {{ projectId?: string, tokens: number }} entry - tokens avoided (estimate)
 */
function recordSaved(sessionId, { projectId, tokens }, opts = {}) {
    const n = count(tokens);
    if (n === 0) return false;
    return mutate(
        sessionId,
        (state) => ({ ...withProject(state, projectId), saved: { tokens: state.saved.tokens + n, reads: state.saved.reads + 1 } }),
        opts
    );
}

/** Only the project (session start). */
function recordProject(sessionId, projectId, opts = {}) {
    if (typeof projectId !== "string" || !projectId) return false;
    return mutate(sessionId, (state) => withProject(state, projectId), opts);
}

/**
 * The project's access for this person, for the bar's warning: `"none"` (restricted) is kept,
 * `"open"`/`"member"` clear it.
 * @param {string} sessionId
 * @param {("open"|"member"|"none")} access
 */
function recordAccess(sessionId, access, opts = {}) {
    if (!ACCESS_VALUES.has(access)) return false;
    return mutate(
        sessionId,
        (state) => {
            const next = { ...state };
            delete next.access;
            if (access === RESTRICTED) next.access = RESTRICTED;
            return next;
        },
        opts
    );
}

/**
 * Deletes session states older than 7 days. Never throws.
 * @returns {number} how many it deleted
 */
function prune(opts = {}) {
    const dir = opts.dir || defaultDir();
    const now = (opts.now || Date.now)();
    let removed = 0;
    try {
        for (const name of fs.readdirSync(dir)) {
            // `.tmp` is left over from an interrupted write, `.lock` from a process that died
            // holding the lock: they also go after a week.
            if (!name.endsWith(".json") && !name.endsWith(".tmp") && !name.endsWith(".lock")) continue;
            const file = path.join(dir, name);
            try {
                if (now - fs.statSync(file).mtimeMs > WEEK_MS) {
                    fs.rmSync(file, { recursive: true, force: true });
                    removed += 1;
                }
            } catch {
                // a file that vanishes midway does not interrupt the cleanup
            }
        }
    } catch {
        return 0;
    }
    return removed;
}

module.exports = { statePath, load, recordMemory, recordSaved, recordProject, recordAccess, prune };
