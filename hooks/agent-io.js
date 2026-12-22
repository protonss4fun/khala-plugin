"use strict";

// THE KHALA HOOKS IN OTHER CODING AGENTS: input and output translation.
//
// The hooks (session-start.js, read-gate.js, error-recall.js...) speak Claude Code's format: an
// event JSON on stdin with `session_id`, `cwd`, `tool_name`, `tool_input`..., and an answer with
// `hookSpecificOutput.additionalContext`, `permissionDecision` or `updatedMCPToolOutput`. Other
// agents (Codex, Devin, Copilot, Grok Build) send and expect the same ideas under other names.
//
// This module holds the two translations, driven by an ADAPTER (hooks/agents/<agent>.js):
//   - `normalizeEvent`: the agent's payload → a Claude Code event the hooks already understand;
//   - `formatOutput`: the hook's Claude Code answer → the agent's answer, or null (silence).
//
// The agent is never guessed from the payload: the hook command names it (`--agent codex`, see
// agent-hook.js). Claude Code itself does not go through here: its hooks.json runs the hooks
// directly, so its behaviour does not depend on this file.
//
// Native modules only (hooks/ has no node_modules).

const { translator } = require("./i18n");
const messages = require("./messages/agent-io");

/**
 * @typedef {object} AgentAdapter
 * @property {string} name - the `--agent` value
 * @property {Record<string, string>} [events] - the agent's event name → Claude Code's
 * @property {(payload: object) => object} [flatten] - the payload with its nested fields laid out in
 *   the names read here (Antigravity: `toolCall.name` → `tool_name`, `conversationId` → `session_id`)
 * @property {(name: string) => string} [toolName] - the agent's tool name → Claude Code's
 *   (`exec` → `Bash`, `MCP:search_memory` → `mcp__khala__search_memory`); unknown names pass as they are
 * @property {(tool: string, input: object) => object} [toolInput] - the tool's arguments in Claude
 *   Code's shape, given the Claude Code tool name (`path` → `file_path`)
 * @property {(tool: string, response: unknown) => unknown} [toolResponse] - the tool's answer in
 *   Claude Code's shape (Bash: `{ stdout, stderr }`; MCP: `[{ type: "text", text }]`)
 * @property {(response: unknown) => (string|undefined)} [toolError] - the error of a call that
 *   failed, read from the tool's answer: for agents whose PostToolUse also carries failures (Devin),
 *   the event then reaches the hooks as Claude Code's PostToolUseFailure with that `error`
 * @property {string} [cwdEnv] - the variable holding the project folder when the payload has none
 * @property {AgentOutput} output - how the agent wants each kind of answer
 * @property {(jsonl: string) => string} [transcriptText] - the agent's transcript → `role: text`
 *   blocks (agent-capture.js); absent when the agent exposes no transcript
 * @property {(usage: object) => (object|null)} [tokenUsage] - one model request's `token_usage` →
 *   the meters of `POST /metrics/session-usage` (agent-usage.js); absent when the agent reports none
 * @property {(payload: object, env: object) => (string|undefined)} [transcriptPath] - where the
 *   agent keeps the session's transcript, for a payload that names none
 * @property {(event: object, env: object, deps?: object) => ({ event: object }|{ reason: string })} [syncTranscript] -
 *   for an agent that keeps its conversation in a store of its own (Devin's SQLite): brings a local
 *   copy up to date and returns the event pointing at it, or why it could not (agent-capture.js)
 * @property {(event: object, bytes: number) => void} [recordSent] - with `syncTranscript`: records what
 *   the copy's first `bytes` hold as sent, when the capture's offset moves there (agent-capture.js)
 * @property {number} [idleMs] - for an agent whose session's end may never reach the hooks: after
 *   this long with no new turn, the capture sends what is pending (agent-idle.js)
 * @property {(jsonl: string) => Array<{ key: string, date: string, model: string, meters: object }>} [transcriptUsage] -
 *   every model request's usage written in the transcript (agent-usage.js), for agents whose hooks
 *   get no `token_usage`
 * @property {(event: object) => (string|null)} [usagePath] - the file `transcriptUsage` reads, when the
 *   agent writes its usage outside the transcript (Grok's TUI)
 */

/**
 * @typedef {object} AgentOutput
 * @property {"nested"|"flat"|"snake"|"inject"} context - where `additionalContext` goes
 * @property {"nested"|"flat"|"decision"|"permission"|"toolOutput"|"deny"} deny - how a denied tool call is said
 * @property {"snake"|"modifiedResult"|"toolOutput"|null} [mcpOutput] - how a rewritten MCP answer is said;
 *   null/absent when the agent cannot rewrite it (the answer is then left as it came)
 * @property {boolean} [systemMessage] - does the agent show Claude Code's `systemMessage` to the person?
 * @property {Record<string, string>} [events] - the hook's event name → the agent's, in the answer
 *   (a PostToolUseFailure answer goes back to the agent's PostToolUse)
 */

