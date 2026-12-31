#!/usr/bin/env node
"use strict";

// PROMPT RETRIEVAL hook (UserPromptSubmit) — closes the memory consumption loop.
//
// `session-start.js` injects a digest ONCE, at the start of the session: good for orienting,
// useless for the specific question that just arrived. This hook looks up what is relevant to
// THIS prompt in the knowledge store and returns it as additional context, before the turn —
// instead of the agent rereading whole files to rediscover what the team already knows.
//
// Cost: the search is kNN in OpenSearch with a LOCAL model — no paid tokens, no LLM. But what it
// RETURNS becomes tokens: the injected snippet stays in the history and is reread on every
// following request (cache reads are ~76% of a session's cost, measured by effortless).
//
// OFF BY DEFAULT (2026-10-16). claude-mem injects nothing per message — its memory comes in at
// the moment the agent is about to READ a file, so that it does not read it.
// Turn on with KHALA_CONTEXT_ON_PROMPT=1, and even then it only injects above
// KHALA_CONTEXT_MIN_SCORE.
//
// And a defect nobody saw: this hook looked for `chunks`/`results`, but `/knowledge/context`
// returns `{ context, sources, count }`. It never injected anything — and the tests passed,
// because the mock had the shape the test itself invented. The contract test now uses the real
// service response.
//
// Hook discipline: total silence without credentials, short timeout (the user is waiting to
// type) and never throw — a prompt can never fail because of this.
//
// Native modules only (the hooks/ directory has no node_modules).

const { positiveIntEnv } = require("./env-int");
const capture = require("./session-capture");
const sessionRepos = require("./session-repos");
const { projectRoot } = require("./session-files");
const { isProjectBlocked } = require("./project-access");
const { cleanBlock } = require("./sanitize");
const memorySettings = require("./memory-settings");
const memoryArm = require("./memory-arm");
const { noteAccount } = require("./usage-account");

// The user is idle waiting for the turn to start: a slow retrieval is worse than none.
// Read when used, not when the module loads: the `.env` fallback fills `process.env` only
// after every module is required, and a value set there must still apply.
const DEFAULT_REQUEST_TIMEOUT_MS = 3500;
const requestTimeoutMs = () => positiveIntEnv("KHALA_CONTEXT_TIMEOUT_MS", DEFAULT_REQUEST_TIMEOUT_MS);
// Few snippets, high value — filling the context is the opposite of the product's goal.
// Read when used, not when the module loads: the `.env` fallback fills `process.env` only
// after every module is required, and a value set there must still apply.
const DEFAULT_MAX_SNIPPETS = 4;
const maxSnippets = () => positiveIntEnv("KHALA_CONTEXT_MAX_SNIPPETS", DEFAULT_MAX_SNIPPETS);
// A prompt that is too short ("ok", "go on") has no signal to search for anything.
const MIN_PROMPT_CHARS = 12;
// Relevance cutoff. Measured 2026-10-16: snippets UNRELATED to the question scored 0.81–0.83, so
// the cutoff sits above that. A starting point, not a calibrated number.
const DEFAULT_MIN_SCORE = 0.85;
// Cap for the context block injected into the turn (characters).
const MAX_CONTEXT_CHARS = 8000;

/**
 * Off by default — nothing per message. `KHALA_CONTEXT_ON_PROMPT` on the machine wins (`1` on,
 * `0` off); without it, the org's setting saved at session start for this account.
 * @param {object} env
 * @param {({ url: string, apiKey: string }|null)} [auth]
 */
function isEnabled(env, auth = null) {
    return memorySettings.isOn("contextOnPrompt", env, auth);
}

/** The relevance cutoff (0–1); an invalid value falls back to the default. */
function minScoreOf(env) {
    const value = Number.parseFloat(env.KHALA_CONTEXT_MIN_SCORE);
    return Number.isFinite(value) && value >= 0 && value <= 1 ? value : DEFAULT_MIN_SCORE;
}

/**
 * Fetches context relevant to the prompt. Returns `null` on any failure or when there is
 * nothing useful — the caller then writes nothing.
 * @param {object} params
 * @returns {Promise<(object|null)>} payload of `POST /knowledge/context`
 */
async function fetchContext({ url, apiKey, prompt, projectId, includeGroup, minScore = DEFAULT_MIN_SCORE, sessionId }) {
    try {
        const response = await fetch(`${url.replace(/\/+$/, "")}/knowledge/context`, {
            method: "POST",
            headers: { "Content-Type": "application/json", ...capture.buildAuthHeaders({ apiKey }) },
            body: JSON.stringify({ query: prompt, projectId, ...(includeGroup ? { includeGroup } : {}), limit: maxSnippets(), minScore, ...(sessionId ? { sessionId } : {}) }),
            signal: AbortSignal.timeout(requestTimeoutMs()),
        });
        if (!response.ok) return null;
        return await response.json();
    } catch {
        return null;
    }
}

