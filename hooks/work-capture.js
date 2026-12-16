#!/usr/bin/env node
"use strict";

// WORK CAPTURE hook (Stop / StopFailure / SessionEnd) — keeps, on this machine, where the work stopped.
//
// When a Claude account reaches its limit the person moves to another one, and the new session knows
// nothing. So at the end of each turn this hook saves the state of the work (work-state.js) with the
// folder, the git facts and how the session stopped; the next session in the folder offers to go on
// (work-resume.js). Nothing is sent anywhere and no model is asked.
//
// THE HOOK ONLY DISPATCHES (as session-usage.js does): a detached process reads the transcript, only
// the part it has not read yet. The event goes to it in an environment variable: it is a few short
// fields, so no file is left behind.
//
// A session may die in the middle of a turn, with no event at all: before offering, `catchUp` reads
// what the known sessions wrote after their last save.
//
// Only in Claude Code with a person in front. On by default; KHALA_WORK_RESUME=0 turns it off. Any
// failure is silent.
//
// Native modules only (hooks/ has no node_modules).

const fs = require("fs");
const { execFileSync, spawn } = require("child_process");
const session = require("./session-capture");
const localStore = require("./local-store");
const { projectRoot } = require("./session-files");
const { readTranscriptFrom } = require("./distill-transcript");
const { hasReader } = require("./client-version");
const { isProjectBlocked } = require("./project-access");
const { emptyWork, foldTranscript, hasAnswer, safeText, LIMIT_ERRORS } = require("./work-state");
const { saveWork, loadSession, stoppedSessions } = require("./work-store");

const GIT_TIMEOUT_MS = 1500;
const GIT_MAX_BUFFER = 16 * 1024 * 1024;
const MAX_FILES = 20;
const FILE_MAX = 200;
const MAX_TASKS = 5;
const TASK_MAX = 120;

const isEnabled = (env) => env.KHALA_WORK_RESUME !== "0";

/** The changed files in `git status --porcelain -z`; a rename is followed by the old name, left out. */
function changedFiles(status) {
    const entries = status.split("\0").filter(Boolean);
    const files = [];
    for (let i = 0; i < entries.length; i++) {
        files.push(entries[i].slice(3));
        if (/^[RC]/.test(entries[i])) i++;
    }
    return files;
}

/**
 * Branch, commit and the names of the files not committed; null outside a repository or when git
 * does not answer in time.
 * @param {string} root
 * @param {{ exec?: Function }} [deps]
 * @returns {({ branch: string, head: string, dirty: number, files: string[] }|null)}
 */
function gitFacts(root, { exec = execFileSync } = {}) {
    // Without the optional lock, our `status` never makes a git command of the person fail.
    const env = { ...process.env, GIT_OPTIONAL_LOCKS: "0" };
    const git = (...args) => exec("git", args, { cwd: root, env, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: GIT_TIMEOUT_MS, maxBuffer: GIT_MAX_BUFFER, windowsHide: true });
    try {
        const files = changedFiles(git("status", "--porcelain", "-z"));
        return {
            branch: safeText(git("rev-parse", "--abbrev-ref", "HEAD"), FILE_MAX),
            head: safeText(git("rev-parse", "--short", "HEAD"), FILE_MAX),
            dirty: files.length,
            files: files.slice(0, MAX_FILES).map((file) => safeText(file, FILE_MAX)),
        };
    } catch {
        return null;
    }
}

/**
 * The state after what the transcript gained since `before`. Only whole lines count: one still being
 * written is left for the next time.
 * @param {(object|null)} before - what is kept of the session
 * @param {{ sessionId: string, transcriptPath: string }} target
 * @param {Function} [readFrom=readTranscriptFrom]
 * @returns {{ work: object, text: string }} the state, with `offset` (how far it was read), and the lines read
 */
function readOn(before, { sessionId, transcriptPath }, readFrom = readTranscriptFrom) {
    // Opened and closed with no conversation: the file was never written, and the end still has to be kept.
    if (before && !fs.existsSync(transcriptPath)) return { work: before, text: "" };
    const known = before && before.transcriptPath === transcriptPath && before.offset <= fs.statSync(transcriptPath).size ? before : { ...emptyWork(), offset: 0 };
    const { text, size } = readFrom(transcriptPath, known.offset);
    const whole = text.slice(0, text.lastIndexOf("\n") + 1);
    const offset = size - Buffer.byteLength(text.slice(whole.length));
    return { work: { ...foldTranscript(known, whole, { sessionId }), offset }, text: whole };
}

/** How the session stopped. A passing failure says nothing, and closing after a limit is still a limit. */
function endOf(event, before) {
    const was = before ? before.end : null;
    if (event.hook_event_name === "StopFailure") return LIMIT_ERRORS.has(event.error) ? "limit" : was;
    if (event.hook_event_name === "SessionEnd") return was === "limit" ? "limit" : "ended";
    return null;
}

/** What was running when the turn ended; only `Stop` tells. */
function backgroundOf(event, before) {
    if (!Array.isArray(event.background_tasks)) return before ? before.background : [];
    return event.background_tasks
        .map((task) => safeText(task && task.description, TASK_MAX))
        .filter(Boolean)
        .slice(0, MAX_TASKS);
}

