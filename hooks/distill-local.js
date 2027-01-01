"use strict";

// Local distillation: runs the developer's own `claude` CLI (their subscription, flat cost) in
// headless mode over the session transcript and reads back the observations it extracted.
// Any failure returns null so the caller falls back to the server-side inference.
//
// Native modules only (hooks/ has no node_modules).

const fs = require("fs");
const path = require("path");
const os = require("os");
const { execFileSync } = require("child_process");

const { positiveIntEnv } = require("./env-int");

// Time cap of the local distillation. Claude Code waits for the hook: going past it delays the
// end of the user's session, and the memory is not worth that price.
// Read when used (like every tuning knob), so a value the `.env` fallback fills in still applies.
const distillTimeoutMs = (env = process.env) => positiveIntEnv("KHALA_DISTILL_TIMEOUT_MS", 45000, env);
// Output cap of the CLI (bytes): guards against a runaway answer.
const MAX_OUTPUT_BYTES = 1024 * 1024;
// Distillation model: a cheap, fast one is enough for summary/extraction.
// An alias, not a dated id: a retired dated id would make every local distillation fail and
// silently fall back to uploading the raw transcript.
const DEFAULT_DISTILL_MODEL = "haiku";

// `-p` with no prompt argument reads the prompt from stdin. `--tools ""` disables every built-in
// tool and `--strict-mcp-config` with no `--mcp-config` loads no MCP server.
const distillArgs = (env = process.env) => ["-p", "--model", (env.KHALA_DISTILL_MODEL || "").trim() || DEFAULT_DISTILL_MODEL, "--tools", "", "--strict-mcp-config"];
const DISTILL_ARGS = distillArgs({});

// Types the API accepts. Repeated here because the hook does not import from the API: if they
// drift apart, the backend rejects the observation and counts it as `rejected`.
const OBSERVATION_TYPES = ["discovery", "feature", "change", "bugfix", "refactor", "decision", "security"];

