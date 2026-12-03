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
//     the file among its arguments, resolved against the command's directory (an earlier `cd` in
//     the same command is followed), and its output is not redirected to a file. Flags are not
//     interpreted: in doubt, the file counts as read. A Bash result counts even when the command
//     failed (its output still reached the model), but not as a whole read, and not when the
//     command never ran (blocked by a hook, refused, interrupted);
//   · a read is WHOLE only when all of this holds: it asked for the whole file (a `Read` without
//     a range, or a Bash command that is ONE plain call printing ONE file as it is: `cat f`,
//     `less f` or `more f`, with no quote, no shell syntax, no flag and no `..` in the path), the
//     gate's own rule agrees, and the result is about as large as the file was at the denial or
//     is now, whichever is larger (a client that cuts a long output delivered less; a `Read`
//     result is compared without its line numbers and the client's notices; without the size
//     at the denial nothing is whole). The server never takes that mark back, so
//     any doubt leaves it off: `wc -l f && cat f`, `sudo cat f`, `cat "f"`, `cat -n f`, `nl f` or
//     `bat f` count their characters, but not as whole. A command sent to the background
//     is not counted: its result is a notice;
//   · known blind spots. Not seen (the net saving comes out high): a file reached through a
//     variable, a glob, `xargs`, a script, a command substitution (`echo $(cat f)`, backticks) or
//     a command outside the list (`git diff`, `tac`, `jq`, `diff`); output sent to a device
//     (`cat f > /dev/stdout`); a command after a single `&` (`sleep 1 & cat f`); a word in
//     `$'…'` quotes with an escaped quote in it; a command behind a shell keyword or in braces (`if … then cat f`, `! grep x f`,
//     `{ cat f; }`) or behind a prefix with flags (`sudo -u x cat f`); a search over a directory
//     (`Grep`, `grep -r x dir/`); a command longer than 64 KB, or what comes after its 200th
//     `cd` or after a `cd` to a path longer than 4096 characters; and a `cd` inside the branches
//     of a `case`, or a `case` this module does not recognise as one. Counted though not a read
//     of the file, or not caused by the denial (it comes out low, which is the side this module
//     errs on): a search FOR the file's name (`grep -rn a.js docs/`), the file as a flag's value
//     or as a pattern file (`grep -f a.js other`), a partial read sent in the same turn as the
//     denied one, and the whole output of a command line that reads the file and also does
//     something else (`sed -n 1,5p a.js && npm test`);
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
const { bashWholeFileReads, splitOutsideQuotes, STDOUT_REDIRECT } = require("./read-gate");

// An errored Bash result that says the command never ran: a hook blocked it, the person refused
// the permission, or the turn was interrupted. Nothing was read. Only at the START of the text: a
// command's real output can contain these words. All but the first are the client's own wording
// and may change: a miss counts one read of the size of that short message.
const NEVER_RAN = /^\s*(<tool_use_error>\s*)?(PreToolUse:|The user doesn't want to proceed|\[Request interrupted|Permission (to use|for this) |Cancelled: )/;

// The server takes at most this many files in one report; more go in further reports.
const MAX_FOLLOWUPS = 100;
// The server refuses a whole report for one path above this (the gate's own report has the same limit).
const MAX_PATH_CHARS = 1024;
// A longer Bash command is not read: following thousands of `cd` grows with the square of its length.
const MAX_COMMAND_CHARS = 64 * 1024;
const MAX_CD_MOVES = 200;
// A directory longer than any real path: resolving every argument against it is not worth the time.
const MAX_DIR_CHARS = 4096;
// `case WORD in` where a command starts: at the start of a segment, after the `(` of a subshell or
// behind `do`/`then`/`else`. As an argument (`echo case x in y`) it is only words.
// The word may be gone by the time this runs (`case "$x" in` loses its quoted word).
const CASE_START = /^[\s(]*(?:(?:do|then|else)\s+)?case\s+(?:\S+\s+)?in(?:\s|$)/;
const CASE_END = /(?:^|[\s;])esac(?:$|[\s;)])/;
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
// A word of the shell: quoted pieces may sit in the middle of it (`-d" "`, `"sub/"a.js`), and a
// backslash takes the next character literally (`\"` opens no string).
const SHELL_TOKEN = /(?:\\[\s\S]|'[^']*'|"(?:\\[\s\S]|[^"\\])*"|[^\s'"\\])+/g;
// `\`+newline to drop (group 1: an escape or a single-quoted string to keep; group 2: a double-quoted string).
const LINE_JOIN = /\\\n|(\\[\s\S]|'[^']*')|("(?:\\[\s\S]|[^"\\])*")/g;
const INNER_JOIN = /\\\n|(\\[\s\S])/g;
// The pieces of a word: an escaped character, a single-quoted string, a double-quoted one.
const WORD_PIECE = /\\([\s\S])|'([^']*)'|"((?:\\[\s\S]|[^"\\])*)"/g;
// A redirect token (`2>`, `>>`, `<`), with or without its target glued on.
const REDIRECT = /^\d*[<>]|^&>/;
const BARE_REDIRECT = /^\d*[<>]+&?$|^&>$/;

