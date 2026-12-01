#!/usr/bin/env node
"use strict";

// THE SUMMARY THAT OPENS A FORKED SESSION.
//
// The bar's fork button writes a summary of the chat (the same one the restart writes) and
// leaves a command that opens a NEW Claude Code session with it, while this one stays as it is.
// The summary carries the conversation, so it goes to the private scratch directory
// (`~/.khala/tmp`, 0700, see `private-tmp.js`) as a 0600 file created exclusively. The bar runs
// inside the app, whose `$.fs.write` does not restrict permissions, so it calls this file as a
// process, with the summary on stdin.
//
// Output: the file's path on stdout, exit 0. Anything wrong (empty or oversized summary, an
// unwritable directory): a short reason on stderr, exit 1, and no file left behind.
//
// Native modules only (the hooks/ directory has no node_modules).

const crypto = require("crypto");
const fs = require("fs");
const path = require("path");

const { ensurePrivateTmpDir } = require("./private-tmp");

const FILE_MODE = 0o600;
// A summary is a few KB. The command that opens the new session passes it as ONE argument
// (`claude "$(cat …)"`), and Linux caps a single argument at 128 KiB: stay well under it.
const MAX_BYTES = 100 * 1024;

/**
 * Writes the summary to a new private file and returns its path.
 * @param {string} text - the summary
 * @param {object} [env=process.env] - where the scratch directory lives
 * @param {typeof fs} [fsImpl=fs]
 * @returns {string} the file's path
 * @throws when the summary is empty or too big, or the file cannot be written
 */
function saveForkSummary(text, env = process.env, fsImpl = fs) {
    const body = typeof text === "string" ? text.trim() : "";
    if (!body) throw new Error("empty summary");
    if (Buffer.byteLength(body, "utf8") > MAX_BYTES) throw new Error("summary too big");
    const dir = ensurePrivateTmpDir(env, fsImpl);
    const file = path.join(dir, `fork-${crypto.randomBytes(8).toString("hex")}.md`);
    // `wx`: never follow or reuse a file someone placed at that name.
    fsImpl.writeFileSync(file, `${body}\n`, { mode: FILE_MODE, flag: "wx" });
    return file;
}

/**
 * The process the bar runs: summary on stdin, path on stdout.
 * @param {string} input - what came on stdin
 * @param {{ write: (s: string) => void }} [out=process.stdout]
 * @param {{ write: (s: string) => void }} [err=process.stderr]
 * @param {object} [env=process.env]
 * @returns {number} the exit code
 */
function main(input, out = process.stdout, err = process.stderr, env = process.env) {
    try {
        out.write(`${saveForkSummary(input, env)}\n`);
        return 0;
    } catch (error) {
        // The reason only, never the summary: it carries the conversation.
        err.write(`fork summary not saved: ${error && error.message ? error.message : "unknown error"}\n`);
        return 1;
    }
}

module.exports = { saveForkSummary, main, MAX_BYTES, FILE_MODE };

if (require.main === module) {
    let input = "";
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", (chunk) => {
        input += chunk;
    });
    process.stdin.on("end", () => {
        process.exitCode = main(input);
    });
}
