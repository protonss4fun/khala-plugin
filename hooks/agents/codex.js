"use strict";

// THE CODEX ADAPTER (OpenAI Codex: CLI, IDE extension and desktop app).
//
// Codex's hooks speak almost Claude Code's dialect: the same event names, `session_id`, `cwd`,
// `transcript_path`, `tool_name` and `tool_input`, and the same answer under `hookSpecificOutput`
// (`additionalContext`, `permissionDecision`). Its shell (`exec_command`) reaches the hooks as
// `Bash` with `tool_input.command` a string, as in Claude Code. What differs:
//   - a shell's `tool_response` is the command's output as one string, with no exit code: it
//     becomes `{ stdout, stderr: "" }`, the shape error-recall reads;
//   - `updatedMCPToolOutput` fails the hook ("parsed but not supported yet"), so no rewrite;
//   - `systemMessage` is shown as a warning: the person's session summary is left out;
//   - the transcript is the session's rollout JSONL (its format "isn't a stable interface");
//   - each model request reports its usage in `PostModelRequest.token_usage`, with OpenAI's meters.
// Seen in a real run on 2026-12-08 (codex-cli 0.144.6); the rest follows the hook schemas in
// openai/codex (codex-rs/hooks/schema/generated).

// Rollout lines that carry the conversation itself: what the person typed and what the agent
// answered. The model's instructions, injected context and tool calls are other line types.
const ROLES = { user_message: "user", agent_message: "assistant" };

/** A parsed rollout entry as `role: text`, or "" when it is not a message of the conversation. */
function messageText(entry) {
    const payload = entry && entry.type === "event_msg" ? entry.payload : null;
    const role = payload && Object.prototype.hasOwnProperty.call(ROLES, payload.type) ? ROLES[payload.type] : "";
    const text = role && typeof payload.message === "string" ? payload.message.trim() : "";
    return text ? `${role}: ${text}` : "";
}

/** One rollout line as `role: text`, or "" when it is not a message of the conversation. */
function lineText(line) {
    // Cheap filter before parsing: most lines are tool calls, outputs and token counts.
    if (!line.includes('"event_msg"') || !/"(?:user|agent)_message"/.test(line)) return "";
    try {
        return messageText(JSON.parse(line));
    } catch {
        return ""; // a line still being written
    }
}

/**
 * A stretch of the rollout JSONL as `role: text` blocks (agent-capture.js).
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

/**
 * One request's `token_usage` as the usage report's meters. OpenAI counts cache reads and writes
 * inside `input_tokens` and reasoning inside `output_tokens`; the report counts input without cache.
 * @param {object} usage - `{ input_tokens, cached_input_tokens, cache_write_input_tokens, output_tokens }`
 * @returns {(object|null)} null when the request reported no usage
 */
function tokenUsage(usage) {
    if (!usage || typeof usage !== "object") return null;
    const cacheRead = count(usage.cached_input_tokens);
    const cacheWrite = count(usage.cache_write_input_tokens);
    return {
        inputTokens: Math.max(0, count(usage.input_tokens) - cacheRead - cacheWrite),
        cacheWrite5mTokens: cacheWrite,
        cacheWrite1hTokens: 0,
        cacheReadTokens: cacheRead,
        outputTokens: count(usage.output_tokens),
    };
}

/** A shell's output (one string) in Claude Code's Bash shape; any other answer as it came. */
function toolResponse(tool, response) {
    return tool === "Bash" && typeof response === "string" ? { stdout: response, stderr: "" } : response;
}

/** @type {import("../agent-io").AgentAdapter} */
module.exports = {
    name: "codex",
    toolResponse,
    output: { context: "nested", deny: "nested", mcpOutput: null, systemMessage: false },
    transcriptText,
    tokenUsage,
};