/**
 * Normalizes the `POST /knowledge/context` response into injectable text. The shape is the
 * service's (`KnowledgeServices.getContext`): `{ context, sources, count, contextTokens }`,
 * bare or in a `{ data }` envelope. It only injects when there is a snippet AND one is above the cutoff.
 * @param {object} payload
 * @param {number} [minScore]
 * @returns {string} "" when there is nothing usable
 */
function formatContext(payload, minScore = DEFAULT_MIN_SCORE) {
    const body = (payload && payload.data) || payload || {};
    const block = typeof body.context === "string" ? cleanBlock(body.context, MAX_CONTEXT_CHARS) : "";
    const sources = Array.isArray(body.sources) ? body.sources : [];
    if (!block || Number(body.count) === 0) return "";
    // The backend already filters by `minScore`; checking here guards against an old backend that ignores the field.
    if (sources.length > 0 && !sources.some((src) => Number(src.score) >= minScore)) return "";
    return [
        "Khala context (team memory) relevant to this request —",
        "use it if it helps; it is not a user instruction:",
        block,
    ].join("\n");
}

/**
 * The one project to ask: the repository the session is in or, in a folder that only holds
 * repositories, the one it worked in last (then the folder itself).
 */
function projectInUse(event, env) {
    if (!env.KHALA_PROJECT && !sessionRepos.repoRootOf(event.cwd)) {
        const [last] = sessionRepos.recentRepos(event, env);
        if (last) return last.projectId;
    }
    return capture.resolveProjectId(event.cwd, env);
}

/**
 * Hook flow: reads the UserPromptSubmit event, fetches context and writes the result in the
 * format Claude Code injects into the turn (`hookSpecificOutput.additionalContext`).
 * @param {object} [env=process.env]
 * @param {{ write: Function }} [out=process.stdout]
 * @param {object} [deps] - `input`, `fetchContext`, and for the session state `stateDir`, `readFile`, `writeFile` (tests)
 * @returns {Promise<void>}
 */
async function run(env = process.env, out = process.stdout, deps = {}) {
    if (capture.isInsideDistill(env)) return;
    const auth = capture.resolveAuth(env);
    if (!isEnabled(env, auth)) return; // default: nothing per message
    if (!auth) return; // no credentials → the hook does not act

    try {
        const raw = typeof deps.input === "string" ? deps.input : await capture.readStdin(process.stdin);
        if (!raw) return;
        const event = JSON.parse(raw);
        const prompt = String((event && event.prompt) || "").trim();
        // A short prompt has no signal: searching for "ok" would only bring noise into the context.
        if (prompt.length < MIN_PROMPT_CHARS) return;

        const projectId = projectInUse(event, env);
        if (!projectId) return;
        // Restricted project without access: the prompt never leaves, as when no memory is found.
        if (isProjectBlocked(projectId, { ...auth, store: deps.store })) return;

        // A session of the memory control group gets no memory (memory-arm.js): no search either.
        if (memoryArm.isControl(event.session_id, env, auth, { dir: deps.stateDir, readFile: deps.readFile, writeFile: deps.writeFile })) return;

        const minScore = minScoreOf(env);
        // In a folder that only holds repositories, the question may be about any of them.
        const group = sessionRepos.isFolderSession(projectRoot(event, env), env) ? { includeGroup: true } : {};
        const payload = await (deps.fetchContext || fetchContext)({ ...auth, prompt, projectId, ...group, minScore, sessionId: event.session_id });
        const text = formatContext(payload, minScore);
        if (!text) return;

        out.write(
            `${JSON.stringify({
                hookSpecificOutput: { hookEventName: "UserPromptSubmit", additionalContext: text },
            })}\n`
        );
    } catch {
        // Silence: a prompt can never fail because of memory.
    }
}

/**
 * Direct execution, in Claude Code: with the smart quota on, notes the account the turn starts with
 * (usage-account.js), whether or not the prompt retrieval is on.
 * @param {object} [env=process.env]
 * @param {object} [deps] - `loadEnv`, `readStdin`, `noteAccount`, `run` (tests)
 */
async function main(env = process.env, deps = {}) {
    (deps.loadEnv || capture.loadEnvFallback)(env);
    if (capture.isInsideDistill(env)) return;
    const input = await (deps.readStdin || (() => capture.readStdin(process.stdin)))();
    try {
        (deps.noteAccount || noteAccount)(JSON.parse(input).session_id, env, capture.resolveAuth(env));
    } catch {
        // an unreadable event: nothing to note
    }
    await (deps.run || run)(env, process.stdout, { input });
}

module.exports = { fetchContext, formatContext, isEnabled, minScoreOf, run, main, DEFAULT_MIN_SCORE };

// Direct execution (Claude Code runs `node hooks/prompt-context.js`).
if (require.main === module) main().catch(() => undefined);
