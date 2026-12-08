"use strict";

// THE GITHUB COPILOT ADAPTER (Copilot CLI and VS Code, which share the Copilot agent harness and
// its hook files: `.github/hooks/*.json`, `~/.copilot/hooks/*.json`).
//
// Copilot has two dialects, picked by the event's key in the hook file. The PascalCase alias
// (`SessionStart`, `PreToolUse`, `PostToolUse`, `PostToolUseFailure`, `PreCompact`, `Stop`) hands
// the hook snake_case fields (`session_id`, `cwd`, `tool_name`, `tool_input` parsed,
// `transcript_path`) and, in PreToolUse, Claude Code's tool names (`bash`/`powershell` → `Bash`,
// `view` → `Read`): the shape the hooks already read, so the template uses it. `subagentStart`
// has no alias: its camelCase payload (`sessionId`, `transcriptPath`) is read by agent-io.js too.
// What differs, per docs.github.com/en/copilot/reference/hooks-reference (read 2026-12-08):
//   - the answer is top-level (`additionalContext`, `permissionDecision`), no `hookSpecificOutput`;
//   - PostToolUse's answer is `tool_result: { result_type, text_result_for_llm }`, with no exit
//     code: a shell's text becomes Bash stdout, and failures come in PostToolUseFailure (`error`);
//   - the tool arguments (`view`'s, `bash`'s) are not documented;
//   - `modifiedResult` rewrites a tool's answer, but the docs neither say it applies to MCP tools
//     nor how an MCP tool is named in the payload: no MCP rewrite;
//   - the transcript is the session's events.jsonl (envelope `{ type, data, id, timestamp }`, per
//     the generated session-events.ts of github/copilot-sdk); the docs do not say the hook's
//     `transcript_path` is that file. Token usage (`assistant.usage`) is ephemeral, never written.

// The runtime names, for a payload that does not carry Claude Code's (only PreToolUse's is
// documented to): the same table Copilot uses for its Claude-style matchers.
const TOOLS = { bash: "Bash", powershell: "Bash", view: "Read" };

/** Copilot's tool name in Claude Code's, when the hooks act on that tool; any other as it came. */
function toolName(name) {
    return Object.prototype.hasOwnProperty.call(TOOLS, name) ? TOOLS[name] : name;
}

// The `view` arguments Prism understands. Copilot does not document them: `path` (or `file_path`)
// with an optional `offset`/`limit` is a guess.
const READ_FIELDS = new Set(["file_path", "path", "offset", "limit"]);

/**
 * The tool's arguments in Claude Code's shape. A `view` with any argument outside READ_FIELDS
 * (a `view_range`?) loses its `file_path`, so Prism lets it through instead of taking a slice for
 * a whole read.
 * @param {string} tool - the Claude Code tool name
 * @param {object} input
 * @returns {object}
 */
function toolInput(tool, input) {
    if (tool !== "Read") return input;
    if (Object.keys(input).some((key) => !READ_FIELDS.has(key))) return {};
    const { path: alias, ...rest } = input;
    return rest.file_path || typeof alias !== "string" ? rest : { ...rest, file_path: alias };
}

/** The shell's `{ result_type, text_result_for_llm }` in Claude Code's Bash shape; any other answer as it came. */
function toolResponse(tool, response) {
    if (tool !== "Bash" || !response || typeof response.text_result_for_llm !== "string") return response;
    return { stdout: response.text_result_for_llm, stderr: "" };
}

// The events.jsonl entries that carry the conversation: what the person typed and what the agent
// answered (`data.content`). Tool calls, hooks and session state are other types.
const ROLES = { "user.message": "user", "assistant.message": "assistant" };

/** One events.jsonl line as `role: text`, or "" when it is not a message of the conversation. */
function lineText(line) {
    // Cheap filter before parsing: most lines are tool runs, hooks and session state.
    if (!/"(?:user|assistant)\.message"/.test(line)) return "";
    try {
        const entry = JSON.parse(line);
        const role = entry && Object.prototype.hasOwnProperty.call(ROLES, entry.type) ? ROLES[entry.type] : "";
        const content = role && entry.data && typeof entry.data.content === "string" ? entry.data.content.trim() : "";
        return content ? `${role}: ${content}` : "";
    } catch {
        return ""; // a line still being written
    }
}

/**
 * A stretch of the session's events.jsonl as `role: text` blocks (agent-capture.js). A transcript
 * in any other format yields "", and the capture then sends nothing.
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
    name: "copilot",
    toolName,
    toolInput,
    toolResponse,
    output: { context: "flat", deny: "flat", mcpOutput: null, systemMessage: false },
    transcriptText,
};
