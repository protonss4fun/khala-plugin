"use strict";

// WHERE THE WORK STOPPED, read from the session's transcript: the person's last request, the list of
// steps, the last recap, the open question and the pull requests.
//
// Claude Code writes all of it in the transcript as the session goes, so no model is asked: the account
// that hit its limit could not answer anyway. The lines are folded into the state read before, so
// each turn reads only what it added (work-capture.js).
//
// What counts:
//   · only lines of THIS session: a resumed or forked one starts with a copy of the earlier lines;
//   · only the main agent's: a subagent's list is not the person's work;
//   · a tool call only in an `assistant` line, and its result in a `user` one. Claude Code also writes
//     the conversation again in its request lines, and an `advance` counted twice would skip a step.
//
// Every text is masked and capped here, before it can reach the disk. Pure: no file is read.
//
// Native modules only (hooks/ has no node_modules).

const { cleanLine } = require("./sanitize");
const { maskSecrets } = require("./secret-rules");

const TITLE_MAX = 120;
const PROMPT_MAX = 500;
const STEP_MAX = 200;
const RECAP_MAX = 600;
const ASK_MAX = 200;
const URL_MAX = 300;
const MAX_STEPS = 20;
const MAX_PRS = 10;

const PENDING = "pending";
const IN_PROGRESS = "in_progress";
const COMPLETED = "completed";
const STATUSES = new Set([PENDING, IN_PROGRESS, COMPLETED]);

// The API errors that only another account, or waiting, solves. The others are passing failures.
const LIMIT_ERRORS = new Set(["rate_limit", "billing_error", "authentication_failed", "oauth_org_not_allowed", "account_on_hold"]);

// A line with none of these has nothing for us: it is not even parsed (a transcript has many MB).
const MARKS = ["last-prompt", "-title", "pr-link", "__update_plan", "__wrap_up", "TodoWrite", "TaskUpdate", '"task"'];

/** The state before any line. `titleBy`: who named the session ("person" or "ai"). */
function emptyWork() {
    return { title: "", titleBy: null, prompt: "", steps: [], recap: "", ask: "", prs: [] };
}

/** One line of text, masked and capped; "" for anything that is not a string. */
const safeText = (value, max) => cleanLine(maskSecrets(value), max);

const statusOf = (value) => (STATUSES.has(value) ? value : PENDING);

/** At most MAX_STEPS: the oldest completed ones go first, since what is still to do matters more. */
function trimSteps(steps) {
    let excess = steps.length - MAX_STEPS;
    return steps.filter((step) => step.status !== COMPLETED || excess-- <= 0).slice(0, MAX_STEPS);
}

/** The list a tool sent, as steps; null when it is not a list. */
function toSteps(items) {
    if (!Array.isArray(items)) return null;
    const steps = items.filter((item) => item && typeof item.content === "string").map((item) => ({ text: safeText(item.content, STEP_MAX), status: statusOf(item.status) }));
    return trimSteps(steps);
}

const withStatus = (steps, index, status) => steps.map((step, i) => (i === index ? { ...step, status } : step));

/** The current step is done and the next pending one starts. */
function advance(steps) {
    const done = steps.map((step) => (step.status === IN_PROGRESS ? { ...step, status: COMPLETED } : step));
    return withStatus(done, done.findIndex((step) => step.status === PENDING), IN_PROGRESS);
}

/** The app's list: a whole new one, `advance`, or `done` and `start` with 1-based numbers. */
function plan(work, input) {
    const replaced = toSteps(input.items);
    if (replaced) return { ...work, steps: replaced };
    let steps = input.advance === true ? advance(work.steps) : work.steps;
    for (const n of Array.isArray(input.done) ? input.done : []) steps = withStatus(steps, n - 1, COMPLETED);
    if (Number.isInteger(input.start)) steps = withStatus(steps, input.start - 1, IN_PROGRESS);
    return { ...work, steps };
}

/** The end of a turn in the app. It checks the list off, unless the work waits for the person. */
function wrapUp(work, input) {
    const steps = input.blocked === true ? work.steps : work.steps.map((step) => ({ ...step, status: COMPLETED }));
    return { ...work, steps, recap: safeText(input.recap, RECAP_MAX), ask: safeText(input.ask, ASK_MAX) };
}

function todoWrite(work, input) {
    const steps = toSteps(input.todos);
    return steps ? { ...work, steps } : work;
}