/** The word as the shell hands it over: quotes gone, escaped characters as themselves. */
const unquote = (token) =>
    token.replace(WORD_PIECE, (_all, escaped, single, double) => escaped ?? single ?? double.replace(/\\([\s\S])/g, "$1"));

/**
 * The words of a stage, and whether one written WITHOUT quotes sends the output to a file. A quoted
 * word that looks like a redirect (`grep ">" f`) is a plain word: it gets a `./` in front, so no
 * later step takes it for a redirect.
 */
function stageOf(stage) {
    // A backslash at the end of a line joins it to the next, as in the shell. Done here, after the
    // command was split outside quotes, comments and heredocs. An escaped character and a
    // single-quoted string are kept as they are; inside a double-quoted string the join applies too.
    const joined = stage.replace(LINE_JOIN, (_match, keep, double) => (double ? double.replace(INNER_JOIN, (_m, kept) => kept ?? "") : keep ?? ""));
    const tokens = joined.trim().match(SHELL_TOKEN) || [];
    const toFile = tokens.some((token) => STDOUT_REDIRECT.test(token));
    // A redirect is one only as written: with a quote or a backslash in it, the same characters are a plain word.
    const plain = (token) => (!REDIRECT.test(token) && REDIRECT.test(unquote(token)) ? `./${unquote(token)}` : unquote(token));
    return { words: tokens.map(plain), toFile };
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

/** A redirect at `args[i]`: the file it reads from stdin (`< f`, `<f`), if any, and the words it takes. */
function redirectOf(args, i) {
    if (INPUT_REDIRECT_PREFIX.test(args[i])) {
        const glued = args[i].replace(INPUT_REDIRECT_PREFIX, "");
        return glued ? { reads: glued, words: 1 } : { reads: args[i + 1], words: 2 };
    }
    return { reads: undefined, words: BARE_REDIRECT.test(args[i]) ? 2 : 1 };
}

/**
 * The arguments of a printing command that may be files it reads: every word that is not a flag
 * and not the target of a redirect. Flags are NOT interpreted: which word is the pattern of a
 * `grep`, or the value of a flag, depends on each tool's own rules, and guessing them lost real
 * reads. So a pattern or a flag's value counts as a file too, which only matters when it is the
 * denied file's own path (`grep -rn a.js docs/`): in doubt, the file counts as read.
 */
function fileArgs(args) {
    const files = [];
    let flagsOver = false;
    for (let i = 0; i < args.length; ) {
        const arg = args[i];
        if (REDIRECT.test(arg)) {
            const redirect = redirectOf(args, i);
            files.push(redirect.reads);
            i += redirect.words;
            continue;
        }
        if (arg === "--" && !flagsOver) flagsOver = true;
        else if (flagsOver || !arg.startsWith("-")) files.push(arg);
        i += 1;
    }
    return files.filter(Boolean);
}

/** The paths one pipeline stage prints from. */
function stageReads(stageWords, dir) {
    const { command, args } = commandOf(stageWords);
    if (!PRINTING_COMMANDS.has(command)) return [];
    // `sed -i` rewrites the file in place and prints nothing.
    if (command === "sed" && args.some((arg) => /^-[a-zA-Z]*i|^--in-place/.test(arg))) return [];
    return fileArgs(args).map((arg) => path.resolve(dir, arg));
}

/** A command's text without what is literal in it: escaped characters first, then quoted strings. */
const withoutLiterals = (text) => text.replace(/\\[\s\S]/g, "").replace(/'[^']*'|"[^"]*"/g, "");

const count = (text, char) => text.split(char).length - 1;

// Commands that print a file as it is, byte for byte. Narrower than the gate's own list on purpose:
// `nl` adds line numbers and `bat` may add colours or decorations (its config decides), which make
// a cut output look as large as the file.
const PLAIN_PRINTERS = new Set(["cat", "less", "more"]);
// Anything that makes a command more than one plain call written in plain words: a separator, a
// pipe, a group, a redirect, a substitution, a variable, a comment, an escape, a quote, a glob or
// a tilde (the shell may open another file), and any character that is not printable ASCII (a
// line break, a tab-like or no-break space).
const NOT_PLAIN = /[;&|()<>`$#{}\\'"*?[\]~]|[^\x20-\x7e]/;
/**
 * Is this command ONE plain call that prints ONE file as it is: `cat f`, `less f` or `more f`?
 * Only then may a Bash read be reported as whole. The server never takes that mark back, so the
 * rule says what is allowed, not what is forbidden: any other shape (a quote, a flag, two files)
 * counts its characters without the mark.
 */
function isPlainWholeRead(command) {
    if (NOT_PLAIN.test(command)) return false;
    const [name, ...args] = command.trim().split(/ +/);
    // No flag at all: every flag either prints a part of the file or adds characters to it.
    // And no `..` in the path: resolved here it may name another file than the one the system opens.
    return PLAIN_PRINTERS.has(name) && args.length === 1 && !/^[-+]/.test(args[0]) && !args[0].includes("..");
}

// A read is whole only if what it delivered is about as large as the file: a client that cuts a
// long output, or a flag that prints a part, delivers less. The file may have changed a little
// since the read, hence the margin.
const WHOLE_SHARE = 0.9;

/**
 * How many groups a segment opens and leaves open, and how many earlier ones it closes. A subshell
 * `( … )` and a command substitution `$( … )` count alike: a `cd` inside either ends with it. A
 * group opened and closed inside a segment that is not itself a group (`cd $(pwd)/sub`) is only an
 * argument: it changes nothing. Inside `case … esac` a `)` ends a pattern and closes no group.
 * @param {string} pipeline - one segment of the command
 * @param {boolean} inCase - whether an earlier segment opened a `case` that is still open
 * @returns {{ opens: number, closes: number, inCase: boolean }} `inCase` for the next segment
 */
function groupsOf(pipeline, inCase) {
    const bare = withoutLiterals(pipeline).trim();
    const started = inCase ? null : CASE_START.exec(bare);
    const from = caseStart(bare, inCase, started);
    const ended = CASE_END.exec(bare.slice(from));
    const to = ended ? from + ended.index + ended[0].indexOf("esac") + "esac".length : bare.length;
    const outside = bare.slice(0, from) + bare.slice(to);
    const inside = bare.slice(from, to);
    const opens = count(outside, "(") + count(inside, "(");
    const closes = count(outside, ")") + Math.min(count(inside, ")"), count(inside, "("));
    const inner = bare.startsWith("(") ? 0 : Math.min(opens, closes);
    return { opens: opens - inner, closes: closes - inner, inCase: (inCase || Boolean(started)) && !ended };
}

/** Where the `case` part of a segment starts: at once when one is open, at the word `case`, or nowhere. */
function caseStart(bare, inCase, started) {
    if (inCase) return 0;
    return started ? started.index + started[0].indexOf("case") : bare.length;
}

/** The directory after a segment: a leading `cd` moves it. */
function afterCd(firstStage, dir) {
    const { command, args } = commandOf(firstStage.words);
    return command === "cd" ? path.resolve(dir, args[0] || ".") : dir;
}

/** The paths a pipeline prints from: none when its output goes to a file. */
function pipelineReads(stages, dir) {
    if (stages[stages.length - 1].toFile) return [];
    return stages.flatMap((stage) => stageReads(stage.words, dir));
}

/**
 * The absolute paths a Bash command prints content from. An earlier `cd` in the same command is
 * followed, and a `cd` inside a subshell or a `$( … )` ends with it. A pipeline whose output goes to a file
 * prints nothing to the model. A command above MAX_COMMAND_CHARS is not read at all, and one is
 * read only up to its MAX_CD_MOVES-th `cd`.
 * @param {string} command
 * @param {string} cwd - directory where the command starts
 * @returns {Set<string>}
 */
function bashReads(command, cwd) {
    const found = new Set();
    if (typeof command !== "string" || !command || command.length > MAX_COMMAND_CHARS) return found;
    const walk = { dir: cwd, moves: 0, inCase: false, outer: [] }; // `outer`: where to return when each open group closes
    for (const pipeline of splitOutsideQuotes(command, ["&&", "||", ";", "\n"])) {
        const { closes } = enterGroups(walk, pipeline);
        const stages = splitOutsideQuotes(pipeline, ["|"]).map(stageOf);
        // Resolving a directory that keeps growing is quadratic: past MAX_CD_MOVES the rest is not read.
        if (!moveTo(walk, afterCd(stages[0], walk.dir))) break;
        pipelineReads(stages, walk.dir).forEach((file) => found.add(file));
        // Leaving `closes` groups returns to the directory of the outermost one left.
        const left = walk.outer.splice(Math.max(0, walk.outer.length - closes));
        if (left.length) [walk.dir] = left;
    }
    return found;
}

/** Notes the groups a segment opens (each remembers the directory it started in) and the `case` it is in. */
function enterGroups(walk, pipeline) {
    const counted = groupsOf(pipeline, walk.inCase);
    walk.inCase = counted.inCase;
    walk.outer.push(...Array(counted.opens).fill(walk.dir));
    return counted;
}

/** Moves the walk to `next`; false once the command has changed directory too many times, or to an absurd path. */
function moveTo(walk, next) {
    if (next !== walk.dir) walk.moves += 1;
    if (walk.moves > MAX_CD_MOVES || next.length > MAX_DIR_CHARS) return false;
    walk.dir = next;
    return true;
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

/** The file's size now; 0 when it cannot be learned. */
function fileSize(absolute) {
    try {
        return fs.statSync(absolute).size;
    } catch {
        return 0;
    }
}

/**
 * What "the whole file" means for a denied file: the larger of its size at the denial (as the gate
 * recorded it) and its size now, so a file that shrank or was emptied since does not make a slice
 * look whole. Without the size at the denial (a gate that recorded none, or a failed write),
 * nothing read of the file is called whole.
 */
function wholeSize(target, sizeOf) {
    // No size at the denial: the size now says nothing about the file that was read.
    if (!(target.deniedSize > 0)) return Infinity;
    const now = Number(sizeOf(target.absolute));
    return Math.max(target.deniedSize, Number.isFinite(now) ? now : 0);
}

const NOTICE_OPEN = "<system-reminder>";
const NOTICE_CLOSE = "</system-reminder>";

/** The text without the client's notices (`<system-reminder>…</system-reminder>`); one that never closes stays. */
function withoutNotices(text) {
    let out = "";
    let from = 0;
    for (;;) {
        const open = text.indexOf(NOTICE_OPEN, from);
        const close = open < 0 ? -1 : text.indexOf(NOTICE_CLOSE, open);
        if (close < 0) return out + text.slice(from);
        out += text.slice(from, open);
        from = close + NOTICE_CLOSE.length;
    }
}

/**
 * How much of a `Read` result is the file: without the client's notices and without the line
 * numbers. A result of several lines with no line number this module knows counts as nothing: the
 * format changed, and a size that cannot be trusted marks no whole read.
 */
function readBody(text) {
    const content = withoutNotices(text);
    const numbers = lineNumberChars(content);
    return numbers === 0 && content.includes("\n") ? 0 : content.length - numbers;
}

/** The characters a `Read` result spends on line numbers (`   12→` or `12<tab>` at each line's start). */
function lineNumberChars(text) {
    let total = 0;
    for (const match of text.matchAll(/^[ \t]*\d+(?:→|\t)/gm)) total += match[0].length;
    return total;
}

/**
 * Collects, for a set of denied files, the denial of each and the reads that target it.
 * @param {string} sessionId - only lines of this session count
 * @param {{ root: string, files: string[], sizes?: object, sizeOf?: Function }} opts - the project
 *   root, the denied files (relative paths), the size each had at its denial (`{ path: bytes }`)
 *   and, for tests, how to learn a file's size now
 */
function createCollector(sessionId, { root, files, sizes, sizeOf = fileSize }) {
    const sizeAtDenial = (rel) => (sizes && Object.prototype.hasOwnProperty.call(sizes, rel) ? sizes[rel] : undefined);
    const targets = files.map((rel) => ({ rel, absolute: path.resolve(root, rel), deniedSize: sizeAtDenial(rel), deniedAt: NaN, reads: [] }));
    const byAbsolute = new Map(targets.map((target) => [target.absolute, target]));
    const pending = new Map(); // tool_use id → [{ target, whole }]
    const counted = new Set(); // tool_use ids whose result already counted

    const resolve = (file, cwd) => (typeof file === "string" && file ? byAbsolute.get(path.resolve(cwd || root, file)) : undefined);

    /** A `Read` or `Grep` targets one file; only a `Read` without a range reads it whole. */
    function fileHit(file, cwd, whole) {
        const target = resolve(file, cwd);
        return target ? [{ target, whole }] : [];
    }

    /**
     * A Bash command targets every denied file it prints from. Whether it reads one WHOLE is the
     * gate's own answer (`bashWholeFileReads`), and only for one plain call (`isPlainWholeRead`).
     */
    function bashHits(command, cwd) {
        const reads = bashReads(command, cwd || root);
        const named = targets.filter((target) => reads.has(target.absolute));
        if (named.length === 0) return [];
        const whole = new Set(isPlainWholeRead(command) ? bashWholeFileReads(command, cwd || root) : []);
        // One result for the whole command: with several denied files in it, each takes an equal share.
        return named.map((target) => ({ target, whole: whole.has(target.absolute), share: named.length, bash: true }));
    }

    /** The files one tool call targets, each with whether the call reads it whole. */
    function hitsOf(block, cwd) {
        const input = isObject(block.input) ? block.input : {};
        if (block.name === "Read") return fileHit(input.file_path, cwd, isWholeRead(input));
        if (block.name === "Grep") return fileHit(input.path, cwd, false);
        if (block.name !== "Bash") return [];
        // A command sent to the background answers with a notice, not with what it printed: the
        // call is kept (the gate may deny it), its result is not a read.
        return bashHits(input.command, cwd).map((hit) => ({ ...hit, background: Boolean(input.run_in_background) }));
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
        if (hits[0].background) return false;
        if (!block.is_error) return true;
        return Boolean(hits[0].bash) && !NEVER_RAN.test(resultText(block.content));
    }

    /** The size of a result, and its `body`: what a whole read is compared with the file by (a `Read` result without its line numbers). */
    function sizesOf(block, hits) {
        const chars = resultChars(block.content);
        // Only a read that claims the whole file is compared with it: a slice needs no body.
        const claimsWhole = !hits[0].bash && hits.some((hit) => hit.whole);
        return { chars, body: claimsWhole ? readBody(resultText(block.content)) : chars };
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
        const { chars, body } = sizesOf(block, hits);
        for (const { target, whole, share = 1 } of hits) {
            target.reads.push({ at, chars: Math.ceil(chars / share), body, whole: whole && !block.is_error });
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
                    // Asked for only when a read claims the whole file.
                    const large = after.some((read) => read.whole) ? WHOLE_SHARE * wholeSize(target, sizeOf) : Infinity;
                    return {
                        path: target.rel,
                        chars: after.reduce((sum, read) => sum + read.chars, 0),
                        reads: after.length,
                        wholeRead: after.some((read) => read.whole && read.body >= large),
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
 * @param {{ root: string, files: string[], sizes?: object, subagents?: boolean }} denied - the project
 *   root, the denied files, the size each had at its denial, and whether the gate acts on
 *   subagents too (then their transcripts count)
 * @param {{ fs?: object, sizeOf?: Function }} [deps]
 * @returns {Promise<Array<{ path: string, chars: number, reads: number, wholeRead: boolean }>>}
 */
async function followupsOf(transcriptPath, sessionId, { root, files, sizes, subagents = false }, deps = {}) {
    if (!Array.isArray(files) || files.length === 0) return [];
    const fsImpl = deps.fs || fs;
    const collector = createCollector(sessionId, { root, files, sizes, sizeOf: deps.sizeOf });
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
