#!/usr/bin/env node
"use strict";

// THE PROOF OF AN INFERRED LINK (Overmind, phase 3).
//
// When the model concludes that two files depend on each other, it records the link with the Khala
// MCP tool `record_synapse`, citing the test that proves it. The link starts as a hypothesis. This
// hook does the rest, on this machine:
//
//   1. PostToolUse on `record_synapse`: keeps the link's `uuid`, the test it cited and the two
//      projects of its ends, in `~/.khala/synapse-tests.json` (0600, per account, atomic write);
//   2. PostToolUse on Bash: a command that runs that test and ended well sends `passed` to
//      `POST /knowledge/synapses/:uuid/evidence`, and the API confirms the link;
//      PostToolUseFailure on Bash: the same command that failed sends `failed`, and the link goes
//      back to a hypothesis. Claude Code calls PostToolUse only when the command exits 0; in Devin,
//      a call with `success: false` or an exit code other than 0 reaches here as PostToolUseFailure
//      (agents/devin.js, agent-io.js).
//
// What counts as running the test: the last step of the command (after any `&&`) calls a test
// runner and names the test, by its path or by its file name without the extension, and the session
// is in one of the link's two projects. A command whose exit status may hide the test's (`|`, `||`,
// `;`, `&`, a new line) proves nothing, nor does a call that was interrupted.
//
// The same result twice sends nothing. A link the API no longer knows, or a test that is not the one
// recorded (404, 422), is forgotten. Network down, 5xx, 401/403 or 429: kept, tried at the next run.
// Entries older than MAX_AGE_MS go; at most MAX_ENTRIES are kept.
//
// Native modules only. Silent without a credential; never throws, never changes what the tool said.

const fs = require("fs");
const path = require("path");
const capture = require("./session-capture");
const files = require("./session-files");
const { credentialsPathFor } = require("./machine-credentials");
const { ownerOf } = require("./local-store");
const { withLock } = require("./file-lock");
const { responseText } = require("./mcp-freshness");

// The Khala tool that records an inferred link: from the plugin, a server named `khala` or Devin's.
const RECORD_TOOL = /^mcp__(?:plugin_khala_)?khala__record_synapse$/;
const BASH = "Bash";
const AFTER_SUCCESS = "PostToolUse";
const AFTER_FAILURE = "PostToolUseFailure";
const FILE_NAME = "synapse-tests.json";
const FILE_MODE = 0o600;
const DIR_MODE = 0o700;
const MAX_ENTRIES = 50;
const MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;
// The API's limit for `test` (INFERRED.maxTestChars).
const MAX_TEST_CHARS = 1024;
// A file name shorter than this (`a.js`) would match too many commands.
const MIN_STEM_CHARS = 4;
// Links sent in one run: a command rarely runs more than a few of the tests kept.
const MAX_SENDS = 5;
const REQUEST_TIMEOUT_MS = 3000;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
// The project of an end: `file:<projectId>:<path>`.
const FILE_KEY = /^file:([^:]+):./;
// What hides the exit status of the step that ran the test: a pipe, `||`, `;`, a background `&`
// (not `&&`, `2>&1` or `&>`), a new line.
const AMBIGUOUS = /\|\||(?<!\|)\|(?!\|)|;|(?<![&>])&(?![&>])|\n/;
// A test runner, as the first word of a step or after `npx`, `yarn`, `pnpm`, `bun`, `npm run`…
const RUNNER =
    /(?:^|[\s/])(?:jest|vitest|mocha|ava|tap|pytest|py\.test|tox|nox|rspec|phpunit|pest|go\s+test|cargo\s+test|cargo\s+nextest|dotnet\s+test|mvn|mvnw|gradle|gradlew|sbt|node\s+--test|bun\s+test|deno\s+test|(?:npm|yarn|pnpm)\s+(?:run\s+)?test[\w:-]*|make\s+test[\w-]*|ctest|swift\s+test|mix\s+test|playwright\s+test|cypress\s+run)(?=\s|$)/;

/** Where the links of every account are kept: next to the machine credential. */
function storePath(env) {
    return env.KHALA_SYNAPSE_TESTS_FILE || path.join(path.dirname(credentialsPathFor(env)), FILE_NAME);
}

