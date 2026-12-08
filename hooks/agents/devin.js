"use strict";

// THE DEVIN ADAPTER (Devin CLI, and Devin Desktop / Devin Local, which share its agent harness;
// Windsurf became Devin Desktop).
//
// Devin's hooks speak Claude Code's event names (SessionStart, UserPromptSubmit, PreToolUse,
// PostToolUse) with `session_id`, `tool_name` and `tool_input`, and take `additionalContext` under
// `hookSpecificOutput`. What differs, per docs.devin.ai/cli/extensibility/hooks (read 2026-12-08):
//   - its tools have their own names: the shell is `exec` (`{ command, shell_id }`), reading a file
//     is `read`, whose arguments are not documented;
//   - a denial is the top-level `decision: "block"` with a `reason` (`permissionDecision` is not
//     documented);
//   - PostToolUse also fires for a call that failed: `tool_response` is `{ success, output, error }`,
//     and there is no PostToolUseFailure;
//   - no `cwd` in the payload (the project is `DEVIN_PROJECT_DIR`), no transcript, no subagent
//     event, no usage per request and no documented way to rewrite a tool's answer.

const TOOLS = { read: "Read", exec: "Bash" };

/** Devin's tool name in Claude Code's, when the hooks act on that tool; any other as it came. */
function toolName(name) {
    return Object.prototype.hasOwnProperty.call(TOOLS, name) ? TOOLS[name] : name;
}

// The `read` arguments Prism understands. Devin does not document them: `file_path` (or `path`)
// with an optional `offset`/`limit`, as in Claude Code, is a guess.
const READ_FIELDS = new Set(["file_path", "path", "offset", "limit"]);

/**
 * The tool's arguments in Claude Code's shape. A `read` with any argument outside READ_FIELDS
 * (a line range under another name?) loses its `file_path`, so Prism lets it through instead of
 * taking a slice for a whole read.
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

/** The shell's `{ success, output, error }` in Claude Code's Bash shape; any other answer as it came. */
function toolResponse(tool, response) {
    if (tool !== "Bash" || !response || typeof response !== "object") return response;
    return { stdout: typeof response.output === "string" ? response.output : "", stderr: typeof response.error === "string" ? response.error : "" };
}

/**
 * The error of a call that failed (`success: false`): its `error`, else its output.
 * @param {unknown} response - PostToolUse's `tool_response`
 * @returns {(string|undefined)}
 */
function toolError(response) {
    if (!response || typeof response !== "object" || response.success !== false) return undefined;
    return [response.error, response.output].find((text) => typeof text === "string" && text.trim());
}

/** @type {import("../agent-io").AgentAdapter} */
module.exports = {
    name: "devin",
    toolName,
    toolInput,
    toolResponse,
    toolError,
    cwdEnv: "DEVIN_PROJECT_DIR",
    output: { context: "nested", deny: "decision", mcpOutput: null, systemMessage: false, events: { PostToolUseFailure: "PostToolUse" } },
};
