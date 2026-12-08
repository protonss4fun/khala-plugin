"use strict";

// THE GROK BUILD TERMINAL UI ADAPTER (`grok`, the Rust TUI; the Agents Window has its own, grok.js).
//
// The TUI runs a Claude Code plugin's hooks, but its payloads keep Grok's own tools and shapes.
// Seen in real runs on 2026-12-08 (grok 2.0.15, `grok -p`), matching ~/.grok/docs/user-guide/10-hooks.md:
//   - Claude Code's event names and snake_case aliases (`session_id`, `transcript_path`, `tool_name`,
//     `tool_input`, `tool_response`, `cwd`) beside its own camelCase keys;
//   - its own tool names: `read_file` (`{ target_file, offset, limit }`), `run_terminal_command`
//     (`{ command, description }`) and `<server>__<tool>` for MCP, whose `tool_input` wraps the call
//     as `{ tool_name, tool_input: {...} }`;
//   - a shell's `tool_response` is `{ type: "Bash", output: [bytes], output_for_prompt:
//     "{\"output\":...,\"exitCode\":2}", exit_code }`; a shell that exits non-zero fires PostToolUse,
//     not PostToolUseFailure. An MCP answer is `{ success: { content: [{ text: { text } }] } }`;
//   - context reaches the model only from PreToolUse (with allow), PostToolUse and Stop:
//     SessionStart, UserPromptSubmit and SubagentStart drop `additionalContext`, and a SessionStart
//     shows only `systemMessage`, to the person;
//   - a PreToolUse denial's reason reaches the model cut at 256 characters (seen, not documented):
//     Prism's map would be lost. PostToolUse's `updatedToolOutput` (a string becomes the model's
//     text verbatim) replaces a read's result instead, so Prism runs after the read (.grok-plugin/hooks.json)
//     and its denial becomes that replacement;
//   - hooks get no token counts and the transcript has none: each turn's usage is in
//     `agent-host/sessions/<session>/usage.json`, beside the transcripts (seen, not documented;
//     `grok usage <session>` is the documented view of the same numbers).
// The transcript at `transcript_path` is the same JSONL the Agents Window adapter reads.

const os = require("os");
const path = require("path");
const grok = require("./grok");

const TOOLS = { read_file: "Read", run_terminal_command: "Bash" };
// An MCP tool is `<server>__<tool>`; the hooks know Claude Code's `mcp__<server>__<tool>`.
const MCP_TOOL = /^[A-Za-z0-9_-]+__[A-Za-z0-9_-]+$/;

/** The TUI's tool name in Claude Code's: the reader, the shell, an MCP tool; any other as it came. */
function toolName(name) {
    if (Object.prototype.hasOwnProperty.call(TOOLS, name)) return TOOLS[name];
    return MCP_TOOL.test(name) && !name.startsWith("mcp__") ? `mcp__${name}` : name;
}

// The `read_file` arguments Prism understands (seen: `target_file`, `offset`, `limit`).
const READ_FIELDS = new Set(["target_file", "offset", "limit"]);

/**
 * The tool's arguments in Claude Code's shape: `read_file`'s `target_file` becomes `file_path`, and
 * an MCP call's own arguments come out of the TUI's wrapper. A `read_file` with any argument outside
 * READ_FIELDS loses its `file_path`, so Prism lets it through instead of taking a slice for a whole read.
 * @param {string} tool - the Claude Code tool name
 * @param {object} input
 * @returns {object}
 */
function toolInput(tool, input) {
    if (tool === "Read") {
        if (Object.keys(input).some((key) => !READ_FIELDS.has(key))) return {};
        const { target_file: file, ...rest } = input;
        return typeof file === "string" ? { ...rest, file_path: file } : rest;
    }
    if (tool.startsWith("mcp__") && input.tool_input && typeof input.tool_input === "object") return input.tool_input;
    return input;
}

/** A shell's text as the model read it: `output_for_prompt`'s `output`, else the raw bytes; null when it is no shell answer. */
function shellText(response) {
    if (!response || typeof response !== "object" || response.type !== "Bash") return null;
    const parsed = grok.parsedOutput(response.output_for_prompt);
    if (parsed && typeof parsed.output === "string") return parsed.output;
    if (Array.isArray(response.output)) return Buffer.from(response.output.filter(Number.isInteger)).toString("utf8");
    return typeof response.output === "string" ? response.output : "";
}

/** The text of an MCP answer: its text blocks (`{ text: { text } }` or `{ type: "text", text }`) joined; null when it is not one. */
function mcpAnswerText(response) {
    const content = response && response.success && typeof response.success === "object" ? response.success.content : undefined;
    if (typeof content === "string") return content;
    if (!Array.isArray(content)) return null;
    return content
        .map((block) => (block && block.text && typeof block.text === "object" ? block.text.text : block && block.text))
        .filter((text) => typeof text === "string")
        .join("\n");
}

