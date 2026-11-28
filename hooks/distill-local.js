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
    'At most 5 observations. If there is nothing of lasting value, return "observations": [].',
].join("\n");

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
 * error message ("overloaded []") must not pass for "nothing durable".
 * @param {unknown} value
 * @returns {boolean}
 */
function isObservationList(value) {
    return Array.isArray(value) && value.length > 0 && value.every((item) => item && typeof item === "object" && !Array.isArray(item));
}

/**
 * Like `parseDistillation`, but returns `null` when the output has no distillation shape (empty
 * or no JSON): that is what tells "the model found nothing" apart from "the distillation failed".
 * @param {string} text
 * @returns {({ request: string, observations: Array<object> }|null)}
 */
function readDistillation(text) {
    const raw = String(text || "").trim();
    if (!raw) return null;
    const object = sliceJson(raw, "{", "}");
    const list = object && (Array.isArray(object.observations) ? object.observations : object[LEGACY_KEYS.observations]);
    if (Array.isArray(list)) {
        const said = object.request !== undefined ? object.request : object[LEGACY_KEYS.request];
        const request = typeof said === "string" ? said.trim().slice(0, MAX_REQUEST_CHARS) : "";
        return { request, observations: list };
    }
    // The old "nothing durable" form is the whole output being `[]`.
    if (raw === "[]") return { request: "", observations: [] };
    const array = sliceJson(raw, "[", "]");
    return isObservationList(array) ? { request: "", observations: array } : null;
}

/**
 * Reads the distillation output: `{ request, observations }`. Also accepts the old forms a model
 * may repeat: `{ pedido, observacoes }` (19/10 to 18/11/2026) and the plain array. The `request`
 * is what claude-mem shows as the session line (`#S…`): what the person asked for and what came
 * out of it.
 * @param {string} text
 * @returns {{ request: string, observations: Array<object> }}
 */
function parseDistillation(text) {
    return readDistillation(text) || { request: "", observations: [] };
}

/**
 * The observations of an output that may come with code fences or text around it.
 * @param {string} text
 * @returns {Array<object>} empty when there is no usable JSON
 */
function parseObservations(text) {
    return parseDistillation(text).observations;
}

/**
 * Runs `claude` headless to distill the transcript, UNDER the developer's subscription. Any
 * failure (missing binary, timeout, unreadable output) returns `null`: the caller then falls back
 * to the server side. `[]` means the distillation ran and found nothing durable; in that case the
 * transcript never leaves the machine.
 * @param {object} params
 * @param {string} params.transcript
 * @param {object} params.env
 * @param {Function} [params.exec] - injected by tests (default: execFileSync)
 * @param {string} [params.filesBlock] - prompt block listing the touched files
 * @param {string} [params.errorsBlock] - prompt block listing the session's tool errors
 * @returns {(Array<object>|null)} raw observations (the backend validates the schema again), or null on failure
 */
function distillLocally({ transcript, env, exec, filesBlock = "", errorsBlock = "" }) {
    const runner = exec || execFileSync;
    const binary = resolveClaudeBinary(env);
    if (!binary) return null;

    try {
        // The transcript is untrusted text: the child gets no tools and no MCP server, so an
        // instruction hidden in it cannot read files or call anything. The prompt goes through
        // stdin, not argv, so it never shows up in `ps`.
        const procEnv = env || process.env;
        const stdout = runner(binary, distillArgs(procEnv), {
            env: buildChildEnv(env),
            input: `${PROMPT}${filesBlock}${errorsBlock}\n\n<transcript>\n${transcript}\n</transcript>`,
            timeout: distillTimeoutMs(procEnv),
            maxBuffer: MAX_OUTPUT_BYTES,
            encoding: "utf8",
            stdio: ["pipe", "pipe", "ignore"],
        });
        // The request travels on every observation of the session: that is how the summary groups by session.
        const parsed = readDistillation(stdout);
        if (!parsed) return null;
        const { request, observations } = parsed;
        return request ? observations.map((obs) => ({ ...obs, request })) : observations;
    } catch {
        // CLI missing, no subscription, rate limit, timeout… → server-side fallback.
        return null;
    }
}

module.exports = {
    PROMPT,
    distillArgs,
    distillTimeoutMs,
    OBSERVATION_TYPES,
    resolveClaudeBinary,
    buildChildEnv,
    parseObservations,
    parseDistillation,
    distillLocally,
};
