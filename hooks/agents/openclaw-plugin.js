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
//   - after_tool_call → error-recall → a notice kept for the session's next turn (with the
//     `claude-cli` runtime the tool results reach the model inside the same CLI turn);
//   - llm_output → usage (PostModelRequest);
//   - before_message_write → the session's transcript, one `{ role, content }` per line: the
//     person's message without the context Khala added (agent_end's messages include it);
//   - agent_end → capture and usage (Stop); session_end → capture and usage (SessionEnd), then a
//     new transcript for the session key; before_compaction → capture (PreCompact).
// No handler throws: a hook that fails or times out leaves OpenClaw's turn as it was.

const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const { spawn } = require("child_process");
const { ensurePrivateTmpDir } = require("../private-tmp");

const AGENT_HOOK = path.join(__dirname, "..", "agent-hook.js");
const HOOK_TIMEOUT_MS = 12000;
// OpenClaw's own limits for the hooks that wait (its default is 15 s; a failure blocks the tool).
const PROMPT_TIMEOUT_MS = 14000;
const TOOL_TIMEOUT_MS = 8000;

/**
 * Runs a Khala hook on the payload in a child process.
 * @returns {Promise<(object|null)>} the JSON of the last line it wrote, or null
 */
function spawnHook(hook, payload, { event, timeoutMs = HOOK_TIMEOUT_MS } = {}) {
    return new Promise((resolve) => {
        const args = [AGENT_HOOK, hook, "--agent", "openclaw"];
        if (event) args.push("--event", event);
        let out = "";
        let child;
        try {
            child = spawn(process.execPath, args, { env: process.env, stdio: ["pipe", "pipe", "ignore"] });
        } catch {
            return resolve(null);
        }
        const timer = setTimeout(() => child.kill("SIGKILL"), timeoutMs);
        child.stdout.on("data", (chunk) => (out += chunk));
        child.on("error", () => resolve(null));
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
        child.stdin.end(JSON.stringify(payload));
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
    return String(event.prompt || "").replace(/^\[[^\]]{8,40}\]\s*/, "");
}

/** after_tool_call's call and result in Claude Code's PostToolUse (or PostToolUseFailure) fields. */
function toolResultOf(event) {
    const failure = event.error ? { hook_event_name: "PostToolUseFailure", error: String(event.error) } : { hook_event_name: "PostToolUse" };
    return { ...failure, tool_name: event.toolName, tool_input: event.params || {}, tool_response: event.result };
}

function absolute(file, cwd) {
    return typeof file === "string" && file && !path.isAbsolute(file) ? path.resolve(cwd, file) : file;
}

/**
 * The plugin, with its state in this Gateway process: sessions already started, subagent sessions,
 * kept notices, calls Prism denied and each session key's transcript file.
 * @param {{ runHook?: Function, transcriptDir?: () => string }} [deps] - tests
 * @returns {{ id: string, name: string, description: string, register: Function }}
 */
function createPlugin(deps = {}) {
    const runHook = deps.runHook || spawnHook;
    const transcriptDir = deps.transcriptDir || (() => ensurePrivateTmpDir());
    const started = new Set();
    const children = new Set();
    const pending = new Map();
    // A denied call's after_tool_call carries the denial as its `error`: not an error to recall.
    const blocked = new Set();
    // OpenClaw keeps the session key across `/new`: each session of a key writes its own file.
    const transcripts = new Map();

    const base = (ctx) => ({ session_id: ctx.sessionId, cwd: ctx.workspaceDir || process.cwd() });

    function transcriptOf(key) {
        if (!transcripts.has(key)) {
            const name = `khala-openclaw-${String(key).replace(/[^A-Za-z0-9._-]/g, "_")}-${crypto.randomUUID()}.jsonl`;
            transcripts.set(key, path.join(transcriptDir(), name));
        }
        return transcripts.get(key);
    }

    async function beforePromptBuild(event, ctx) {
        if (!ctx || !ctx.sessionId) return undefined;
        const child = Boolean(ctx.sessionKey && children.has(ctx.sessionKey));
        const jobs = [];
        if (!started.has(ctx.sessionId)) {
            started.add(ctx.sessionId);
            jobs.push(
                child
                    ? runHook("subagent-start", { ...base(ctx), hook_event_name: "SubagentStart", agent_id: ctx.sessionKey })
                    : runHook("session-start", { ...base(ctx), hook_event_name: "SessionStart", source: "startup" })
            );
        }
        if (!child) {
            const prompt = promptOf(event || {});
            jobs.push(runHook("prompt-context", { ...base(ctx), hook_event_name: "UserPromptSubmit", prompt }));
            jobs.push(runHook("memory-answer", { ...base(ctx), hook_event_name: "UserPromptSubmit", prompt }));
        }
        const texts = (await Promise.all(jobs)).map(contextOf).filter(Boolean);
        const notes = pending.get(ctx.sessionId) || [];
        pending.delete(ctx.sessionId);
        const all = [...texts, ...notes];
        return all.length ? { prependContext: all.join("\n\n") } : undefined;
    }

    async function beforeToolCall(event, ctx) {
        const cwd = (ctx && ctx.workspaceDir) || process.cwd();
        const params = { ...((event && event.params) || {}) };
        if (event.toolName === "read") params.path = absolute(params.path, cwd);
        const answer = await runHook("read-gate", { ...base(ctx || {}), cwd, hook_event_name: "PreToolUse", tool_name: event.toolName, tool_input: params });
        const reason = denialOf(answer);
        if (!reason) return undefined;
        if (event.toolCallId) blocked.add(event.toolCallId);
        return { block: true, blockReason: reason };
    }

    async function afterToolCall(event, ctx) {
        if (!event || !ctx || !ctx.sessionId) return;
        if (event.toolCallId && blocked.delete(event.toolCallId)) return;
        const answer = await runHook("error-recall", { ...base(ctx), ...toolResultOf(event) });
        const text = contextOf(answer);
        if (text) pending.set(ctx.sessionId, [...(pending.get(ctx.sessionId) || []), text]);
    }

    function llmOutput(event, ctx) {
        if (!event || !event.usage) return;
        runHook("usage", {
            ...base(ctx || {}),
            session_id: event.sessionId || (ctx && ctx.sessionId),
            hook_event_name: "PostModelRequest",
            model: event.model,
            token_usage: event.usage,
            request_id: event.runId,
        });
    }

    // Synchronous in OpenClaw: the append happens before the message is written.
    function beforeMessageWrite(event, ctx) {
        const message = event && event.message;
        if (!message || (message.role !== "user" && message.role !== "assistant") || !ctx || !ctx.sessionKey) return undefined;
        try {
            const line = JSON.stringify({ role: message.role, content: message.content, timestamp: message.timestamp });
            fs.appendFileSync(transcriptOf(ctx.sessionKey), `${line}\n`, { mode: 0o600 });
        } catch {
            // Without a transcript the capture sends nothing.
        }
        return undefined;
    }

    function agentEnd(event, ctx) {
        if (!ctx || !ctx.sessionId) return;
        const payload = { ...base(ctx), hook_event_name: "Stop", transcript_path: transcriptOf(ctx.sessionKey || ctx.sessionId) };
        runHook("capture", payload);
        runHook("usage", payload);
    }

    function sessionEnd(event, ctx) {
        const sessionId = (event && event.sessionId) || (ctx && ctx.sessionId);
        if (!sessionId) return;
        const key = (ctx && ctx.sessionKey) || sessionId;
        const payload = { ...base(ctx || {}), session_id: sessionId, hook_event_name: "SessionEnd", transcript_path: transcriptOf(key) };
        // The next session of this key (after `/new`) starts a file of its own; this one stays for the
        // capture worker, and private-tmp's weekly prune removes it.
        transcripts.delete(key);
        started.delete(sessionId);
        pending.delete(sessionId);
        runHook("capture", payload);
        runHook("usage", payload);
    }

    function beforeCompaction(event, ctx) {
        if (!ctx || !ctx.sessionId) return;
        runHook("capture", { ...base(ctx), hook_event_name: "PreCompact", transcript_path: transcriptOf(ctx.sessionKey || ctx.sessionId) });
    }

    return {
        id: "khala",
        name: "Khala",
        description: "Khala team memory: context, Prism, error recall, capture and usage.",
        register(api) {
            api.on("subagent_spawned", (event) => {
                if (event && event.childSessionKey) children.add(event.childSessionKey);
            });
            api.on("before_prompt_build", beforePromptBuild, { timeoutMs: PROMPT_TIMEOUT_MS });
            api.on("before_tool_call", beforeToolCall, { matcher: ["read", "exec"], timeoutMs: TOOL_TIMEOUT_MS });
            api.on("after_tool_call", afterToolCall);
            api.on("llm_output", llmOutput);
            api.on("before_message_write", beforeMessageWrite);
            api.on("agent_end", agentEnd);
            api.on("session_end", sessionEnd);
            api.on("before_compaction", beforeCompaction);
        },
    };
}

module.exports = createPlugin();
module.exports.createPlugin = createPlugin;
