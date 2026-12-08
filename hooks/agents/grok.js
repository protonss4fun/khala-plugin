"use strict";

// THE GROK BUILD AGENTS WINDOW ADAPTER (the former Cursor app; Cursor became Grok Build on
// 2026-11-30 and this surface still reads `.cursor/`).
//
// The Agents Window's hooks speak their own dialect, per docs.grok.com/build/agents-window/hooks
// (read 2026-12-08):
//   - camelCase event names (`sessionStart`, `preToolUse`, `postToolUseFailure`...) with snake_case
//     fields: `conversation_id` (`session_id` on the session events, the same value), `cwd` on
//     tool events, `workspace_roots`, `transcript_path`;
//   - its own tool names: `Shell` (`{ command, working_directory }`), `Read` and `MCP:<tool>`;
//   - `tool_output` is the tool's result as a JSON string (a shell's is `{ exitCode, stdout }`);
//   - answers are flat snake_case: `additional_context`, `permission: "deny"` with an
//     `agent_message` for the model, `updated_mcp_tool_output` (an object) for MCP tools;
//   - `postToolUseFailure` carries `error_message` and a `failure_type`.
// Not documented: the `Read` tool's arguments, whether a shell that exits non-zero comes as
// postToolUse or postToolUseFailure, the shape of an MCP tool's `tool_output`, and the format of
// the file at `transcript_path`. What the adapter does with each is said where it does it.
//
// The Terminal UI (`grok`) runs Claude Code plugins but keeps its own tools and payloads: it has
// an adapter of its own (grok-tui.js), which reuses this transcript parser.

const EVENTS = {
    sessionStart: "SessionStart",
    sessionEnd: "SessionEnd",
    preToolUse: "PreToolUse",
    postToolUse: "PostToolUse",
    postToolUseFailure: "PostToolUseFailure",
    preCompact: "PreCompact",
    stop: "Stop",
};

const TOOLS = { Shell: "Bash", Read: "Read" };
// `MCP:<tool>` names only the tool, not its server: the Khala query tools become the name
// mcp-freshness.js knows for a server called `khala`.
const MCP_TOOLS = { "MCP:search_memory": "mcp__khala__search_memory", "MCP:get_context": "mcp__khala__get_context" };

/** The Agents Window's tool name in Claude Code's, when the hooks act on that tool; any other as it came. */
function toolName(name) {
    if (Object.prototype.hasOwnProperty.call(TOOLS, name)) return TOOLS[name];
    return Object.prototype.hasOwnProperty.call(MCP_TOOLS, name) ? MCP_TOOLS[name] : name;
}

// The `Read` arguments Prism understands. Not documented: `file_path` (the field of the
// `beforeReadFile` hook), `path` or `target_file` (the older Cursor read tool), with an optional
// `offset`/`limit`, is a guess.
const READ_FIELDS = new Set(["file_path", "path", "target_file", "offset", "limit"]);

/**
 * The tool's arguments in Claude Code's shape. A `Read` with any argument outside READ_FIELDS
 * loses its `file_path`, so Prism lets it through instead of taking a slice for a whole read.
 * @param {string} tool - the Claude Code tool name
 * @param {object} input
 * @returns {object}
 */
function toolInput(tool, input) {
    if (tool !== "Read") return input;
    if (Object.keys(input).some((key) => !READ_FIELDS.has(key))) return {};
    const { path: alias1, target_file: alias2, ...rest } = input;
    const alias = [alias1, alias2].find((value) => typeof value === "string");
    return rest.file_path || !alias ? rest : { ...rest, file_path: alias };
}

/** `tool_output` parsed: the JSON string's value, or null when it is not a JSON object. */
function parsedOutput(output) {
    if (output && typeof output === "object") return output;
    if (typeof output !== "string") return null;
    try {
        const value = JSON.parse(output);
        return value && typeof value === "object" ? value : null;
    } catch {
        return null;
    }
}

/**
 * The tool's `tool_output` in Claude Code's shape. A shell's `{ exitCode, stdout }` becomes Bash's
 * `{ stdout, stderr }`. An MCP tool's shape is not documented: MCP content (`{ content: [...] }`)
 * stays as it is, and anything else becomes one text block holding the output as it came, so
 * mcp-freshness.js reads the tool's text either way and its rewrite is an object, as
 * `updated_mcp_tool_output` must be.
 * @param {string} tool - the Claude Code tool name
 * @param {unknown} output - `tool_output`, a JSON string
 * @returns {unknown}
 */
function toolResponse(tool, output) {
    const parsed = parsedOutput(output);
    if (tool === "Bash") {
        if (!parsed) return output;
        return { stdout: typeof parsed.stdout === "string" ? parsed.stdout : "", stderr: typeof parsed.stderr === "string" ? parsed.stderr : "" };
    }
    if (!tool.startsWith("mcp__")) return output;
    if (parsed && Array.isArray(parsed.content)) return parsed;
    if (Array.isArray(parsed)) return { content: parsed };
    return { content: [{ type: "text", text: typeof output === "string" ? output : JSON.stringify(output) }] };
}

/**
 * The error of a shell that exited non-zero, read from postToolUse's `tool_output`: its stderr,
 * else its stdout, else the exit code. The docs do not say whether such a call comes here or in
 * postToolUseFailure; either way the recall sees it.
 * @param {unknown} output - `tool_output`, a JSON string
 * @returns {(string|undefined)}
 */
function toolError(output) {
    const parsed = parsedOutput(output);
    if (!parsed || typeof parsed.exitCode !== "number" || parsed.exitCode === 0) return undefined;
    const text = [parsed.stderr, parsed.stdout].find((value) => typeof value === "string" && value.trim());
    return text || `exit code ${parsed.exitCode}`;
}

/** The text of one transcript message's content: the string, or its text blocks joined. */
function contentText(content) {
    if (typeof content === "string") return content.trim();
    if (!Array.isArray(content)) return "";
    return content
        .filter((block) => block && block.type === "text" && typeof block.text === "string")
        .map((block) => block.text.trim())
        .filter(Boolean)
        .join("\n");
}

/** One transcript line as `role: text`, or "" when it is not a message of the conversation. */
function lineText(line) {
    if (!/"(?:user|assistant)"/.test(line)) return "";
    try {
        const entry = JSON.parse(line);
        const message = entry && entry.message && typeof entry.message === "object" ? entry.message : entry;
        const role = [entry && entry.role, message && message.role].find((value) => value === "user" || value === "assistant");
        const text = role ? contentText(message.content) : "";
        return text ? `${role}: ${text}` : "";
    } catch {
        return ""; // a line still being written, or a transcript that is not JSONL
    }
}

/**
 * A stretch of the transcript as `role: text` blocks (agent-capture.js). The format is not
 * documented: the parser takes JSONL lines with a `role` of `user` or `assistant` (at the top or
 * under `message`) and the text of their `content`. A transcript in any other format yields "",
 * and the capture then sends nothing.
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
    name: "grok",
    events: EVENTS,
    toolName,
    toolInput,
    toolResponse,
    toolError,
    cwdEnv: "CURSOR_PROJECT_DIR",
    output: { context: "snake", deny: "permission", mcpOutput: "snake", systemMessage: false },
    transcriptText,
    parsedOutput,
};
