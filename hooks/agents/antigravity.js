"use strict";

// THE GOOGLE ANTIGRAVITY ADAPTER (Antigravity CLI `agy`, and the App and IDE, which share its hooks).
//
// Antigravity's hooks (antigravity.google/docs/hooks) read camelCase JSON on stdin and answer JSON
// on stdout, always exiting 0. Seen in real runs on 2026-12-08 (agy 1.5.26, `agy -p`), where they
// differ from the docs or the docs say nothing:
//   - events: SessionStart, PreInvocation, PreToolUse, PostToolUse, PostInvocation, Stop. There is
//     no prompt event (antigravity-invocation.js uses PreInvocation with a new `lastUserInput`), no
//     SessionEnd, no compaction and no subagent event;
//   - every payload carries `conversationId`, `rootConversationId`, `workspacePaths`, `cwd`,
//     `transcriptPath`, `modelName` and `lastUserInput`; a tool event also `toolCall: { id, name,
//     args }`. The shell is `run_command` (`{ CommandLine }`), the reader `read_file` (`{ Path,
//     StartLine, EndLine }`), an MCP tool `call_mcp_tool` (`{ ServerName, ToolName, Arguments }`);
//   - PostToolUse also carries `result`, which the docs do not list: what the model read, for the
//     shell `Command exited with code <n>.\n\nCommand output:\n...`. `error` stays "" when a command
//     exits non-zero (it is set only when the tool itself failed), and a call a hook denied fires
//     no PostToolUse;
//   - a denial is `decision: "deny"` with a `reason`, which the model reads; context goes in as
//     `injectSteps: [{ systemMessage: { systemMessage } }]`;
//   - a subagent (`invoke_subagent`) runs in a conversation of its own: its hooks carry its own
//     `conversationId` and the main one's `rootConversationId`, and it fires its own SessionStart and
//     Stop;
//   - the transcript (`transcriptPath`, a `transcript.jsonl`) has one step per line: `USER_INPUT`
//     (the person's text inside `<USER_REQUEST>`), `PLANNER_RESPONSE` (the model's answer and the
//     request's `input_tokens`, `cache_read_tokens` and `output_tokens`), and the tools' steps. The
//     hooks get no token usage of their own.

// Antigravity's shell and reader, in Claude Code's names.
const TOOLS = { run_command: "Bash", read_file: "Read" };
// The Khala MCP tools, whose answers mcp-freshness.js would read (Antigravity cannot rewrite them).
const KHALA_TOOLS = new Set(["search_memory", "get_context"]);

/** The Khala MCP server, as configured (`khala`) or as the plugin's (`<plugin>_khala`). */
const isKhalaServer = (server) => typeof server === "string" && (server === "khala" || server.endsWith("_khala"));

function mcpName(server, tool) {
    return isKhalaServer(server) && KHALA_TOOLS.has(tool) ? `mcp__khala__${tool}` : null;
}

/** The fields of `toolCall` in the names agent-io.js reads; an MCP call as the tool it calls. */
function toolFields(call, result) {
    const args = call.args && typeof call.args === "object" ? call.args : {};
    const fields = { tool_name: call.name, tool_input: args, tool_use_id: call.id };
    if (call.name === "call_mcp_tool") {
        const tool = mcpName(args.ServerName, args.ToolName);
        if (tool) Object.assign(fields, { tool_name: tool, tool_input: args.Arguments || {} });
    }
    if (typeof result === "string") fields.tool_response = result;
    return fields;
}

/** A subagent's conversation: its own `conversationId` under the main one's `rootConversationId`. */
const isSubagent = (payload) => Boolean(payload.rootConversationId) && payload.rootConversationId !== payload.conversationId;

/**
 * The payload with its nested and camelCase fields in the names agent-io.js reads.
 * @param {object} payload - what Antigravity wrote on stdin
 * @returns {object}
 */
function flatten(payload) {
    const roots = Array.isArray(payload.workspacePaths) ? payload.workspacePaths : [];
    const sub = isSubagent(payload);
    const out = {
        ...payload,
        // A subagent's hooks run under the main conversation's session, as in Claude Code: that is
        // where session start recorded the context subagent-start hands over.
        session_id: sub ? payload.rootConversationId : payload.conversationId,
        transcript_path: payload.transcriptPath,
        cwd: payload.cwd || roots[0],
        prompt: payload.lastUserInput,
        hook_event_name: payload.hookEventName,
    };
    delete out.hookEventName;
    const call = payload.toolCall && typeof payload.toolCall === "object" ? payload.toolCall : null;
    if (call) Object.assign(out, toolFields(call, payload.result));
    // A subagent's conversation: the hooks treat it as Claude Code's subagent.
    if (sub) out.agent_id = payload.conversationId;
    // SessionStart fires only for a new conversation.
    if (payload.hookEventName === "SessionStart") out.source = "startup";
    // PostToolUse sends `error: ""` when the tool did not fail.
    if (!out.error) delete out.error;
    return out;
}

