"use strict";

// THE DEVIN ADAPTER (Devin CLI, and Devin Desktop / Devin Local, which share its agent harness;
// Windsurf became Devin Desktop).
//
// Devin's hooks speak Claude Code's event names (SessionStart, UserPromptSubmit, PreToolUse,
// PostToolUse, Stop, SessionEnd) with `session_id`, `tool_name` and `tool_input`, and take
// `additionalContext` under `hookSpecificOutput`. Seen in real runs on 2026-12-08 (Devin CLI
// 3000.16.16, `devin -p` and `devin acp`), where they differ from docs.devin.ai/cli/extensibility/hooks:
//   - the shell is `exec` (`{ command }`); `shell_command` (`{ command, timeout_ms }`) is the same
//     shell under the name some models use (in the binary, not seen in a run). Reading a file is
//     `read` with `{ file_path }` absolute, plus `offset`/`limit` for a slice;
//   - a denial is the top-level `decision: "block"` with a `reason`; the model reads the reason;
//   - PostToolUse's `tool_response` is `{ success, output, error }`, but a shell command that exits
//     non-zero is still a `success`: the output starts with `Output from command in shell <id>`
//     and ends with `Exit code: <n>`. There is no PostToolUseFailure;
//   - an MCP tool is `mcp__<server>__<tool>`, its answer the server's text in `output`, and
//     `hookSpecificOutput.updatedToolOutput` (a string) replaces what the model reads. Over about
//     10,000 characters Devin cuts the answer and appends a notice naming a file with the whole one
//     (`get_context` usually passes that size);
//   - no `cwd` in the payload (the project is `DEVIN_PROJECT_DIR`), and no `transcript_path`: the
//     conversation is in Devin's own SQLite store, which devin-store.js reads for the capture;
//   - a subagent (`run_subagent`) fires the hooks with the parent's `session_id` and no `agent_id`,
//     so its tool calls are seen as the main session's. No subagent event, no usage in a payload.

const fs = require("fs");

const store = require("./devin-store");

// Devin's shells and reader, in Claude Code's names.
const TOOLS = { read: "Read", exec: "Bash", shell_command: "Bash" };
// The Khala MCP tools, whose answers mcp-freshness.js reads as text.
const KHALA_MCP = /^mcp__khala__/;

/** Devin's tool name in Claude Code's, when the hooks act on that tool; any other as it came. */
function toolName(name) {
    return Object.prototype.hasOwnProperty.call(TOOLS, name) ? TOOLS[name] : name;
}

// The `read` arguments Prism understands (seen: `file_path`, `offset`, `limit`; `path` is kept as an alias).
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

// The first line of a shell's output: `Output from command in shell d7a262:`, or, for a long one,
// `Output from command in shell 22b35f. The full terminal output is being written live to …; … Preview:`.
const SHELL_HEADER = /^Output from command in shell [^\n]*:\r?\n/;
// The last line of a shell's output: `Exit code: 1` (also on a long output's preview). Anchored
// on the line start, not on the blank lines before it: no backtracking over a long run of them.
const EXIT_LINE = /(?:^|\n)Exit code: (-?\d+)\s*$/;

/** The shell's output without Devin's first and last lines; null when it is not a shell's. */
function shellText(output) {
    if (typeof output !== "string" || !SHELL_HEADER.test(output)) return null;
    return output.replace(SHELL_HEADER, "").replace(EXIT_LINE, "").trimEnd();
}

// The notice Devin appends to an answer it cut: the whole answer is in that file.
const TRUNCATION_NOTICE = /\n<truncation_notice>\nFull output written to: (\/[^\n]*\/devin-overflows-(\d+)\/[A-Za-z0-9-]+\/content\.txt)\n<\/truncation_notice>\s*$/;
// A whole answer larger than this is left cut: the hook reads no more than this.
const MAX_OVERFLOW_BYTES = 1024 * 1024;

