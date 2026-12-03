"use strict";

// WHAT THE AGENT READ AFTER THE READ GATE DENIED A FILE — read from the session's transcript.
//
// A denial saves the file the agent did not read, minus what the gate handed over. That is the
// gross saving. The agent then often reads parts of the same file (the ranges the map pointed at),
// and sometimes the whole file after all. This module measures that, so the console can show the
// NET saving. It reports NUMBERS only, per denied file: characters read, number of reads and
// whether a whole read happened. The path goes with them because the server finds the denial by it
// (the gate already sent it at the denial).
//
// Rules of the count:
//   · only files the gate denied in THIS session (the list the gate keeps, see session-seen.js)
//     whose denial is in the transcript. A file without a denial line is not reported: unmeasured
//     is not the same as "read nothing";
//   · the denial is the errored result of a call that targeted the file and carries the gate's
//     own text (`Khala: <path> …`); any other error that happens to quote it is not a denial;
//   · a read counts when its tool result came AFTER the denial (by the lines' timestamps). `Read`
//     and `Grep` count when they target the file and did not fail. A `Bash` command counts when a
//     command that prints file content (`cat`, `sed`, `head`, `tail`, `grep`, `rg`, `awk`…) has
//     the file as an argument, resolved against the command's directory (an earlier `cd` in the
//     same command is followed), and its output is not redirected to a file. A Bash result counts
//     even when the command failed (its output still reached the model), but not
//     as a whole read, and not when the command never ran (blocked by a hook, refused, interrupted);
//   · known blind spots, in both directions. Not seen (the net saving comes out high): a file
//     reached through a variable, a glob, `xargs`, a script or `git diff`/`git show`; a command
//     behind a shell keyword (`if … then cat f`, `! grep x f`, `{ cat f; }`) or a prefix with
//     flags (`sudo -u x cat f`); and a `Grep` over a directory. Counted though not caused by the
//     denial, or in full (it comes out low): a partial read sent in the same turn as the denied
//     one, and the whole output of a command line that reads the file and also does something
//     else (`sed -n 1,5p a.js && npm test`);
//   · what counts is the size of the tool result, which is what entered the model's context (a
//     `Read` result carries line numbers, so it is a little larger than the bytes read);
//   · only lines of THIS session count (a resumed session copies the earlier one's lines), and a
//     tool result counts once. Subagents' transcripts count only when the gate acts on subagents
//     (KHALA_READ_GATE_SUBAGENTS=1): otherwise a subagent reads the file with or without a denial.
//
// Native modules only (hooks/ has no node_modules).

const fs = require("fs");
const path = require("path");
const readline = require("readline");

const { transcriptFiles } = require("./usage-transcript");
const { bashWholeFileReads, words, splitOutsideQuotes, STDOUT_REDIRECT } = require("./read-gate");

// An errored Bash result that says the command never ran: a hook blocked it, the person refused
// the permission, or the turn was interrupted. Nothing was read. The last two are the client's own
// wording and may change: a miss counts one read of the size of that short message.
const NEVER_RAN = /^PreToolUse:|doesn't want to proceed|\[Request interrupted/;

// The server takes at most this many files in one report; more go in further reports.
const MAX_FOLLOWUPS = 100;
// The server refuses a whole report for one path above this (the gate's own report has the same limit).
const MAX_PATH_CHARS = 1024;
// A guard against parsing a pathological line (see usage-transcript.js).
const MAX_LINE_CHARS = 32 * 1024 * 1024;
// The gate's denial as the transcript shows it: the deny reason starts with `Khala: <path> `.
const DENIAL_MARK = "Khala: ";
const BLOB_PREFIX = '{"type":"api-request-blob"';

const isObject = (value) => Boolean(value) && typeof value === "object";

/** The text size of a tool result: a string, or the text parts of a list (images do not count). */
function resultChars(content) {
    if (typeof content === "string") return content.length;
    if (!Array.isArray(content)) return 0;
    return content.reduce((sum, part) => sum + (isObject(part) && typeof part.text === "string" ? part.text.length : 0), 0);
}

