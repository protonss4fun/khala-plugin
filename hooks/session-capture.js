#!/usr/bin/env node
"use strict";

// Claude Code SessionEnd / PreCompact hook: the COLLECTION side of Khala's memory (the pair of
// session-start.js, which does the INJECTION). When a session ENDS (SessionEnd) or BEFORE it is
// COMPACTED (PreCompact), it reads the session transcript, extracts readable text (user/assistant
// messages) and sends it to the backend at POST /observations/infer, which summarizes it BY
// INFERENCE (LLM) into typed observations and stores them, with nothing for the user to do. It
// closes the loop: memory is written automatically at the end of every session.
//
// Principles (same as session-start.js):
//   - No external dependency: uses Node 20's global `fetch`.
//   - FAILS SILENTLY: service down, no credential, timeout, unreadable transcript or 4xx/5xx →
//     does nothing and exits 0. It NEVER breaks the end of the session (and NEVER blocks the
//     compaction: always exit 0).
//   - NEVER logs the transcript or the credential.
//
// PRIVACY: the transcript goes to an external LLM on the backend, so the feature is OPT-IN there
// (it only acts with KHALA_INFERENCE_API_KEY configured on the backend). Here, the hook only acts
// when there is a Khala api-key (KHALA_API_KEY): headless auth is exclusively the device-flow
// api-key, bound to the real user.

const fs = require("node:fs");
const envFallback = require("./env-fallback");
const audit = require("./audit-log");
const { projectIdForPath, learnProjects } = require("./project-id");
const { isProjectBlocked, isRestrictedResponse, markRestricted } = require("./project-access");
const { isNameConflictResponse, sessionConflicts } = require("./project-name-conflict");

const { DEFAULT_URL } = require("./default-url");
const { buildAuthHeaders } = require("./auth-headers");
const { projectRoot, gitSignal } = require("./session-files");
const { serverWatch } = require("./alert-notices");
// Short timeout: the end of the session must not hang waiting for the inference. A caller nobody
// waits for (the detached worker of session-distill.js) passes a longer one.
const REQUEST_TIMEOUT_MS = 8000;
// The server reads the conversation for the alerts too: up to 40 s. Only a detached worker waits.
const ALERTS_TIMEOUT_MS = 45 * 1000;
// Character cap of the transcript sent (keeps the END: the most recent messages). The backend
// truncates again to its own cap; this is only a defensive network limit.
const MAX_TRANSCRIPT_CHARS = 48000;

/**
 * Extracts the readable text of a transcript message. `content` may be a string (user messages)
 * or an array of blocks (assistant: text/tool_use/thinking). Only `type=text` blocks are kept:
 * tool calls and thinking are noise.
 * @param {object} message
 * @returns {string}
 */
function textFromMessage(message) {
    if (!message || typeof message !== "object") return "";
    const { content } = message;
    if (typeof content === "string") return content;
    if (Array.isArray(content)) {
        return content
            .filter((block) => block && block.type === "text" && typeof block.text === "string")
            .map((block) => block.text)
            .join("\n");
    }
    return "";
}

/**
 * Turns ONE .jsonl line into the string `role: text`, or "" when the line is broken, of another
 * type, or has no readable text. Keeps the parsing apart (extractTranscript stays simple and its
 * complexity low).
 * @param {string} line
 * @returns {string}
 */
function lineToText(line) {
    const trimmed = line.trim();
    if (trimmed.length === 0) return "";
    let entry;
    try {
        entry = JSON.parse(trimmed);
    } catch {
        return ""; // broken or partial line (the transcript is written asynchronously)
    }
    if (entry.type !== "user" && entry.type !== "assistant") return "";
    const role = entry.message?.role || entry.type;
    const text = textFromMessage(entry.message).trim();
    return text.length > 0 ? `${role}: ${text}` : "";
}

/**
 * Turns the transcript content (.jsonl, one message per line) into readable `role: text`, with
 * only the user/assistant messages, and KEEPS the end up to the cap (the most recent messages).
 * Non-JSON lines and lines of other types are ignored.
 * @param {string} jsonl - raw file content
 * @param {number} [maxChars=MAX_TRANSCRIPT_CHARS]
 * @returns {string}
 */
function extractTranscript(jsonl, maxChars = MAX_TRANSCRIPT_CHARS) {
    if (typeof jsonl !== "string" || jsonl.length === 0) return "";
    const full = jsonl
        .split("\n")
        .map(lineToText)
        .filter((part) => part.length > 0)
        .join("\n\n");
    return full.length <= maxChars ? full : full.slice(full.length - maxChars);
}

/**
 * `resolveProjectId` for a hook that may wait: asks the API first, when the copy on this machine
 * does not say, which project this repository is.
 * @param {string} cwd
 * @param {object} env
 * @returns {Promise<string>}
 */
async function learnProjectId(cwd, env) {
    await learnProjects({ home: cwd }, env);
    return resolveProjectId(cwd, env);
}

