"use strict";

// THERE IS A NEWER PLUGIN: the person is told at session start, and the session bar offers a button.
//
// The bar (session-bar.tsx) runs this file as a process every few minutes while the session is open:
// it does the same check, under the same deadlines and copy, and prints the newer version.
//
// The version comes from the plugin's manifest on GitHub, which is public. The request carries no
// key, no header of ours and nothing about the person, the org or the project.
//
// `~/.khala/plugin-version.json` keeps the answer, one per machine: GitHub is asked every 40 minutes, so a
// release reaches the bar within an hour, and the person is told once a day until they update. The
// attempt is written down before the request: with GitHub down no other goes out for RETRY_MS, and with
// a copy that cannot be written none does.
//
// Claude Code only: the command in the notice is its own. Not in a session nobody is watching
// (`claude -p`, the SDK): it would spend the notice of the day. Never throws, and nothing from the answer
// is ever shown but a version in the x.y.z form.
//
// Native modules only (the hooks/ directory has no node_modules).

const fs = require("fs");
const path = require("path");
const { hasReader, isNewer, pluginVersion } = require("./client-version");
const { translator } = require("./i18n");
const { credentialsPathFor } = require("./machine-credentials");
const messages = require("./messages/update-notice");

const MANIFEST_URL = "https://raw.githubusercontent.com/protonss4fun/khala-plugin/main/.claude-plugin/plugin.json";
const HOUR_MS = 60 * 60 * 1000;
// How long until GitHub is asked again: with the bar's 10 minutes and GitHub's 5 of cache on top, and
// some slack, a release still reaches the bar within an hour.
const CHECK_EVERY_MS = 40 * 60 * 1000;
// How long the answer holds when GitHub cannot be asked again.
const DAY_MS = 24 * HOUR_MS;
// With the answer printed, how long the process may take to end by itself.
const EXIT_GRACE_MS = 500;
// After a failure, how long no request goes out: a session start must not wait for it every time.
const RETRY_MS = HOUR_MS;
const REQUEST_TIMEOUT_MS = 2000;
// The manifest has about 1 KB.
const MAX_BODY_BYTES = 64 * 1024;
const MAX_VERSION_CHARS = 20;
const FILE_MODE = 0o600;
const DIR_MODE = 0o700;

const copyPath = (env) => path.join(path.dirname(credentialsPathFor(env)), "plugin-version.json");

/** The copy of this machine; empty when there is none or it is corrupted. */
function readCopy(env) {
    try {
        const { latest, checkedAt, triedAt, shownAt } = JSON.parse(fs.readFileSync(copyPath(env), "utf8"));
        return { latest, checkedAt, triedAt, shownAt };
    } catch {
        return {};
    }
}

/** Adds `changes` to the copy, atomically. Returns whether it was written. */
function updateCopy(env, changes) {
    const file = copyPath(env);
    const tmp = `${file}.${process.pid}.tmp`;
    try {
        fs.mkdirSync(path.dirname(file), { recursive: true, mode: DIR_MODE });
        fs.rmSync(tmp, { force: true }); // a leftover from a dead process may be more open
        fs.writeFileSync(tmp, `${JSON.stringify({ ...readCopy(env), ...changes })}\n`, { mode: FILE_MODE, flag: "wx" });
        fs.renameSync(tmp, file);
        return true;
    } catch {
        try {
            fs.rmSync(tmp, { force: true });
        } catch {
            // nothing left to clean
        }
        return false;
    }
}

/** The same day on this machine's calendar: 24 hours would skip the day of who starts a little earlier. */
const isSameDay = (time, now) => new Date(time).toDateString() === new Date(now).toDateString();

/** Was it less than `maxAge` ago? A time in the future does not count. */
function isWithin(time, maxAge, now) {
    const age = now - time;
    return Number.isFinite(age) && age >= 0 && age < maxAge;
}

/** The body as text, or "" past the limit: the rest is not even read. */
async function readLimited(response) {
    const chunks = [];
    let size = 0;
    for await (const chunk of response.body) {
        size += chunk.length;
        if (size > MAX_BODY_BYTES) return "";
        chunks.push(chunk);
    }
    return Buffer.concat(chunks).toString("utf8");
}

/** The version published on GitHub, or null on any failure. */
async function fetchLatestVersion(fetchImpl) {
    try {
        const response = await fetchImpl(MANIFEST_URL, { redirect: "error", signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
        if (!response.ok) return null;
        const text = await readLimited(response);
        const version = pluginVersion(() => text);
        return version && version.length <= MAX_VERSION_CHARS ? version : null;
    } catch {
        return null;
    }
}

/**
 * Asks GitHub for the latest version and saves it, unless the copy is fresh, or an attempt failed
 * a little while ago or is still asking. Never throws.
 * @param {object} env
 * @param {{ fetchImpl?: Function, now?: number }} [deps]
 * @returns {Promise<void>}
 */
async function refreshLatestVersion(env, { fetchImpl = fetch, now = Date.now() } = {}) {
    if (!hasReader(env)) return;
    const { checkedAt, triedAt } = readCopy(env);
    // An attempt without an answer after it (failed, or still asking) holds the next one for RETRY_MS.
    const unanswered = !(checkedAt >= triedAt);
    if (isWithin(checkedAt, CHECK_EVERY_MS, now) || (unanswered && isWithin(triedAt, RETRY_MS, now))) return;
    if (!updateCopy(env, { triedAt: now })) return;
    const latest = await fetchLatestVersion(fetchImpl);
    if (latest) updateCopy(env, { latest, checkedAt: now });
}

/**
 * The published version when it is newer than the installed one. The bar prints it to show its
 * update button. An answer older than a day gives none: the update
 * needs GitHub too.
 * @param {object} env
 * @param {number} [now] - clock in ms (tests)
 * @returns {string} `x.y.z`, or "" when there is nothing newer, or nobody to tell
 */
function newerVersion(env, now = Date.now()) {
    if (!hasReader(env)) return "";
    const { latest, checkedAt } = readCopy(env);
    return isWithin(checkedAt, DAY_MS, now) && isNewer(latest, pluginVersion()) ? latest : "";
}

/**
 * The notice to show now. Asking counts as showing: it is not returned again that day.
 * @param {object} env
 * @param {number} [now] - clock in ms (tests)
 * @returns {string} the notice in the person's language, or "" when there is nothing to tell
 */
function updateNotice(env, now = Date.now()) {
    const latest = newerVersion(env, now);
    if (!latest || isSameDay(readCopy(env).shownAt, now)) return "";
    return updateCopy(env, { shownAt: now }) ? translator(messages, env)("available", { latest, installed: pluginVersion() }) : "";
}

module.exports = { newerVersion, refreshLatestVersion, updateNotice };

if (require.main === module) {
    refreshLatestVersion(process.env).finally(() => {
        const version = newerVersion(process.env);
        // Forced to end only when something holds it: GitHub blocked by a firewall keeps its
        // connection open past the time limit (the same as session-start.js).
        process.stdout.write(version ? `${version}\n` : "", () => setTimeout(() => process.exit(0), EXIT_GRACE_MS).unref());
    });
}
