"use strict";

// WHAT THE SESSION BAR SHOWS THAT ONLY THE COMMAND HOOKS KNOW.
//
// The bar (`session-bar.tsx`) runs inside the app; each hook runs in a fresh process. The
// session's project, what the memory delivered on the last request (`memory-answer.js`) and how
// much the read gate saved (`read-gate.js`) only exist on the hooks' side — this file is the bridge.
//
// One JSON per session at `~/.khala/bar/<session>.json` (same root as `local-store.js`):
//
//   { projectId, memory: { kind, at }, saved: { tokens, reads }, access?, usage?, alerts?, skillSuggestions? }
//
//   memory.kind → "fact" (a verified fact came in), "hint" (only the possible-memory notice),
//                 "none" (the search ran and nothing was relevant). Only the LAST request counts.
//   access      → "none" only: the project is restricted for this person (the bar warns).
//   saved       → session total: tokens the read gate avoided (file − summary) and how many reads
//                 it swapped for a summary. It is an ESTIMATE (chars / 3.5).
//   usage       → what the session spent so far, per model, read from its transcript by
//                 `session-usage.js` on every turn: `{ [model]: { input, write5m, write1h, read, output } }`.
//                 Token counts only; the bar turns them into the session's cost.
//   alerts, skillSuggestions → what waits for this admin on the console when the session started:
//                 `{ pending, url }`, a count and the page's address. Never a title nor a text.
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
const { RESTRICTED } = require("./access-values");
const { REVIEW_KINDS, reviewsOf } = require("./pending-reviews");

const DIR_MODE = 0o700;
const FILE_MODE = 0o600;
const WEEK_MS = 7 * 24 * 60 * 60 * 1000;
const MEMORY_KINDS = new Set(["fact", "hint", "none"]);
// A model id as the transcript writes it (`claude-opus-5-5`, `claude-opus-5-5[1m]`); the same rule as usage-transcript.js.
const MODEL_PATTERN = /^[a-z0-9][a-z0-9._[\]-]{0,63}$/i;
// A session uses one or two models; more than this is not a real session, and the file stays small.
const MAX_MODELS = 20;
const USAGE_METERS = ["input", "write5m", "write1h", "read", "output"];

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

/** The session's tokens per model, only known meters and valid model ids; null when there is nothing. */
function normalizeUsage(raw) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
    const usage = {};
    for (const [model, meters] of Object.entries(raw).slice(0, MAX_MODELS)) {
        if (!MODEL_PATTERN.test(model) || !meters || typeof meters !== "object") continue;
        usage[model] = Object.fromEntries(USAGE_METERS.map((m) => [m, count(meters[m])]));
    }
    return Object.keys(usage).length ? usage : null;
}

/** The marks a session may carry: a restricted project, and the smart quota watching. */
const marksOf = (raw) => ({ ...(raw.access === RESTRICTED ? { access: RESTRICTED } : {}), ...(raw.quota === true ? { quota: true } : {}) });

/** Normalizes what came from disk: only the known fields, with the right types. */
function normalize(raw) {
    const state = empty();
    if (!raw || typeof raw !== "object") return state;
    if (typeof raw.projectId === "string" && raw.projectId) state.projectId = raw.projectId;
    const memory = raw.memory;
    if (memory && MEMORY_KINDS.has(memory.kind)) state.memory = { kind: memory.kind, at: count(memory.at) };
    Object.assign(state, marksOf(raw), reviewsOf(raw));
    if (raw.saved && typeof raw.saved === "object") state.saved = { tokens: count(raw.saved.tokens), reads: count(raw.saved.reads) };
    const usage = normalizeUsage(raw.usage);
    if (usage) state.usage = usage;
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

/**
 * What the session spent so far, per model (the transcript's totals: each call replaces the last).
 * @param {string} sessionId
 * @param {Record<string, { input: number, write5m: number, write1h: number, read: number, output: number }>} usage
 */
function recordUsage(sessionId, usage, opts = {}) {
    const next = normalizeUsage(usage);
    if (!next) return false;
    return mutate(sessionId, (state) => ({ ...state, usage: normalizeUsage(highest(state.usage, next)) || next }), opts);
}

/**
 * Each meter at its highest of the two readings. A session's totals only grow, so a worker that
 * read the transcript earlier and finishes later never takes the cost back.
 */
function highest(kept, next) {
    const merged = {};
    for (const model of new Set([...Object.keys(kept || {}), ...Object.keys(next)])) {
        const a = (kept || {})[model] || {};
        const b = next[model] || {};
        merged[model] = Object.fromEntries(USAGE_METERS.map((key) => [key, Math.max(a[key] || 0, b[key] || 0)]));
    }
    return merged;
}

/** Only the project (session start). */
function recordProject(sessionId, projectId, opts = {}) {
    if (typeof projectId !== "string" || !projectId) return false;
    return mutate(sessionId, (state) => withProject(state, projectId), opts);
}

/**
 * The project's access for this person, for the bar's warning: `"none"` (restricted) is kept;
 * anything else (`"open"`, `"member"`, unknown, null) clears it.
 * @param {string} sessionId
 * @param {("open"|"member"|"none"|null)} access
 */
function recordAccess(sessionId, access, opts = {}) {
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
 * Whether the smart quota watches this session: the module (quota-mod.ts) asks the guard before each request only then.
 * @param {string} sessionId
 * @param {boolean} isOn
 */
function recordQuota(sessionId, isOn, opts = {}) {
    if (!sessionId || Boolean(load(sessionId, opts).quota) === isOn) return false;
    return mutate(
        sessionId,
        (state) => {
            const next = { ...state };
            delete next.quota;
            return isOn ? { ...next, quota: true } : next;
        },
        opts
    );
}

/**
 * What waits for this admin on the console, as the session start answered. A kind that did not come is cleared: it was
 * reviewed, or this person no longer reviews it.
 * @param {string} sessionId
 * @param {{ alerts?: { pending: number, url: string }, skillSuggestions?: { pending: number, url: string } }} reviews
 */
function recordReviews(sessionId, reviews, opts = {}) {
    const next = reviewsOf(reviews);
    return mutate(
        sessionId,
        (state) => {
            const had = REVIEW_KINDS.some((kind) => state[kind]);
            if (!had && Object.keys(next).length === 0) return null;
            const kept = { ...state };
            for (const kind of REVIEW_KINDS) delete kept[kind];
            return { ...kept, ...next };
        },
        opts
    );
}

/** How long a file stays after its last change. */
const keepMsOf = (name, opts) => (name.endsWith(".json") && load(name.slice(0, -".json".length), opts).quota ? 5 : 1) * WEEK_MS;

/**
 * Deletes session states older than 7 days; one the smart quota watches, only after 35: without it an idle session would lose
 * its caps. Never throws.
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
                if (now - fs.statSync(file).mtimeMs > keepMsOf(name, opts)) {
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

module.exports = { statePath, load, recordMemory, recordSaved, recordUsage, recordProject, recordAccess, recordQuota, recordReviews, prune };
