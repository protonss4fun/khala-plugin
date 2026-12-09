#!/usr/bin/env node
"use strict";

// THE KHALA CREDENTIAL BELONGS TO THE MACHINE, NOT TO THE PROJECT.
//
// Before, `/khala:login` and the bar's Connect wrote the api-key to the `.env` of the folder the
// session opened in: every new repository asked for a login again, and the key ended up in the
// `.env` of an arbitrary project, which may not git-ignore it. Now the login writes here:
//
//   ~/.khala/credentials        (same root as `local-store.js` and `bar-state.js`)
//
//   KHALA_API_KEY=p4f_live_...
//   KHALA_URL=https://console.khala.p4f.app/api
//
// Same format as a `.env`, so the common reader (`env-fallback.js`) treats both the same way.
// Directory 0700, file 0600, atomic write (tmp + rename). `KHALA_CREDENTIALS_FILE` changes the
// path (the test suite points it at a temp dir).
//
// The bar (`session-bar.tsx`) runs inside the app and does not create files with restricted
// permissions; it calls this file as a process (`node machine-credentials.js`), with the key on
// stdin, never on the command line where any `ps` would show it.
//
// Native modules only (the hooks/ directory has no node_modules).

const fs = require("fs");
const os = require("os");
const path = require("path");

const { translator } = require("./i18n");
const messages = require("./messages/machine-credentials");

const DIR_MODE = 0o700;
const FILE_MODE = 0o600;
// One token, no whitespace: the key and URL become `NAME=value` in a line-based file.
const SINGLE_TOKEN = /^\S+$/;

/** Where the machine credential lives. */
function credentialsPath(env = process.env) {
    return env.KHALA_CREDENTIALS_FILE || path.join(os.homedir(), ".khala", "credentials");
}

/**
 * Like `credentialsPath`, but a copy of the environment, or a partial one, resolves like the
 * environment itself: its own `KHALA_CREDENTIALS_FILE`, else the process's, else the home default.
 * Every file kept next to the credential (`audit.log`, `tmp/`) goes through here.
 */
function credentialsPathFor(env = process.env) {
    return credentialsPath({ KHALA_CREDENTIALS_FILE: env.KHALA_CREDENTIALS_FILE || process.env.KHALA_CREDENTIALS_FILE });
}

/**
 * Replaces `NAME=value` or appends the line, leaving the others alone. Repeated lines for the
 * same name are dropped: the reader keeps the LAST one, and an old copy below the new one would
 * hide it. The value goes in literally (no `$&` replacement patterns).
 */
function upsertLine(content, key, value) {
    const line = `${key}=${value}`;
    const isKey = (l) => new RegExp(`^\\s*${key}\\s*=`).test(l);
    const lines = content.split("\n");
    if (lines[lines.length - 1] === "") lines.pop();
    const at = lines.findIndex(isKey);
    if (at === -1) return `${[...lines, line].join("\n")}\n`;
    const kept = lines.filter((l, i) => i === at || !isKey(l));
    return `${kept.map((l) => (isKey(l) ? line : l)).join("\n")}\n`;
}

/**
 * The key is required; the URL is optional and http(s) only. Nothing with whitespace or a line
 * break. Returns the problem code (`invalid_api_key`, `invalid_url`) or null.
 */