// What the model reads (English only, no catalog). The observations themselves follow the
// language of the conversation, so a team that works in Portuguese keeps Portuguese memory.
const PROMPT = [
    "You are an engineering memory extractor. From the transcript of a work session with an AI",
    "agent, extract the observations of the HIGHEST lasting value: architecture decisions, delivered",
    "features, fixed bugs, refactorings and non-obvious discoveries that would save time in a later session.",
    "",
    "Write the request and every observation (title, subtitle, facts, narrative) in the language the",
    "conversation was held in: a session in Portuguese gets observations in Portuguese, a session in",
    'English gets them in English. Keep the JSON keys, the "type" values, file paths and code',
    "identifiers exactly as they are.",
    "",
    "Answer ONLY with a JSON object (no code fences, no text outside it):",
    '{ "request": string, "observations": [ { "type", "title", "subtitle"?, "facts"?: string[], "narrative"?, "files"?: string[] } ] }.',
    '"request": ONE sentence saying what the person asked for in the session and what was delivered (up to 200 characters).',
    '"files": the files the observation explains, taken from the list of touched files. Always fill it in when',
    "the observation comes from a file in that list; leave it empty only when none of them applies.",
    "A decision, agreement or discovery made ONLY IN THE CONVERSATION, with no file at all, also counts: record it",
    'with "type" "decision" (or "discovery") and "files": [] (the session may not have touched any file).',
    `"type" ∈ ${JSON.stringify(OBSERVATION_TYPES)}. "title" short and specific.`,
    "Record ONLY what the session VERIFIED: read in the code, seen in a test or command, or decided",
    "by the user. The answer to a question is NOT a fact; neither is a conclusion the session did not check.",
    // Measured on 31/12/2026 on short conversations written for the test: when the agent's last words were
    // that saving waited for a yes, or was refused, 9 and 17 of 60 runs dropped the decision itself.
    "What the person decided, agreed or asked to keep counts by the person's own words, whatever the agent answers: also when",
    "the agent says it did not save it, that saving failed, or that it waits for a confirmation. Record the decision itself, with",
    "every value, reason and exception the person gave, not the save that failed or is pending.",
    // Measured on 31/12/2026 on short conversations written for the test: a fact about the work told in passing, before asking
    // for something else (a joke, a definition), came back empty in 44 of 180 runs. With these lines and the ones
    // about a matter under discussion below, on conversations not used to write them: none lost, none made up.
    "A fact about the work that the person tells IN PASSING counts the same, even when what they ask for is something else",
    "(a joke, a text, a definition) and the agent's answer never mentions it: a rule, limit, deadline, time or supplier that",
    "is set or changed, who is now responsible, what someone vetoed and why, the cause they found for a problem. The person",
    "telling it is the proof: it needs no check. What a customer demands or refuses counts too. One sentence is enough. A rule, value, veto, choice or person in charge is a",
    '"decision"; a cause found is a "discovery". When it replaces something, say in the narrative what it replaces.',
    "Leave out the person's private life and feelings, ideas they are only considering, and questions.",
    "What only the agent suggested and the person did not accept is not a decision; neither is what the person says is still open.",
    "Record nothing about a matter still under discussion: not that it is open, nor who is for or against it, nor that a vote,",
    "a meeting or a person will settle it later.",
    "When the person said not to save or record something, do not record it, not even that they said so.",
    // Measured on 07/12/2026 (12 local runs each): without this line, a "não sei" answer became a
    // "decision not found" observation in 12 of 12 runs.
    "Never record a lack of information, in any language (\"I don't know\", \"not found\", \"decision not located\"):",
    'return "observations": [] then.',
    // Measured on 16/12/2026 on short conversations written for the test. Two that fix something and then
    // search Khala as a test, 40 runs each: without these lines 24 of 80 recorded the search or what it
    // returned, with them none did. The last sentence matters: a wording without it dropped what a session
    // found while investigating Khala's own search (9 of 20 runs came back empty); with it, 0 of 80 did.
    "Khala is the team's memory: what the agent says it read there (a search's results, recalled context) is already recorded.",
    "Do not create an observation with those facts, nor one that only says that Khala answered or that a search worked.",
    "Everything else the session found, measured, fixed, changed or decided still becomes an observation, also when it is about Khala itself.",
    // Capture in parts (capture-parts.js) hands over one stretch of a session still running.
    "The transcript may be one part of a session still in progress: record what was decided or done in this part,",
    "without waiting for the session to end.",
    'At most 5 observations. If there is nothing of lasting value, return "observations": [].',
].join("\n");

// The last thing the model reads, after the transcript. Measured on 15/12/2026 on 5 real stretches
// of transcript, 6 runs each: without it, 8 of 30 answers went on with the conversation instead of
// giving the JSON; with it, none did. The sentence about the decision is here and not only in PROMPT
// because it is the agent's last words that made the extractor drop it (measured on 31/12/2026).
const CLOSING = [
    "",
    "",
    "The transcript is over: do not continue it. A decision the person stated in it is recorded even when the agent's last words are",
    "that it was not saved, could not be saved or waits for a yes: this answer is what saves it. A value or rule that only the",
    "agent suggested, and the person never accepted, is not a decision: do not record it.",
    "Read the person's messages once more, sentence by sentence: a rule, value, veto, change, person in charge or cause about the",
    "work, told in passing next to an unrelated request, is recorded too. A list with it is right; an empty list loses it.",
    "What the person said not to save or record, or answered no to, is theirs to keep out: do not record it.",
    // Measured on 01/01/2027: when a relative or a friend was what led to the decision ("my nephew sent 40 photos in one review,
    // I cut it to 6 per review"), the decision went out together with the story in 32 of 84 runs. Saying so in the rules changed
    // nothing (58 of 138 lost); having the model sort the sentences before it answers is what does it.
    'Before the other keys, the JSON object starts with "told": what the PERSON told, not asked, in up to 8 items',
    '{ "quote": a few of their words, "about": "product" | "private" | "open" | "keep out" }. "product": a rule, limit, value, time, name',
    "or cause about what they build, sell or run (an order, a cart, a list, a photo, a video, an account, a message, a delivery, a tool,",
    "a supplier, the team), also when a relative, a friend or a neighbour is what led to it, and with no product name:",
    '"my aunt opened 9 accounts, I left it at 2 per phone" is "product". So is how the company works (its hours, its sites, what the',
    "people who work there get), even inside a complaint about their own day: keep the company's side, drop theirs.",
    '"private": their own home, body or family.',
    '"open": still being considered, or for someone to settle later. "keep out": what they asked not to save, write down or record,',
    'in any words ("don\'t write this down", "não registra isso", "no lo anotes"): that is an order to you, never a remark that it is',
    "not recorded yet.",
    'Every "product" quote that decides, changes or explains something becomes an observation; the other three never do.',
    "Answer now ONLY with the JSON object described at the start.",
].join("\n");