/** The entries kept, valid and not too old; [] when the file is missing or cannot be read. */
function readEntries(file, now) {
    try {
        const saved = JSON.parse(fs.readFileSync(file, "utf8"));
        const list = Array.isArray(saved && saved.entries) ? saved.entries : [];
        return list.filter((entry) => isEntry(entry) && now - entry.savedAt < MAX_AGE_MS);
    } catch {
        return [];
    }
}

function isEntry(entry) {
    return (
        Boolean(entry) &&
        typeof entry.owner === "string" &&
        typeof entry.uuid === "string" &&
        UUID.test(entry.uuid) &&
        typeof entry.test === "string" &&
        Array.isArray(entry.projects) &&
        Number.isFinite(entry.savedAt)
    );
}

/** Atomic write with 0600, the folder 0700. */
function writeEntries(file, entries) {
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: DIR_MODE });
    const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify({ entries: entries.slice(-MAX_ENTRIES) }), { encoding: "utf8", mode: FILE_MODE });
    fs.chmodSync(tmp, FILE_MODE);
    fs.renameSync(tmp, file);
}

/** Reads, changes and writes the entries under a lock; what `change` returns is written. */
function updateEntries(file, now, change) {
    return withLock(`${file}.lock`, () => {
        const next = change(readEntries(file, now));
        if (next) writeEntries(file, next);
        return next;
    });
}

/** The project of a `file:` key, or "". */
function projectOfKey(key) {
    const match = typeof key === "string" ? FILE_KEY.exec(key) : null;
    return match ? match[1] : "";
}

/** The `data` of the tool's answer, or null (an error message, another shape). */
function answerData(response) {
    const text = responseText(response);
    if (text === null) return null;
    try {
        const parsed = JSON.parse(text);
        return parsed && typeof parsed.data === "object" ? parsed.data : null;
    } catch {
        return null;
    }
}

/**
 * After `record_synapse`: keeps the link with its test. Nothing when it cited no test or the tool
 * did not answer a link.
 * @returns {boolean} whether it was kept
 */
function remember(event, auth, { env, now }) {
    const input = event.tool_input || {};
    const test = typeof input.test === "string" ? input.test.trim() : "";
    const data = answerData(event.tool_response);
    const projects = [...new Set([projectOfKey(input.from), projectOfKey(input.to)].filter(Boolean))];
    if (!test || test.length > MAX_TEST_CHARS || !data || typeof data.uuid !== "string" || !UUID.test(data.uuid) || projects.length === 0) return false;
    const owner = ownerOf(auth);
    const entry = { owner, uuid: data.uuid, test, projects, savedAt: now };
    updateEntries(storePath(env), now, (entries) => [...entries.filter((kept) => !(kept.owner === owner && kept.uuid === entry.uuid)), entry]);
    return true;
}

/** The last step of a command, when no separator in it may hide that step's exit status. */
function lastStep(command) {
    if (typeof command !== "string" || !command.trim() || AMBIGUOUS.test(command)) return "";
    const steps = command.split("&&");
    return steps[steps.length - 1].trim();
}

