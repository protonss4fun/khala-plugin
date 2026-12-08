"use strict";

// Tests for the translation between other agents' hook formats and Claude Code's (rule 05, AAA).
// The promise: a hook written for Claude Code reads the agent's payload as a Claude Code event, and
// its answer reaches the agent in the agent's own fields, or not at all.

const io = require("../hooks/agent-io");

/** An adapter in the shape of hooks/agents/<agent>.js, with every translation in use. */
const adapter = (output = {}, extra = {}) => ({
    name: "fake",
    events: { sessionStart: "SessionStart", preToolUse: "PreToolUse" },
    toolName: (name) => ({ exec: "Bash", view: "Read" })[name] || name,
    toolInput: (tool, input) => (tool === "Read" && input.path ? { file_path: input.path } : input),
    output: { context: "nested", deny: "nested", ...output },
    ...extra,
});

describe("agent-io — normalizeEvent", () => {
    it("reads snake_case payloads as Claude Code events, with tool and fields renamed", () => {
        // Arrange
        const payload = {
            hook_event_name: "preToolUse",
            session_id: "s1",
            transcript_path: "/t.jsonl",
            cwd: "/repo",
            tool_name: "view",
            tool_input: { path: "/repo/a.js" },
        };

        // Act
        const event = io.normalizeEvent(payload, adapter());

        // Assert
        expect(event).toEqual({
            hook_event_name: "PreToolUse",
            session_id: "s1",
            transcript_path: "/t.jsonl",
            cwd: "/repo",
            tool_name: "Read",
            tool_input: { file_path: "/repo/a.js" },
        });
    });

    it("reads camelCase payloads, with arguments given as a JSON string", () => {
        // Arrange
        const payload = { sessionId: "s2", transcriptPath: "/t", cwd: "/repo", toolName: "exec", toolArgs: '{"command":"cat a.js"}' };

        // Act
        const event = io.normalizeEvent(payload, adapter());

        // Assert
        expect(event).toMatchObject({ session_id: "s2", transcript_path: "/t", tool_name: "Bash", tool_input: { command: "cat a.js" } });
    });

    it("lets the command's --event win over the payload's own name", () => {
        // Act
        const event = io.normalizeEvent({ hook_event_name: "preToolUse" }, adapter(), { event: "PostToolUseFailure" });

        // Assert
        expect(event.hook_event_name).toBe("PostToolUseFailure");
    });

    it("keeps an event name the adapter does not map", () => {
        // Act
        const event = io.normalizeEvent({ hookEventName: "Stop" }, adapter());

        // Assert
        expect(event.hook_event_name).toBe("Stop");
    });

    it("finds the project folder in workspace_roots, then in the adapter's variable, then in the process", () => {
        // Arrange
        const withVar = adapter({}, { cwdEnv: "AGENT_PROJECT_DIR" });

        // Act
        const fromRoots = io.normalizeEvent({ workspace_roots: ["/ws"] }, withVar, { env: {} });
        const fromEnv = io.normalizeEvent({}, withVar, { env: { AGENT_PROJECT_DIR: "/env" } });
        const fromProcess = io.normalizeEvent({}, adapter(), { env: {} });

        // Assert
        expect(fromRoots.cwd).toBe("/ws");
        expect(fromEnv.cwd).toBe("/env");
        expect(fromProcess.cwd).toBe(process.cwd());
    });

    it("passes the tool answer through the adapter, and takes the error message from either name", () => {
        // Arrange
        const withResponse = adapter({}, { toolResponse: (tool, response) => ({ tool, stdout: response.output }) });

        // Act
        const ok = io.normalizeEvent({ tool_name: "exec", tool_response: { output: "done" } }, withResponse);
        const failed = io.normalizeEvent({ tool_name: "exec", error_message: "boom", is_interrupt: false }, adapter());

        // Assert
        expect(ok.tool_response).toEqual({ tool: "Bash", stdout: "done" });
        expect(failed).toMatchObject({ error: "boom", is_interrupt: false });
        expect(failed).not.toHaveProperty("tool_response");
    });

    it("drops an error that is not text, and a tool input that is not an object", () => {
        // Act
        const event = io.normalizeEvent({ tool_name: "exec", tool_input: "not json", error: { message: "x" } }, adapter());

        // Assert
        expect(event.tool_input).toEqual({});
        expect(event).not.toHaveProperty("error");
    });

    it("survives a payload that is not an object", () => {
        // Act
        const event = io.normalizeEvent(null, adapter(), { event: "Stop", env: {} });

        // Assert
        expect(event).toEqual({ hook_event_name: "Stop", cwd: process.cwd() });
    });
});