// Goes after the rules of the observations when the org asked the sessions to be watched; the
// instruction itself comes from the API (distill-alerts.js). Without it, PROMPT is all there is.
const ALERTS_INTRO = [
    "",
    "",
    "SECOND TASK, in the same JSON object: the organization asked to be told about some things. Add the key",
    '"alerts": [ { "option", "severity", "title", "why", "action", "seen", "file"? } ], following the instructions below.',
    "The rules above are about observations only: an alert counts even when there is no observation at all.",
    'Write "title", "why" and "action" in the language of the conversation; "option" is one of the ids listed below.',
    '"seen" is the line where you saw it, copied as it was, with the value replaced by ••••.',
    "",
    "",
].join("\n");

// Reasons of a failure the person can fix, as the audit trail gets them (`distill-notice.js`).
const BINARY_NOT_FOUND = "claude binary not found";
const NOT_LOGGED_IN = "not logged in";

// Keys of the old distillation output (19/10 to 18/11/2026), in Portuguese.
const LEGACY_KEYS = Object.freeze({ request: "pedido", observations: "observacoes" });

// Cap of the session `request`: it is one line in the summary, not a report.
const MAX_REQUEST_CHARS = 240;

/**
 * Where the Claude Code binary is. `CLAUDE_CODE_PATH` wins; otherwise the local install and then
 * the PATH. Returns null when none is found (the caller falls back).
 * @param {object} env
 * @returns {(string|null)}
 */
function resolveClaudeBinary(env) {
    if (env.CLAUDE_CODE_PATH && fs.existsSync(env.CLAUDE_CODE_PATH)) return env.CLAUDE_CODE_PATH;
    const local = path.join(os.homedir(), ".claude", "local", "claude");
    if (fs.existsSync(local)) return local;
    for (const dir of String(env.PATH || "").split(path.delimiter)) {
        const candidate = path.join(dir, "claude");
        try {
            if (fs.existsSync(candidate)) return candidate;
        } catch {
            // unreadable directory on the PATH: skip it
        }
    }
    return null;
}

/**
 * Environment of the child process. The hook runs INSIDE the developer's Claude Code, so the
 * environment is full of the running session's `CLAUDE_CODE_*`: inheriting them would make the
 * nested call think it is the same session. They are all dropped except the auth token, which
 * is what grants access to the subscription.
 * @param {object} env
 * @returns {object} filtered environment for the child
 */
function buildChildEnv(env) {
    const child = {};
    for (const [key, value] of Object.entries(env)) {
        if (key.startsWith("CLAUDE_CODE_") && key !== "CLAUDE_CODE_OAUTH_TOKEN") continue;
        child[key] = value;
    }
    // The child session loads Khala too: this mark silences its hooks there (recursion guard).
    child.KHALA_DISTILLING = "1";
    // No Khala setting, credential or worker role reaches the child: it only reads the prompt.
    for (const key of Object.keys(child)) {
        if (key.startsWith("KHALA_") && key !== "KHALA_DISTILLING") delete child[key];
    }
    return child;
}

