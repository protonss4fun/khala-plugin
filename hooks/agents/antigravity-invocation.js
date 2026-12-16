#!/usr/bin/env node
"use strict";

// Antigravity's SessionStart, PreInvocation and PostToolUse, which do more than one Claude Code
// hook (antigravity.js has what the payloads look like):
//
//   node hooks/agents/antigravity-invocation.js start   (SessionStart)
//   node hooks/agents/antigravity-invocation.js pre     (PreInvocation)
//   node hooks/agents/antigravity-invocation.js post    (PostToolUse on run_command)
//
//   - start: session-start for a conversation, subagent-start for a subagent's (its own
//     `conversationId` under the main one's `rootConversationId`);
//   - post: a command goes to error-recall (it failed) and to secret-alert (it printed a credential).
//     PostToolUse cannot answer anything, so the notice is kept for the conversation's next PreInvocation (the model's next request);
//   - pre: Antigravity has no prompt event. PreInvocation fires before every model request with the
//     turn's `lastUserInput`; when it changed, prompt-context and memory-answer run on it. The kept
//     notices go out with them, in one `injectSteps`.
// Always exits 0; silent when there is nothing to say.

const fs = require("fs");
const path = require("path");
const agentHook = require("../agent-hook");
const capture = require("../session-capture");
const { privateTmpDir, ensurePrivateTmpDir } = require("../private-tmp");
const { withLock } = require("../file-lock");

const AGENT = "antigravity";

/** The conversation's state: the last prompt answered and the notices not delivered yet. */
function statePath(conversationId, env) {
    return path.join(privateTmpDir(env), `khala-antigravity-${String(conversationId).replace(/[^A-Za-z0-9._-]/g, "_")}.json`);
}

function loadState(conversationId, env) {
    try {
        // Before reading: in the shared-tmp fallback this checks the directory is this user's, since
        // what is read here goes to the model as a system step.
        ensurePrivateTmpDir(env);
        const state = JSON.parse(fs.readFileSync(statePath(conversationId, env), "utf8"));
        return { lastPrompt: typeof state.lastPrompt === "string" ? state.lastPrompt : null, pending: Array.isArray(state.pending) ? state.pending : [] };
    } catch {
        return { lastPrompt: null, pending: [] };
    }
}

/**
 * Reads the state, applies `change` and writes it back under the file's lock: two commands that
 * fail in parallel both keep their notice.
 * @returns {({ lastPrompt: (string|null), pending: object[] }|null)} the state before the change
 */
function updateState(conversationId, env, change) {
    try {
        ensurePrivateTmpDir(env);
        const file = statePath(conversationId, env);
        return withLock(`${file}.lock`, () => {
            const state = loadState(conversationId, env);
            fs.writeFileSync(file, JSON.stringify(change(state)), { mode: 0o600 });
            return state;
        });
    } catch {
        // Without the state the next request repeats the prompt's context: harmless.
        return null;
    }
}

/** Runs one Khala hook on the payload; the `injectSteps` it answered (none when silent). */
async function stepsOf(hook, event, raw, env, deps) {
    const sink = { data: "", write(text) { this.data += text; } };
    await (deps.runHook || agentHook.run)([hook, "--agent", AGENT, "--event", event], env, sink, { input: raw });
    const answer = agentHook.lastJson(sink.data);
    return answer && Array.isArray(answer.injectSteps) ? answer.injectSteps : [];
}

async function start(payload, raw, env, deps) {
    const sub = Boolean(payload.rootConversationId) && payload.rootConversationId !== payload.conversationId;
    return sub ? stepsOf("subagent-start", "SubagentStart", raw, env, deps) : stepsOf("session-start", "SessionStart", raw, env, deps);
}

async function post(payload, raw, env, deps) {
    // `error` is the tool's own failure; a command that exited non-zero comes in `result`, which
    // agent-io turns into PostToolUseFailure (antigravity.js#toolError).
    const event = payload.error ? "PostToolUseFailure" : "PostToolUse";
    const steps = (await Promise.all([stepsOf("error-recall", event, raw, env, deps), stepsOf("secret-alert", event, raw, env, deps)])).flat();
    if (steps.length) updateState(payload.conversationId, env, (state) => ({ ...state, pending: [...state.pending, ...steps] }));
    return [];
}

// A prompt equal to the turn before it ("continue" twice) is read as the same turn and gets no
// context: clearing it at Stop would repeat the context when a conversation stops to wait for a
// subagent and resumes on the same prompt.
async function pre(payload, raw, env, deps) {
    const prompt = typeof payload.lastUserInput === "string" ? payload.lastUserInput : "";
    const seen = loadState(payload.conversationId, env);
    const isNew = Boolean(prompt) && prompt !== seen.lastPrompt;
    if (!isNew && !seen.pending.length) return [];
    const answers = isNew
        ? await Promise.all([stepsOf("prompt-context", "UserPromptSubmit", raw, env, deps), stepsOf("memory-answer", "UserPromptSubmit", raw, env, deps)])
        : [];
    // The notices are taken after the hooks ran: one kept meanwhile goes out now, not lost.
    const before = updateState(payload.conversationId, env, (state) => ({ lastPrompt: prompt || state.lastPrompt, pending: [] }));
    return [...answers.flat(), ...(before ? before.pending : [])];
}

const MODES = { start, pre, post };

/**
 * Runs a mode on Antigravity's payload and writes its `injectSteps`, if any. Never throws.
 * @param {string} mode - start | pre | post
 * @param {{ input?: string, env?: object, out?: { write: Function }, runHook?: Function }} [deps]
 * @returns {Promise<object|null>} the answer written, or null
 */
async function main(mode, deps = {}) {
    try {
        const env = deps.env || process.env;
        const out = deps.out || process.stdout;
        const raw = typeof deps.input === "string" ? deps.input : await capture.readStdin(process.stdin);
        const payload = JSON.parse(raw);
        if (!MODES[mode] || !payload || !payload.conversationId) return null;
        const steps = await MODES[mode](payload, raw, env, deps);
        if (!steps.length) return null;
        const answer = { injectSteps: steps };
        out.write(`${JSON.stringify(answer)}\n`);
        return answer;
    } catch {
        return null;
    }
}

if (require.main === module) {
    capture.loadEnvFallback(process.env);
    // The hooks run in this process (agentHook.run), not through agent-hook.js's command line: name
    // the agent here, or every call would say claude-code.
    agentHook.exportAgent(["--agent", AGENT]);
    main(process.argv[2]);
}

module.exports = { main, statePath };
