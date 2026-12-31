"use strict";

// WHAT A SESSION REALLY SPENT — read from its transcript.
//
// Claude Code writes one line per piece of an assistant message, and each line carries the `usage`
// the model reported for that request: input, cache writes (5 minutes and 1 hour), cache reads and
// output. This module adds those numbers up per UTC day and model. Of the session's content it reads
// NUMBERS only: no prompt, no answer, no file path leaves this module (with the cost by branch on,
// the names of the git branches do).
//
// Rules of the count:
//   · one request = one message id. A message split over several lines repeats its usage, and a
//     line written while the answer streams can carry a smaller output count, so each id counts
//     once, with the highest value seen for each meter;
//   · only lines of THIS session count. A resumed or forked session starts its transcript with a
//     copy of the earlier session's lines, which keep the earlier session's id: counting them
//     again inflated the totals by about 20% (measured 2026-12-02 on 40 transcripts). A subagent's
//     lines carry the parent session's id, so they count;
//   · the day is the UTC day of the line's timestamp, and a day outside what the server accepts
//     (older than MAX_DAYS_BACK, or after today) is left out;
//   · a line without a real model id (`<synthetic>`), without usage or that does not parse is skipped.
//
// When the org asks for the cost by branch, the same requests are also added up per git branch:
// each line records a branch (`gitBranch`), as Claude Code wrote it: usually the one of the folder
// the session was opened in (a worktree included); it does not reliably follow the shell into
// another folder. A request made where there was no branch (detached HEAD, not a repository)
// goes under the scope `none`.
//
// Native modules only (hooks/ has no node_modules).

const fs = require("fs");
const path = require("path");
const readline = require("readline");

const SUBAGENT_DIR = "subagents";
const SUBAGENT_FILE = /^agent-.*\.jsonl$/;
// A model id as the server accepts it (`claude-opus-5-5`, `claude-opus-5-5[1m]`).
const MODEL_PATTERN = /^[a-z0-9][a-z0-9._[\]-]{0,63}$/i;
const DAY_PATTERN = /^\d{4}-\d{2}-\d{2}$/;
// The server takes at most this many (day, model) rows in one report; more go in further reports.
const MAX_BUCKETS = 200;
// The server refuses a day older than 400 days or after tomorrow; one day of margin on each side
// (see `dayInWindow`).
const MAX_DAYS_BACK = 399;
const DAY_MS = 24 * 60 * 60 * 1000;
// A guard against parsing a pathological line. An assistant line that writes a large file is a few
// MB and still carries its usage, so the cap is far above that.
const MAX_LINE_CHARS = 32 * 1024 * 1024;