/**
 * Is this the overflow file Devin wrote for this user? A regular file (not a link), owned by the
 * process's user, under `devin-overflows-<that uid>`, no `..` in the path, at most MAX_OVERFLOW_BYTES.
 * The path comes from the tool's answer: data, so it is checked before it is read.
 * @param {string} file
 * @param {string} uid - the uid in the path
 * @returns {boolean}
 */
function isOverflowFile(file, uid) {
    if (file.split("/").includes("..")) return false;
    const owner = typeof process.getuid === "function" ? process.getuid() : null;
    if (owner !== null && String(owner) !== uid) return false;
    const stat = fs.lstatSync(file);
    return stat.isFile() && (owner === null || stat.uid === owner) && stat.size <= MAX_OVERFLOW_BYTES;
}

/**
 * The whole MCP answer when Devin cut it, read from the file its notice names; the answer as it
 * came when it was not cut or the file fails isOverflowFile or cannot be read.
 * @param {string} output
 * @returns {string}
 */
function wholeOutput(output) {
    const notice = TRUNCATION_NOTICE.exec(output);
    if (!notice) return output;
    try {
        return isOverflowFile(notice[1], notice[2]) ? fs.readFileSync(notice[1], "utf8") : output;
    } catch {
        return output;
    }
}

/** The shell's answer as Bash `{ stdout, stderr }`, with `exitCode` when the exit line says it. */
function shellResponse(output, error) {
    const text = shellText(output);
    const exit = text === null ? null : EXIT_LINE.exec(output);
    const stderr = typeof error === "string" ? error : "";
    return { stdout: text === null ? output : text, stderr, ...(exit ? { exitCode: Number(exit[1]) } : {}) };
}

/**
 * The tool's answer in Claude Code's shape: the shell's as Bash `{ stdout, stderr }`, without
 * Devin's header and exit lines, plus `exitCode` when the exit line says it (a command that failed
 * without printing anything stays a PostToolUse, and synapse-proof.js must not read it as a pass);
 * a Khala MCP tool's as its whole text (mcp-freshness.js reads a
 * string); any other as it came.
 * @param {string} tool - the Claude Code tool name
 * @param {unknown} response - `{ success, output, error }`
 * @returns {unknown}
 */
function toolResponse(tool, response) {
    if (!response || typeof response !== "object") return response;
    const output = typeof response.output === "string" ? response.output : "";
    if (tool === "Bash") return shellResponse(output, response.error);
    return KHALA_MCP.test(tool) && typeof response.output === "string" ? wholeOutput(response.output) : response;
}

/**
 * The error of a call that failed: `success: false` (its `error`, else its output), or a shell
 * command that exited non-zero and printed something (its output, without Devin's lines). agent-io.js then hands the
 * event to the hooks as PostToolUseFailure, as Claude Code does.
 * @param {unknown} response - PostToolUse's `tool_response`
 * @returns {(string|undefined)}
 */
function toolError(response) {
    if (!response || typeof response !== "object") return undefined;
    const text = shellText(response.output);
    if (response.success === false) return [response.error, text === null ? response.output : text].find((value) => typeof value === "string" && value.trim());
    const exit = text === null ? null : EXIT_LINE.exec(response.output);
    // A command that failed silently (`grep -q`, `test -f`) has nothing to recall.
    if (!exit || exit[1] === "0" || !text.trim()) return undefined;
    return text.trim();
}

/** @type {import("../agent-io").AgentAdapter} */
module.exports = {
    name: "devin",
    toolName,
    toolInput,
    toolResponse,
    toolError,
    cwdEnv: "DEVIN_PROJECT_DIR",
    // The capture: Devin's store → a local copy (devin-store.js) → agent-capture.js.
    syncTranscript: store.syncTranscript,
    recordSent: store.recordSent,
    transcriptText: store.transcriptText,
    // Devin Desktop fires SessionEnd only when the app quits, never when a tab closes: a session
    // quiet for 10 minutes sends what is pending (agent-idle.js).
    idleMs: 10 * 60 * 1000,
    output: { context: "nested", deny: "decision", mcpOutput: "toolOutput", systemMessage: false, events: { PostToolUseFailure: "PostToolUse" } },
};