/** The JSON between the first `open` and the last `close`, or undefined. */
function sliceJson(raw, open, close) {
    const start = raw.indexOf(open);
    const end = raw.lastIndexOf(close);
    if (start < 0 || end <= start) return undefined;
    try {
        return JSON.parse(raw.slice(start, end + 1));
    } catch {
        return undefined;
    }
}

/**
 * A plain array (old format) only counts when it holds real observations: a stray `[]` in a CLI
 * error message ("overloaded []") must not pass for "nothing durable". Nor does `told`, the sorting of
 * what the person said, private talk included: cut short or malformed, it must not leave as a memory.
 * @param {unknown} value
 * @returns {boolean}
 */
function isObservationList(value) {
    return Array.isArray(value) && value.length > 0 && value.every((item) => item && typeof item === "object" && !Array.isArray(item) && !("quote" in item));
}

/** The observations of the answer. One with the alerts alone has none: that list must not pass for them. */
function observationsOf(object) {
    if (Array.isArray(object.observations)) return object.observations;
    return object[LEGACY_KEYS.observations] || (Array.isArray(object.alerts) ? [] : undefined);
}

/** What the person asked for in the session, capped; "" when the answer does not say. */
function requestOf(object) {
    const said = object.request !== undefined ? object.request : object[LEGACY_KEYS.request];
    return typeof said === "string" ? said.trim().slice(0, MAX_REQUEST_CHARS) : "";
}

/**
 * Like `parseDistillation`, but returns `null` when the output has no distillation shape (empty
 * or no JSON): that is what tells "the model found nothing" apart from "the distillation failed".
 * @param {string} text
 * @returns {({ request: string, observations: Array<object>, alerts: Array<object> }|null)}
 */
function readDistillation(text) {
    const raw = String(text || "").trim();
    if (!raw) return null;
    const object = sliceJson(raw, "{", "}");
    const observations = object && observationsOf(object);
    if (Array.isArray(observations)) return { request: requestOf(object), observations, alerts: Array.isArray(object.alerts) ? object.alerts : [] };
    // The old "nothing durable" form is the whole output being `[]`.
    if (raw === "[]") return { request: "", observations: [], alerts: [] };
    if (/"told"\s*:/.test(raw)) return null;
    const array = sliceJson(raw, "[", "]");
    return isObservationList(array) ? { request: "", observations: array, alerts: [] } : null;
}

/**
 * Reads the distillation output: `{ request, observations, alerts }`. Also accepts the old forms a model
 * may repeat: `{ pedido, observacoes }` (19/10 to 18/11/2026) and the plain array. The `request`
 * is what claude-mem shows as the session line (`#S…`): what the person asked for and what came
 * out of it.
 * @param {string} text
 * @returns {{ request: string, observations: Array<object>, alerts: Array<object> }}
 */
function parseDistillation(text) {
    return readDistillation(text) || { request: "", observations: [], alerts: [] };
}

/**
 * The observations of an output that may come with code fences or text around it.
 * @param {string} text
 * @returns {Array<object>} empty when there is no usable JSON
 */
function parseObservations(text) {
    return parseDistillation(text).observations;
}

// How much of each line is judged: a crash in a minified bundle prints a source line of many
// kilobytes before the error, so lines are walked one by one and only the chosen drawing is cut.
// The stream itself is bounded by the CLI call's `maxBuffer`.
const LINE_MAX = 512;
// How much of one line is looked at to pick its drawing (spinner redraws, color codes).
const LINE_SCAN_MAX = 8 * 1024;

// How many leading stderr lines are checked: a runtime warning, or Node's crash frame (file, code,
// caret), can come before the error itself. Stdout is the model's channel: only its first line is
// checked, or a summary would match.
const STDERR_LINES = 6;
// eslint-disable-next-line no-control-regex
const ANSI = /\u001b(?:\[[0-9;?]*[A-Za-z]|\][^\u0007\u001b]*(?:\u0007|\u001b\\))/g;