/**
 * The tool's answer in Claude Code's shape: a shell's as Bash `{ stdout, stderr }`, an MCP tool's as
 * its text (mcp-freshness.js reads a string); any other as it came.
 * @param {string} tool - the Claude Code tool name
 * @param {unknown} response
 * @returns {unknown}
 */
function toolResponse(tool, response) {
    if (tool === "Bash") {
        // A result over 128 KiB comes as the text the model read, without its exit code.
        if (typeof response === "string") return { stdout: response, stderr: "" };
        const text = shellText(response);
        return text === null ? response : { stdout: text, stderr: "" };
    }
    if (!tool.startsWith("mcp__")) return response;
    const text = mcpAnswerText(response);
    return text === null ? response : text;
}

/**
 * The error of a shell that exited non-zero and printed something: its text. agent-io.js then hands
 * the event to the hooks as PostToolUseFailure, as Claude Code does.
 * @param {unknown} response - PostToolUse's `tool_response`
 * @returns {(string|undefined)}
 */
function toolError(response) {
    if (!response || typeof response !== "object" || response.type !== "Bash") return undefined;
    // A command that failed silently (`grep -q`, `test -f`) has nothing to recall.
    if (!Number.isInteger(response.exit_code) || response.exit_code === 0) return undefined;
    const text = (shellText(response) || "").trim();
    return text || undefined;
}

// A session id as the TUI writes it in its folder names.
const SESSION_ID = /^[A-Za-z0-9_-]{1,128}$/;

/**
 * Where the TUI keeps the session's usage: `agent-host/sessions/<session>/usage.json`, found from
 * the transcript (`agent-host/projects/<project>/agent-transcripts/<session>/<session>.jsonl`), else
 * under `$GROK_HOME` (default `~/.grok`). null without a usable session id.
 * @param {{ session_id?: string, transcript_path?: string }} event
 * @param {object} [env=process.env]
 * @returns {(string|null)}
 */
function usagePath(event, env = process.env) {
    const id = event && event.session_id;
    if (typeof id !== "string" || !SESSION_ID.test(id)) return null;
    const transcript = typeof event.transcript_path === "string" ? event.transcript_path : "";
    const parts = transcript.split(path.sep);
    const at = parts.lastIndexOf("agent-transcripts");
    const agentHost =
        at >= 3 && parts[at - 2] === "projects" ? parts.slice(0, at - 2).join(path.sep) : path.join(env.GROK_HOME || path.join(os.homedir(), ".grok"), "agent-host");
    return path.join(agentHost, "sessions", id, "usage.json");
}

/** A whole number ≥ 0, else 0. */
const count = (value) => (Number.isInteger(value) && value > 0 ? value : 0);

/** One model's usage in a turn as the report's meters. The TUI counts cache reads inside `inputTokens`; the report counts input without cache. */
function metersOf(used) {
    const cacheRead = count(used.cachedReadTokens);
    const cacheWrite = count(used.cacheCreationTokens);
    return {
        inputTokens: Math.max(0, count(used.inputTokens) - cacheRead - cacheWrite),
        cacheWrite5mTokens: cacheWrite,
        cacheWrite1hTokens: 0,
        cacheReadTokens: cacheRead,
        outputTokens: count(used.outputTokens),
    };
}

/** One turn's entries, one per model; [] for a turn without an id, a day or usage. */
function turnEntries(turn) {
    if (!turn || typeof turn !== "object") return [];
    const id = typeof turn.turnId === "string" ? turn.turnId : Number.isInteger(turn.turnNumber) ? `turn-${turn.turnNumber}` : null;
    const date = typeof turn.endedAt === "string" ? turn.endedAt.slice(0, 10) : "";
    if (!id || !/^\d{4}-\d{2}-\d{2}$/.test(date) || !turn.modelUsage || typeof turn.modelUsage !== "object") return [];
    return Object.entries(turn.modelUsage)
        .filter(([, used]) => used && typeof used === "object")
        .map(([model, used]) => ({ key: `${id}:${model}`, date, model, meters: metersOf(used) }));
}

/**
 * Every turn's usage in the session's usage.json, per model (agent-usage.js). A turn is final once
 * written, so its id keys it.
 * @param {string} json - usage.json's text
 * @returns {Array<{ key: string, date: string, model: string, meters: object }>}
 */
function transcriptUsage(json) {
    const usage = grok.parsedOutput(json);
    return usage && Array.isArray(usage.turns) ? usage.turns.flatMap(turnEntries) : [];
}

/** @type {import("../agent-io").AgentAdapter} */
module.exports = {
    name: "grok-tui",
    toolName,
    toolInput,
    toolResponse,
    toolError,
    // Every hook answers on PostToolUse (.grok-plugin/hooks.json): Prism's denial becomes the read's new
    // result, and the error recall's context goes with the shell call that failed.
    output: { context: "nested", deny: "toolOutput", mcpOutput: "toolOutput", systemMessage: true, events: { PreToolUse: "PostToolUse", PostToolUseFailure: "PostToolUse" } },
    transcriptText: grok.transcriptText,
    transcriptUsage,
    usagePath,
};
