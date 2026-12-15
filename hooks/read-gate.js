#!/usr/bin/env node
"use strict";
// READ GATE (PreToolUse on Read) — where Khala starts to SAVE tokens instead of adding them.
//
// The 2026-10-16 benchmark was a tie: Khala added context and removed no reads at all. claude-mem
// saves by doing the opposite — when the agent is about to read a whole large file, it DENIES the
// read and hands over something smaller instead. This hook is Khala's version.
//
// It denies the `Read` ONLY when all of this holds (when in doubt, it lets the read through):
//   · the whole file is read (no `offset` > 1 and no `limit`) — a slice always passes;
//   · main agent (a subagent reads freely);
//   · the file is inside the project and at least KHALA_READ_GATE_MIN_BYTES long (32 KB by default) (a small file is cheap to read);
//   · there is something to hand over instead: the file's MAP (JS, TS, Python) or observations
//     whose newest is LATER than the file's last change. Until 0.7.11 memory was required, and the
//     gate almost never acted: few large files had observations, and any edit, checkout or pull
//     makes them older than the file. Stale observations are never shown;
//   · it is the first time in this session — repeating the same Read passes (the escape hatch, for
//     example before an Edit, which requires the file to have been read).
//
// On by default; KHALA_READ_GATE=0 turns it off. Network failure, timeout, malformed response →
// let the read through. A Read can never fail because of memory.
//
// When the org runs the control group (read-gate-arm.js), a session drawn into it goes through
// the same steps and is not denied: the file is only noted, to compare the two groups.
//
// Native modules only (the hooks/ directory has no node_modules).

const fs = require("fs");
const path = require("path");
const { positiveIntEnv } = require("./env-int");
const capture = require("./session-capture");
const { runNoting } = require("./usage-deliveries");
const sessionSeen = require("./session-seen");
const { toRelative, projectRoot } = require("./session-files");
const { projectOfFile } = require("./session-repos");
const { outline, formatOutline, hasOutline } = require("./file-outline");
const barState = require("./bar-state");
const { cleanLine } = require("./sanitize");
const memorySettings = require("./memory-settings");
const { armOf, ARMS, GATE_SEEN_KIND, SIZES_KIND, WOULD_KIND } = require("./read-gate-arm");
const memoryArm = require("./memory-arm");
const audit = require("./audit-log");
const { isProjectBlocked, isRestrictedResponse, markRestricted } = require("./project-access");

// The agent is idle waiting for the tool: a slow lookup is worse than none.
// Read when used, not when the module loads: the `.env` fallback fills `process.env` only
// after every module is required, and a value set there must still apply.
const DEFAULT_REQUEST_TIMEOUT_MS = 2000;
// The savings report runs after the denial is written, but Claude Code waits for the hook process
// to exit: a short cap of its own keeps it from holding the turn. A report cut short is only a
// saving the console does not count; the bar still does.
const REPORT_TIMEOUT_MS = 750;
// Why the server did not count a saving (`POST /metrics/read-gate`). Only these labels reach the
// audit trail: anything else in the body is dropped, never written.
const REPORT_REASONS = new Set(["notCovered", "dailyLimit", "duplicate"]);
// The hook's timeout in hooks.json is 5 s, and it includes starting Node. The lookup never takes
// more than what is left after the report and that start, whatever KHALA_READ_GATE_TIMEOUT_MS says:
// a hook killed by the timeout would lose a denial the bar and session-seen already counted.
const HOOK_BUDGET_MS = 5000;
const STARTUP_MARGIN_MS = 1200;
// The audit line after the report (one small synchronous append, see audit-log.js).
const AUDIT_MARGIN_MS = 50;
const MAX_LOOKUP_MS = HOOK_BUDGET_MS - REPORT_TIMEOUT_MS - AUDIT_MARGIN_MS - STARTUP_MARGIN_MS;
const requestTimeoutMs = () =>
    Math.min(positiveIntEnv("KHALA_READ_GATE_TIMEOUT_MS", DEFAULT_REQUEST_TIMEOUT_MS), MAX_LOOKUP_MS);