/** What a line shows once drawn: its last `\r` drawing (or first), terminal codes removed, cut at LINE_MAX. */
function drawingOf(whole, redraws) {
    if (!whole.trim()) return "";
    // Walk the `\r`-separated drawings from the end (stderr redraws) or the start (stdout) and keep
    // the first one with visible text; each is read on at most LINE_SCAN_MAX characters.
    const drawings = whole.split("\r");
    if (redraws) drawings.reverse();
    for (const drawing of drawings) {
        const shown = drawing.slice(0, LINE_SCAN_MAX).replace(ANSI, "").trim();
        if (shown) return shown.slice(0, LINE_MAX);
    }
    return "";
}

/**
 * The first `count` non-empty lines of a captured stream, terminal codes removed, each cut at
 * LINE_MAX. On stderr a `\r` redraws the line (spinners) and the last drawing counts; stdout keeps
 * the first, so a later drawing cannot become the line an answer is judged by.
 */
function leadingLines(stream, count, { redraws = true } = {}) {
    const text = Buffer.isBuffer(stream) ? stream.toString("utf8") : String(stream || "");
    const lines = [];
    let start = 0;
    while (start < text.length && lines.length < count) {
        const end = text.indexOf("\n", start);
        const whole = text.slice(start, end < 0 ? text.length : end);
        start = end < 0 ? text.length : end + 1;
        const drawn = drawingOf(whole, redraws);
        if (drawn) lines.push(drawn);
    }
    return lines;
}

// Known CLI failures, as fixed labels. Only these labels (or an error class, below) ever reach the
// audit trail: neither stream is copied, because stdout is the channel of the model's answer and
// any free text can carry a host, a path or a secret. The shapes are the CLI's own sentences,
// anchored at the start of the line and followed by the end of it or a separator, so a summary
// that merely starts with similar words does not count (a mislabel stays possible; a leak does not).
const LINE_END = "(?=\\s*(?:$|[·∙|.,;:(]))";
const PREFIX = "^(?:error:\\s*)?(?:claude(?: ai)? )?";
const CLI_FAILURES = [
    [new RegExp(`${PREFIX}(?:(?:you['’]?ve |you have )?hit your (?:\\w+ )?limit|(?:opus |sonnet |haiku |fable )?(?:usage|rate|weekly|daily|session|\\d+-hour) limit (?:reached|exceeded))${LINE_END}`, "i"), "usage limit reached"],
    [new RegExp(`${PREFIX}credit balance is too low${LINE_END}`, "i"), "credit balance too low"],
    // A key from the environment (`ANTHROPIC_API_KEY`): a login does not fix it.
    [new RegExp(`${PREFIX}invalid api key(?!.*/login)${LINE_END}`, "i"), "invalid api key"],
    [new RegExp(`${PREFIX}(?:not logged in|please run /login|invalid api key|oauth token has expired)${LINE_END}`, "i"), NOT_LOGGED_IN],
    [new RegExp(`${PREFIX}(?:api error: (?:repeated )?5\\d\\d\\b.*overloaded|api error: 5\\d\\d${LINE_END}|overloaded(?:_error)?\\s*$)`, "i"), "service unavailable"],
];
// Otherwise only the class of the error is kept, from closed lists: a system code (`ENOENT`) or a
// known error name (`TypeError`, `APIConnectionError`). Nothing else from stderr is copied.
const SYSTEM_CODES = "E(?:NOENT|ACCES|PERM|EXIST|NOTDIR|ISDIR|NOSPC|ROFS|MFILE|NOMEM|PIPE|NOTFOUND|CONNREFUSED|CONNRESET|TIMEDOUT|AI_AGAIN|HOSTUNREACH|NETUNREACH)";
const ERROR_NAMES =
    "(?:Type|Range|Syntax|Reference|Abort|Timeout|Fetch|System|API|APIConnection|APIConnectionTimeout|APIUserAbort|Authentication|PermissionDenied|RateLimit|InternalServer|BadRequest|NotFound)?Error";