/** The first value that is not undefined, null or "". */
function first(...values) {
    return values.find((value) => value !== undefined && value !== null && value !== "");
}

/** A JSON string becomes its value; anything else (or broken JSON) stays as it is. */
function parseMaybe(value) {
    if (typeof value !== "string") return value;
    try {
        return JSON.parse(value);
    } catch {
        return value;
    }
}

/** `map[name]` when the map knows it, else the name itself. */
function renamed(map, name) {
    return map && typeof name === "string" && Object.prototype.hasOwnProperty.call(map, name) ? map[name] : name;
}

/** The event name the hook will see: the command's `--event` wins over the payload's. */
function eventNameOf(payload, adapter, fallback) {
    if (fallback) return fallback;
    return renamed(adapter.events, first(payload.hook_event_name, payload.hookEventName));
}

/** The project folder: the payload's, else the adapter's variable, else the process folder. */
function cwdOf(payload, adapter, env) {
    const roots = Array.isArray(payload.workspace_roots) ? payload.workspace_roots[0] : undefined;
    return first(payload.cwd, payload.workspaceRoot, roots, adapter.cwdEnv ? env[adapter.cwdEnv] : undefined, process.cwd());
}

/** The transcript: the payload's, else where the adapter knows the agent keeps it (Copilot's SessionEnd). */
function transcriptOf(payload, adapter, env) {
    const given = first(payload.transcript_path, payload.transcriptPath);
    if (given !== undefined || typeof adapter.transcriptPath !== "function") return given;
    return adapter.transcriptPath(payload, env);
}

/** The tool fields (`tool_name`, `tool_input`, `tool_response`) in Claude Code's names and shapes. */
function toolFieldsOf(payload, adapter) {
    const native = first(payload.tool_name, payload.toolName);
    if (typeof native !== "string") return {};
    const tool = adapter.toolName ? adapter.toolName(native) : native;
    const rawInput = parseMaybe(first(payload.tool_input, payload.toolInput, payload.toolArgs));
    const input = rawInput && typeof rawInput === "object" ? rawInput : {};
    const fields = { tool_name: tool, tool_input: adapter.toolInput ? adapter.toolInput(tool, input) : input };
    const response = first(payload.tool_response, payload.tool_output, payload.toolResult, payload.tool_result);
    if (response !== undefined) fields.tool_response = adapter.toolResponse ? adapter.toolResponse(tool, response) : response;
    return fields;
}

/** The failure carried by a PostToolUse answer, as Claude Code's PostToolUseFailure fields; {} otherwise. */
function failureOf(payload, adapter, eventName) {
    if (eventName !== "PostToolUse" || !adapter.toolError) return {};
    const error = adapter.toolError(first(payload.tool_response, payload.tool_output, payload.toolResult, payload.tool_result));
    return typeof error === "string" && error ? { hook_event_name: "PostToolUseFailure", error } : {};
}

/** The failure's error text. A call the person or a hook denied (Prism's own denial among them,
 * Grok's `failure_type: "permission_denied"`) is not an error to recall. */
function errorOf(payload) {
    return payload.failure_type === "permission_denied" ? undefined : first(payload.error, payload.error_message);
}

/** Only the keys whose value is set: the hooks test for absence, not for `undefined`. */
function compact(object) {
    return Object.fromEntries(Object.entries(object).filter(([, value]) => value !== undefined));
}

/** The payload as an object, laid flat first by the agents that nest its fields (Antigravity's `toolCall.name`). */
function flatPayload(payload, adapter) {
    const raw = payload && typeof payload === "object" ? payload : {};
    return typeof adapter.flatten === "function" ? adapter.flatten(raw) : raw;
}

/**
 * The agent's hook payload as the Claude Code event the hooks read.
 * @param {object} payload - the JSON the agent wrote on stdin
 * @param {AgentAdapter} adapter
 * @param {{ event?: string, env?: object }} [opts] - `event`: the Claude Code event the command
 *   declared (`--event`), which wins over the payload's own name; `env`: for `adapter.cwdEnv`
 * @returns {object} the event, with only the fields the payload had
 */
function normalizeEvent(payload, adapter, { event, env = process.env } = {}) {
    const p = flatPayload(payload, adapter);
    const error = errorOf(p);
    const eventName = eventNameOf(p, adapter, event);
    return compact({
        hook_event_name: eventName,
        session_id: first(p.session_id, p.sessionId, p.conversation_id),
        transcript_path: transcriptOf(p, adapter, env),
        cwd: cwdOf(p, adapter, env),
        prompt: p.prompt,
        source: p.source,
        // A subagent's own event (Copilot's camelCase payloads say `agentId`; Grok's TUI names only
        // the subagent's type, `subagentType`, on the events that fire inside one).
        agent_id: first(p.agent_id, p.agentId, p.subagentType),
        is_interrupt: p.is_interrupt,
        error: typeof error === "string" ? error : undefined,
        // A model request's own fields (Codex's PostModelRequest), for agent-usage.js.
        model: typeof p.model === "string" ? p.model : undefined,
        token_usage: p.token_usage && typeof p.token_usage === "object" ? p.token_usage : undefined,
        request_id: typeof p.request_id === "string" ? p.request_id : undefined,
        response_id: typeof p.response_id === "string" ? p.response_id : undefined,
        attempt_number: Number.isInteger(p.attempt_number) ? p.attempt_number : undefined,
        ...toolFieldsOf(p, adapter),
        ...failureOf(p, adapter, eventName),
    });
}