/** The terminal's task, by its id; a deleted one leaves the list. */
function taskUpdate(work, { taskId, status }) {
    if (status === "deleted") return { ...work, steps: work.steps.filter((step) => step.id !== taskId) };
    if (!STATUSES.has(status)) return work;
    return { ...work, steps: work.steps.map((step) => (step.id === taskId ? { ...step, status } : step)) };
}

/** The terminal's new task: its id is only in the result of the call. */
function taskCreated(work, task) {
    if (!task || typeof task.id !== "string" || typeof task.subject !== "string") return work;
    if (work.steps.some((step) => step.id === task.id)) return work;
    return { ...work, steps: trimSteps([...work.steps, { id: task.id, text: safeText(task.subject, STEP_MAX), status: PENDING }]) };
}

/** The app's tools come with their server's name in front. */
function toolOf(name) {
    if (typeof name !== "string") return null;
    if (name.endsWith("__update_plan")) return plan;
    if (name.endsWith("__wrap_up")) return wrapUp;
    return { TodoWrite: todoWrite, TaskUpdate: taskUpdate }[name] || null;
}

function assistantLine(work, entry) {
    const content = entry.message && entry.message.content;
    if (!Array.isArray(content)) return work;
    return content.reduce((current, block) => {
        const apply = block && block.type === "tool_use" && block.input ? toolOf(block.name) : null;
        return apply ? apply(current, block.input) : current;
    }, work);
}

/** The same request is written many times in a session; only a different one answers the open question. */
function promptLine(work, entry) {
    const prompt = safeText(entry.lastPrompt, PROMPT_MAX);
    return !prompt || prompt === work.prompt ? work : { ...work, prompt, ask: "" };
}

function titleLine(work, value, by) {
    const title = safeText(value, TITLE_MAX);
    if (!title || (by === "ai" && work.titleBy === "person")) return work;
    return { ...work, title, titleBy: by };
}

function prLine(work, entry) {
    const url = safeText(entry.prUrl, URL_MAX);
    if (!/^https:\/\/\S+$/.test(url)) return work;
    return { ...work, prs: [...work.prs.filter((known) => known !== url), url].slice(-MAX_PRS) };
}

const LINES = Object.freeze({
    assistant: assistantLine,
    user: (work, entry) => taskCreated(work, entry.toolUseResult && entry.toolUseResult.task),
    "last-prompt": promptLine,
    "custom-title": (work, entry) => titleLine(work, entry.customTitle, "person"),
    "ai-title": (work, entry) => titleLine(work, entry.aiTitle, "ai"),
    "pr-link": prLine,
});

/** A line as an object; null when it has none of `marks` or is broken. */
function parse(line, marks) {
    if (!marks.some((mark) => line.includes(mark))) return null;
    try {
        return JSON.parse(line);
    } catch {
        return null;
    }
}

/**
 * The state after these transcript lines.
 * @param {object} work - the state before them (`emptyWork()` at first); it is never changed
 * @param {string} text - whole JSONL lines
 * @param {{ sessionId: string }} session - lines of another session do not count
 * @returns {object}
 */
function foldTranscript(work, text, { sessionId }) {
    let current = work;
    for (const line of text.split("\n")) {
        const entry = parse(line, MARKS);
        if (!entry || entry.sessionId !== sessionId || entry.isSidechain === true) continue;
        if (Object.hasOwn(LINES, entry.type)) current = LINES[entry.type](current, entry);
    }
    return current;
}

/**
 * Did the session answer in these lines? After an error Claude Code goes on writing in the transcript,
 * and the error itself is written as an answer: only a real one says that the session is at work again.
 * @param {string} text - whole JSONL lines
 * @param {{ sessionId: string }} session
 * @returns {boolean}
 */
function hasAnswer(text, { sessionId }) {
    return text.split("\n").some((line) => {
        const entry = parse(line, ['"assistant"']);
        return Boolean(entry) && entry.type === "assistant" && entry.sessionId === sessionId && !entry.isSidechain && !entry.isApiErrorMessage;
    });
}

/** Is there anything left to pick up? */
function isOpen({ end, ask, steps }) {
    return end === "limit" || Boolean(ask) || steps.some((step) => step.status !== COMPLETED);
}

module.exports = { emptyWork, foldTranscript, hasAnswer, isOpen, safeText, LIMIT_ERRORS };
