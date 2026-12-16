"use strict";

// THE KHALA NATIVE PLUGIN FOR OPENCLAW (openclaw.plugin.json and package.json's `openclaw.extensions`
// point here).
//
// OpenClaw runs only a native plugin's hooks, functions registered with `api.on`
// (docs.openclaw.ai/plugins/hooks). Each one builds a payload in Claude Code's shape and runs
// `node hooks/agent-hook.js <hook> --agent openclaw` on it, as the other agents run it from their
// command hooks (openclaw.js translates the rest). The Khala hooks answer in Claude Code's format,
// which becomes the OpenClaw hook's result:
//   - before_prompt_build → session-start on the session's first turn (subagent-start in a session
//     spawned as a subagent), prompt-context and memory-answer, and the kept error notices →
//     `prependContext`;
//   - before_tool_call on `read` and `exec` → read-gate → `{ block, blockReason }`;
//   - after_tool_call → error-recall and secret-alert → a notice kept for the session's next turn (with the
//     `claude-cli` runtime the tool results reach the model inside the same CLI turn);
//   - llm_output → usage (PostModelRequest);
//   - before_message_write → the session's transcript, one `{ role, content }` per line: the
//     person's message without the context Khala added (agent_end's messages include it);
//   - agent_end → capture and usage (Stop); session_end → capture and usage (SessionEnd);
//     before_compaction → capture (PreCompact).
// A subagent's session runs its hooks under its requester's session with `agent_id`, as Claude
// Code's subagents do: it gets the context that session got at its start, and no capture.
// No handler throws: a hook that fails or times out leaves OpenClaw's turn as it was.

const fs = require("fs");
const path = require("path");
const { spawn } = require("child_process");
const { ensurePrivateTmpDir } = require("../private-tmp");

const AGENT_HOOK = path.join(__dirname, "..", "agent-hook.js");
const HOOK_TIMEOUT_MS = 12000;
// OpenClaw's own limits for the hooks that wait (its default is 15 s; a failure blocks the tool).
// The child process of each is killed 2 s earlier, so the handler answers before OpenClaw gives up.
const PROMPT_TIMEOUT_MS = 14000;
const TOOL_TIMEOUT_MS = 8000;
const TIMEOUT_MARGIN_MS = 2000;
// This process lives as long as the Gateway: each collection drops its oldest entry past this.
const MAX_ENTRIES = 1000;
// Messages kept for a session key whose session is not known yet.
const MAX_EARLY_LINES = 200;
// OpenClaw's session key of a subagent (docs.openclaw.ai/tools/subagents).
const SUBAGENT_KEY = /^agent:[^:]+:subagent:/;

/**
 * Runs a Khala hook on the payload in a child process.
 * @returns {Promise<(object|null)>} the JSON of the last line it wrote, or null
 */
function spawnHook(hook, payload, { event, timeoutMs = HOOK_TIMEOUT_MS } = {}) {
    return new Promise((resolve) => {
        const args = [AGENT_HOOK, hook, "--agent", "openclaw"];
        if (event) args.push("--event", event);
        let out = "";
        let input;
        let child;
        try {
            // Before the spawn: a payload that cannot be serialized starts no process.
            input = JSON.stringify(payload);
            child = spawn(process.execPath, args, { env: process.env, stdio: ["pipe", "pipe", "ignore"] });
        } catch {
            return resolve(null);
        }
        const timer = setTimeout(() => child.kill("SIGKILL"), timeoutMs);
        child.stdout.on("data", (chunk) => (out += chunk));
        child.on("error", () => {
            clearTimeout(timer);
            resolve(null);
        });
        child.on("close", () => {
            clearTimeout(timer);
            const lines = out.trim().split("\n").filter(Boolean);
            try {
                resolve(lines.length ? JSON.parse(lines[lines.length - 1]) : null);
            } catch {
                resolve(null);
            }
        });
        child.stdin.on("error", () => undefined);
        child.stdin.end(input);
    });
}

const contextOf = (answer) => (answer && answer.hookSpecificOutput && answer.hookSpecificOutput.additionalContext) || "";
const denialOf = (answer) => {
    const out = answer && answer.hookSpecificOutput;
    return out && out.permissionDecision === "deny" ? out.permissionDecisionReason || "Khala" : null;
};

/** The person's request without the date stamp OpenClaw puts in front of the prompt. */
function promptOf(event) {
    if (typeof event.currentUserMessage === "string") return event.currentUserMessage;
    return String(event.prompt || "").replace(/^\[[A-Za-z]{3} \d{4}-\d{2}-\d{2} [^\]]{1,24}\]\s*/, "");
}

/** after_tool_call's call and result in Claude Code's PostToolUse (or PostToolUseFailure) fields. */
function toolResultOf(event) {
    const failure = event.error ? { hook_event_name: "PostToolUseFailure", error: String(event.error) } : { hook_event_name: "PostToolUse" };
    return { ...failure, tool_name: event.toolName, tool_input: event.params || {}, tool_response: event.result };
}

