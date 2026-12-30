#!/usr/bin/env node
"use strict";

// THE MEETING MINUTES A PERSON ASKED FOR, WRITTEN BY THEIR OWN CLAUDE CODE.
//
// In the Khala console the person picks a meeting and "My Claude Code". This hook finds that
// request and writes the minutes outside the conversation:
//
//   1. SessionStart and UserPromptSubmit start a detached worker, at most once a minute per account,
//      and return at once: the hook itself makes no request. Only in Claude Code with a person in the
//      session (never `claude -p` or the SDK);
//   2. the worker asks `GET /meetings/minutes-request/task`. With a request waiting, it runs the
//      person's `claude` on what was said and sends the text to `POST /meetings/minutes-request/minutes`.
//
// What was said in the meeting never reaches the disk, the audit trail or the conversation:
//   - it goes to `claude` through stdin, with no session saved (`--no-session-persistence`);
//   - `--safe-mode` keeps every other plugin and hook of the machine out, no tool is available and
//     no MCP server is loaded: an instruction hidden in the text has nothing to call.
// A `claude` too old for one of these flags refuses them, and nothing is written: never without them.
//
// Kept in `~/.khala/meeting-minutes.json` (0600, per account, atomic write): when to ask again, the
// failures of the current request and the notice to show. The API answering that meetings are off
// holds for OFF_MS; a new session asks again anyway. A request that failed MAX_TRIES times is left
// alone, and the person is told once; its id goes along (`?skip=`), so the API does not send again
// what was said.
//
// `KHALA_MEETING_MINUTES=0` turns it off. Native modules only. Silent without a credential; never throws.

const fs = require("fs");
const path = require("path");
const { execFileSync, spawn } = require("child_process");
const audit = require("./audit-log");
const capture = require("./session-capture");
const { buildAuthHeaders } = require("./auth-headers");
const { hasReader } = require("./client-version");
const { BINARY_NOT_FOUND, NOT_LOGGED_IN, buildChildEnv, failureReason, resolveClaudeBinary } = require("./distill-local");
const { tryLock, unlock, withLock } = require("./file-lock");
const { translator } = require("./i18n");
const { ownerOf } = require("./local-store");
const { credentialsPathFor } = require("./machine-credentials");
const { ensurePrivateTmpDir } = require("./private-tmp");
const messages = require("./messages/meeting-minutes");

const FILE_NAME = "meeting-minutes.json";
const FILE_MODE = 0o600;
const DIR_MODE = 0o700;
const ASK_EVERY_MS = 60 * 1000;
const OFF_MS = 6 * 60 * 60 * 1000;
const REQUEST_TIMEOUT_MS = 15 * 1000;
const WRITE_TIMEOUT_MS = 5 * 60 * 1000;
// Longer than one whole run (the request, the writing and every attempt to send).
const LOCK_STALE_MS = 10 * 60 * 1000;
const MAX_OUTPUT_BYTES = 1024 * 1024;
const MAX_TRIES = 2;
const SEND_ATTEMPTS = 3;
const SEND_WAIT_MS = 2000;
const REQUEST_CLOSED = "MEETINGS_REQUEST_NOT_FOUND";
// A refusal of this one request: meetings are on, so the next one is still asked for.
const REQUEST_REFUSALS = new Set([REQUEST_CLOSED, "MEETINGS_MEETING_NOT_FOUND"]);
const REFUSED_STATUS = new Set([401, 403, 404]);
// An alias, not a dated id: see DEFAULT_DISTILL_MODEL.
const WRITE_ARGS = ["-p", "--model", "sonnet", "--tools", "", "--strict-mcp-config", "--safe-mode", "--no-session-persistence"];

/** Where the state of every account is kept: next to the machine credential. */
const statePath = (env) => path.join(path.dirname(credentialsPathFor(env)), FILE_NAME);

/** The state of every account; {} when the file is missing or cannot be read. */
function readOwners(file) {
    try {
        const saved = JSON.parse(fs.readFileSync(file, "utf8"));
        return saved && typeof saved.owners === "object" && saved.owners ? saved.owners : {};
    } catch {
        return {};
    }
}