function validate({ apiKey, url }) {
    if (typeof apiKey !== "string" || !SINGLE_TOKEN.test(apiKey)) return "invalid_api_key";
    if (url === undefined || url === null || url === "") return null;
    if (typeof url !== "string" || !SINGLE_TOKEN.test(url) || !/^https?:\/\//.test(url)) return "invalid_url";
    return null;
}

const PROBLEM_TEXT = Object.freeze({ invalid_api_key: "missing or invalid api-key", invalid_url: "invalid URL" });

/** Codes Windows gives while another process (antivirus, indexer) holds the file for a moment. */
const RENAME_BUSY = Object.freeze(["EPERM", "EBUSY", "EACCES"]);
const RENAME_ATTEMPTS = 5;
const RENAME_WAIT_MS = 50;

/** Waits without an event loop: the bar calls this file as a short synchronous process. */
function pause(ms) {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/** A tmp older than this is a leftover of a write that died (or that Windows would not let go). */
const STALE_TMP_MS = 60_000;

/**
 * Removes `credentials.<pid>.tmp` leftovers, which hold a key: a cleanup that failed on a locked
 * file leaves one behind under another pid. Fresh ones may be a write running right now, so they stay.
 */
function removeStaleTmps(fsImpl, file, now = Date.now()) {
    const dir = path.dirname(file);
    const pattern = new RegExp(`^${path.basename(file).replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\.\\d+\\.tmp$`);
    let names = [];
    try {
        names = fsImpl.readdirSync(dir);
    } catch {
        return;
    }
    for (const name of names.filter((n) => pattern.test(n))) {
        try {
            const leftover = path.join(dir, name);
            if (now - fsImpl.statSync(leftover).mtimeMs > STALE_TMP_MS) fsImpl.unlinkSync(leftover);
        } catch {
            // still locked or already gone: the next write tries again
        }
    }
}

/** Moves `tmp` over `file`, again on a busy file; on failure the tmp, which holds the key, is removed. */
function replaceFile(fsImpl, tmp, file) {
    for (let attempt = 1; ; attempt += 1) {
        try {
            fsImpl.renameSync(tmp, file);
            return;
        } catch (error) {
            if (attempt < RENAME_ATTEMPTS && RENAME_BUSY.includes(error && error.code)) {
                pause(RENAME_WAIT_MS * attempt);
                continue;
            }
            try {
                fsImpl.unlinkSync(tmp);
            } catch {
                // already gone
            }
            throw error;
        }
    }
}

/**
 * Writes the machine credential. Keeps the file's other lines.
 * @param {{ apiKey: string, url?: string }} entry
 * @param {{ file?: string, fsImpl?: typeof fs }} [opts]
 * @returns {string} the path written
 * @throws {TypeError} invalid input; `error.code` is the problem code and the message never
 *     contains the key
 */
function writeCredentials({ apiKey, url }, opts = {}) {
    const problem = validate({ apiKey, url });
    if (problem) throw Object.assign(new TypeError(PROBLEM_TEXT[problem]), { code: problem });
    const fsImpl = opts.fsImpl || fs;
    const file = opts.file || credentialsPath();
    fsImpl.mkdirSync(path.dirname(file), { recursive: true, mode: DIR_MODE });
    // `mode` only applies on creation: an older, more open `~/.khala` is tightened here.
    fsImpl.chmodSync(path.dirname(file), DIR_MODE);
    let content = "";
    try {
        content = fsImpl.readFileSync(file, "utf8");
    } catch {
        content = ""; // first time on this machine
    }
    content = upsertLine(content, "KHALA_API_KEY", apiKey);
    if (url) content = upsertLine(content, "KHALA_URL", url);
    removeStaleTmps(fsImpl, file);
    const tmp = `${file}.${process.pid}.tmp`;
    // The tmp file is born 0600 (`wx` refuses to reuse a leftover that is more open) and only then becomes the file.
    try {
        fsImpl.unlinkSync(tmp);
    } catch {
        // there was no leftover
    }
    fsImpl.writeFileSync(tmp, content, { encoding: "utf8", mode: FILE_MODE, flag: "wx" });
    replaceFile(fsImpl, tmp, file);
    // `mode` only applies on creation: an older, more open file is tightened here.
    fsImpl.chmodSync(file, FILE_MODE);
    return file;
}

/** The catalog key that explains a failure, or null for an unexpected one (shown as is). */
function failureKey(error) {
    if (error instanceof SyntaxError) return "inputNotJson";
    if (error && error.code === "invalid_url") return "invalidUrl";
    if (error && error.code === "invalid_api_key") return "invalidApiKey";
    return null;
}

/** Reads all of stdin as text. */
function readStdin(stream) {
    return new Promise((resolve, reject) => {
        let data = "";
        stream.setEncoding("utf8");
        stream.on("data", (chunk) => {
            data += chunk;
        });
        stream.on("end", () => resolve(data));
        stream.on("error", reject);
    });
}

/**
 * Process the bar calls: stdin `{ "apiKey", "url" }` → writes. Exits 0 and prints the path;
 * exits 1 with the reason (never the key) on any failure. The reason is shown to a person, so it
 * is localized from `opts.env` (default `process.env`).
 */
async function main(stdin = process.stdin, out = process.stdout, errOut = process.stderr, opts = {}) {
    try {
        const entry = JSON.parse(await readStdin(stdin));
        out.write(`${writeCredentials(entry || {}, opts)}\n`);
        return 0;
    } catch (error) {
        const t = translator(messages, opts.env || process.env);
        const key = failureKey(error);
        errOut.write(`${key ? t(key) : error.message}\n`);
        return 1;
    }
}

module.exports = { credentialsPath, credentialsPathFor, upsertLine, writeCredentials, main, FILE_MODE };

if (require.main === module) {
    main().then((code) => process.exit(code));
}
