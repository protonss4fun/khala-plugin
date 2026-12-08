"use strict";

// THE OPENCLAW ADAPTER.
//
// OpenClaw runs no command hooks: a plugin's hooks are functions registered with `api.on`, and a
// Claude Code bundle's `hooks/hooks.json` is "detected but not executed" (docs.openclaw.ai/plugins/bundles).
// The native plugin (openclaw-plugin.js) builds, for each OpenClaw hook, a payload already close to
// Claude Code's and runs `agent-hook.js --agent openclaw` on it. This adapter translates what is
// left. Seen in real runs on 2026-12-08 (OpenClaw 2026.12.5, runtime `claude-cli`, `agent exec` and
// the Gateway):
//   - the tools are `read` (`{ path }`, relative to the workspace, plus `offset`/`limit`) and `exec`
//     (`{ command }`); an MCP tool is `<server>__<tool>`;
//   - a tool's result is `{ content: [{ type: "text", text }], details }`; `exec` puts its exit code
//     in `details.exitCode`;
//   - `llm_output.usage` is `{ input, output, cacheRead, cacheWrite, cacheWrite1h }`, with input
//     counted without cache and `cacheWrite` including the 1-hour writes;
//   - the transcript is the JSONL the plugin writes itself, `{ role, content }` per line.

const TOOLS = { read: "Read", exec: "Bash" };
// The Khala MCP tools as OpenClaw names them (`<server>__<tool>`).
const MCP_PATTERN = /^khala__(search_memory|get_context)$/;

function toolName(name) {
    if (Object.prototype.hasOwnProperty.call(TOOLS, name)) return TOOLS[name];
    const mcp = MCP_PATTERN.exec(String(name));
    return mcp ? `mcp__khala__${mcp[1]}` : name;
}

function toolInput(tool, input) {
    if (tool !== "Read") return input;
    const { path: file, ...rest } = input;
    return typeof file === "string" && !rest.file_path ? { ...rest, file_path: file } : rest;
}

/** The text blocks of a result's or a message's `content`, joined; a string as it is. */
function contentText(content) {
    if (typeof content === "string") return content;
    if (!Array.isArray(content)) return "";
    return content
        .filter((block) => block && block.type === "text" && typeof block.text === "string")
        .map((block) => block.text)
        .join("\n");
}

function toolResponse(tool, response) {
    if (tool === "Bash" && response && typeof response === "object") return { stdout: contentText(response.content), stderr: "" };
    return response;
}

/** An `exec` that exited non-zero: the failure error-recall looks for. */
function toolError(response) {
    const details = response && typeof response === "object" ? response.details : null;
    if (!details || typeof details.exitCode !== "number" || details.exitCode === 0) return undefined;
    return contentText(response.content).trim() || `exit code ${details.exitCode}`;
}

const count = (value) => (Number.isFinite(value) && value > 0 ? Math.floor(value) : 0);

/**
 * One request's `llm_output.usage` as the usage report's meters.
 * @param {object} usage - `{ input, output, cacheRead, cacheWrite, cacheWrite1h }`
 * @returns {(object|null)}
 */
function tokenUsage(usage) {
    if (!usage || typeof usage !== "object") return null;
    const write1h = count(usage.cacheWrite1h);
    return {
        inputTokens: count(usage.input),
        cacheWrite5mTokens: Math.max(0, count(usage.cacheWrite) - write1h),
        cacheWrite1hTokens: write1h,
        cacheReadTokens: count(usage.cacheRead),
        outputTokens: count(usage.output),
    };
}

function lineText(line) {
    try {
        const entry = JSON.parse(line);
        const text = entry && (entry.role === "user" || entry.role === "assistant") ? contentText(entry.content).trim() : "";
        return text ? `${entry.role}: ${text}` : "";
    } catch {
        return "";
    }
}

/**
 * The plugin's transcript as `role: text` blocks (agent-capture.js).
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

/** @type {import("../agent-io").AgentAdapter} */
module.exports = {
    name: "openclaw",
    toolName,
    toolInput,
    toolResponse,
    toolError,
    output: { context: "nested", deny: "nested", mcpOutput: null, systemMessage: false },
    tokenUsage,
    transcriptText,
};