const METERS = ["inputTokens", "cacheWrite5mTokens", "cacheWrite1hTokens", "cacheReadTokens", "outputTokens"];
// A branch name as the server accepts it: no space, none of `~^:?*[\\`, no control or invisible
// character. `HEAD` is what a detached checkout is called, not a branch.
const BRANCH_PATTERN = /^[^\s~^:?*[\\\p{Cc}\p{Cf}]+$/u;
// Counted the way the server counts it (UTF-16 units), not in code points.
const MAX_BRANCH_CHARS = 255;
const DETACHED = "HEAD";
// What the server takes in one report: this many entries, and this many (branch, day, model) rows.
const MAX_BRANCHES = 100;
const MAX_BRANCH_BUCKETS = 400;

/**
 * The git branch a transcript entry records, or "" when it records none the server would take.
 * @param {object} entry
 * @returns {string}
 */
function branchOf(entry) {
    const branch = entry && entry.gitBranch;
    const ok = typeof branch === "string" && branch.length <= MAX_BRANCH_CHARS && branch !== DETACHED && BRANCH_PATTERN.test(branch);
    return ok ? branch : "";
}

const count = (value) => (Number.isFinite(value) && value > 0 ? Math.floor(value) : 0);

/**
 * The four meters of one `usage` object, with cache writes split by duration. A usage without the
 * split counts its cache writes as 5-minute ones (the default duration).
 * @param {object} usage
 * @returns {{ inputTokens: number, cacheWrite5mTokens: number, cacheWrite1hTokens: number, cacheReadTokens: number, outputTokens: number }}
 */
function metersOf(usage) {
    const split = usage.cache_creation && typeof usage.cache_creation === "object" ? usage.cache_creation : null;
    return {
        inputTokens: count(usage.input_tokens),
        cacheWrite5mTokens: split ? count(split.ephemeral_5m_input_tokens) : count(usage.cache_creation_input_tokens),
        cacheWrite1hTokens: split ? count(split.ephemeral_1h_input_tokens) : 0,
        cacheReadTokens: count(usage.cache_read_input_tokens),
        outputTokens: count(usage.output_tokens),
    };
}

/**
 * The request one transcript line reports, or null when the line reports none.
 * @param {string} line
 * @param {string} [sessionId] - when given, a line of another session reports nothing
 * @returns {({ id: string, date: string, model: string, branch: string, meters: object }|null)}
 */
function requestOf(line, sessionId) {
    // Cheap filter before parsing: most lines are user turns, tool results and attachments.
    if (!line || line.length > MAX_LINE_CHARS || !line.includes('"usage"')) return null;
    let entry;
    try {
        entry = JSON.parse(line);
    } catch {
        return null;
    }
    const message = assistantMessageOf(entry);
    if (!message || (sessionId && entry.sessionId !== sessionId)) return null;
    const date = typeof entry.timestamp === "string" ? entry.timestamp.slice(0, 10) : "";
    if (!DAY_PATTERN.test(date)) return null;
    return { id: message.id, date, model: message.model.toLowerCase(), branch: branchOf(entry), meters: metersOf(message.usage) };
}

const isObject = (value) => Boolean(value) && typeof value === "object";
const isText = (value) => typeof value === "string" && value !== "";

/** The assistant message of a transcript entry, when it has an id, a real model id and a usage. */
function assistantMessageOf(entry) {
    if (!isObject(entry) || entry.type !== "assistant" || !isObject(entry.message)) return null;
    const { id, model, usage } = entry.message;
    return isText(id) && isText(model) && MODEL_PATTERN.test(model) && isObject(usage) ? entry.message : null;
}

/** Is this UTC day inside what the server accepts? */
function dayInWindow(date, now) {
    const ms = Date.parse(`${date}T00:00:00Z`);
    // `2026-02-30` parses (as March 2): only a day that reads back as itself is a real day.
    if (!Number.isFinite(ms) || new Date(ms).toISOString().slice(0, 10) !== date) return false;
    // A line of the transcript is never from the future: a day after today means a wrong clock, and
    // the server would refuse the whole report for it.
    return ms >= now - MAX_DAYS_BACK * DAY_MS && ms <= now;
}

/**
 * Collects the requests of one session by message id, keeping the highest value of each meter.
 * @param {string} [sessionId] - the session the lines must belong to
 * @param {{ now?: number }} [opts]
 */
function createCollector(sessionId, { now = Date.now() } = {}) {
    const requests = new Map();
    return {
        add(line) {
            const request = requestOf(line, sessionId);
            if (!request) return;
            const known = requests.get(request.id);
            if (!known) {
                requests.set(request.id, request);
                return;
            }
            for (const meter of METERS) known.meters[meter] = Math.max(known.meters[meter], request.meters[meter]);
        },
        /**
         * The totals per (day, model), oldest day first.
         * @returns {Array<{ date: string, model: string, requests: number } & object>}
         */
        buckets() {
            return bucketsOf([...requests.values()], now);
        },
        /** The requests themselves, each once: what the split by role adds up (usage-roles.js). */
        requests() {
            return [...requests.values()];
        },
        /**
         * The same requests per git branch: one entry per branch, and one for the requests made
         * where there was no branch. A request stays with the branch of the first line seen for it.
         * At most what the server takes in one report: the branches that used the most go first,
         * and the ones that do not fit are left out (the session's totals do not depend on them).
         * @returns {Array<{ scope: ("branch"|"none"), branch?: string, buckets: Array<object> }>}
         */
        branches() {
            const byBranch = new Map();
            for (const request of requests.values()) {
                if (!byBranch.has(request.branch)) byBranch.set(request.branch, []);
                byBranch.get(request.branch).push(request);
            }
            const entries = [...byBranch.entries()]
                .map(([branch, list]) => ({ ...(branch ? { scope: "branch", branch } : { scope: "none" }), buckets: bucketsOf(list, now) }))
                .filter((entry) => entry.buckets.length > 0)
                .sort((a, b) => weightOf(b) - weightOf(a) || String(a.branch || "").localeCompare(String(b.branch || "")));
            const kept = [];
            let rows = 0;
            for (const entry of entries) {
                if (kept.length >= MAX_BRANCHES || rows + entry.buckets.length > MAX_BRANCH_BUCKETS || entry.buckets.length > MAX_BUCKETS) continue;
                kept.push(entry);
                rows += entry.buckets.length;
            }
            return kept;
        },
    };
}

/** The totals of a list of requests per (day, model), oldest day first; a day outside the window is left out. */
function bucketsOf(list, now) {
    const totals = new Map();
    for (const { date, model, meters } of list) {
        if (!dayInWindow(date, now)) continue;
        const key = `${date} ${model}`;
        if (!totals.has(key)) totals.set(key, { date, model, ...Object.fromEntries(METERS.map((m) => [m, 0])), requests: 0 });
        const total = totals.get(key);
        for (const meter of METERS) total[meter] += meters[meter];
        total.requests += 1;
    }
    return [...totals.values()].sort((a, b) => a.date.localeCompare(b.date) || a.model.localeCompare(b.model));
}

/** How much an entry used, to order them: every token it moved. */
const weightOf = (entry) => entry.buckets.reduce((sum, bucket) => sum + METERS.reduce((all, meter) => all + bucket[meter], 0), 0);

/** The transcripts of a session: the main one and its subagents' (their requests cost money too). */
function transcriptFiles(transcriptPath, fsImpl = fs) {
    const dir = path.join(path.dirname(transcriptPath), path.basename(transcriptPath, ".jsonl"), SUBAGENT_DIR);
    let names = [];
    try {
        names = fsImpl.readdirSync(dir).filter((name) => SUBAGENT_FILE.test(name));
    } catch {
        names = []; // no subagents
    }
    return [transcriptPath, ...names.sort().map((name) => path.join(dir, name))];
}

/** Feeds one file to the collectors, line by line (a transcript can be hundreds of MB). */
async function readInto(collectors, file, fsImpl = fs) {
    const input = fsImpl.createReadStream(file, { encoding: "utf8" });
    const lines = readline.createInterface({ input, crlfDelay: Infinity });
    for await (const line of lines) for (const collector of collectors) collector.add(line);
}

/**
 * Reads the session's transcripts once and feeds every line to each collector. A file that cannot
 * be read is skipped.
 * @param {string} transcriptPath - the main agent's `.jsonl`
 * @param {Array<{ add: Function }>} collectors
 * @param {object} [fsImpl]
 */
async function feed(transcriptPath, collectors, fsImpl = fs) {
    for (const file of transcriptFiles(transcriptPath, fsImpl)) {
        try {
            await readInto(collectors, file, fsImpl);
        } catch {
            // unreadable file: the others still count
        }
    }
}

module.exports = {
    createCollector,
    requestOf,
    metersOf,
    branchOf,
    bucketsOf,
    dayInWindow,
    weightOf,
    feed,
    transcriptFiles,
    METERS,
    MODEL_PATTERN,
    SUBAGENT_DIR,
    MAX_LINE_CHARS,
    MAX_BUCKETS,
    MAX_BRANCHES,
    MAX_BRANCH_BUCKETS,
};