/** Reads, changes and writes this account's state under a lock; returns the state before the change. */
function updateState(env, owner, change) {
    const file = statePath(env);
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: DIR_MODE });
    return withLock(`${file}.lock`, () => {
        const owners = readOwners(file);
        const before = owners[owner] || {};
        const next = change(before);
        if (next === before) return before;
        const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
        try {
            fs.writeFileSync(tmp, JSON.stringify({ owners: { ...owners, [owner]: next } }), { encoding: "utf8", mode: FILE_MODE });
            fs.renameSync(tmp, file);
        } finally {
            fs.rmSync(tmp, { force: true });
        }
        return before;
    });
}

/** Is the hook off on this machine, or running inside a session Khala itself opened? */
const isOff = (env) => String(env.KHALA_MEETING_MINUTES || "").trim() === "0" || capture.isInsideDistill(env);

/** Is it time to ask? A clock that went back must not silence the hook. */
function isDue({ askedAt = 0, offUntil = 0 }, now, isNewSession) {
    const waited = now - askedAt;
    if (waited >= 0 && waited < ASK_EVERY_MS) return false;
    return isNewSession || now >= offUntil || offUntil - now > OFF_MS;
}

/** The hook's event; {} when it is missing or invalid. */
function eventOf(raw) {
    try {
        return JSON.parse(raw) || {};
    } catch {
        return {};
    }
}

/** Starts the detached process that asks the API and writes the minutes. */
function startWorker(env, deps) {
    const child = (deps.spawn || spawn)(process.execPath, [__filename], { detached: true, stdio: "ignore", env: { ...env, KHALA_MINUTES_WORKER: "1" } });
    if (child && typeof child.unref === "function") child.unref();
}

/**
 * The hook: shows a notice left by the worker and, when it is time, starts the next one.
 * @param {string} raw - the hook's raw event
 * @param {object} [env=process.env]
 * @param {{ write: Function }} [out=process.stdout]
 * @param {{ now?: Function, spawn?: Function }} [deps] - tests
 * @returns {boolean} whether a worker was started
 */
function dispatch(raw, env = process.env, out = process.stdout, deps = {}) {
    try {
        const auth = capture.resolveAuth(env);
        if (isOff(env) || !auth || !hasReader(env)) return false;
        const now = (deps.now || Date.now)();
        const event = eventOf(raw);
        const isNewSession = event.hook_event_name === "SessionStart" && event.source === "startup";
        let due = false;
        const { notice } = updateState(env, ownerOf(auth), (state) => {
            due = isDue(state, now, isNewSession);
            return due || state.notice ? { ...state, notice: undefined, askedAt: due ? now : state.askedAt } : state;
        });
        if (notice) out.write(`${JSON.stringify({ systemMessage: translator(messages, env)(isPersons(notice) ? "failedLogin" : "failed", { reason: notice }) })}\n`);
        if (due) startWorker(env, deps);
        return due;
    } catch {
        return false; // Silence: the session goes on.
    }
}

/** The error code of an API answer, or "". */
async function errorCodeOf(response) {
    try {
        const { cause } = await response.json();
        return String(cause.errors[0].error);
    } catch {
        return "";
    }
}