// Below this, DENYING COSTS MORE than reading. Measured 2026-10-16: every denial forces at least
// one extra tool turn, and every turn resends the whole context (~50–70 thousand tokens, even
// cached). On a 17.6 KB file (~5 thousand tokens) the denied runs got LONGER
// (`cat → denied → sed → cat`). It is the same cutoff as claude-mem (32 KB) — now with the reason.
const DEFAULT_MIN_BYTES = 32768;
const minBytes = () => positiveIntEnv("KHALA_READ_GATE_MIN_BYTES", DEFAULT_MIN_BYTES);
// A map that does not guide is only an extra turn. It goes only with at least this many symbols and
// when no single symbol spans more than half of the file (a test file with one giant `describe`).
const MIN_MAP_SYMBOLS = 3;
const MAX_SYMBOL_SHARE = 0.5;
// Generated code: a map of it does not help, and reading slices of it neither.
const GENERATED_DIRS = new Set(["node_modules", "dist", "build", "vendor", "coverage", ".next"]);
// Average characters per line above which a file is minified (one huge line has no useful map).
const MINIFIED_LINE_CHARS = 300;
// The map is built from the file in memory: above this size the hook does not read it.
const MAX_MAP_BYTES = 1024 * 1024;
// How many observations go into the deny reason.
const MAX_SHOWN = 5;
// Caps for each observation line in the deny reason (characters).
const PREVIEW_MAX = 240;
const TYPE_MAX = 40;
const TITLE_MAX = 200;
// The token ruler used across Khala (hooks/session-start.js and the API).
const CHARS_PER_TOKEN = 3.5;

/**
 * On by default. `KHALA_READ_GATE` on the machine wins (`0` off, `1` on); without it, the org's
 * setting saved at session start for this account (`memory-settings.js`).
 * @param {object} env
 * @param {({ url: string, apiKey: string }|null)} [auth]
 */
function isEnabled(env, auth = null) {
    return memorySettings.isOn("readGate", env, auth);
}

/**
 * A subagent reads without the gate, unless `KHALA_READ_GATE_SUBAGENTS=1`. Not measured: every
 * denial costs at least one extra turn, and that cost has not been worked out for a subagent.
 * @param {object} event
 * @param {{ subagents?: boolean }} [opts]
 * @returns {boolean}
 */
function skipsAgent(event, { subagents = false } = {}) {
    return Boolean(event.agent_id) && !subagents;
}

/**
 * Is the request a read of the WHOLE file, by the main agent (or a subagent, when enabled)?
 * @param {object} event - the PreToolUse event
 * @param {{ subagents?: boolean }} [opts]
 * @returns {boolean}
 */
function isFullFileRead(event, opts = {}) {
    if (!event || event.tool_name !== "Read" || skipsAgent(event, opts)) return false;
    const input = event.tool_input || {};
    if (typeof input.file_path !== "string" || !input.file_path) return false;
    const offset = Number(input.offset);
    if (Number.isFinite(offset) && offset > 1) return false;
    return input.limit === undefined || input.limit === null;
}