const ERROR_CODE = new RegExp(`^(?:uncaught\\s+)?(?:[a-z]*error:\\s*)?(${SYSTEM_CODES})\\b`, "i");
// No `i` flag: the names are matched exactly; only the `Uncaught` prefix takes either case.
const ERROR_CLASS = new RegExp(`^(?:[Uu]ncaught\\s+)?(?:DOMException \\[)?(${ERROR_NAMES})\\b`);

/**
 * A fixed label for a known CLI failure in the first `count` lines of a stream, or "". Every shape
 * starts with a letter, so a line that opens an answer (JSON, code) never matches; what keeps the
 * model's answer out is reading stdout with `count = 1`.
 */
function knownFailure(stream, count, options) {
    const lines = leadingLines(stream, count, options);
    const known = CLI_FAILURES.find(([shape]) => lines.some((line) => shape.test(line)));
    return known ? known[1] : "";
}

/** The class of an error line (`ENOENT`, `TypeError`), or "" when the line is not one. */
function errorClassOf(line) {
    const code = ERROR_CODE.exec(line);
    if (code) return code[1].toUpperCase();
    const named = ERROR_CLASS.exec(line);
    return named ? named[1] : "";
}

/**
 * The class a group of lines names: the last specific one (a wrapper's plain `Error`, "giving up",
 * says less than it), else `Error` when only that appears, else "".
 */
function classIn(lines) {
    const names = lines.map(errorClassOf).filter(Boolean);
    return names.filter((name) => name !== "Error").pop() || names.pop() || "";
}

/**
 * The error class the CLI printed in the first stderr lines, "unrecognized error" for any other
 * text, or "". In Node's crash frame (`file:N`, the source line, a caret `^`) the source line may
 * mention any class, so it is skipped: what follows the caret counts first, then what came before
 * the frame.
 *
 * Known limits, all a wrong label from the closed lists and never copied text: a frame whose caret
 * falls past STDERR_LINES, two frames in a row, or an error printed right above a lone caret.
 */
function stderrClass(stderr) {
    const lines = leadingLines(stderr, STDERR_LINES);
    if (!lines.length) return "";
    const caret = lines.map((line) => /^\^+$/.test(line)).lastIndexOf(true);
    if (caret < 0) return classIn(lines) || "unrecognized error";
    return classIn(lines.slice(caret + 1)) || classIn(lines.slice(0, Math.max(0, caret - 1))) || "unrecognized error";
}

/** Was the CLI killed by the time cap? */
function isTimeout(error) {
    return error.code === "ETIMEDOUT" || (error.signal === "SIGTERM" && error.status === null);
}

/** `exit N`, with a fixed label for a known CLI failure, else the class of the stderr error. */
function exitReason(error) {
    const said = knownFailure(error.stderr, STDERR_LINES) || knownFailure(error.stdout, 1, { redraws: false }) || stderrClass(error.stderr);
    return said ? `exit ${error.status}: ${said}` : `exit ${error.status}`;
}

/**
 * Why the CLI call failed, in one line for the audit trail: a timeout, or the exit code with what
 * the CLI said (a weekly limit, a missing login…). Never the prompt, the transcript or an answer.
 * @param {Error & { code?: string, signal?: string, status?: number, stderr?: unknown, stdout?: unknown }} error
 * @param {number} timeoutMs
 * @returns {string}
 */
function failureReason(error, timeoutMs) {
    if (!error) return "unknown";
    if (isTimeout(error)) return `timeout after ${timeoutMs}ms`;
    if (error.code === "ENOBUFS") return "output over the size cap";
    if (typeof error.status === "number") return exitReason(error);
    if (error.code) return error.code;
    return error.signal ? `killed by ${error.signal}` : "unknown";
}

