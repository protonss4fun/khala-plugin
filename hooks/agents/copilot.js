"use strict";

// THE GITHUB COPILOT ADAPTER (Copilot CLI and VS Code's Copilot agent, which run the same Copilot
// runtime and read the same hook files: `.github/hooks/*.json`, `~/.copilot/hooks/*.json`).
//
// Copilot has two dialects, picked by the event's key in the hook file. The PascalCase alias
// (`SessionStart`, `UserPromptSubmit`, `PreToolUse`, `PostToolUse`, `PostToolUseFailure`,
// `PreCompact`, `Stop`, `SessionEnd`) hands the hook snake_case fields (`session_id`, `cwd`,
// `tool_name`, `tool_input` parsed, `transcript_path`) and Claude Code's tool names (`bash` →
// `Bash`, `view` → `Read`, `task` → `Agent`): the shape the hooks already read, so the template
// uses it. `subagentStart` has no alias: its camelCase payload (`sessionId`, `transcriptPath`,
// `agentId`) is read by agent-io.js too.
//
// Seen in real runs on 2026-12-08 (Copilot CLI 1.0.123, and VS Code 1.149 with COPILOT_HOME set),
// where they differ from docs.github.com/en/copilot/reference/hooks-reference:
//   - the answer is top-level (`additionalContext`, `permissionDecision`), no `hookSpecificOutput`;
//     UserPromptSubmit's `additionalContext` DOES reach the model (a `<system_reminder>` appended
//     to the prompt), although the docs say a config-file hook's answer there is dropped;
//   - `view` takes `{ path }`; a file over Copilot's own limit is refused ("File too large to read
//     at once") and the model asks again with `forceReadLargeFiles: true`, which is a whole read;
//     a slice is `view_range: [from, to]`;
//   - a shell command that exits non-zero is still a `success`: its exit code is only in the last
//     line of the text (`<shellId: 1 completed with exit code 1>`);
//   - an MCP tool is `<server>-<tool>` (`khala-search_memory`), its answer `{ result_type,
//     text_result_for_llm }`, and `modifiedResult` does rewrite it. Over 20 KB Copilot hands the
//     hook (and the model) a notice with a file path and a preview instead of the answer;
//   - a subagent fires UserPromptSubmit and Stop of its own, with `session_id` = its `agent_id`
//     and the parent's transcript; its messages are in the parent's events.jsonl, marked `agentId`;
//   - the transcript is `<COPILOT_HOME>/session-state/<session id>/events.jsonl` (envelope
//     `{ type, data, id, timestamp }`); SessionEnd's payload has no path, so it is derived. Each
//     model request's usage is written there as `session.usage_record`, before the turn's Stop.

const fs = require("fs");
const os = require("os");
const path = require("path");

// The runtime names, for a payload that does not carry Claude Code's (only PreToolUse's is
// documented to): the same table Copilot uses for its Claude-style matchers.
const TOOLS = { bash: "Bash", powershell: "Bash", view: "Read" };
// The Khala MCP server's tools as Copilot names them, and as Claude Code does (mcp-freshness.js).
const KHALA_MCP = /^khala-([a-z_]+)$/;

/** Copilot's tool name in Claude Code's, when the hooks act on that tool; any other as it came. */
function toolName(name) {
    if (Object.prototype.hasOwnProperty.call(TOOLS, name)) return TOOLS[name];
    const mcp = KHALA_MCP.exec(name);
    return mcp ? `mcp__khala__${mcp[1]}` : name;
}

// The `view` arguments Prism understands. `forceReadLargeFiles` asks for the whole file, so it
// keeps the read a whole one; any other (a `view_range`) is a slice.
const READ_FIELDS = new Set(["file_path", "path", "offset", "limit", "forceReadLargeFiles"]);

/**
 * The tool's arguments in Claude Code's shape. A `view` with any argument outside READ_FIELDS
 * (a `view_range`) loses its `file_path`, so Prism lets it through instead of taking a slice for
 * a whole read.
 * @param {string} tool - the Claude Code tool name
 * @param {object} input
 * @returns {object}
 */
function toolInput(tool, input) {
    if (tool !== "Read") return input;
    if (Object.keys(input).some((key) => !READ_FIELDS.has(key))) return {};
    const { path: alias, forceReadLargeFiles, ...rest } = input;
    return rest.file_path || typeof alias !== "string" ? rest : { ...rest, file_path: alias };
}

// The last line of a shell's answer: `<shellId: 0 completed with exit code 1>`.
const EXIT_LINE = /\n?<shellId: [^>\n]* completed with exit code (-?\d+)>\s*$/;

/** The answer's text, or null when it is not Copilot's `{ text_result_for_llm }`. */
function textOf(response) {
    return response && typeof response.text_result_for_llm === "string" ? response.text_result_for_llm : null;
}

/**
 * The tool's answer in Claude Code's shape: the shell's as Bash `{ stdout, stderr }`, without the
 * exit line; a Khala MCP tool's as its text (mcp-freshness.js reads a string); any other as it came.
 */