// Where `additionalContext` goes: Claude Code's nest, the top level, or the top level in snake case.
const CONTEXT = {
    nested: (event, text) => ({ hookSpecificOutput: { hookEventName: event, additionalContext: text } }),
    flat: (event, text) => ({ additionalContext: text }),
    snake: (event, text) => ({ additional_context: text }),
    // Antigravity: the text goes into the conversation as an injected system step.
    inject: (event, text) => ({ injectSteps: [{ systemMessage: { systemMessage: text } }] }),
};

// A user-facing line for agents that show one beside the denial, in the person's language: the
// reason itself is long (the file's map) and is meant for the model.
const DENY_USER_MESSAGE = messages.en.denyUserMessage;

// How a denied tool call is said: Claude Code's nest, its fields at the top level, the older
// `decision: "block"`, `permission: "deny"` with separate messages for the model and the person, or
// (Grok's TUI, where the hook runs after the call) the reason as the tool's new result.
const DENY = {
    toolOutput: (event, reason) => ({ hookSpecificOutput: { hookEventName: event, updatedToolOutput: reason } }),
    nested: (event, reason) => ({ hookSpecificOutput: { hookEventName: event, permissionDecision: "deny", permissionDecisionReason: reason } }),
    flat: (event, reason) => ({ permissionDecision: "deny", permissionDecisionReason: reason }),
    decision: (event, reason) => ({ decision: "block", reason }),
    permission: (event, reason, t) => ({ permission: "deny", agent_message: reason, user_message: t("denyUserMessage") }),
    // Antigravity: `decision: "deny"` (its `"block"` does not exist) with the reason for the model.
    deny: (event, reason) => ({ decision: "deny", reason }),
};

/** The text of an MCP answer in Claude Code's shape: the string, or its single text block. */
function mcpText(response) {
    if (typeof response === "string") return response;
    const blocks = Array.isArray(response) ? response : response && Array.isArray(response.content) ? response.content : [];
    const texts = blocks.filter((block) => block && block.type === "text" && typeof block.text === "string");
    return texts.map((block) => block.text).join("\n");
}

// How a rewritten MCP answer is said: Codex's snake case, Copilot's `modifiedResult`, or Devin's
// `updatedToolOutput` (a string) under the event's `hookSpecificOutput`.
const MCP_OUTPUT = {
    snake: (event, response) => ({ updated_mcp_tool_output: response }),
    modifiedResult: (event, response) => ({ modifiedResult: { resultType: "success", textResultForLlm: mcpText(response) } }),
    toolOutput: (event, response) => ({ hookSpecificOutput: { hookEventName: event, updatedToolOutput: mcpText(response) } }),
};

/** The parts of the hook's `hookSpecificOutput` the agent can take, in its own fields. */
function specificParts(specific, spec, t) {
    const event = renamed(spec.events, specific.hookEventName);
    const parts = [];
    if (typeof specific.additionalContext === "string" && specific.additionalContext) parts.push(CONTEXT[spec.context](event, specific.additionalContext));
    if (specific.permissionDecision === "deny") parts.push(DENY[spec.deny](event, specific.permissionDecisionReason || "", t));
    if (specific.updatedMCPToolOutput !== undefined && spec.mcpOutput) parts.push(MCP_OUTPUT[spec.mcpOutput](event, specific.updatedMCPToolOutput));
    return parts;
}

/** Two answers in one: the nested parts share one `hookSpecificOutput`. */
function merge(target, part) {
    const merged = { ...target, ...part };
    if (target.hookSpecificOutput && part.hookSpecificOutput) merged.hookSpecificOutput = { ...target.hookSpecificOutput, ...part.hookSpecificOutput };
    return merged;
}

/**
 * The hook's Claude Code answer in the agent's format.
 * @param {object|null} output - what the hook wrote (parsed), or null
 * @param {AgentAdapter} adapter
 * @param {object} [env=process.env] - picks the language of the text meant for the person
 * @returns {object|null} null when nothing in it reaches this agent (the hook then stays silent)
 */
function formatOutput(output, adapter, env = process.env) {
    if (!output || typeof output !== "object") return null;
    const spec = adapter.output;
    const parts = output.hookSpecificOutput ? specificParts(output.hookSpecificOutput, spec, translator(messages, env)) : [];
    if (spec.systemMessage && typeof output.systemMessage === "string" && output.systemMessage) parts.unshift({ systemMessage: output.systemMessage });
    return parts.length ? parts.reduce(merge, {}) : null;
}

module.exports = { normalizeEvent, formatOutput, parseMaybe, mcpText, DENY_USER_MESSAGE };