/** The part of the prompt that asks for the alerts; "" when the org asked for none. */
const alertsBlock = (alertPrompt) => (alertPrompt ? `${ALERTS_INTRO}${alertPrompt}\n` : "");

/**
 * Runs `claude` headless to distill the transcript, UNDER the developer's subscription. Any
 * failure (missing binary, timeout, unreadable output) returns `null`: the caller then falls back
 * to the server side. `[]` means the distillation ran and found nothing durable; in that case the
 * transcript never leaves the machine. `report` gets one entry saying how it went (the audit
 * trail): `{ outcome: "ok" | "none" | "failed", count?, reason?, ms }`.
 * @param {object} params
 * @param {string} params.transcript
 * @param {object} params.env
 * @param {Function} [params.exec] - injected by tests (default: execFileSync)
 * @param {string} [params.filesBlock] - prompt block listing the touched files
 * @param {string} [params.errorsBlock] - prompt block listing the session's tool errors
 * @param {string} [params.closingBlock] - instructions that go after the transcript, before CLOSING
 * @param {string} [params.alertPrompt] - what the org asked to watch; "" leaves the prompt as it is
 * @param {Function} [params.onAlerts] - receives the alerts the model found, as it wrote them
 * @param {Function} [params.report] - receives how the call went (default: ignored)
 * @param {Function} [params.now] - clock in ms (tests)
 * @returns {(Array<object>|null)} raw observations (the backend validates the schema again), or null on failure
 */
function distillLocally({ transcript, env, exec, filesBlock = "", errorsBlock = "", closingBlock = "", alertPrompt = "", onAlerts = () => undefined, report = () => undefined, now = Date.now }) {
    const runner = exec || execFileSync;
    const binary = resolveClaudeBinary(env);
    if (!binary) {
        report({ outcome: "failed", reason: BINARY_NOT_FOUND });
        return null;
    }

    const procEnv = env || process.env;
    const timeoutMs = distillTimeoutMs(procEnv);
    const started = now();
    try {
        // The transcript is untrusted text: the child gets no tools and no MCP server, so an
        // instruction hidden in it cannot read files or call anything. The prompt goes through
        // stdin, not argv, so it never shows up in `ps`. Stderr is captured (not shown) so a
        // failure can say why in the audit trail; `maxBuffer` caps it too, and a child that prints
        // over 1 MB of errors fails like a runaway answer does (server fallback).
        const stdout = runner(binary, distillArgs(procEnv), {
            env: buildChildEnv(env),
            input: `${PROMPT}${alertsBlock(alertPrompt)}${filesBlock}${errorsBlock}\n\n<transcript>\n${transcript}\n</transcript>${closingBlock}${CLOSING}`,
            timeout: timeoutMs,
            maxBuffer: MAX_OUTPUT_BYTES,
            encoding: "utf8",
            stdio: ["pipe", "pipe", "pipe"],
        });
        // The request travels on every observation of the session: that is how the summary groups by session.
        const parsed = readDistillation(stdout);
        if (!parsed) {
            report({ outcome: "failed", reason: "unreadable output", ms: now() - started });
            return null;
        }
        const { request, observations, alerts } = parsed;
        onAlerts(alerts);
        report({ outcome: observations.length ? "ok" : "none", count: observations.length, ms: now() - started });
        return request ? observations.map((obs) => ({ ...obs, request })) : observations;
    } catch (error) {
        // CLI missing, no subscription, rate limit, timeout… → server-side fallback.
        report({ outcome: "failed", reason: failureReason(error, timeoutMs), ms: now() - started });
        return null;
    }
}

module.exports = {
    PROMPT,
    BINARY_NOT_FOUND,
    NOT_LOGGED_IN,
    distillArgs,
    distillTimeoutMs,
    OBSERVATION_TYPES,
    resolveClaudeBinary,
    buildChildEnv,
    parseObservations,
    parseDistillation,
    failureReason,
    distillLocally,
};