function escapeRegExp(text) {
    return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** Does this step run this test? It calls a runner and names the test by its path or file name. */
function runsTest(step, test) {
    if (!step || !RUNNER.test(step)) return false;
    if (step.includes(test.replace(/^\.\//, ""))) return true;
    const stem = path.basename(test).replace(/\.[^.]+$/, "");
    if (stem.length < MIN_STEM_CHARS) return false;
    return new RegExp(`(?:^|[^\\w.-])${escapeRegExp(stem)}(?:$|[^\\w-])`).test(step);
}

/** `passed`, `failed`, or "" when this call proves nothing. */
function outcomeOf(event) {
    const response = event.tool_response;
    if (response && typeof response === "object" && response.interrupted === true) return "";
    if (event.hook_event_name === AFTER_SUCCESS) return "passed";
    return event.hook_event_name === AFTER_FAILURE ? "failed" : "";
}

/** Sends one result. Never throws: `kept`, `sent` or `forget`. */
async function sendEvidence(auth, entry, status, fetchImpl) {
    try {
        const url = `${String(auth.url).replace(/\/+$/, "")}/knowledge/synapses/${encodeURIComponent(entry.uuid)}/evidence`;
        const response = await fetchImpl(url, {
            method: "POST",
            headers: { "Content-Type": "application/json", ...capture.buildAuthHeaders({ apiKey: auth.apiKey }) },
            body: JSON.stringify({ status, test: entry.test }),
            signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
        });
        if (response.status >= 200 && response.status < 300) return "sent";
        return response.status === 404 || response.status === 422 ? "forget" : "kept";
    } catch {
        return "kept";
    }
}

/**
 * After a Bash call: sends the result of the tests it ran to the links that cite them.
 * @returns {Promise<number>} how many results were sent
 */
async function confirm(event, auth, { env, now, fetchImpl, projectOf }) {
    const status = outcomeOf(event);
    const step = status ? lastStep(event.tool_input && event.tool_input.command) : "";
    if (!step) return 0;
    const file = storePath(env);
    const owner = ownerOf(auth);
    const cited = readEntries(file, now).filter((entry) => entry.owner === owner && entry.lastStatus !== status && runsTest(step, entry.test));
    if (cited.length === 0) return 0;
    // Only now: naming the project may ask git.
    const project = projectOf(event);
    const due = cited.filter((entry) => project && entry.projects.includes(project)).slice(0, MAX_SENDS);
    const results = await Promise.all(due.map(async (entry) => [entry.uuid, await sendEvidence(auth, entry, status, fetchImpl)]));
    const settled = new Map(results.filter(([, result]) => result !== "kept"));
    if (settled.size === 0) return 0;
    updateEntries(file, now, (entries) =>
        entries
            .filter((entry) => !(entry.owner === owner && settled.get(entry.uuid) === "forget"))
            .map((entry) => (entry.owner === owner && settled.get(entry.uuid) === "sent" ? { ...entry, lastStatus: status } : entry))
    );
    return results.filter(([, result]) => result === "sent").length;
}

/** The session's project, as the other hooks name it; "" when it has none. */
function sessionProject(event, env, deps) {
    const root = files.projectRoot(event, env);
    if (!root) return "";
    return capture.resolveProjectId(path.resolve(root), env, deps.exec ? { exec: deps.exec } : {}) || "";
}

/**
 * The hook: one PostToolUse or PostToolUseFailure event on stdin. Writes nothing to stdout: `out` is
 * there because every hook is called the same way (agent-hook.js).
 * @param {object} [env=process.env]
 * @param {{ write: Function }} [out=process.stdout]
 * @param {{ input?: string, fetchImpl?: Function, now?: number, exec?: Function, projectOf?: Function }} [deps] - tests
 * @returns {Promise<(boolean|number|undefined)>}
 */
async function run(env = process.env, out = process.stdout, deps = {}) {
    void out;
    try {
        const auth = capture.isInsideDistill(env) ? null : capture.resolveAuth(env);
        if (!auth) return undefined;
        const raw = typeof deps.input === "string" ? deps.input : await capture.readStdin(process.stdin);
        return await handle(JSON.parse(raw) || {}, auth, env, deps);
    } catch {
        return undefined; // Silence: the session goes on as if the hook were not there.
    }
}

/** One event: `record_synapse` keeps, Bash confirms, anything else is ignored. */
function handle(event, auth, env, deps) {
    const now = Number.isFinite(deps.now) ? deps.now : Date.now();
    const toolName = event.tool_name || "";
    if (RECORD_TOOL.test(toolName) && event.hook_event_name === AFTER_SUCCESS) return Promise.resolve(remember(event, auth, { env, now }));
    if (toolName !== BASH) return Promise.resolve(undefined);
    const projectOf = deps.projectOf || ((seen) => sessionProject(seen, env, deps));
    return confirm(event, auth, { env, now, fetchImpl: deps.fetchImpl || fetch, projectOf });
}

module.exports = { run, remember, confirm, lastStep, runsTest, outcomeOf, storePath, RECORD_TOOL, MAX_ENTRIES, MAX_AGE_MS };

if (require.main === module) {
    capture.loadEnvFallback(process.env);
    run();
}