/** Calls the API with the person's key. */
function call(auth, route, { body, fetchImpl = fetch } = {}) {
    return fetchImpl(`${String(auth.url).replace(/\/+$/, "")}/meetings/minutes-request/${route}`, {
        method: body ? "POST" : "GET",
        headers: { ...buildAuthHeaders({ apiKey: auth.apiKey }), accept: "application/json", ...(body ? { "content-type": "application/json" } : {}) },
        ...(body ? { body: JSON.stringify(body) } : {}),
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
}

/** The request waiting for this person (other than the one given up), or null; `off` when the API has no meetings for this account. */
async function fetchTask(auth, givenUp, deps) {
    const response = await call(auth, givenUp ? `task?skip=${encodeURIComponent(givenUp)}` : "task", deps);
    if (!response.ok) return { task: null, off: REFUSED_STATUS.has(response.status) && !REQUEST_REFUSALS.has(await errorCodeOf(response)) };
    const task = await response.json();
    const isTask = Boolean(task) && ["requestId", "rules", "text"].every((field) => typeof task[field] === "string" && task[field]);
    return { task: isTask ? task : null, off: false };
}

/**
 * Runs the person's `claude` on the request.
 * @returns {{ body: string } | { reason: string }} the minutes, or why there are none (a fixed label)
 */
function write({ rules, text }, env, { exec = execFileSync } = {}) {
    const binary = resolveClaudeBinary(env);
    if (!binary) return { reason: BINARY_NOT_FOUND };
    try {
        const body = exec(binary, WRITE_ARGS, {
            cwd: ensurePrivateTmpDir(env),
            env: buildChildEnv(env),
            input: `${rules}\n\n${text}`,
            timeout: WRITE_TIMEOUT_MS,
            maxBuffer: MAX_OUTPUT_BYTES,
            encoding: "utf8",
            stdio: ["pipe", "pipe", "pipe"],
        }).trim();
        return body ? { body } : { reason: "empty answer" };
    } catch (error) {
        return { reason: failureReason(error, WRITE_TIMEOUT_MS) };
    }
}

/**
 * Sends the minutes. The API down is tried again: the text exists only here.
 * @returns {Promise<string>} "" when the request is closed (saved, or canceled meanwhile), else why not
 */
async function send(auth, body, deps) {
    let reason = "";
    for (let attempt = 1; attempt <= SEND_ATTEMPTS; attempt += 1) {
        try {
            const response = await call(auth, "minutes", { ...deps, body });
            if (response.ok || (response.status === 404 && (await errorCodeOf(response)) === REQUEST_CLOSED)) return "";
            reason = `HTTP ${response.status}`;
            if (response.status < 500 && response.status !== 429) return reason;
        } catch (error) {
            reason = audit.errorLabel(error);
        }
        if (attempt < SEND_ATTEMPTS) await new Promise((resolve) => setTimeout(resolve, deps.waitMs === undefined ? SEND_WAIT_MS : deps.waitMs));
    }
    return reason;
}

/** Can only the person fix it, by installing Claude Code or logging in? */
const isPersons = (reason) => reason === BINARY_NOT_FOUND || reason.endsWith(NOT_LOGGED_IN);

/** Counts the failure; the last one, or one only the person can fix, leaves the notice. */
function keepFailure(env, owner, requestId, reason) {
    updateState(env, owner, (state) => {
        const before = state.failed && state.failed.requestId === requestId ? state.failed.tries : 0;
        const tries = isPersons(reason) ? MAX_TRIES : before + 1;
        return { ...state, failed: { requestId, tries }, notice: tries >= MAX_TRIES ? reason : state.notice };
    });
}

/** One run of the worker, with the lock held. */
async function serve(auth, env, deps) {
    const owner = ownerOf(auth);
    const now = deps.now || Date.now;
    const { failed } = readOwners(statePath(env))[owner] || {};
    const givenUp = failed && failed.tries >= MAX_TRIES ? failed.requestId : "";
    const { task, off } = await fetchTask(auth, givenUp, deps);
    updateState(env, owner, (state) => (off || state.offUntil ? { ...state, offUntil: off ? now() + OFF_MS : undefined } : state));
    if (!task || task.requestId === givenUp) return;
    const started = now();
    const written = write(task, env, deps);
    const reason = written.reason || (await send(auth, { requestId: task.requestId, body: written.body }, deps));
    audit.record({ hook: "minutes", step: "write", outcome: reason ? "failed" : "ok", reason, ms: now() - started }, env);
    if (reason) keepFailure(env, owner, task.requestId, reason);
}

/**
 * The detached worker: one at a time per account, so a request is never written twice.
 * @param {object} [env=process.env]
 * @param {{ fetchImpl?: Function, exec?: Function, now?: Function, waitMs?: number }} [deps] - tests
 * @returns {Promise<void>}
 */
async function work(env = process.env, deps = {}) {
    const auth = capture.resolveAuth(env);
    if (isOff(env) || !auth) return;
    const lock = `${statePath(env)}.${ownerOf(auth).slice(0, 16)}.work`;
    try {
        fs.mkdirSync(path.dirname(lock), { recursive: true, mode: DIR_MODE });
        if (!tryLock(lock, LOCK_STALE_MS)) return;
        try {
            await serve(auth, env, deps);
        } finally {
            unlock(lock);
        }
    } catch {
        // The API is down: the next minute asks again.
    }
}

/** Direct execution: the worker does the work; the hook only dispatches and returns. */
async function main(env = process.env) {
    if (env.KHALA_MINUTES_WORKER === "1") return work(env);
    capture.loadEnvFallback(env);
    const raw = process.stdin.isTTY ? "" : await capture.readStdin(process.stdin);
    return dispatch(raw, env);
}

module.exports = { dispatch, work, statePath, ASK_EVERY_MS, OFF_MS, WRITE_ARGS };

if (require.main === module) main().catch(() => undefined);