/**
 * Derives the projectId: project = REPOSITORY, not the folder the session was opened from.
 * Delegates to `projectIdForPath` (hooks/project-id.js), in this order:
 *   1. `env.KHALA_PROJECT` (explicit override);
 *   2. the project the API gave the repository's Git address (two of the same name are two projects);
 *   3. slug of the `origin` remote of the git root that holds `cwd` (repo subfolder → repo name);
 *   4. basename of the git root (repo without a remote);
 *   5. basename of `cwd` (outside git), the old behaviour;
 *   6. empty `cwd` → "".
 * Never throws: a git error or timeout falls to the next step.
 * Every hook (session-start, session-distill, read-gate, prompt-context, memory-answer) goes
 * through here, so they change together.
 * @param {string} cwd - the event's directory (or file)
 * @param {object} [env=process.env]
 * @param {{ exec?: Function }} [opts] `exec` with the signature of `execFileSync` (tests)
 * @returns {string}
 */
function resolveProjectId(cwd, env = process.env, { exec } = {}) {
    const opts = { env: env || {} };
    if (exec) opts.exec = exec;
    return projectIdForPath(cwd, opts);
}

/**
 * Reads stdin to the end (Claude Code passes the event JSON on stdin).
 * @param {NodeJS.ReadableStream} stream
 * @returns {Promise<string>}
 */
function readStdin(stream) {
    return new Promise((resolve) => {
        let data = "";
        stream.setEncoding("utf8");
        stream.on("data", (chunk) => {
            data += chunk;
        });
        stream.on("end", () => resolve(data));
        stream.on("error", () => resolve("")); // stdin error → treated as empty (silence)
    });
}

/**
 * What a refusal says of the project. 404 PROJECT_RESTRICTED: the account lost access; nothing of this
 * project is kept here anymore. A name that is not available: this session does not send to it again.
 * @returns {Promise<boolean>} is the project restricted?
 */
async function noteRefusal(response, { url, apiKey, projectId, sessionId }) {
    const restricted = await isRestrictedResponse(response);
    if (restricted) markRestricted(projectId, { url, apiKey });
    if (await isNameConflictResponse(response)) sessionConflicts(sessionId, { url, apiKey }).add(projectId);
    return restricted;
}

/**
 * Triggers the inference on the backend. Resolves `false` on a non-2xx status; a network error
 * or timeout rejects, and `run` turns it into `false`. The response is never logged; `onResult`
 * gets only the status and how many observations the server stored (the audit trail). With
 * `alerts`, the server also looks for what the org watches, which takes it longer, and `onAlerts`
 * gets what it found (alert-notices.js).
 * @returns {Promise<boolean>} true when the backend accepted the transcript
 */
async function postInference({ url, apiKey, projectId, transcript, sessionId, git, alerts = false, timeoutMs = alerts ? ALERTS_TIMEOUT_MS : REQUEST_TIMEOUT_MS, onResult = () => undefined, onAlerts = () => undefined }) {
    const endpoint = `${String(url).replace(/\/+$/, "")}/observations/infer`;
    const response = await fetch(endpoint, {
        method: "POST",
        headers: {
            ...buildAuthHeaders({ apiKey }),
            "content-type": "application/json",
            accept: "application/json",
        },
        body: JSON.stringify({ projectId, transcript, sessionId, git, ...(alerts ? { alerts: true } : {}) }),
        signal: AbortSignal.timeout(timeoutMs),
    });
    if (!response.ok) {
        const restricted = await noteRefusal(response, { url, apiKey, projectId, sessionId });
        onResult({ status: response.status, ...(restricted ? { restricted: true } : {}) });
        return false;
    }
    // The body does not matter for the outcome (collection is best-effort); it is drained to free
    // the socket, and its count goes to the audit trail.
    const { inferred, alerts: found } = (await response.json().catch(() => null)) || {};
    onResult({ status: response.status, count: Number.isFinite(inferred) ? inferred : undefined });
    // An older API answers without `alerts`.
    if (alerts && Array.isArray(found)) onAlerts(found);
    return true;
}

/**
 * Resolves the hook's credential from the environment. Returns null when there is no api-key
 * (`KHALA_API_KEY`): the hook then does nothing (disabled).
 */
function resolveAuth(env) {
    const apiKey = env.KHALA_API_KEY;
    if (!apiKey) return null;
    return { apiKey, url: env.KHALA_URL || DEFAULT_URL };
}

/** Parses the event JSON; an empty or invalid body → null (silence). */
function parseEvent(raw) {
    if (!raw || raw.trim().length === 0) return null;
    try {
        return JSON.parse(raw);
    } catch {
        return null; // non-JSON stdin → nothing to do
    }
}

/**
 * Reads the event's transcript and extracts its readable text. Returns "" (silence) when there is
 * no `transcript_path`, the file is unreadable, or there is no usable message.
 */
function loadTranscript(event, readFile) {
    const transcriptPath = event.transcript_path;
    if (!transcriptPath) return "";
    let jsonl;
    try {
        jsonl = readFile(transcriptPath);
    } catch {
        return ""; // unreadable transcript → silence
    }
    return extractTranscript(jsonl);
}