function toolName(name) {
    if (Object.prototype.hasOwnProperty.call(TOOLS, name)) return TOOLS[name];
    // An MCP server marked `eager` exposes its tools as `mcp_<server>_<tool>`.
    const eager = /^mcp_(.+)_(search_memory|get_context)$/.exec(String(name));
    return (eager && mcpName(eager[1], eager[2])) || name;
}

function toolInput(tool, input) {
    if (tool === "Bash") return typeof input.CommandLine === "string" ? { command: input.CommandLine } : {};
    return tool === "Read" ? readInput(input) : input;
}

/** read_file's arguments as Read's: a line range or a byte offset is a slice (`offset`). */
function readInput(input) {
    if (typeof input.Path !== "string") return {};
    const out = { file_path: input.Path };
    const start = Number(input.StartLine);
    const end = Number(input.EndLine);
    if (Number.isInteger(start) && start > 0) out.offset = start;
    if (Number.isInteger(end) && end > 0) out.limit = Math.max(1, end - (out.offset || 1) + 1);
    // A read from a byte offset is a slice too, whatever its lines.
    if (input.ByteOffset && !out.offset) out.offset = 1;
    return out;
}

/** `Command exited with code <n>.\n\nCommand output:\n...` → `{ code, output }`; null in any other form. */
function commandResult(text) {
    // Trimmed first, so a command with no output ends at `Command output:`.
    const match = /^Command exited with code (-?\d+)\.(?:\s*\n\s*Command output:(?:\n|$))?([\s\S]*)$/.exec(String(text || "").trim());
    return match ? { code: Number(match[1]), output: match[2].replace(/\r\n/g, "\n") } : null;
}

function toolResponse(tool, response) {
    if (tool !== "Bash") return response;
    const run = commandResult(response);
    return { stdout: run ? run.output : String(response), stderr: "" };
}

/** A command that exited non-zero: the failure error-recall looks for. */
function toolError(response) {
    const run = commandResult(response);
    return run && run.code !== 0 ? `exit code ${run.code}\n${run.output}`.trim() : undefined;
}

function parseLine(line) {
    try {
        return JSON.parse(line);
    } catch {
        return null;
    }
}

/** One transcript step as text: the person's request or the model's answer; "" for the rest. */
function lineText(line) {
    const step = parseLine(line);
    if (!step || typeof step.content !== "string" || !step.content.trim()) return "";
    if (step.type === "USER_INPUT") {
        const asked = /<USER_REQUEST>\n?([\s\S]*?)\n?<\/USER_REQUEST>/.exec(step.content);
        return `user: ${(asked ? asked[1] : step.content).trim()}`;
    }
    return step.type === "PLANNER_RESPONSE" ? `assistant: ${step.content.trim()}` : "";
}

/**
 * The conversation in the transcript, for agent-capture.js: the person's requests and the model's
 * answers, not the tools' output nor the context the hooks injected.
 * @param {string} jsonl
 * @returns {string}
 */
function transcriptText(jsonl) {
    return String(jsonl || "")
        .split("\n")
        .map(lineText)
        .filter(Boolean)
        .join("\n\n");
}

const count = (value) => (Number.isFinite(value) && value > 0 ? Math.floor(value) : 0);
const DATE = /^\d{4}-\d{2}-\d{2}/;

/** A `PLANNER_RESPONSE` step as `{ key, date, model, meters }`, or null. */
function usageOf(step) {
    if (!step || step.type !== "PLANNER_RESPONSE" || typeof step.model !== "string" || !DATE.test(String(step.created_at))) return null;
    // The step does not say how many tokens the model spent thinking: they are left out.
    const meters = {
        inputTokens: count(step.input_tokens),
        cacheWrite5mTokens: 0,
        cacheWrite1hTokens: 0,
        cacheReadTokens: count(step.cache_read_tokens),
        outputTokens: count(step.output_tokens),
    };
    return { key: `step-${step.step_index}`, date: step.created_at.slice(0, 10), model: step.model, meters };
}

/**
 * Every model request's usage in the transcript (agent-usage.js): each `PLANNER_RESPONSE` is one.
 * @param {string} jsonl
 * @returns {Array<{ key: string, date: string, model: string, meters: object }>}
 */
function transcriptUsage(jsonl) {
    return String(jsonl || "")
        .split("\n")
        .filter((line) => line.includes('"PLANNER_RESPONSE"'))
        .map((line) => usageOf(parseLine(line)))
        .filter(Boolean);
}

/** @type {import("../agent-io").AgentAdapter} */
module.exports = {
    name: "antigravity",
    flatten,
    toolName,
    toolInput,
    toolResponse,
    toolError,
    output: { context: "inject", deny: "deny", mcpOutput: null, systemMessage: false },
    transcriptText,
    transcriptUsage,
};