function toolResponse(tool, response) {
    const text = textOf(response);
    if (text === null) return response;
    if (tool === "Bash") return { stdout: text.replace(EXIT_LINE, ""), stderr: "" };
    return tool.startsWith("mcp__khala__") ? text : response;
}

/**
 * The error of a shell command that exited non-zero, read from the exit line Copilot appends to
 * its `success` answer: the output without that line. Undefined for a zero exit or no exit line.
 * agent-io.js then hands the event to the hooks as PostToolUseFailure, as Claude Code does.
 * @param {unknown} response - PostToolUse's `tool_result`
 * @returns {(string|undefined)}
 */
function toolError(response) {
    const text = textOf(response);
    const exit = text === null ? null : EXIT_LINE.exec(text);
    if (!exit || exit[1] === "0") return undefined;
    return text.replace(EXIT_LINE, "").trim() || `Exit code ${exit[1]}`;
}

// A session id Copilot names a folder after: never a path of its own.
const SESSION_ID = /^[A-Za-z0-9][A-Za-z0-9-]{0,127}$/;

/**
 * Where Copilot keeps the session's events.jsonl, for an event whose payload names none
 * (SessionEnd): `$COPILOT_HOME`, else `~/.copilot`. Undefined when the file is not there.
 * @param {object} payload - the raw hook payload
 * @param {object} [env=process.env]
 * @param {{ exists?: Function, home?: string }} [deps]
 * @returns {(string|undefined)}
 */
function transcriptPath(payload, env = process.env, deps = {}) {
    const id = payload && (payload.session_id || payload.sessionId);
    if (typeof id !== "string" || !SESSION_ID.test(id)) return undefined;
    const home = env.COPILOT_HOME || path.join(deps.home || os.homedir(), ".copilot");
    const file = path.join(home, "session-state", id, "events.jsonl");
    return (deps.exists || fs.existsSync)(file) ? file : undefined;
}

// The events.jsonl entries that carry the conversation: what the person typed and what the agent
// answered (`data.content`). Tool calls, hooks and session state are other types.
const ROLES = { "user.message": "user", "assistant.message": "assistant" };

/** One parsed entry, or null when it is not JSON (a line still being written). */
function parseLine(line) {
    try {
        return JSON.parse(line);
    } catch {
        return null;
    }
}

/** One events.jsonl line as `role: text`, or "" when it is not a message of the conversation. */
function lineText(line) {
    // Cheap filter before parsing: most lines are tool runs, hooks and session state.
    if (!/"(?:user|assistant)\.message"/.test(line)) return "";
    const entry = parseLine(line);
    // A subagent's prompt and answer (`agentId`) were never typed by the person nor shown to them.
    if (!entry || entry.agentId) return "";
    const role = Object.prototype.hasOwnProperty.call(ROLES, entry.type) ? ROLES[entry.type] : "";
    const content = role && entry.data && typeof entry.data.content === "string" ? entry.data.content.trim() : "";
    return content ? `${role}: ${content}` : "";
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

const count = (value) => (Number.isFinite(value) && value > 0 ? Math.floor(value) : 0);

/** One `session.usage_record` entry as `{ key, date, model, meters }`, or null. */
function usageOf(entry) {
    const usage = entry && entry.type === "session.usage_record" && entry.data ? entry.data.usage : null;
    const date = usage && typeof entry.timestamp === "string" ? entry.timestamp.slice(0, 10) : "";
    if (!usage || typeof usage.model !== "string" || typeof entry.id !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(date)) return null;
    // Copilot counts cache reads and writes inside `inputTokens`; the report counts input without cache.
    const cacheRead = count(usage.cacheReadTokens);
    const cacheWrite = count(usage.cacheWriteTokens);
    const meters = {
        inputTokens: Math.max(0, count(usage.inputTokens) - cacheRead - cacheWrite),
        cacheWrite5mTokens: cacheWrite,
        cacheWrite1hTokens: 0,
        cacheReadTokens: cacheRead,
        outputTokens: count(usage.outputTokens),
    };
    return { key: entry.id, date, model: usage.model, meters };
}

/**
 * Every model request's usage in the session's events.jsonl (agent-usage.js), subagents' included:
 * they are tokens of this session too.
 * @param {string} jsonl
 * @returns {Array<{ key: string, date: string, model: string, meters: object }>}
 */
function transcriptUsage(jsonl) {
    return String(jsonl || "")
        .split("\n")
        .filter((line) => line.includes('"session.usage_record"'))
        .map((line) => usageOf(parseLine(line)))
        .filter(Boolean);
}

/** @type {import("../agent-io").AgentAdapter} */
module.exports = {
    name: "copilot",
    toolName,
    toolInput,
    toolResponse,
    toolError,
    transcriptPath,
    output: { context: "flat", deny: "flat", mcpOutput: "modifiedResult", systemMessage: false },
    transcriptText,
    transcriptUsage,
};