/**
 * RECURSION GUARD. `session-distill` runs `claude -p` to distill the session, and that child
 * session loads Khala itself: its SessionEnd would trigger ANOTHER distillation, which would open
 * another session, and so on until the timeout killed the whole chain (measured on 16/10/2026:
 * dozens of SessionStart in 3 minutes, and the original distillation coming back empty). The
 * distiller marks the child's environment with `KHALA_DISTILLING=1`, and every Khala hook stays
 * quiet when it sees the mark.
 * @param {object} env
 * @returns {boolean}
 */
function isInsideDistill(env) {
    return Boolean(env && env.KHALA_DISTILLING === "1");
}

/**
 * Testable entry point. Reads the config from the environment and the event from stdin, extracts
 * the transcript and triggers the inference. No credential → silence (does nothing). Any
 * exception is swallowed: the end of the session must never break because of the hook.
 * @param {object} [env=process.env]
 * @param {object} [deps]
 * @param {string} [deps.input] - raw event JSON (default: read from stdin)
 * @param {Function} [deps.readFile] - transcript reader (default: fs.readFileSync)
 * @param {string} [deps.projectId] - the project, when the caller knows better than the event's `cwd`
 * @param {string} [deps.git] - what `gitSignal` says of that project's folder
 * @param {number} [deps.timeoutMs] - time the server gets to answer (default: REQUEST_TIMEOUT_MS)
 * @returns {Promise<boolean>} true only when the server accepted the transcript
 */
async function run(env = process.env, deps = {}) {
    if (isInsideDistill(env)) return false;
    // Hook not configured → nothing is sent; only the audit trail says why (no credential).
    const auth = resolveAuth(env);
    const { delivered, ...how } = auth ? await attemptInference(auth, env, deps) : { delivered: false, outcome: "skipped", reason: "no credential" };
    // One audit line per run, saying how it ended (`audit-log.js`).
    (deps.audit || ((entry) => audit.record(entry, env)))({ hook: "infer", step: "infer", ...how });
    return delivered;
}

/** Where the transcript goes: the project the caller named, else the one of the event's folder. */
async function targetOf(event, env, deps) {
    if (deps.projectId) return { projectId: deps.projectId, git: deps.git };
    return { projectId: await learnProjectId(event.cwd, env), git: gitSignal(event.cwd, env) };
}

/**
 * Reads the event and the transcript and posts them. Never throws.
 * @returns {Promise<{ delivered: boolean, outcome: string, session?: string, project?: string, reason?: string, status?: number, count?: number }>}
 */
async function attemptInference(auth, env, deps) {
    const readFile = deps.readFile || ((p) => fs.readFileSync(p, "utf8"));
    const skipped = (reason, session) => ({ delivered: false, outcome: "skipped", reason, session });
    let session;
    try {
        const raw = typeof deps.input === "string" ? deps.input : await readStdin(process.stdin);
        const event = parseEvent(raw);
        if (!event) return skipped("no event");
        session = event.session_id;

        const transcript = loadTranscript(event, readFile);
        if (transcript.length === 0) return skipped("empty transcript", session); // nothing readable → nothing to send

        const { projectId, git } = await targetOf(event, env, deps);
        if (!projectId) return skipped("no project", session); // no project, nowhere to store it
        // No access to a restricted project: nothing of the session leaves the machine.
        if (isProjectBlocked(projectId, { ...auth, store: deps.store })) return skipped("restricted", session);
        if (sessionConflicts(session, auth).has(projectId)) return skipped("name-taken", session);

        let result = {};
        const watch = serverWatch({ auth, projectId, sessionProjectId: resolveProjectId(projectRoot(event, env), env), env, store: deps.store });
        const delivered = await postInference({ ...auth, projectId, transcript, sessionId: session, git, timeoutMs: deps.timeoutMs, ...watch, onResult: (seen) => (result = seen) });
        return { delivered, session, outcome: delivered ? "accepted" : "rejected", project: projectId, ...result };
    } catch (error) {
        // Fail silently: NEVER break the end of the session or the compaction. Only the error's
        // name or code goes to the trail: a fetch message can carry the URL.
        return { delivered: false, session, outcome: "failed", reason: audit.errorLabel(error) };
    }
}

module.exports = {
    isInsideDistill,
    textFromMessage,
    extractTranscript,
    resolveProjectId,
    learnProjectId,
    buildAuthHeaders,
    readStdin,
    postInference,
    run,
    // Reused by session-distill.js (distillation under the subscription), which shares the same
    // credential and the same .env fallback: duplicating them would invite drift.
    resolveAuth,
    loadEnvFallback,
};

// Config fallback: Claude Code does NOT load .env when running hooks. The logic (file order, raw
// `${...}` placeholder) lives in hooks/env-fallback.js. The environment wins.
function loadEnvFallback(env) {
    // Environment → the project's `.env` (only with KHALA_PROJECT_ENV=1) → the
    // machine credential → the `.env` at the plugin root, a raw `${...}` placeholder counting as
    // missing. See hooks/env-fallback.js.
    envFallback.loadEnvFallback(env);
}