// Commands that dump the WHOLE FILE. `sed -n A,Bp`, `head`, `tail` and `grep` read a slice —
// which is exactly what the gate wants the agent to do — so they pass.
const WHOLE_FILE_COMMANDS = new Set(["cat", "bat", "less", "more", "nl"]);
// What a command may run beside the read when Prism acts AFTER it (Grok's TUI, where the denial
// replaces the result): commands that change nothing, so replacing their output loses no effect.
// `&` alone (not `&&`, `2>&1` or `&>`), `$(`, a backtick, or a process substitution `<(` / `>(`.
const HIDDEN_COMMANDS = /(?:^|[^&>])&(?![&>])|\$\(|`|[<>]\(/;
const READ_ONLY_COMMANDS = new Set([...WHOLE_FILE_COMMANDS, "cd", "pwd", "ls", "wc", "head", "tail", "file", "stat"]);

/** Splits a shell segment into words, honouring single and double quotes (enough for this). */
function words(segment) {
    return (segment.match(/'[^']*'|"[^"]*"|\S+/g) || []).map((w) => w.replace(/^['"]|['"]$/g, ""));
}

/**
 * Splits a shell command at `separators` that sit OUTSIDE quotes, and drops heredoc bodies.
 *
 * - A newline inside `git commit -m "…"` is part of the message, not a new command.
 * - A backslash escapes the next character (`\"` does not close a string, `\;` is no separator).
 * - A heredoc (`cat > f <<'EOF'` … `EOF`) is data written somewhere: its body is skipped, so a
 *   line inside it such as `cat big.js` never counts as a read. `<<<` (a here-string) and `<<`
 *   inside quotes are not heredocs.
 * @param {string} text
 * @param {string[]} separators - longest first (`&&` before `&`)
 * @returns {string[]}
 */
function splitOutsideQuotes(text, separators) {
    const parts = [];
    const pendingHeredocs = [];
    let current = "";
    for (let i = 0; i < text.length; i += 1) {
        const literal = literalLength(text, i);
        if (literal > 0) {
            current += text.slice(i, i + literal);
            i += literal - 1;
            continue;
        }
        const opaque = opaqueLength(text, i, pendingHeredocs);
        if (opaque > 0) {
            i += opaque - 1;
            continue;
        }
        if (text[i] === "\n" && pendingHeredocs.length) i = skipHeredocBodies(text, i, pendingHeredocs.splice(0));
        const sep = separators.find((candidate) => text.startsWith(candidate, i));
        if (sep) {
            parts.push(current);
            current = "";
            i += sep.length - 1;
        } else if (i < text.length) {
            current += text[i];
        }
    }
    parts.push(current);
    return parts;
}

/**
 * How many characters at `i` are literal text that no separator can split: an escaped character
 * (`\;`) or a whole quoted string (`"a; b"`, `'x'`, with `\"` not closing a double-quoted one).
 * 0 when `i` starts neither. An unclosed quote runs to the end of the text.
 */
function literalLength(text, i) {
    const ch = text[i];
    if (ch === "\\") return Math.min(2, text.length - i);
    // `$(( 1 << n ))` is arithmetic: its `<<` is a shift, not a heredoc.
    if (text.startsWith("$((", i)) {
        const end = text.indexOf("))", i + 3);
        return end === -1 ? text.length - i : end + 2 - i;
    }
    if (ch !== "'" && ch !== '"') return 0;
    for (let j = i + 1; j < text.length; j += 1) {
        if (ch === '"' && text[j] === "\\") j += 1;
        else if (text[j] === ch) return j - i + 1;
    }
    return text.length - i;
}

/**
 * How many characters at `i` are neither kept nor split: a comment (`# don't …` to the end of
 * the line — its quote opens nothing, its words run nothing) or a heredoc operator, whose
 * delimiter is queued in `pendingHeredocs` so the body is skipped at the next newline.
 * 0 when `i` starts neither.
 */
function opaqueLength(text, i, pendingHeredocs) {
    if (startsComment(text, i)) {
        const end = text.indexOf("\n", i);
        return (end === -1 ? text.length : end) - i;
    }
    const heredoc = heredocAt(text, i);
    if (!heredoc) return 0;
    pendingHeredocs.push(heredoc.delimiter);
    return heredoc.length;
}

/** True when a shell comment starts at `i`: a `#` at the start of a word. */
function startsComment(text, i) {
    return text[i] === "#" && (i === 0 || /\s/.test(text[i - 1]));
}

/** A heredoc operator at `i` (`<<EOF`, `<<-'EOF'`), or null. `<<<` is a here-string, not one. */
function heredocAt(text, i) {
    if (text[i] !== "<" || text[i - 1] === "<" || text[i + 2] === "<") return null;
    const match = /^<<-?[ \t]*(['"]?)([A-Za-z_][A-Za-z0-9_]*)\1/.exec(text.slice(i, i + 80));
    return match ? { delimiter: match[2], length: match[0].length } : null;
}

/**
 * Skips the bodies of the heredocs opened on the line that ends at `newlineAt`, one delimiter
 * after the other. Returns the index of the newline that ends the last delimiter line (or the
 * end of the text when a body is never closed).
 */
function skipHeredocBodies(text, newlineAt, delimiters) {
    let at = newlineAt;
    for (const delimiter of delimiters) {
        const closing = new RegExp(`\\n[ \\t]*${delimiter}[ \\t]*(?=\\n|$)`, "g");
        closing.lastIndex = at;
        const found = closing.exec(text);
        if (!found) return text.length;
        at = found.index + found[0].length;
    }
    return at;
}

// A redirect of standard output to a FILE (`> f`, `>> f`, `1> f`, `&> f`): the output does not
// reach the agent. `2>` only moves the errors, and `>&2` / `1>&2` move the output to another
// stream the agent still sees: neither counts.
const STDOUT_REDIRECT = /^(?:1|&)?>>?(?!&)/;
// An input redirect (`< f`, `<f`, `0< f`): the command reads the WHOLE file from stdin.
const INPUT_REDIRECT = /^0?<(?![<&])/;
// Any redirect token (`<`, `2>`, `>>`), with or without its target glued on.
const REDIRECT_TOKEN = /^\d*[<>]|^&>/;

/**
 * The files one pipeline stage hands WHOLE to the agent, or [] when the stage redirects its
 * standard output elsewhere.
 * @param {string[]} stageWords
 * @returns {string[]}
 */
function wholeFileArgs(stageWords) {
    const [cmd, ...args] = stageWords;
    if (!WHOLE_FILE_COMMANDS.has(cmd)) return [];
    if (args.some((arg) => STDOUT_REDIRECT.test(arg))) return [];
    const files = [];
    for (let i = 0; i < args.length; ) {
        const redirect = redirectAt(args, i);
        if (redirect) {
            if (redirect.reads) files.push(redirect.reads);
            i += redirect.words;
            continue;
        }
        if (!args[i].startsWith("-")) files.push(args[i]);
        i += 1;
    }
    return files;
}

/**
 * A redirect at `args[i]`: the file it reads whole (`< f`, `<f`), if any, and how many words it
 * takes (a bare `2>` or `<` takes the next word as its target). null when it is no redirect.
 * @returns {({ reads: (string|undefined), words: number }|null)}
 */
function redirectAt(args, i) {
    const arg = args[i];
    if (INPUT_REDIRECT.test(arg)) {
        const glued = arg.replace(INPUT_REDIRECT, "");
        return glued ? { reads: glued, words: 1 } : { reads: args[i + 1], words: 2 };
    }
    if (!REDIRECT_TOKEN.test(arg)) return null;
    return { reads: undefined, words: /^\d*[<>]+&?$|^&>$/.test(arg) ? 2 : 1 };
}

/**
 * The files a Bash command reads WHOLE (`cat -n X`, `less X`…), already resolved to an absolute
 * path — following an earlier `cd` in the same command. Measured 2026-10-16: in the exploration
 * tasks the agent read EVERY file with `wc -l X && cat -n X`, and the gate, which only watched
 * `Read`, was bypassed in 100% of the runs.
 * @param {string} command
 * @param {string} cwd - directory where the command starts
 * @returns {string[]}
 */
function bashWholeFileReads(command, cwd) {
    if (typeof command !== "string" || !command) return [];
    let dir = cwd;
    const found = [];
    for (const pipeline of splitOutsideQuotes(command, ["&&", "||", ";", "\n"])) {
        const stages = splitOutsideQuotes(pipeline, ["|"]);
        const firstWords = words(stages[0].trim());
        if (firstWords[0] === "cd") dir = path.resolve(dir, firstWords[1] || ".");
        // Only the LAST stage dumps into the agent: `cat X | grep y` reads a slice, not the file.
        for (const file of wholeFileArgs(words(stages[stages.length - 1].trim()))) found.push(path.resolve(dir, file));
    }
    return found;
}

/**
 * Does every command of this shell line only read (READ_ONLY_COMMANDS, each stage of each pipeline)?
 * @param {string} command
 * @returns {boolean}
 */
function onlyReads(command) {
    // A background job (`cat f & npm test`) or a command substitution runs more than the words say.
    if (HIDDEN_COMMANDS.test(command)) return false;
    return splitOutsideQuotes(command, ["&&", "||", ";", "\n"]).every((pipeline) =>
        splitOutsideQuotes(pipeline, ["|"]).every((stage) => {
            const [cmd] = words(stage.trim());
            return cmd === undefined || READ_ONLY_COMMANDS.has(cmd);
        })
    );
}

/**
 * The event's candidate file: the whole `Read`, or the first file a Bash command reads whole.
 * After the call (Grok's TUI: PostToolUse), a failed call is left alone, and a shell line only
 * when all it ran was reading: its output is what the map replaces.
 * @returns {({ file: string, via: "Read"|"Bash" }|null)}
 */
function candidateOf(event, opts = {}) {
    if (!event || skipsAgent(event, opts) || event.hook_event_name === "PostToolUseFailure") return null;
    if (isFullFileRead(event, opts)) return { file: event.tool_input.file_path, via: "Read" };
    return event.tool_name === "Bash" ? bashCandidate(event) : null;
}

/** The first file a Bash command reads whole; after the call, only from a line that only reads. */
function bashCandidate(event) {
    const command = String((event.tool_input || {}).command || "");
    if (event.hook_event_name === "PostToolUse" && !onlyReads(command)) return null;
    const [file] = bashWholeFileReads(command, event.cwd || "");
    return file ? { file, via: "Bash" } : null;
}

// The "already shown in this session" state lives in session-seen.js, shared by the hooks.
const SEEN_KIND = GATE_SEEN_KIND;

/** Where the files already shown in this session are kept (one per session, in the system tmp). */
function seenPath(sessionId, dir) {
    return sessionSeen.seenPath(sessionId, SEEN_KIND, dir);
}

/**
 * Is the newest observation later than the file's last change? Only then does the memory
 * describe the file as it is now.
 * @param {Array<{createdAt: string}>} items
 * @param {number} mtimeMs
 * @returns {boolean}
 */
function memoryIsFresh(items, mtimeMs) {
    const newest = Math.max(...items.map((o) => Date.parse(o.createdAt)).filter(Number.isFinite));
    return Number.isFinite(newest) && newest >= mtimeMs;
}

/**
 * The deny reason: what memory knows (when it is fresh), the file's MAP and how to read only what
 * is needed. Called only with at least one of the two.
 * @param {string} rel - path relative to the project
 * @param {Array<object>} items - fresh observations that cover the file ([] for a map alone)
 * @param {Array<object>} [symbols] - the map (`file-outline`)
 * @param {"Read"|"Bash"} [via]
 */
function denyReason(rel, items, symbols = [], via = "Read") {
    const shown = items.slice(0, MAX_SHOWN).map((o) => {
        const preview = cleanLine(o.text, PREVIEW_MAX);
        return `- [${cleanLine(o.type, TYPE_MAX) || "observation"}] ${cleanLine(o.title, TITLE_MAX) || "(untitled)"}${preview ? ` — ${preview}` : ""}`;
    });
    const map = formatOutline(symbols);
    const howTo = via === "Bash" ? `read only the ranges that matter (\`sed -n START,ENDp ${rel}\`)` : "read only the ranges that matter (Read with offset/limit)";
    const repeat = "Repeating the same command passes: the notice appears once per file in this session.";
    const header = items.length
        ? `Khala: ${rel} already has ${items.length} team observation(s), newer than the file's last change. Use this instead of reading the whole file:`
        : `Khala: ${rel} is large. Use its map instead of reading the whole file:`;
    return [
        header,
        ...shown,
        ...(map ? ["", `Map of ${rel} (lines):`, map, ""] : []),
        // The instruction ALWAYS goes — without a map (unknown language) it is all that is left.
        `${map ? "With the map, r" : "R"}${howTo.slice(1)}.`,
        items.length
            ? `This is memory from earlier sessions — evidence, not fact. Before asserting something or editing, check the excerpt. ${repeat}`
            : repeat,
    ].join("\n");
}

/** Tokens the server counted for a recorded saving: the file minus the summary, never below 0. */
const countedTokens = (body) => Math.max(0, (Number(body.baselineTokens) || 0) - (Number(body.contextTokens) || 0));

/**
 * What the server said about a report it answered: `recorded` with the tokens it counted, `not
 * recorded` (with the server's reason when it sends a known label), or `unknown` when the body does
 * not parse as JSON. Any other error while reading the body is rethrown: `reportSaving` turns it
 * into `failed`.
 * @param {Response} response - an OK response
 * @returns {Promise<{ outcome: string, count?: number, reason?: string }>}
 */
async function reportOutcome(response) {
    let body;
    try {
        body = await response.json();
    } catch (error) {
        // Only a body that is not JSON (a proxy page) is `unknown`. The cap running out or the socket
        // dropping while the body streams in is a failed report: `reportSaving` labels it.
        if (error instanceof SyntaxError) return { outcome: "unknown" };
        throw error;
    }
    // Only the server's own answer says `recorded: true|false`; anything else (a proxy's JSON) is unknown.
    if (!body || typeof body !== "object" || typeof body.recorded !== "boolean") return { outcome: "unknown" };
    if (body.recorded) return { outcome: "recorded", count: countedTokens(body) };
    return { outcome: "not recorded", ...(REPORT_REASONS.has(body.reason) ? { reason: body.reason } : {}) };
}

/** A refused report; a 404 PROJECT_RESTRICTED makes the account forget the project (as session-usage). */
async function refusalOutcome(response, { url, apiKey, projectId }) {
    if (!(await isRestrictedResponse(response))) return { outcome: "rejected" };
    markRestricted(projectId, { url, apiKey });
    return { outcome: "restricted" };
}

/**
 * Tells the server what this denial saved (`POST /metrics/read-gate`), so the console counts it
 * like every other delivery. `delivered` says what replaced the read: for `memory` the server
 * records it only for a file that memory of the org covers; for `map` it needs no observation.
 * The server turns both sizes into tokens itself. The path goes in the body, never in the URL. Never
 * throws: the answer says how it ended, for the audit trail (the bar counts it either way).
 * @param {{ url: string, apiKey: string, projectId: string, file: string, fileBytes: number, summaryChars: number, delivered: ("memory"|"map"), sessionId?: string }} params
 * @returns {Promise<{ outcome: "recorded"|"not recorded"|"unknown"|"rejected"|"restricted"|"failed", status?: number, count?: number, reason?: string, ms: number }>}
 */
async function reportSaving({ url, apiKey, projectId, file, fileBytes, summaryChars, delivered, sessionId }) {
    const started = Date.now();
    try {
        const response = await fetch(`${url.replace(/\/+$/, "")}/metrics/read-gate`, {
            method: "POST",
            headers: { "content-type": "application/json", accept: "application/json", ...capture.buildAuthHeaders({ apiKey }) },
            body: JSON.stringify({ projectId, path: file, fileBytes, summaryChars, delivered, ...(sessionId ? { sessionId } : {}) }),
            signal: AbortSignal.timeout(REPORT_TIMEOUT_MS),
        });
        const result = response.ok ? await reportOutcome(response) : await refusalOutcome(response, { url, apiKey, projectId });
        return { ...result, status: response.status, ms: Date.now() - started };
    } catch (error) {
        return { outcome: "failed", reason: audit.errorLabel(error), ms: Date.now() - started };
    }
}

/** GET /observations/by-file. Any failure → null (let the read through). */
async function fetchByFile({ url, apiKey, projectId, file }) {
    try {
        const query = new URLSearchParams({ projectId, path: file, limit: String(MAX_SHOWN) });
        const response = await fetch(`${url.replace(/\/+$/, "")}/observations/by-file?${query}`, {
            headers: { accept: "application/json", ...capture.buildAuthHeaders({ apiKey }) },
            signal: AbortSignal.timeout(requestTimeoutMs()),
        });
        if (!response.ok) return null;
        const body = await response.json();
        const data = (body && body.data) || [];
        return Array.isArray(data) ? data : null;
    } catch {
        return null;
    }
}

/**
 * Tokens the denial avoided: the whole file minus the summary handed over in its place. An
 * estimate, by the same ruler as the rest of Khala (chars / 3.5; the size in bytes counts as chars).
 * @param {number} fileBytes
 * @param {string} reason - the text that replaces the read
 * @returns {number} ≥ 0
 */
function savedTokens(fileBytes, reason) {
    const file = Math.ceil((Number(fileBytes) || 0) / CHARS_PER_TOKEN);
    const summary = Math.ceil(String(reason || "").length / CHARS_PER_TOKEN);
    return Math.max(0, file - summary);
}

/** Adds what this denial saved to the bar. A failure here never changes the decision. */
function recordForBar(sessionId, projectId, tokens, deps) {
    try {
        (deps.barState || barState).recordSaved(sessionId, { projectId, tokens });
    } catch {
        // the bar loses one number; the denial stands all the same
    }
}

/** Generated or vendored code, by path (`node_modules/`, `dist/`, `*.min.js`…). */
function isGenerated(rel) {
    return rel.split(/[\\/]/).some((part) => GENERATED_DIRS.has(part)) || /\.min\.[cm]?[jt]sx?$/i.test(rel);
}

// A test file's map lies: `describe`/`it` blocks are no symbols, so each helper "spans" every line
// up to the next helper (a 3-line `hit` showed as 29–256). Measured 2026-12-02: 7 of the 11
// map-only denials in the khala repo were test files like that.
const TEST_FILE = /(^|[\\/])(__tests__|__mocks__|tests?|e2e|cypress)[\\/]|\.(test|spec|e2e|cy)\.[cm]?[jt]sx?$|(^|[\\/])test_[^\\/]*\.py$|_test\.py$/i;

/** A test file, by name or folder (`*.test.*`, `*.cy.ts`, `test/`, `cypress/`…): no map for it. */
function isTestFile(rel) {
    return TEST_FILE.test(rel);
}

/** Is the map worth a denial? Enough symbols, and none that swallows half of the file. */
function mapGuides(symbols, lineCount) {
    if (symbols.length < MIN_MAP_SYMBOLS) return false;
    // `widest` covers the symbols left out of the map too (file-outline caps the list at 40). A
    // list without it (a copy) cannot tell, so it gets no map rather than a guess from the 40.
    return typeof symbols.widest === "number" && symbols.widest <= lineCount * MAX_SYMBOL_SHARE;
}

/**
 * The file's map (`file-outline`), or [] when it would not guide: a language without one (decided
 * by the name, before reading), generated code, a test file, a file too big to read here, a minified
 * file, a map with too few symbols, or a file that cannot be read.
 * @param {string} absolute
 * @param {string} rel
 * @param {number} size - bytes
 * @param {object} deps - `readSource` (tests)
 */
function mapOf(absolute, rel, size, deps) {
    if (!hasOutline(rel) || isGenerated(rel) || isTestFile(rel) || size > MAX_MAP_BYTES) return [];
    try {
        const text = (deps.readSource || ((p) => fs.readFileSync(p, "utf8")))(absolute);
        const lineCount = text.split("\n").length;
        if (text.length / lineCount > MINIFIED_LINE_CHARS) return [];
        const symbols = outline(text, rel);
        return mapGuides(symbols, lineCount) ? symbols : [];
    } catch {
        return [];
    }
}

/**
 * What to hand over instead of the read: fresh observations and/or a map that guides (already
 * built, see `run`). null when there is neither (the read goes through). A failed lookup (null) or
 * stale memory hands over nothing from memory; the map may still go.
 * @returns {({ items: Array<object>, symbols: Array<object>, delivered: ("memory"|"map") }|null)}
 */
function handOver(found, symbols, info) {
    const items = found && found.length && memoryIsFresh(found, info.mtimeMs) ? found : [];
    if (items.length === 0 && symbols.length === 0) return null;
    return { items, symbols, delivered: items.length ? "memory" : "map" };
}

/**
 * Is this a session of the memory control group (memory-arm.js)? There the gate hands over the
 * file's map alone, never memory. In doubt, no: the gate behaves as before.
 */
function withoutMemory(sessionId, env, auth, seenOpts, deps) {
    try {
        return (deps.memoryArmOf || memoryArm.memoryArmOf)(sessionId, env, auth, seenOpts) === memoryArm.ARMS.CONTROL;
    } catch {
        return false;
    }
}

/** One audit line for one report (see `audit-log.js`). A failure here never changes the decision. */
function auditReport(result, { sessionId, projectId }, env, deps) {
    try {
        const record = deps.audit || ((entry) => audit.record(entry, env));
        const known = result && typeof result === "object" && typeof result.outcome === "string";
        const { outcome, status, count, reason, ms } = known ? result : { outcome: "failed", reason: "unknown" };
        record({ hook: "read-gate", step: "report", outcome, session: sessionId, project: projectId, status, count, reason, ms });
    } catch {
        // the trail loses one line; the denial stands all the same
    }
}

/**
 * Hook flow. Writes the denial in Claude Code's format, or nothing (lets the read through).
 * @param {object} [env=process.env]
 * @param {{ write: Function }} [out=process.stdout]
 * @param {object} [deps] - `input`, `fetchByFile`, `reportSaving`, `audit`, `stat`, `readFile`, `writeFile`, `stateDir` (tests; the last three go to session-seen), `barState` (bar tests), `memoryArmOf` (tests)
 */
async function run(env = process.env, out = process.stdout, deps = {}) {
    if (capture.isInsideDistill(env)) return;
    const auth = capture.resolveAuth(env);
    if (!auth) return;
    if (!isEnabled(env, auth)) return;
    const seenOpts = { dir: deps.stateDir, readFile: deps.readFile, writeFile: deps.writeFile };
    const stat = deps.stat || fs.statSync;
    try {
        const raw = typeof deps.input === "string" ? deps.input : await capture.readStdin(process.stdin);
        const event = raw ? JSON.parse(raw) : null;
        const candidate = candidateOf(event, { subagents: env.KHALA_READ_GATE_SUBAGENTS === "1" });
        if (!candidate) return;
        const root = projectRoot(event, env);
        const rel = toRelative(candidate.file, root);
        if (!rel) return;
        const info = stat(path.resolve(root, rel));
        if (!info.isFile() || info.size < minBytes()) return;

        // A session of the control group goes through all of this and is not denied: its files are
        // noted in a list of their own, so the two groups can be compared on the files the gate
        // acts on. Asked only for a large file, and decided once per session (read-gate-arm.js).
        const control = armOf(event.session_id, env, auth, seenOpts) === ARMS.CONTROL;
        const seenKind = control ? WOULD_KIND : SEEN_KIND;

        // already shown (or noted) in this session → the repeat passes
        if (sessionSeen.hasSeen(event.session_id, seenKind, rel, seenOpts)) return;

        // The file's own repository: a folder that holds several has no memory of their files.
        // `rel` (what the model sees, and the session state) stays relative to the session's root.
        const { projectId, rel: projectRel } = projectOfFile(path.resolve(root, rel), root, env);
        if (!projectId) return;
        // Restricted project without access: no lookup, no denial, no report (the path never
        // leaves); the read goes through, as when no memory is found.
        if (isProjectBlocked(projectId, { ...auth, store: deps.store })) return;
        // A memory control session gets no memory about the file: no lookup, the map alone may go.
        const found = withoutMemory(event.session_id, env, auth, seenOpts, deps) ? null : await (deps.fetchByFile || fetchByFile)({ ...auth, projectId, file: projectRel });
        // After the lookup, never during it: `mapOf` is synchronous and would eat the lookup's timeout.
        const symbols = mapOf(path.resolve(root, rel), rel, info.size, deps);
        const given = handOver(found, symbols, info);
        if (!given) return; // nothing to hand over: let the read through
        const { items } = given;
        // Control: the gate would have denied here. Note it and let the read through.
        if (control) {
            sessionSeen.markSeen(event.session_id, WOULD_KIND, rel, seenOpts);
            return;
        }
        // Without recording it, the repeat would be denied too and the file would be unreadable: let it through.
        if (!sessionSeen.markSeen(event.session_id, SEEN_KIND, rel, seenOpts)) return;
        const reason = denyReason(rel, items, symbols, candidate.via);
        out.write(
            `${JSON.stringify({
                hookSpecificOutput: {
                    hookEventName: "PreToolUse",
                    permissionDecision: "deny",
                    permissionDecisionReason: reason,
                },
            })}\n`
        );
        // After the denial is written: the denial itself is never held back by this write (the
        // process may still take a moment longer to exit). Best effort: without this record the
        // follow-up reports no read of the file as a whole read.
        sessionSeen.markSeen(event.session_id, SIZES_KIND, `${info.size}:${rel}`, seenOpts);
        recordForBar(event.session_id, projectId, savedTokens(info.size, reason), deps);
        // After the denial is written, under its own short cap (REPORT_TIMEOUT_MS): the process
        // exits only after this, and Claude Code waits for the exit.
        const report = await (deps.reportSaving || reportSaving)({
            ...auth,
            projectId,
            file: projectRel,
            fileBytes: info.size,
            summaryChars: reason.length,
            delivered: given.delivered,
            sessionId: event.session_id,
        });
        auditReport(report, { sessionId: event.session_id, projectId }, env, deps);
    } catch {
        // Silence: let the read through.
    }
}

module.exports = { REPORT_TIMEOUT_MS, AUDIT_MARGIN_MS, MIN_MAP_SYMBOLS, SEEN_KIND, SIZES_KIND, STDOUT_REDIRECT, words, splitOutsideQuotes, onlyReads, mapOf, isEnabled, isFullFileRead, bashWholeFileReads, candidateOf, seenPath, memoryIsFresh, denyReason, fetchByFile, reportSaving, savedTokens, run, MIN_BYTES: DEFAULT_MIN_BYTES, minBytes, requestTimeoutMs, MAX_LOOKUP_MS };

// Direct execution (Claude Code runs `node hooks/read-gate.js`).
if (require.main === module) {
    capture.loadEnvFallback(process.env);
    // The same event also tells the usage report what a Bash call delivered (usage-deliveries.js).
    runNoting(run);
}