const saysNothing = (work) => !work.prompt && !work.recap && work.steps.length === 0;

/**
 * The work, in the detached process. Never throws.
 * @param {string} raw - the event `dispatch` handed over
 * @param {object} [env=process.env]
 * @param {{ store?: object, now?: Function, exec?: Function, readFrom?: Function }} [deps] - tests
 * @returns {boolean} whether something was kept
 */
function capture(raw, env = process.env, deps = {}) {
    try {
        const { store = localStore, now = Date.now } = deps;
        const event = JSON.parse(raw);
        const auth = session.resolveAuth(env);
        const root = projectRoot(event, env);
        // From the copy on this machine, which session start renews: this hook makes no request.
        const projectId = session.resolveProjectId(root, env);
        if (!projectId || isProjectBlocked(projectId, { ...auth, store })) return false;
        const target = { sessionId: event.session_id, transcriptPath: event.transcript_path };
        const before = loadSession(auth, projectId, target.sessionId, { store });
        const { work } = readOn(before, target, deps.readFrom);
        if (!before && saysNothing(work)) return false;
        const record = {
            ...work,
            ...target,
            root,
            git: gitFacts(root, { exec: deps.exec }),
            background: backgroundOf(event, before),
            end: endOf(event, before),
            cleared: event.hook_event_name === "SessionEnd" && event.reason === "clear",
            at: event.at || now(),
        };
        return saveWork(auth, projectId, record, { store, now });
    } catch {
        return false; // Silence: the session goes on.
    }
}

/**
 * Reads what the sessions of this folder wrote after their last save: an app that was closed by force,
 * a turn the person interrupted, or a session that had stopped and went on. Never throws.
 * @param {{ url: string, apiKey: string }} auth
 * @param {(string|null)} projectId
 * @param {{ sessionId: string, root: string }} starting - the session that is starting
 * @param {{ store?: object, now?: Function }} [deps]
 */
function catchUp(auth, projectId, starting, { store = localStore, now = Date.now } = {}) {
    for (const record of stoppedSessions(auth, projectId, starting, { store, now })) {
        try {
            const { size, mtimeMs } = fs.statSync(record.transcriptPath);
            if (size === record.offset) continue;
            const { work, text } = readOn(record, record);
            // Claude Code writes some lines after the session stops: only an answer says it went on.
            const stopped = record.end && !hasAnswer(text, record);
            const since = stopped ? { end: record.end, at: record.at } : { end: null, at: Math.max(record.at, Math.trunc(mtimeMs)) };
            saveWork(auth, projectId, { ...record, ...work, ...since }, { store, now });
        } catch {
            // its transcript is gone: what was saved still counts
        }
    }
}

/** The only fields the detached process needs: never the answer's text. */
function slim({ hook_event_name, session_id, transcript_path, cwd, error, reason, background_tasks }, at) {
    const tasks = Array.isArray(background_tasks) ? background_tasks.slice(0, MAX_TASKS).map((task) => ({ description: safeText(task && task.description, TASK_MAX) })) : undefined;
    return JSON.stringify({ hook_event_name, session_id, transcript_path, cwd, error, reason, background_tasks: tasks, at });
}

/** Does this session keep its work? Only with a credential and a person in front, and not turned off. */
function takesPart(env) {
    return isEnabled(env) && hasReader(env) && !session.isInsideDistill(env) && Boolean(session.resolveAuth(env));
}

/**
 * The hook: hands the event to a detached process. Never throws.
 * @param {string} raw - the hook's raw event
 * @param {object} [env=process.env]
 * @param {{ spawn?: Function, now?: Function }} [deps] - tests
 * @returns {boolean} whether the process was started
 */
function dispatch(raw, env = process.env, deps = {}) {
    try {
        if (!raw || !takesPart(env)) return false;
        const event = JSON.parse(raw);
        if (!event.session_id || !event.transcript_path) return false;
        const child = (deps.spawn || spawn)(process.execPath, [__filename], {
            detached: true,
            stdio: "ignore",
            windowsHide: true,
            env: { ...env, KHALA_WORK_EVENT: slim(event, (deps.now || Date.now)()) },
        });
        child.unref();
        return true;
    } catch {
        return false; // Silence: the turn goes on.
    }
}

/**
 * Direct execution: the detached process captures; the hook only dispatches and returns.
 * @param {object} [env=process.env]
 * @param {object} [deps] - `capture`, `loadEnv`, `readStdin`, `dispatch` (tests)
 * @returns {Promise<unknown>}
 */
function main(env = process.env, deps = {}) {
    // It inherits the credential the hook already resolved.
    if (env.KHALA_WORK_EVENT) return Promise.resolve((deps.capture || capture)(env.KHALA_WORK_EVENT, env));
    (deps.loadEnv || session.loadEnvFallback)(env);
    return (deps.readStdin || (() => session.readStdin(process.stdin)))()
        .then((raw) => (deps.dispatch || dispatch)(raw, env))
        .catch(() => undefined);
}

module.exports = { main, dispatch, capture, catchUp, gitFacts, isEnabled, takesPart };

// Direct execution (Claude Code runs `node hooks/work-capture.js`).
if (require.main === module) main();