/** Adds to a Set (or sets in a Map) of this long-lived process, dropping the oldest entry past the limit. */
function remember(collection, key, value) {
    // Deleted first: an entry written again becomes the newest, so a session in use is not the one dropped.
    collection.delete(key);
    if (collection instanceof Map) collection.set(key, value);
    else collection.add(key);
    if (collection.size > MAX_ENTRIES) collection.delete(collection.keys().next().value);
}

const fileSafe = (id) => String(id).replace(/[^A-Za-z0-9._-]/g, "_");

function absolute(file, cwd) {
    return typeof file === "string" && file && !path.isAbsolute(file) ? path.resolve(cwd, file) : file;
}

/**
 * The plugin, with its state in this Gateway process: each session key's session, sessions already
 * started, subagent sessions, kept notices and the calls Prism denied.
 * @param {{ runHook?: Function, transcriptDir?: () => string }} [deps] - tests
 * @returns {{ id: string, name: string, description: string, register: Function }}
 */
function createPlugin(deps = {}) {
    const run = deps.runHook || spawnHook;
    // Never rejects: most calls are not awaited, and a rejection would be the Gateway's.
    const runHook = (...args) => {
        try {
            return Promise.resolve(run(...args)).catch(() => null);
        } catch {
            return Promise.resolve(null);
        }
    };
    const transcriptDir = deps.transcriptDir || (() => ensurePrivateTmpDir());
    // before_message_write has only the session key; OpenClaw keeps the key across `/new`.
    const sessions = new Map();
    // A subagent's session key → its requester's.
    const parents = new Map();
    const started = new Set();
    const pending = new Map();
    // Messages written before their key's session is known (a session resumed after a restart).
    const early = new Map();
    // A denied call's after_tool_call carries the denial as its `error`: not an error to recall.
    const blocked = new Set();

    // By the key's form too: subagent_spawned may come after the subagent's first hooks.
    const isChild = (ctx) => Boolean(ctx && ctx.sessionKey && (parents.has(ctx.sessionKey) || SUBAGENT_KEY.test(ctx.sessionKey)));

    function base(ctx) {
        const cwd = ctx.workspaceDir || process.cwd();
        if (!isChild(ctx)) return { session_id: ctx.sessionId, cwd };
        // Session start recorded its context under the requester's session: subagent-start reads it there.
        return { session_id: sessions.get(parents.get(ctx.sessionKey)) || ctx.sessionId, cwd, agent_id: ctx.sessionKey };
    }

    // Named by the session, not by this process: the capture keeps its offset by session, and a
    // Gateway restart must go on in the same file.
    const transcriptOf = (sessionId) => path.join(transcriptDir(), `khala-openclaw-${fileSafe(sessionId)}.jsonl`);

    function append(sessionId, lines) {
        try {
            fs.appendFileSync(transcriptOf(sessionId), lines.join(""), { mode: 0o600 });
        } catch {
            // Without a transcript the capture sends nothing.
        }
    }

    function learn(sessionKey, sessionId) {
        if (!sessionKey || !sessionId) return;
        remember(sessions, sessionKey, sessionId);
        const lines = early.get(sessionKey);
        if (!lines) return;
        early.delete(sessionKey);
        append(sessionId, lines);
    }

    async function beforePromptBuild(event, ctx) {
        if (!ctx || !ctx.sessionId) return undefined;
        learn(ctx.sessionKey, ctx.sessionId);
        const child = isChild(ctx);
        const opts = { timeoutMs: PROMPT_TIMEOUT_MS - TIMEOUT_MARGIN_MS };
        const jobs = [];
        if (!started.has(ctx.sessionId)) {
            remember(started, ctx.sessionId);
            jobs.push(
                child
                    ? runHook("subagent-start", { ...base(ctx), hook_event_name: "SubagentStart" }, opts)
                    : runHook("session-start", { ...base(ctx), hook_event_name: "SessionStart", source: "startup" }, opts)
            );
        }
        if (!child) {
            const prompt = promptOf(event || {});
            jobs.push(runHook("prompt-context", { ...base(ctx), hook_event_name: "UserPromptSubmit", prompt }, opts));
            jobs.push(runHook("memory-answer", { ...base(ctx), hook_event_name: "UserPromptSubmit", prompt }, opts));
        }
        const texts = (await Promise.all(jobs)).map(contextOf).filter(Boolean);
        const notes = pending.get(ctx.sessionId) || [];
        pending.delete(ctx.sessionId);
        const all = [...texts, ...notes];
        return all.length ? { prependContext: all.join("\n\n") } : undefined;
    }

    async function beforeToolCall(event, ctx) {
        if (!event || !ctx) return undefined;
        const cwd = ctx.workspaceDir || process.cwd();
        const params = { ...(event.params || {}) };
        if (event.toolName === "read") params.path = absolute(params.path, cwd);
        const payload = { ...base(ctx), hook_event_name: "PreToolUse", tool_name: event.toolName, tool_input: params };
        const reason = denialOf(await runHook("read-gate", payload, { timeoutMs: TOOL_TIMEOUT_MS - TIMEOUT_MARGIN_MS }));
        if (!reason) return undefined;
        if (event.toolCallId) remember(blocked, event.toolCallId);
        return { block: true, blockReason: reason };
    }

    async function afterToolCall(event, ctx) {
        if (!event || !ctx || !ctx.sessionId) return;
        if (event.toolCallId && blocked.delete(event.toolCallId)) return;
        const payload = { ...base(ctx), ...toolResultOf(event) };
        const texts = (await Promise.all([runHook("error-recall", payload), runHook("secret-alert", payload)])).map(contextOf).filter(Boolean);
        if (texts.length) remember(pending, ctx.sessionId, [...(pending.get(ctx.sessionId) || []), ...texts]);
    }

    function llmOutput(event, ctx) {
        if (!event || !event.usage) return;
        const from = { ...(ctx || {}), sessionId: (ctx && ctx.sessionId) || event.sessionId };
        if (!from.sessionId) return;
        runHook("usage", { ...base(from), hook_event_name: "PostModelRequest", model: event.model, token_usage: event.usage, request_id: event.runId });
    }

    // Synchronous in OpenClaw: the append happens before the message is written.
    function beforeMessageWrite(event, ctx) {
        const message = event && event.message;
        if (!message || (message.role !== "user" && message.role !== "assistant") || !ctx || !ctx.sessionKey || isChild(ctx)) return undefined;
        const line = `${JSON.stringify({ role: message.role, content: message.content, timestamp: message.timestamp })}\n`;
        const sessionId = sessions.get(ctx.sessionKey);
        if (sessionId) append(sessionId, [line]);
        else remember(early, ctx.sessionKey, [...(early.get(ctx.sessionKey) || []), line].slice(-MAX_EARLY_LINES));
        return undefined;
    }

    // A subagent's conversation is not captured, as in Claude Code.
    function agentEnd(event, ctx) {
        if (!ctx || !ctx.sessionId || isChild(ctx)) return;
        learn(ctx.sessionKey, ctx.sessionId);
        const payload = { ...base(ctx), hook_event_name: "Stop", transcript_path: transcriptOf(ctx.sessionId) };
        runHook("capture", payload);
        runHook("usage", payload);
    }

    /** Drops what was kept for a session that ended. */
    function forget(sessionKey, sessionId) {
        started.delete(sessionId);
        pending.delete(sessionId);
        if (!sessionKey) return;
        // The key goes on to its next session after `/new`, which session_start may already have named.
        if (sessions.get(sessionKey) === sessionId) sessions.delete(sessionKey);
        parents.delete(sessionKey);
    }

    function sessionEnd(event, ctx) {
        const from = { ...(ctx || {}), ...(event && event.sessionId ? { sessionId: event.sessionId } : {}) };
        if (!from.sessionId) return;
        if (!sessions.has(from.sessionKey)) learn(from.sessionKey, from.sessionId);
        const child = isChild(from);
        const payload = { ...base(from), hook_event_name: "SessionEnd", transcript_path: transcriptOf(from.sessionId) };
        forget(from.sessionKey, from.sessionId);
        if (child) return;
        runHook("capture", payload);
        runHook("usage", payload);
    }

    function beforeCompaction(event, ctx) {
        if (!ctx || !ctx.sessionId || isChild(ctx)) return;
        runHook("capture", { ...base(ctx), hook_event_name: "PreCompact", transcript_path: transcriptOf(ctx.sessionId) });
    }

    /** The handler that never throws nor rejects: OpenClaw's turn goes on as if it were not there. */
    const safe = (handler) => (event, ctx) => {
        try {
            const result = handler(event, ctx);
            return result && typeof result.then === "function" ? result.catch(() => undefined) : result;
        } catch {
            return undefined;
        }
    };

    return {
        id: "khala",
        name: "Khala",
        description: "Khala team memory: context, Prism, error recall, capture and usage.",
        register(api) {
            const on = (name, handler, opts) => api.on(name, safe(handler), opts);
            on("session_start", (event, ctx) => learn((event && event.sessionKey) || (ctx && ctx.sessionKey), (event && event.sessionId) || (ctx && ctx.sessionId)));
            on("subagent_spawned", (event, ctx) => {
                if (event && event.childSessionKey) remember(parents, event.childSessionKey, (ctx && ctx.requesterSessionKey) || "");
            });
            on("before_prompt_build", beforePromptBuild, { timeoutMs: PROMPT_TIMEOUT_MS });
            on("before_tool_call", beforeToolCall, { matcher: ["read", "exec"], timeoutMs: TOOL_TIMEOUT_MS });
            on("after_tool_call", afterToolCall);
            on("llm_output", llmOutput);
            on("before_message_write", beforeMessageWrite);
            on("agent_end", agentEnd);
            on("session_end", sessionEnd);
            on("before_compaction", beforeCompaction);
        },
    };
}

module.exports = createPlugin();
module.exports.createPlugin = createPlugin;
