"use strict";

// WHAT A SESSION REALLY SPENT — read from its transcript.
//
// Claude Code writes one line per piece of an assistant message, and each line carries the `usage`
// the model reported for that request: input, cache writes (5 minutes and 1 hour), cache reads and
// output. This module adds those numbers up per UTC day and model. It reads NUMBERS only: no
// prompt, no answer, no file path leaves this module.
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
 * @returns {({ id: string, date: string, model: string, meters: object }|null)}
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
    return { id: message.id, date, model: message.model.toLowerCase(), meters: metersOf(message.usage) };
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
            const totals = new Map();
            for (const { date, model, meters } of requests.values()) {
                if (!dayInWindow(date, now)) continue;
                const key = `${date} ${model}`;
                if (!totals.has(key)) totals.set(key, { date, model, ...Object.fromEntries(METERS.map((m) => [m, 0])), requests: 0 });
                const total = totals.get(key);
                for (const meter of METERS) total[meter] += meters[meter];
                total.requests += 1;
            }
            return [...totals.values()].sort((a, b) => a.date.localeCompare(b.date) || a.model.localeCompare(b.model));
        },
    };
}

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

/** Feeds one file to the collector, line by line (a transcript can be hundreds of MB). */
async function readInto(collector, file, fsImpl = fs) {
    const input = fsImpl.createReadStream(file, { encoding: "utf8" });
    const lines = readline.createInterface({ input, crlfDelay: Infinity });
    for await (const line of lines) collector.add(line);
}

/**
 * What the session spent so far, per UTC day and model. A file that cannot be read is skipped.
 * @param {string} transcriptPath - the main agent's `.jsonl`
 * @param {string} sessionId - only lines of this session count
 * @param {{ fs?: object, now?: number }} [deps]
 * @returns {Promise<Array<object>>}
 */
async function usageBuckets(transcriptPath, sessionId, deps = {}) {
    const fsImpl = deps.fs || fs;
    const collector = createCollector(sessionId, { now: deps.now });
    for (const file of transcriptFiles(transcriptPath, fsImpl)) {
        try {
            await readInto(collector, file, fsImpl);
        } catch {
            // unreadable file: the others still count
        }
    }
    return collector.buckets();
}

module.exports = { usageBuckets, createCollector, requestOf, metersOf, transcriptFiles, MAX_BUCKETS };