describe("agent-io — formatOutput", () => {
    const context = (text, event = "SessionStart") => ({ systemMessage: "summary", hookSpecificOutput: { hookEventName: event, additionalContext: text } });
    const deny = { hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: "map of a.js" } };
    const mcp = { hookSpecificOutput: { hookEventName: "PostToolUse", updatedMCPToolOutput: [{ type: "text", text: "{\"data\":[]}" }] } };

    it.each([
        ["nested", { hookSpecificOutput: { hookEventName: "SessionStart", additionalContext: "memory" } }],
        ["flat", { additionalContext: "memory" }],
        ["snake", { additional_context: "memory" }],
    ])("puts the context where a %s agent reads it", (style, expected) => {
        // Act
        const output = io.formatOutput(context("memory"), adapter({ context: style }));

        // Assert
        expect(output).toEqual(expected);
    });

    it("keeps the person's summary only for agents that show it", () => {
        // Act
        const shown = io.formatOutput(context("memory"), adapter({ context: "flat", systemMessage: true }));

        // Assert
        expect(shown).toEqual({ systemMessage: "summary", additionalContext: "memory" });
    });

    it.each([
        ["nested", deny],
        ["flat", { permissionDecision: "deny", permissionDecisionReason: "map of a.js" }],
        ["decision", { decision: "block", reason: "map of a.js" }],
        ["permission", { permission: "deny", agent_message: "map of a.js", user_message: io.DENY_USER_MESSAGE }],
    ])("says a denial the %s way", (style, expected) => {
        // Act
        const output = io.formatOutput(deny, adapter({ deny: style }));

        // Assert
        expect(output).toEqual(expected);
    });

    it("rewrites an MCP answer in the agent's field, or leaves it alone when the agent cannot", () => {
        // Act
        const snake = io.formatOutput(mcp, adapter({ mcpOutput: "snake" }));
        const copilot = io.formatOutput(mcp, adapter({ mcpOutput: "modifiedResult" }));
        const devin = io.formatOutput(mcp, adapter({ mcpOutput: "toolOutput" }));
        const none = io.formatOutput(mcp, adapter());

        // Assert
        expect(snake).toEqual({ updated_mcp_tool_output: mcp.hookSpecificOutput.updatedMCPToolOutput });
        expect(copilot).toEqual({ modifiedResult: { resultType: "success", textResultForLlm: "{\"data\":[]}" } });
        expect(devin).toEqual({ hookSpecificOutput: { hookEventName: "PostToolUse", updatedToolOutput: "{\"data\":[]}" } });
        expect(none).toBeNull();
    });

    it("merges two nested parts into one hookSpecificOutput", () => {
        // Arrange
        const both = { hookSpecificOutput: { ...deny.hookSpecificOutput, additionalContext: "also this" } };

        // Act
        const output = io.formatOutput(both, adapter());

        // Assert
        expect(output.hookSpecificOutput).toEqual({
            hookEventName: "PreToolUse",
            additionalContext: "also this",
            permissionDecision: "deny",
            permissionDecisionReason: "map of a.js",
        });
    });

    it("is silent for no answer, an empty context or a summary the agent does not show", () => {
        // Act / Assert
        expect(io.formatOutput(null, adapter())).toBeNull();
        expect(io.formatOutput(context(""), adapter())).toBeNull();
        expect(io.formatOutput({ systemMessage: "summary" }, adapter())).toBeNull();
    });
});

describe("agent-io — mcpText", () => {
    it("reads a string, a block list or a content object", () => {
        // Act / Assert
        expect(io.mcpText("plain")).toBe("plain");
        expect(io.mcpText([{ type: "text", text: "a" }, { type: "image" }])).toBe("a");
        expect(io.mcpText({ content: [{ type: "text", text: "b" }] })).toBe("b");
        expect(io.mcpText(42)).toBe("");
    });
});