function resultText(content) {
    if (typeof content === "string") return content;
    if (!Array.isArray(content)) return "";
    return content.map((part) => (isObject(part) && typeof part.text === "string" ? part.text : "")).join("\n");
}

// Commands that print (part of) the files given as arguments.
const PRINTING_COMMANDS = new Set(["cat", "bat", "less", "more", "nl", "sed", "head", "tail", "grep", "egrep", "fgrep", "rg", "awk", "cut"]);
// Words that come before the command itself and do not change what it reads.
const COMMAND_PREFIXES = new Set(["sudo", "env", "command", "time", "nice", "timeout"]);
const ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*=/;
// An input redirect glued to its file (`<f`, `0<f`).
const INPUT_REDIRECT_PREFIX = /^0?<(?![<&])/;
const SHELL_TOKEN = /'[^']*'|"[^"]*"|\S+/g;

/** The words of a stage as the gate reads them, and whether one written WITHOUT quotes sends the output to a file. */
function stageOf(stage) {
    const tokens = stage.trim().match(SHELL_TOKEN) || [];
    // `grep ">" f` has a quoted `>`: a pattern, not a redirect.
    const toFile = tokens.some((token) => !/^['"]/.test(token) && STDOUT_REDIRECT.test(token));
    return { words: words(stage.trim()), toFile };
}

/**
 * The command of a stage and its arguments, past what only wraps it: an opening `(` of a subshell,
 * `VAR=value` assignments and prefixes such as `sudo` or `timeout 5`.
 */
function commandOf(stageWords) {
    const list = stageWords.map((word, index) => (index === 0 ? word.replace(/^\(+/, "") : word)).filter(Boolean);
    let at = 0;
    while (at < list.length && (ASSIGNMENT.test(list[at]) || COMMAND_PREFIXES.has(list[at]))) {
        // `timeout 5 cat f`: the duration goes with the prefix.
        at += list[at] === "timeout" && /^[\d.]+[smhd]?$/.test(list[at + 1] || "") ? 2 : 1;
    }
    return { command: list[at], args: list.slice(at + 1).map((arg) => arg.replace(/\)+$/, "")) };
}

// Commands whose first argument is a pattern or a script, not a file, unless `-e`/`-f` gives it.
const PATTERN_FIRST = new Set(["grep", "egrep", "fgrep", "rg", "sed", "awk"]);
const GIVES_PATTERN = /^-[a-zA-Z]*[ef]$|^--(regexp|file|expression)\b/;

/** The arguments of a printing command that can be files: no flags, and not the pattern or script. */
function fileArgs(command, args) {
    const positional = args.filter((arg) => !arg.startsWith("-"));
    // `grep -rn a.js docs/` searches FOR the name: its first argument is not a file it reads.
    return PATTERN_FIRST.has(command) && !args.some((arg) => GIVES_PATTERN.test(arg)) ? positional.slice(1) : positional;
}

/** The paths one pipeline stage prints from. */
function stageReads(stageWords, dir) {
    const { command, args } = commandOf(stageWords);
    if (!PRINTING_COMMANDS.has(command)) return [];
    // `sed -i` rewrites the file in place and prints nothing.
    if (command === "sed" && args.some((arg) => /^-[a-zA-Z]*i|^--in-place/.test(arg))) return [];
    return fileArgs(command, args)
        .map((arg) => arg.replace(INPUT_REDIRECT_PREFIX, ""))
        .filter(Boolean)
        .map((arg) => path.resolve(dir, arg));
}

/**
 * The absolute paths a Bash command prints content from, following an earlier `cd` in the same
 * command (as `bashWholeFileReads` does; a `cd` inside a subshell ends with it). A pipeline whose
 * output goes to a file prints nothing to the model. With `-e`/`-f`, a pattern given as a value
 * resolves to a path nobody asks for.
 * @param {string} command
 * @param {string} cwd - directory where the command starts
 * @returns {Set<string>}
 */
function bashReads(command, cwd) {
    const found = new Set();
    let dir = cwd;
    let outside = null; // the directory to return to when the open subshell closes
    for (const pipeline of splitOutsideQuotes(command, ["&&", "||", ";", "\n"])) {
        const text = pipeline.trim();
        if (outside === null && text.startsWith("(")) outside = dir;
        const stages = splitOutsideQuotes(pipeline, ["|"]).map(stageOf);
        const first = commandOf(stages[0].words);
        if (first.command === "cd") dir = path.resolve(dir, first.args[0] || ".");
        if (!stages[stages.length - 1].toFile) {
            for (const stage of stages) stageReads(stage.words, dir).forEach((file) => found.add(file));
        }
        if (outside !== null && text.endsWith(")")) {
            dir = outside;
            outside = null;
        }
    }
    return found;
}

/** A `Read` is whole by the gate's own rule: no limit, and an offset of at most 1. */
function isWholeRead(input) {
    const offset = Number(input.offset);
    return !(Number.isFinite(offset) && offset > 1) && (input.limit === undefined || input.limit === null);
}

/** Cheap filter before parsing: only lines with a tool call or a tool result matter. */
function worthParsing(line) {
    if (!line || line.length > MAX_LINE_CHARS) return false;
    // A copy of a request the client keeps (it repeats tool results, and can be tens of MB): never a turn.
    if (line.startsWith(BLOB_PREFIX)) return false;
    return line.includes('"tool_use"') || line.includes('"tool_result"');
}

function parse(line) {
    try {
        return JSON.parse(line);
    } catch {
        return null;
    }
}

/** Is this a turn of the assistant or of the user with a list of content blocks? */
function isTurn(entry) {
    if (!isObject(entry) || (entry.type !== "assistant" && entry.type !== "user")) return false;
    return isObject(entry.message) && Array.isArray(entry.message.content);
}

/** A transcript line as a turn of this session; null otherwise. */
function entryOf(line, sessionId) {
    const entry = worthParsing(line) ? parse(line) : null;
    if (!isTurn(entry)) return null;
    return sessionId && entry.sessionId !== sessionId ? null : entry;
}

/**
 * Collects, for a set of denied files, the denial of each and the reads that target it.
 * @param {string} sessionId - only lines of this session count
 * @param {{ root: string, files: string[] }} opts - the project root and the denied files (relative paths)
 */
function createCollector(sessionId, { root, files }) {
    const targets = files.map((rel) => ({ rel, absolute: path.resolve(root, rel), deniedAt: NaN, reads: [] }));
    const byAbsolute = new Map(targets.map((target) => [target.absolute, target]));
    const pending = new Map(); // tool_use id → [{ target, whole }]
    const counted = new Set(); // tool_use ids whose result already counted

    const resolve = (file, cwd) => (typeof file === "string" && file ? byAbsolute.get(path.resolve(cwd || root, file)) : undefined);

    /** A `Read` or `Grep` targets one file; only a `Read` without a range reads it whole. */
    function fileHit(file, cwd, whole) {
        const target = resolve(file, cwd);
        return target ? [{ target, whole }] : [];
    }

    /** A Bash command targets every denied file it prints from. */
    function bashHits(command, cwd) {
        if (typeof command !== "string" || !command) return [];
        const reads = bashReads(command, cwd || root);
        const named = targets.filter((target) => reads.has(target.absolute));
        if (named.length === 0) return [];
        const whole = new Set(bashWholeFileReads(command, cwd || root));
        // One result for the whole command: with several denied files in it, each takes an equal share.
        return named.map((target) => ({ target, whole: whole.has(target.absolute), share: named.length, bash: true }));
    }

    /** The files one tool call targets, each with whether the call reads it whole. */
    function hitsOf(block, cwd) {
        const input = isObject(block.input) ? block.input : {};
        if (block.name === "Read") return fileHit(input.file_path, cwd, isWholeRead(input));
        if (block.name === "Grep") return fileHit(input.path, cwd, false);
        return block.name === "Bash" ? bashHits(input.command, cwd) : [];
    }

    /**
     * Is this errored result the gate's denial of a file its own call targeted? Then note when, and
     * answer true. The gate's text alone is not enough: another command's error can quote it.
     */
    function noteDenial(block, hits, at) {
        const text = resultText(block.content);
        if (!text.includes(DENIAL_MARK)) return false;
        const denied = hits.filter(({ target }) => text.includes(`${DENIAL_MARK}${target.rel} `));
        for (const { target } of denied) {
            // The first denial is the one that counts: the gate denies a file once per session.
            if (!(target.deniedAt <= at)) target.deniedAt = at;
        }
        return denied.length > 0;
    }

    /** A tool call of the assistant: remember it when it targets a denied file. */
    function noteCall(block, cwd) {
        if (block.type !== "tool_use" || typeof block.id !== "string") return;
        const hits = hitsOf(block, cwd);
        if (hits.length) pending.set(block.id, hits);
    }

    /** Did this errored result deliver anything? A failed `Read`/`Grep` did not; a failed Bash command did, unless it never ran. */
    function delivered(block, hits) {
        if (!block.is_error) return true;
        return Boolean(hits[0].bash) && !NEVER_RAN.test(resultText(block.content));
    }

    /**
     * A tool result of a call that targeted a denied file: the gate's denial, or a read that counts
     * once. An errored result never counts as a whole read: what it printed is not known to be the file.
     */
    function noteResult(block, at) {
        if (block.type !== "tool_result" || !Number.isFinite(at)) return;
        const hits = pending.get(block.tool_use_id);
        if (!hits || counted.has(block.tool_use_id)) return;
        if (block.is_error && noteDenial(block, hits, at)) return;
        if (!delivered(block, hits)) return;
        counted.add(block.tool_use_id);
        const chars = resultChars(block.content);
        for (const { target, whole, share = 1 } of hits) {
            target.reads.push({ at, chars: Math.ceil(chars / share), whole: whole && !block.is_error });
        }
    }

    return {
        add(line) {
            const entry = entryOf(line, sessionId);
            if (!entry) return;
            const at = Date.parse(entry.timestamp);
            for (const block of entry.message.content.filter(isObject)) {
                if (entry.type === "assistant") noteCall(block, typeof entry.cwd === "string" ? entry.cwd : undefined);
                else noteResult(block, at);
            }
        },
        /**
         * One row per file whose denial is in the transcript.
         * @returns {Array<{ path: string, chars: number, reads: number, wholeRead: boolean }>}
         */
        followups() {
            return targets
                .filter((target) => Number.isFinite(target.deniedAt) && target.rel.length <= MAX_PATH_CHARS)
                .map((target) => {
                    const after = target.reads.filter((read) => read.at >= target.deniedAt);
                    return {
                        path: target.rel,
                        chars: after.reduce((sum, read) => sum + read.chars, 0),
                        reads: after.length,
                        wholeRead: after.some((read) => read.whole),
                    };
                });
        },
    };
}

/** Feeds one file to the collector, line by line (a transcript can be hundreds of MB). */
async function readInto(collector, file, fsImpl = fs) {
    const input = fsImpl.createReadStream(file, { encoding: "utf8" });
    const lines = readline.createInterface({ input, crlfDelay: Infinity });
    for await (const line of lines) collector.add(line);
}

/**
 * What the agent read, after the denial, of each file the gate denied in this session.
 * @param {string} transcriptPath - the main agent's `.jsonl`
 * @param {string} sessionId
 * @param {{ root: string, files: string[], subagents?: boolean }} denied - the project root, the denied
 *   files, and whether the gate acts on subagents too (then their transcripts count)
 * @param {{ fs?: object }} [deps]
 * @returns {Promise<Array<{ path: string, chars: number, reads: number, wholeRead: boolean }>>}
 */
async function followupsOf(transcriptPath, sessionId, { root, files, subagents = false }, deps = {}) {
    if (!Array.isArray(files) || files.length === 0) return [];
    const fsImpl = deps.fs || fs;
    const collector = createCollector(sessionId, { root, files });
    // A subagent the gate does not act on reads the file with or without a denial: not a follow-up.
    for (const file of subagents ? transcriptFiles(transcriptPath, fsImpl) : [transcriptPath]) {
        try {
            await readInto(collector, file, fsImpl);
        } catch {
            // unreadable file: the others still count
        }
    }
    return collector.followups();
}

module.exports = { followupsOf, createCollector, resultChars, bashReads, MAX_FOLLOWUPS };
