"use strict";

// THE AUDIT TRAIL OF WHAT THE HOOKS SENT, OR WHY THEY DID NOT.
//
// Every hook fails in silence by design: nothing may break a session because of the memory. The
// price is that a memory that never arrives leaves no trace. This file keeps one JSON line per
// step in `~/.khala/audit.log` (next to the machine credential; directory 0700, file 0600):
//
//   {"ts":"…","hook":"distill","step":"local","outcome":"failed","session":"1a2b3c4d","project":"khala","reason":"exit 1: usage limit reached"}
//
// Only fixed fields go in, and only short values: never the transcript, a prompt, an observation,
// the key or a URL. Free text (`reason`) is one line, cut short. `KHALA_AUDIT=0` turns it off;
// `KHALA_AUDIT_FILE` moves it (tests). Past MAX_BYTES the file rotates to `audit.log.1`.
//
// Native modules only (the hooks/ directory has no node_modules).

const fs = require("fs");
const path = require("path");
const { credentialsPathFor } = require("./machine-credentials");
const fileLock = require("./file-lock");

const FILE_MODE = 0o600;
const DIR_MODE = 0o700;
const MAX_BYTES = 256 * 1024;
const TEXT_MAX = 160;
// The only fields a line may carry, and their kind.
const TEXT_FIELDS = ["hook", "step", "outcome", "project", "reason"];
const NUMBER_FIELDS = ["status", "count", "ms", "lostChars"];
// A SAFETY NET, not the guarantee: every `reason` the hooks write is a fixed label, an error code or
// an error class (see `errorLabel` and `distill-local.js`), never free text from a process. Should
// free text slip in anyway, these shapes cover what an error message tends to echo: a URL of any
// scheme, `user:password@host`, a host (dotted name, IP, IPv6, or a one-label name with a port)
// with a port or a path, the host after a network error code, a query parameter, a `…key=` /
// `…token:`-like pair (env variables too), a Khala or Anthropic key, an `Authorization` value and
// a JWT. A file path (`/app/index.js:10`), `index.js:42` and `name:line:col` are not hosts.
const CODE_EXT = "(?:js|ts|mjs|cjs|jsx|tsx|json|md|py|java|kt|go|rs|rb|yml|yaml|txt|log|sh|lock)";
const HOST = `(?:localhost|\\d{1,3}(?:\\.\\d{1,3}){3}|[a-z0-9-]+(?:\\.[a-z0-9-]+)*\\.(?!${CODE_EXT}\\b)[a-z]{2,})`;
const NOT_IN_PATH = "(?<![/\\w.-])";
const SECRET_SHAPES = [
    [/\b[a-z][a-z0-9+.-]*:\/\/\S+/gi],
    [/[^\s@/:]{1,64}:[^\s@/]{1,128}@\S+/g],
    [/\b(E(?:NOTFOUND|CONNREFUSED|CONNRESET|AI_AGAIN|TIMEDOUT|HOSTUNREACH|NETUNREACH))\s+\S+/g, "$1 <redacted>"],
    [new RegExp(`${NOT_IN_PATH}${HOST}(?::\\d+)?/\\S*`, "gi")],
    [new RegExp(`${NOT_IN_PATH}${HOST}:\\d+(?![\\d:])`, "gi")],
    [new RegExp(`${NOT_IN_PATH}[a-z][a-z0-9-]*:\\d{2,5}(?![\\d:])\\S*`, "gi")],
    [/\b\d{1,3}(?:\.\d{1,3}){3}\b/g],
    [/\[[0-9a-f]*:[0-9a-f:.%]*\](?::\d+)?\S*/gi],
    [/(?<![\w:])[0-9a-f]{0,4}::?(?:[0-9a-f]{0,4}:){1,6}[0-9a-f.%]*\w*/gi],
    [/[?&][A-Za-z0-9_.-]+=[^\s&]*/g],
    [/(?<![A-Za-z0-9])[\w.-]{0,64}(?:key|token|secret|password|passwd|pwd|pass|auth|credentials?)s?["']?\s*[=:]\s*(?:'[^']*'|"[^"]*"|\S+)/gi],
    [/\bp4f_[a-z]+_[A-Za-z0-9_-]+/g],
    [/\bsk-(?:ant|proj)-[A-Za-z0-9_-]+/g],
    [/\b(?:Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{4,}/g],
    [/\b(?:gh[pousr]_[A-Za-z0-9]{8,}|github_pat_[A-Za-z0-9_]{8,}|(?:AKIA|ASIA)[0-9A-Z]{12,}|xox[abpr]-[A-Za-z0-9-]{8,}|[sr]k_(?:live|test)_[A-Za-z0-9]{8,}|AIza[0-9A-Za-z_-]{20,}|glpat-[A-Za-z0-9_-]{8,})/g],
    [/\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)?/g],
];
// Redaction reads at most this much: the patterns are not linear, and a line of stderr can hold
// up to 1 MB. What is past it would be cut at TEXT_MAX anyway.
const SCAN_MAX = 1024;
// A rotation lock older than this was left by a process that died mid-rotation.
const STALE_LOCK_MS = 60 * 1000;
// Append without following a symbolic link planted at the trail's path.
const APPEND_FLAGS = fs.constants.O_WRONLY | fs.constants.O_APPEND | fs.constants.O_CREAT | (fs.constants.O_NOFOLLOW || 0);

/**
 * The explicit audit file for this environment, if any: its own `KHALA_AUDIT_FILE`; else, when it
 * names no credential of its own, the process's. An environment with its own credential keeps its
 * trail next to that credential.
 */
function auditOverride(env) {
    if (env.KHALA_AUDIT_FILE) return env.KHALA_AUDIT_FILE;
    return env.KHALA_CREDENTIALS_FILE ? undefined : process.env.KHALA_AUDIT_FILE;
}

/**
 * Where the audit file lives for this environment: the override (`auditOverride`), else next to
 * the machine credential (`credentialsPathFor`). A copy of the environment, or a partial one,
 * resolves like the environment itself: it never falls through to the real home just because the
 * override was not copied.
 */
function auditPath(env = process.env) {
    return auditOverride(env) || path.join(path.dirname(credentialsPathFor(env)), "audit.log");
}

/** One short line of text: no line breaks, control characters, URL or key; cut at TEXT_MAX. */
function cleanText(value) {
    if (typeof value !== "string") return undefined;
    const scrubbed = SECRET_SHAPES.reduce((text, [shape, to = "<redacted>"]) => text.replace(shape, to), value.slice(0, SCAN_MAX));
    // eslint-disable-next-line no-control-regex
    const text = scrubbed.replace(/[\u0000-\u001f\u007f]+/g, " ").replace(/\s+/g, " ").trim();
    if (!text) return undefined;
    return text.length > TEXT_MAX ? `${text.slice(0, TEXT_MAX - 1)}…` : text;
}

/** The entry reduced to the allowed fields; the session id is cut to 8 characters. */
function sanitize(entry) {
    const line = { ts: new Date().toISOString() };
    for (const key of TEXT_FIELDS) {
        const text = cleanText(entry[key]);
        if (text !== undefined) line[key] = text;
    }
    if (typeof entry.session === "string" && entry.session) line.session = entry.session.replace(/[^A-Za-z0-9_-]/g, "").slice(0, 8);
    for (const key of NUMBER_FIELDS) {
        if (typeof entry[key] === "number" && Number.isFinite(entry[key])) line[key] = Math.round(entry[key]);
    }
    return line;
}

/**
 * Moves a full file aside, so the trail keeps the newest lines without growing forever. Several
 * workers can append at once: only the one holding the lock (`file-lock.js`, which takes over a
 * lock left by a dead process safely) rotates, and it checks the size again under the lock, so a
 * second worker never renames the fresh file over `audit.log.1`.
 */
function rotate(file, fsImpl) {
    try {
        if (fsImpl.statSync(file).size < MAX_BYTES) return;
    } catch {
        return; // no file yet: nothing to rotate
    }
    const lock = `${file}.lock`;
    let held = false;
    try {
        held = fileLock.tryLock(lock, STALE_LOCK_MS);
        if (held && fsImpl.statSync(file).size >= MAX_BYTES) fsImpl.renameSync(file, `${file}.1`);
    } catch {
        // the file just moved, or the lock could not be read: append to whatever is there
    } finally {
        if (held) fileLock.unlock(lock);
    }
}

/** Tightens a mode, best-effort: a filesystem that refuses `chmod` must not stop the line. */
function tighten(apply) {
    try {
        apply();
    } catch {
        // keep the mode it has
    }
}

/**
 * Appends one line, also tightening the modes of a file that existed before. Only the default
 * directory (`~/.khala`) gets 0700: a `KHALA_AUDIT_FILE` elsewhere must not change its folder.
 */
function appendLine(file, line, env, fsImpl) {
    const dir = path.dirname(file);
    fsImpl.mkdirSync(dir, { recursive: true, mode: DIR_MODE });
    if (!auditOverride(env)) tighten(() => fsImpl.chmodSync(dir, DIR_MODE));
    const fd = fsImpl.openSync(file, APPEND_FLAGS, FILE_MODE);
    try {
        tighten(() => fsImpl.fchmodSync(fd, FILE_MODE));
        fsImpl.writeSync(fd, line);
    } finally {
        fsImpl.closeSync(fd);
    }
}

/**
 * A short, safe label for a thrown error: its system code (`ECONNREFUSED`, also under `cause` for a
 * fetch) or its name (`TimeoutError`). Never the message, which can carry a URL or a path.
 * @param {unknown} error
 * @returns {string}
 */
function errorLabel(error) {
    if (!error || typeof error !== "object") return "unknown";
    // A DOMException (AbortSignal.timeout) has a NUMERIC legacy code: its name says more.
    const text = (value) => (typeof value === "string" && value ? value : undefined);
    return text(error.code) || text(error.cause && error.cause.code) || text(error.name) || "unknown";
}

/**
 * Appends one step to the audit trail. Never throws: an audit that fails must not break the hook.
 * @param {object} entry - `hook`, `step`, `outcome`, `session`, `project`, `reason`, `status`, `count`, `ms`
 * @param {object} [env=process.env]
 * @param {typeof fs} [fsImpl=fs]
 * @returns {boolean} whether the line was written
 */
function record(entry, env = process.env, fsImpl = fs) {
    if (!entry || env.KHALA_AUDIT === "0") return false;
    try {
        const file = auditPath(env);
        rotate(file, fsImpl);
        appendLine(file, `${JSON.stringify(sanitize(entry))}\n`, env, fsImpl);
        return true;
    } catch {
        return false;
    }
}

/**
 * The newest `limit` entries, oldest first, from the rotated file and the current one.
 * @param {number} [limit=30]
 * @param {object} [env=process.env]
 * @param {typeof fs} [fsImpl=fs]
 * @returns {object[]}
 */
function readRecent(limit = 30, env = process.env, fsImpl = fs) {
    const file = auditPath(env);
    const lines = [];
    for (const name of [`${file}.1`, file]) {
        try {
            lines.push(...fsImpl.readFileSync(name, "utf8").split("\n"));
        } catch {
            // missing file: nothing from it
        }
    }
    const entries = [];
    for (const line of lines) {
        if (!line.trim()) continue;
        try {
            const entry = JSON.parse(line);
            // a line that is valid JSON but not an entry (`null`, a number) is skipped like a torn one
            if (entry && typeof entry === "object" && !Array.isArray(entry)) entries.push(entry);
        } catch {
            // a torn line (two hooks writing at once): skip it
        }
    }
    return entries.slice(-Math.max(1, limit));
}

module.exports = { record, readRecent, auditPath, sanitize, errorLabel, MAX_BYTES, FILE_MODE, TEXT_MAX };
