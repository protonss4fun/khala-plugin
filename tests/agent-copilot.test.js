"use strict";

// Tests for the GitHub Copilot adapter (rule 05, AAA). The payloads are the ones a real Copilot CLI
// 1.0.123 run handed its hooks on 2026-12-08 (VS Code 1.149's Copilot agent sends the same): the
// PascalCase alias hands snake_case fields (`session_id`, an ISO `timestamp`, `cwd`, `tool_name`
// with Claude Code's name, `tool_input` parsed, `tool_result: { result_type, text_result_for_llm }`,
// `error` as a string, `transcript_path`); `subagentStart` has no alias and comes in camelCase
// (`sessionId`, a timestamp in ms, `transcriptPath`, `agentName`, `agentId`). `view` takes `path`
// (`forceReadLargeFiles` for a whole large file, `view_range` for a slice); a shell answer ends with
// `<shellId: N completed with exit code X>`; an MCP tool is `khala-<tool>`. The events.jsonl lines
// follow the same run.

const fs = require("fs");
const os = require("os");
const path = require("path");

const copilot = require("../hooks/agents/copilot");
const agents = require("../hooks/agents");
const entry = require("../hooks/agent-hook");
const agentIo = require("../hooks/agent-io");
const agentCapture = require("../hooks/agent-capture");

const ROOT = path.join(__dirname, "..");
const SESSION = "8c1f2d3e-4a5b-4c6d-9e7f-0a1b2c3d4e5f";
const TRANSCRIPT = "/home/dev/.copilot/session-state/8c1f2d3e-4a5b-4c6d-9e7f-0a1b2c3d4e5f/events.jsonl";
const CWD = "/repo/proj";
// Random session ids: with the memory control group on, one in ten would get no memory (memory-arm.js).
const ENV = { KHALA_MEMORY_CONTROL: "0", KHALA_API_KEY: "p4f_live_x", KHALA_URL: "https://khala.test", KHALA_PROJECT: "proj" };

/** A payload of the PascalCase alias: the fields every event carries, plus the event's own. */
const payload = (event, extra = {}) => ({ hook_event_name: event, session_id: SESSION, timestamp: "2026-12-08T17:02:11.418Z", cwd: CWD, ...extra });
const bash = (command, extra = {}) => ({ tool_name: "Bash", tool_input: { command, description: "Run it" }, ...extra });
const view = (input) => ({ tool_name: "Read", tool_input: input });
const result = (text) => ({ tool_result: { result_type: "success", text_result_for_llm: text } });
/** subagentStart's camelCase payload (no PascalCase alias). */
const SUBAGENT = "f2417402-c61e-484d-ae30-a10d3b66669f";
const subagentStart = { sessionId: SESSION, timestamp: 1765213331418, cwd: CWD, transcriptPath: TRANSCRIPT, agentName: "explore", agentDisplayName: "Explore", agentId: SUBAGENT, agentType: "explore", parentAgentId: SESSION };
/** A shell answer as Copilot writes it: the output, then the exit line. */
const shellText = (output, code, shell = 0) => `${output}\n<shellId: ${shell} completed with exit code ${code}>`;

// Lines of an events.jsonl: the conversation is in user.message and assistant.message.
const line = (type, data, id) => JSON.stringify({ type, data, id, timestamp: "2026-12-08T17:02:11.418Z", parentId: null });
const EVENTS = [
    line("session.start", { sessionId: SESSION, context: { cwd: CWD } }, "e0"),
    line("user.message", { content: "Read big.js please", transformedContent: "<context>Read big.js please" }, "e1"),
    line("assistant.turn_start", { turnId: "0" }, "e2"),
    line("assistant.message", { messageId: "m1", content: "", toolRequests: [{ toolCallId: "c1", name: "view", arguments: { path: "/repo/proj/big.js" } }] }, "e3"),
    line("tool.execution_complete", { toolCallId: "c1", success: true, result: { content: "user.message" } }, "e4"),
    line("assistant.message", { messageId: "m2", content: "  The file has 400 functions.  " }, "e5"),
    line("hook.start", { hookType: "agentStop" }, "e6"),
    '{"type":"user.message","data":{"content":"cut',
].join("\n");

const sink = () => ({ data: "", write(text) { this.data += text; } });
/** A hook module that records the event it got and writes `answer`. */
const fakeModule = (answer) => {
    const module = { got: null };
    module.run = async (env, out, deps) => {
        module.got = JSON.parse(deps.input);
        if (answer) out.write(`${JSON.stringify(answer)}\n`);
    };
    return module;
};

let dir;
beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "khala-copilot-"));
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

describe("copilot adapter — registry and shapes", () => {
    it("is registered under the `--agent copilot` name, with top-level answers and usage read from the transcript", () => {
        // Act / Assert
        expect(agents.copilot).toBe(copilot);
        expect(entry.adapterOf("copilot")).toBe(copilot);
        expect(copilot.output).toEqual({ context: "flat", deny: "flat", mcpOutput: "modifiedResult", systemMessage: false });
        expect(typeof copilot.transcriptUsage).toBe("function");
        expect(typeof copilot.transcriptPath).toBe("function");
        expect(typeof copilot.toolError).toBe("function");
        expect(copilot).not.toHaveProperty("tokenUsage");
        expect(copilot).not.toHaveProperty("cwdEnv");
    });

    it("names Copilot's runtime shell and view as Claude Code's Bash and Read, and keeps Claude's names", () => {
        // Act / Assert
        expect(copilot.toolName("bash")).toBe("Bash");
        expect(copilot.toolName("powershell")).toBe("Bash");
        expect(copilot.toolName("view")).toBe("Read");
        expect(copilot.toolName("Bash")).toBe("Bash");
        expect(copilot.toolName("Read")).toBe("Read");
        expect(copilot.toolName("edit")).toBe("edit");
        expect(copilot.toolName("constructor")).toBe("constructor");
    });

    it("names the Khala MCP tools as Claude Code does, and leaves other servers' tools alone", () => {
        // Act / Assert
        expect(copilot.toolName("khala-search_memory")).toBe("mcp__khala__search_memory");
        expect(copilot.toolName("khala-get_context")).toBe("mcp__khala__get_context");
        expect(copilot.toolName("github-mcp-server-search_code")).toBe("github-mcp-server-search_code");
        expect(copilot.toolName("khala-")).toBe("khala-");
        expect(copilot.toolName("khala-search memory")).toBe("khala-search memory");
    });

    it("hands Prism a view's file under `file_path`, and nothing when an argument is unknown", () => {
        // Act / Assert
        expect(copilot.toolInput("Read", { path: "/a.js" })).toEqual({ file_path: "/a.js" });
        expect(copilot.toolInput("Read", { file_path: "/a.js", offset: 10, limit: 20 })).toEqual({ file_path: "/a.js", offset: 10, limit: 20 });
        expect(copilot.toolInput("Read", { file_path: "/a.js", path: "/b.js" })).toEqual({ file_path: "/a.js" });
        expect(copilot.toolInput("Read", { path: ["/a.js"] })).toEqual({});
        expect(copilot.toolInput("Read", { path: "/a.js", view_range: [1, 40] })).toEqual({});
        expect(copilot.toolInput("Read", { path: "/a.js", forceReadLargeFiles: true })).toEqual({ file_path: "/a.js" });
        expect(copilot.toolInput("Read", { path: "/a.js", forceReadLargeFiles: true, view_range: [1, 40] })).toEqual({});
        expect(copilot.toolInput("Bash", { command: "ls", description: "List" })).toEqual({ command: "ls", description: "List" });
    });

    it("turns the shell's tool_result into Claude Code's Bash shape, without the exit line, and leaves other answers alone", () => {
        // Act / Assert
        expect(copilot.toolResponse("Bash", { result_type: "success", text_result_for_llm: "ok\n" })).toEqual({ stdout: "ok\n", stderr: "" });
        expect(copilot.toolResponse("Bash", { result_type: "success", text_result_for_llm: shellText("ok", 0) })).toEqual({ stdout: "ok", stderr: "" });
        expect(copilot.toolResponse("Bash", { result_type: "success" })).toEqual({ result_type: "success" });
        expect(copilot.toolResponse("Bash", null)).toBeNull();
        expect(copilot.toolResponse("Read", { result_type: "success", text_result_for_llm: "x" })).toEqual({ result_type: "success", text_result_for_llm: "x" });
    });

    it("hands a Khala MCP tool's answer as its text", () => {
        // Act / Assert
        expect(copilot.toolResponse("mcp__khala__search_memory", { result_type: "success", text_result_for_llm: '{"data":[]}' })).toBe('{"data":[]}');
        expect(copilot.toolResponse("mcp__khala__search_memory", { result_type: "success" })).toEqual({ result_type: "success" });
    });

    it("reads a non-zero exit from the shell's exit line as the call's error", () => {
        // Act / Assert
        expect(copilot.toolError({ result_type: "success", text_result_for_llm: shellText("> test\n\nError: Cannot find module ./x", 1) })).toBe("> test\n\nError: Cannot find module ./x");
        expect(copilot.toolError({ result_type: "success", text_result_for_llm: shellText("", 2) })).toBe("Exit code 2");
        expect(copilot.toolError({ result_type: "success", text_result_for_llm: shellText("killed", -9) })).toBe("killed");
        expect(copilot.toolResponse("Bash", { result_type: "success", text_result_for_llm: shellText("killed", -9) })).toEqual({ stdout: "killed", stderr: "" });
    });

    it("finds no error in a zero exit, an answer without the exit line or a foreign answer", () => {
        // Act / Assert
        expect(copilot.toolError({ result_type: "success", text_result_for_llm: shellText("ok", 0) })).toBeUndefined();
        expect(copilot.toolError({ result_type: "success", text_result_for_llm: "exit code 1 somewhere" })).toBeUndefined();
        expect(copilot.toolError({ result_type: "success" })).toBeUndefined();
        expect(copilot.toolError("FAIL")).toBeUndefined();
        expect(copilot.toolError(null)).toBeUndefined();
    });
});

describe("copilot adapter — transcriptText (events.jsonl)", () => {
    it("keeps only what the person typed and what the agent answered", () => {
        // Act
        const text = copilot.transcriptText(EVENTS);

        // Assert
        expect(text).toBe("user: Read big.js please\n\nassistant: The file has 400 functions.");
    });

    it("reads nothing out of an empty or foreign input", () => {
        // Act / Assert
        expect(copilot.transcriptText("")).toBe("");
        expect(copilot.transcriptText(undefined)).toBe("");
        expect(copilot.transcriptText(line("user.message", { content: 7 }))).toBe("");
        expect(copilot.transcriptText(line("user.message", null))).toBe("");
        expect(copilot.transcriptText(line("system.message", { content: "assistant.message" }))).toBe("");
        expect(copilot.transcriptText('{"type":"user","message":{"content":"user.message"}}')).toBe("");
    });

    it("leaves out a subagent's prompt and answer, which the person never typed nor saw", () => {
        // Arrange
        const sub = (type, content) => JSON.stringify({ type, agentId: SUBAGENT, data: { content }, id: "s", timestamp: "2026-12-08T17:02:11.418Z" });
        const jsonl = [EVENTS, sub("user.message", "Answer only: what is 3+3?"), sub("assistant.message", "6")].join("\n");

        // Act
        const text = copilot.transcriptText(jsonl);

        // Assert
        expect(text).toBe("user: Read big.js please\n\nassistant: The file has 400 functions.");
    });
});

describe("copilot adapter — normalizeEvent", () => {
    it("hands the hooks Copilot's PreToolUse as Claude Code's event, with the arguments parsed", () => {
        // Act
        const event = agentIo.normalizeEvent(payload("PreToolUse", { tool_name: "Bash", tool_input: '{"command":"cat big.js"}' }), copilot);

        // Assert
        expect(event).toEqual({ hook_event_name: "PreToolUse", session_id: SESSION, cwd: CWD, tool_name: "Bash", tool_input: { command: "cat big.js" } });
    });

    it("reads subagentStart's camelCase payload, with the event the command names", () => {
        // Act
        const event = agentIo.normalizeEvent(subagentStart, copilot, { event: "SubagentStart" });

        // Assert
        expect(event).toEqual({ hook_event_name: "SubagentStart", session_id: SESSION, transcript_path: TRANSCRIPT, cwd: CWD, agent_id: SUBAGENT });
    });

    it("hands a shell command that exited non-zero as PostToolUseFailure, with its output as the error", () => {
        // Act
        const event = agentIo.normalizeEvent(payload("PostToolUse", { ...bash("npm test"), ...result(shellText("Error: Cannot find module ./x", 1)) }), copilot, { event: "PostToolUse" });

        // Assert
        expect(event).toMatchObject({ hook_event_name: "PostToolUseFailure", tool_name: "Bash", error: "Error: Cannot find module ./x" });
    });

    it("keeps a zero exit as PostToolUse", () => {
        // Act
        const event = agentIo.normalizeEvent(payload("PostToolUse", { ...bash("npm test"), ...result(shellText("ok", 0)) }), copilot, { event: "PostToolUse" });

        // Assert
        expect(event.hook_event_name).toBe("PostToolUse");
        expect(event).not.toHaveProperty("error");
    });

    it("hands a shell's PostToolUse result as Bash stdout and a failure's error as it came", () => {
        // Act
        const ok = agentIo.normalizeEvent(payload("PostToolUse", { ...bash("npm test | tail"), ...result("FAIL x") }), copilot);
        const failed = agentIo.normalizeEvent(payload("PostToolUseFailure", { tool_name: "bash", tool_input: { command: "npm test" }, error: "exit 1" }), copilot);

        // Assert
        expect(ok).toMatchObject({ hook_event_name: "PostToolUse", tool_name: "Bash", tool_response: { stdout: "FAIL x", stderr: "" } });
        expect(failed).toMatchObject({ hook_event_name: "PostToolUseFailure", tool_name: "Bash", error: "exit 1" });
    });
});

describe("copilot adapter — formatOutput", () => {
    it("says context and a denial at the top level, without the person's summary", () => {
        // Act
        const start = agentIo.formatOutput({ systemMessage: "Khala 3 observations", hookSpecificOutput: { hookEventName: "SessionStart", additionalContext: "memory" } }, copilot);
        const deny = agentIo.formatOutput({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: "Map of big.js" } }, copilot);
        const recall = agentIo.formatOutput({ hookSpecificOutput: { hookEventName: "PostToolUseFailure", additionalContext: "the fix" } }, copilot);

        // Assert
        expect(start).toEqual({ additionalContext: "memory" });
        expect(deny).toEqual({ permissionDecision: "deny", permissionDecisionReason: "Map of big.js" });
        expect(recall).toEqual({ additionalContext: "the fix" });
    });

    it("says an MCP rewrite as modifiedResult, which Copilot applies to MCP tools", () => {
        // Act
        const blocks = agentIo.formatOutput({ hookSpecificOutput: { hookEventName: "PostToolUse", updatedMCPToolOutput: [{ type: "text", text: "x" }] } }, copilot);
        const text = agentIo.formatOutput({ hookSpecificOutput: { hookEventName: "PostToolUse", updatedMCPToolOutput: '{"data":[]}' } }, copilot);

        // Assert
        expect(blocks).toEqual({ modifiedResult: { resultType: "success", textResultForLlm: "x" } });
        expect(text).toEqual({ modifiedResult: { resultType: "success", textResultForLlm: '{"data":[]}' } });
    });
});

describe("copilot adapter — the hooks through agent-hook", () => {
    it("gives the model the session-start context at the top level", async () => {
        // Arrange
        const module = fakeModule({ systemMessage: "Khala 3 observations", hookSpecificOutput: { hookEventName: "SessionStart", additionalContext: "Khala memory" } });
        const out = sink();

        // Act
        const answer = await entry.run(["session-start", "--agent", "copilot"], ENV, out, { input: JSON.stringify(payload("SessionStart", { source: "startup" })), modules: { "session-start": module } });

        // Assert
        expect(module.got).toEqual({ hook_event_name: "SessionStart", session_id: SESSION, cwd: CWD, source: "startup" });
        expect(answer).toEqual({ additionalContext: "Khala memory" });
        expect(JSON.parse(out.data)).toEqual(answer);
    });

    it("gives a subagent what the session got, from subagentStart's camelCase payload", async () => {
        // Arrange
        const module = fakeModule({ hookSpecificOutput: { hookEventName: "SubagentStart", additionalContext: "same as the session" } });

        // Act
        const answer = await entry.run(["subagent-start", "--agent", "copilot", "--event", "SubagentStart"], ENV, sink(), { input: JSON.stringify(subagentStart), modules: { "subagent-start": module } });

        // Assert
        expect(module.got).toMatchObject({ hook_event_name: "SubagentStart", session_id: SESSION, cwd: CWD });
        expect(answer).toEqual({ additionalContext: "same as the session" });
    });

    it("gives a subagent the session's recorded context, with the real hook", async () => {
        // Arrange
        const sessionContext = require("../hooks/session-context");
        const session = `sub-${process.pid}-${Date.now()}`;
        sessionContext.saveSessionContext(session, "Khala memory — 3 observations");

        // Act
        const answer = await entry.run(["subagent-start", "--agent", "copilot", "--event", "SubagentStart"], ENV, sink(), { input: JSON.stringify({ ...subagentStart, sessionId: session }) });

        // Assert
        expect(answer).toEqual({ additionalContext: "Khala memory — 3 observations" });
    });
});

describe("copilot adapter — the person's prompt and a subagent's own events", () => {
    const subPrompt = payload("UserPromptSubmit", { session_id: SUBAGENT, agent_id: SUBAGENT, agent_type: "explore", parent_agent_id: SESSION, prompt: "Count the lines" });

    it("gives the model the per-prompt context at the top level", async () => {
        // Arrange
        const module = fakeModule({ hookSpecificOutput: { hookEventName: "UserPromptSubmit", additionalContext: "Khala context" } });

        // Act
        const answer = await entry.run(["prompt-context", "--agent", "copilot"], ENV, sink(), { input: JSON.stringify(payload("UserPromptSubmit", { prompt: "How does big.js work?" })), modules: { "prompt-context": module } });

        // Assert
        expect(module.got).toMatchObject({ hook_event_name: "UserPromptSubmit", session_id: SESSION, prompt: "How does big.js work?" });
        expect(answer).toEqual({ additionalContext: "Khala context" });
    });

    it.each(["prompt-context", "memory-answer"])("%s stays silent on a subagent's prompt, which the main agent wrote", async (hook) => {
        // Arrange
        const module = fakeModule({ hookSpecificOutput: { hookEventName: "UserPromptSubmit", additionalContext: "x" } });
        const out = sink();

        // Act
        const answer = await entry.run([hook, "--agent", "copilot"], ENV, out, { input: JSON.stringify(subPrompt), modules: { [hook]: module } });

        // Assert
        expect(answer).toBeNull();
        expect(module.got).toBeNull();
        expect(out.data).toBe("");
    });

    it.each(["capture", "usage"])("%s ignores a subagent's Stop, which points at the parent's transcript", async (hook) => {
        // Arrange
        const dispatch = jest.fn();
        const usage = jest.fn();
        const stop = { sessionId: SUBAGENT, transcriptPath: TRANSCRIPT, stopReason: "end_turn", stop_hook_active: false, timestamp: 1765213331418, agentId: SUBAGENT, agentType: "general-purpose", parentAgentId: SESSION, cwd: CWD };

        // Act
        const answer = await entry.run([hook, "--agent", "copilot", "--event", "Stop"], ENV, sink(), { input: JSON.stringify(stop), dispatch, usage });

        // Assert
        expect(answer).toBeNull();
        expect(dispatch).not.toHaveBeenCalled();
        expect(usage).not.toHaveBeenCalled();
    });

    it("still captures the main session's Stop", async () => {
        // Arrange
        const dispatch = jest.fn();

        // Act
        await entry.run(["capture", "--agent", "copilot"], ENV, sink(), { input: JSON.stringify(payload("Stop", { transcript_path: TRANSCRIPT })), dispatch });

        // Assert
        expect(dispatch).toHaveBeenCalledTimes(1);
    });
});

describe("copilot adapter — Prism and the error recall, with the real hooks", () => {
    const SUITE_FETCH = global.fetch;
    const writeBig = () => {
        const lines = Array.from({ length: 1200 }, (_, i) => `export function handler${i}(input) { return input + ${i}; }`);
        fs.writeFileSync(path.join(dir, "big.js"), `${lines.join("\n")}\n`);
    };
    const session = (name) => `${name}-${process.pid}-${Date.now()}-${Math.random()}`;
    beforeEach(() => {
        global.fetch = jest.fn(async () => ({ ok: true, status: 200, json: async () => ({ data: [] }) }));
    });
    afterEach(() => {
        global.fetch = SUITE_FETCH;
    });

    it("denies a whole `view` of a large file and hands the model its map", async () => {
        // Arrange
        writeBig();
        const input = JSON.stringify(payload("PreToolUse", { ...view({ path: path.join(dir, "big.js") }), cwd: dir, session_id: session("view") }));

        // Act
        const answer = await entry.run(["read-gate", "--agent", "copilot"], ENV, sink(), { input });

        // Assert
        expect(answer).toEqual({ permissionDecision: "deny", permissionDecisionReason: expect.stringContaining("Map of big.js") });
    });

    it("denies the whole `view` Copilot asks for with forceReadLargeFiles, after refusing a large file itself", async () => {
        // Arrange
        writeBig();
        const input = JSON.stringify(payload("PreToolUse", { ...view({ path: path.join(dir, "big.js"), forceReadLargeFiles: true }), cwd: dir, session_id: session("force") }));

        // Act
        const answer = await entry.run(["read-gate", "--agent", "copilot"], ENV, sink(), { input });

        // Assert
        expect(answer).toEqual({ permissionDecision: "deny", permissionDecisionReason: expect.stringContaining("Map of big.js") });
    });

    it("denies `cat` of a large file in Copilot's shell, relative to the project", async () => {
        // Arrange
        writeBig();
        const input = JSON.stringify(payload("PreToolUse", { ...bash("cat big.js"), cwd: dir, session_id: session("cat") }));

        // Act
        const answer = await entry.run(["read-gate", "--agent", "copilot"], ENV, sink(), { input });

        // Assert
        expect(answer.permissionDecision).toBe("deny");
        expect(answer.permissionDecisionReason).toContain("Map of big.js");
    });

    it("lets a ranged view, a slice and a directory through", async () => {
        // Arrange
        writeBig();
        const file = path.join(dir, "big.js");
        const run = (input) => entry.run(["read-gate", "--agent", "copilot"], ENV, sink(), { input: JSON.stringify(payload("PreToolUse", { ...view(input), cwd: dir, session_id: session("pass") })) });

        // Act
        const ranged = await run({ path: file, view_range: [1, 40] });
        const sliced = await run({ path: file, offset: 100, limit: 50 });
        const folder = await run({ path: dir });

        // Assert
        expect(ranged).toBeNull();
        expect(sliced).toBeNull();
        expect(folder).toBeNull();
    });

    it("recalls the fix of a shell call that failed, from PostToolUseFailure's error", async () => {
        // Arrange
        const hit = { type: "bugfix", title: "add() returned 3", text: "Return a + b", score: 0.92, filesModified: ["src/add.js"] };
        global.fetch = jest.fn(async () => ({ ok: true, status: 200, json: async () => ({ data: [hit] }) }));
        const failed = { tool_name: "bash", tool_input: { command: "npm test" }, error: "TypeError: expected 2 but got 3\n    at Object.<anonymous> (test.js:1:7)" };
        const input = JSON.stringify(payload("PostToolUseFailure", { ...failed, cwd: dir, session_id: session("failed") }));

        // Act
        const answer = await entry.run(["error-recall", "--agent", "copilot", "--event", "PostToolUseFailure"], { ...ENV, KHALA_ERROR_RECALL: "1" }, sink(), { input });

        // Assert
        expect(JSON.parse(global.fetch.mock.calls[0][1].body).query).toBe("Bash:npm: TypeError: expected 2 but got 3 at Object.<anonymous> (test.js)");
        expect(Object.keys(answer)).toEqual(["additionalContext"]);
        expect(answer.additionalContext).toContain("this error (Bash:npm) has been seen in this project before");
    });

    it("recalls the fix of a command that exited non-zero, which Copilot answers as a success", async () => {
        // Arrange
        const hit = { type: "bugfix", title: "missing-config", text: "Create the config", score: 0.92, filesModified: ["package.json"] };
        global.fetch = jest.fn(async () => ({ ok: true, status: 200, json: async () => ({ data: [hit] }) }));
        const output = shellText("> proj@1.0.0 test\n> node test.js\n\nError: Cannot find module ./missing-config", 1);
        const input = JSON.stringify(payload("PostToolUse", { ...bash("npm test"), ...result(output), cwd: dir, session_id: session("exit") }));

        // Act
        const answer = await entry.run(["error-recall", "--agent", "copilot", "--event", "PostToolUse"], { ...ENV, KHALA_ERROR_RECALL: "1" }, sink(), { input });

        // Assert
        const query = JSON.parse(global.fetch.mock.calls[0][1].body).query;
        expect(query).toMatch(/^Bash:npm: .*Error: Cannot find module \.\/missing-config$/);
        expect(query).not.toContain("shellId");
        expect(answer.additionalContext).toContain("this error (Bash:npm) has been seen in this project before");
    });

    it("recalls nothing for a command that exited zero without a pipe", async () => {
        // Arrange
        const input = JSON.stringify(payload("PostToolUse", { ...bash("npm test"), ...result(shellText("Tests: 3 passed", 0)), cwd: dir, session_id: session("green") }));

        // Act
        const answer = await entry.run(["error-recall", "--agent", "copilot", "--event", "PostToolUse"], { ...ENV, KHALA_ERROR_RECALL: "1" }, sink(), { input });

        // Assert
        expect(answer).toBeNull();
        expect(global.fetch).not.toHaveBeenCalled();
    });

    it("recalls the fix of a failure a piped test printed, from PostToolUse's tool_result", async () => {
        // Arrange
        const hit = { type: "bugfix", title: "add() returned 3", text: "Return a + b", score: 0.92 };
        global.fetch = jest.fn(async () => ({ ok: true, status: 200, json: async () => ({ data: [hit] }) }));
        const output = "> test\n> node test.js\n\nTypeError: expected 2 but got 3\n";
        const input = JSON.stringify(payload("PostToolUse", { ...bash("npm test 2>&1 | tail -20"), ...result(output), cwd: dir, session_id: session("piped") }));

        // Act
        const answer = await entry.run(["error-recall", "--agent", "copilot", "--event", "PostToolUse"], { ...ENV, KHALA_ERROR_RECALL: "1" }, sink(), { input });

        // Assert
        expect(JSON.parse(global.fetch.mock.calls[0][1].body).query).toBe("Bash:npm: TypeError: expected 2 but got 3");
        expect(answer.additionalContext).toContain("this error (Bash:npm) has been seen in this project before");
    });
});

describe("copilot adapter — silence", () => {
    it.each(["session-start", "subagent-start", "read-gate", "error-recall", "capture"])(
        "%s writes nothing and starts nothing without a credential",
        async (hook) => {
            // Arrange
            const out = sink();
            const dispatch = jest.fn();
            const input = JSON.stringify(payload("PostToolUseFailure", { ...bash("npm test"), error: "FAIL x", source: "startup", transcript_path: TRANSCRIPT, cwd: dir }));

            // Act
            const answer = await entry.run([hook, "--agent", "copilot"], { KHALA_ERROR_RECALL: "1" }, out, { input, dispatch });

            // Assert
            expect(answer).toBeNull();
            expect(out.data).toBe("");
            expect(dispatch).not.toHaveBeenCalled();
        },
    );

    it("stays silent on a payload that is not JSON or a hook that throws", async () => {
        // Act
        const notJson = await entry.run(["read-gate", "--agent", "copilot"], ENV, sink(), { input: "not json", modules: { "read-gate": fakeModule(null) } });
        const broken = await entry.run(["session-start", "--agent", "copilot"], ENV, sink(), {
            input: "{}",
            modules: { "session-start": { run: async () => { throw new Error("boom"); } } },
        });

        // Assert
        expect(notJson).toBeNull();
        expect(broken).toBeNull();
    });
});

describe("copilot adapter — capture from events.jsonl", () => {
    it("dispatches Stop with the transcript's path, and the worker sends its conversation at PreCompact", async () => {
        // Arrange
        const dispatch = jest.fn();
        const events = path.join(dir, "events.jsonl");
        fs.writeFileSync(events, `${EVENTS}\n${line("assistant.message", { messageId: "m3", content: "word ".repeat(500) }, "e7")}\n`);
        const post = jest.fn(async () => true);
        const stop = payload("Stop", { transcript_path: TRANSCRIPT, stop_reason: "end_turn", stop_hook_active: false });

        // Act
        await entry.run(["capture", "--agent", "copilot"], ENV, sink(), { input: JSON.stringify(stop), dispatch });
        const compact = agentIo.normalizeEvent(payload("PreCompact", { transcript_path: events, trigger: "auto", custom_instructions: "", session_id: `cap-${Date.now()}` }), copilot);
        const sent = await agentCapture.run(compact, copilot, ENV, { tmpDir: dir, seenOpts: { dir }, postInference: post, audit: jest.fn() });

        // Assert
        expect(dispatch.mock.calls[0]).toEqual([{ hook_event_name: "Stop", session_id: SESSION, transcript_path: TRANSCRIPT, cwd: CWD }, "copilot"]);
        expect(sent).toBe(true);
        expect(post.mock.calls[0][0].transcript).toMatch(/^user: Read big\.js please\n\nassistant: The file has 400 functions\.\n\nassistant: word/);
        expect(post.mock.calls[0][0].projectId).toBe("proj");
    });

    it("sends nothing from a transcript in another format", async () => {
        // Arrange
        const other = path.join(dir, "transcript.jsonl");
        fs.writeFileSync(other, `${JSON.stringify({ type: "user", message: { content: "word ".repeat(1000) } })}\n`);
        const post = jest.fn(async () => true);
        const event = agentIo.normalizeEvent(payload("PreCompact", { transcript_path: other, trigger: "manual", session_id: `other-${Date.now()}` }), copilot);

        // Act
        const sent = await agentCapture.run(event, copilot, ENV, { tmpDir: dir, seenOpts: { dir }, postInference: post, audit: jest.fn() });

        // Assert
        expect(sent).toBe(false);
        expect(post).not.toHaveBeenCalled();
    });
});

describe("copilot adapter — fresh MCP answers, with the real hook", () => {
    const freshness = require("../hooks/mcp-freshness");
    const CREATED = "2026-11-30T12:00:00Z";
    const fact = (id, file) => ({ id, kind: "observation", projectId: "proj", title: id, text: `fact ${id}`, filesRead: [file], createdAt: CREATED });
    const mtimes = { "/repo/proj/a.js": Date.parse("2026-11-30T10:00:00Z"), "/repo/proj/b.js": Date.parse("2026-12-01T10:00:00Z") };
    /** The real mcp-freshness over a fake disk. */
    const module = {
        run: (env, out, deps) => freshness.run(env, out, { ...deps, stat: (p) => {
            if (!(p in mtimes)) throw new Error("ENOENT");
            return { mtimeMs: mtimes[p] };
        }, findRepoRoot: () => null }),
    };
    const mcpCall = (tool, text) => payload("PostToolUse", { tool_name: tool, tool_input: { query: "capture" }, tool_result: { result_type: "success", text_result_for_llm: text }, cwd: "/repo/proj" });

    it("takes a stale fact out of search_memory's answer through modifiedResult", async () => {
        // Arrange
        const text = JSON.stringify({ data: [fact("fresh", "a.js"), fact("stale", "b.js")] });

        // Act
        const answer = await entry.run(["mcp-freshness", "--agent", "copilot", "--event", "PostToolUse"], ENV, sink(), { input: JSON.stringify(mcpCall("khala-search_memory", text)), modules: { "mcp-freshness": module } });

        // Assert
        expect(Object.keys(answer)).toEqual(["modifiedResult"]);
        expect(answer.modifiedResult.resultType).toBe("success");
        expect(JSON.parse(answer.modifiedResult.textResultForLlm).data.map((item) => item.id)).toEqual(["fresh"]);
    });

    it("leaves an answer Copilot moved to a file (over 20 KB) and another server's tool as they came", async () => {
        // Arrange
        const spilled = "Output too large to read at once (24.5 KB). Saved to: /tmp/1-copilot-tool-output-x.txt\n\nPreview (first 500 chars):\n{\"data\":[";
        const run = (input) => entry.run(["mcp-freshness", "--agent", "copilot", "--event", "PostToolUse"], ENV, sink(), { input: JSON.stringify(input), modules: { "mcp-freshness": module } });

        // Act
        const big = await run(mcpCall("khala-search_memory", spilled));
        const other = await run(mcpCall("other-search_memory", JSON.stringify({ data: [fact("stale", "b.js")] })));

        // Assert
        expect(big).toBeNull();
        expect(other).toBeNull();
    });
});

describe("copilot adapter — the transcript at SessionEnd", () => {
    it("finds the session's events.jsonl under COPILOT_HOME, or ~/.copilot", () => {
        // Arrange
        const file = path.join(dir, "session-state", SESSION, "events.jsonl");
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, EVENTS);
        const exists = jest.fn(() => true);

        // Act
        const fromHome = copilot.transcriptPath({ session_id: SESSION }, { COPILOT_HOME: dir });
        const fromDefault = copilot.transcriptPath({ sessionId: SESSION }, {}, { home: "/home/dev", exists });

        // Assert
        expect(fromHome).toBe(file);
        expect(fromDefault).toBe(path.join("/home/dev", ".copilot", "session-state", SESSION, "events.jsonl"));
    });

    it("names no file that is not there, nor one outside session-state", () => {
        // Act / Assert
        expect(copilot.transcriptPath({ session_id: SESSION }, { COPILOT_HOME: dir })).toBeUndefined();
        expect(copilot.transcriptPath({ session_id: "../../etc" }, { COPILOT_HOME: dir }, { exists: () => true })).toBeUndefined();
        expect(copilot.transcriptPath({ session_id: 7 }, { COPILOT_HOME: dir }, { exists: () => true })).toBeUndefined();
        expect(copilot.transcriptPath(null, { COPILOT_HOME: dir }, { exists: () => true })).toBeUndefined();
    });

    it("gives SessionEnd the derived transcript and keeps one the payload names", () => {
        // Arrange
        const file = path.join(dir, "session-state", SESSION, "events.jsonl");
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, EVENTS);

        // Act
        const end = agentIo.normalizeEvent(payload("SessionEnd", { reason: "complete" }), copilot, { env: { COPILOT_HOME: dir } });
        const stop = agentIo.normalizeEvent(payload("Stop", { transcript_path: TRANSCRIPT }), copilot, { env: { COPILOT_HOME: dir } });

        // Assert
        expect(end.transcript_path).toBe(file);
        expect(stop.transcript_path).toBe(TRANSCRIPT);
    });
});

describe("copilot adapter — session usage from events.jsonl", () => {
    const usageLine = (id, timestamp, usage) => JSON.stringify({ type: "session.usage_record", data: { apiCallIdFromUsageId: true, usage }, id, timestamp });
    const REQUEST = { model: "mai-code-2-flash", inputTokens: 16656, cacheReadTokens: 9728, cacheWriteTokens: 0, outputTokens: 5, reasoningTokens: 0, cost: 1 };
    const JSONL = [
        EVENTS,
        usageLine("u1", "2026-12-08T18:04:44.580Z", REQUEST),
        usageLine("u2", "2026-12-08T18:05:01.000Z", { ...REQUEST, model: "GPT-6-Luna", inputTokens: 100, cacheReadTokens: 0, cacheWriteTokens: 40, outputTokens: 9 }),
        usageLine("u3", "2026-12-08T18:05:02.000Z", null),
        usageLine("u4", "not a date", REQUEST),
        '{"type":"session.usage_record","data":',
    ].join("\n");

    it("reads each request's meters, with input counted without cache", () => {
        // Act
        const usage = copilot.transcriptUsage(JSONL);

        // Assert
        expect(usage).toEqual([
            { key: "u1", date: "2026-12-08", model: "mai-code-2-flash", meters: { inputTokens: 6928, cacheWrite5mTokens: 0, cacheWrite1hTokens: 0, cacheReadTokens: 9728, outputTokens: 5 } },
            { key: "u2", date: "2026-12-08", model: "GPT-6-Luna", meters: { inputTokens: 60, cacheWrite5mTokens: 40, cacheWrite1hTokens: 0, cacheReadTokens: 0, outputTokens: 9 } },
        ]);
        expect(copilot.transcriptUsage("")).toEqual([]);
        expect(copilot.transcriptUsage(undefined)).toEqual([]);
    });

    it("the worker keeps each request once and sends the session's totals", async () => {
        // Arrange
        const agentUsage = require("../hooks/agent-usage");
        const postUsage = jest.fn(async () => ({ outcome: "recorded", status: 200 }));
        const deps = { seenOpts: { dir }, readFile: () => JSONL, postUsage, audit: jest.fn() };
        const stop = agentIo.normalizeEvent(payload("Stop", { transcript_path: TRANSCRIPT }), copilot);

        // Act
        const first = await agentUsage.report(stop, copilot, ENV, deps);
        const second = await agentUsage.report(stop, copilot, ENV, deps);

        // Assert
        expect([first, second]).toEqual([true, true]);
        expect(postUsage.mock.calls[1][0].buckets).toEqual([
            { date: "2026-12-08", model: "gpt-6-luna", inputTokens: 60, cacheWrite5mTokens: 40, cacheWrite1hTokens: 0, cacheReadTokens: 0, outputTokens: 9, requests: 1 },
            { date: "2026-12-08", model: "mai-code-2-flash", inputTokens: 6928, cacheWrite5mTokens: 0, cacheWrite1hTokens: 0, cacheReadTokens: 9728, outputTokens: 5, requests: 1 },
        ]);
    });

    it("the hook dispatches the report from the transcript alone, at most once per interval on Stop", () => {
        // Arrange
        const agentUsage = require("../hooks/agent-usage");
        const dispatch = jest.fn(() => "event-file");
        const stop = agentIo.normalizeEvent(payload("Stop", { transcript_path: TRANSCRIPT, session_id: `usage-${Date.now()}` }), copilot);

        // Act
        const first = agentUsage.handle(stop, copilot, ENV, { seenOpts: { dir }, tmpDir: dir, dispatch });
        const second = agentUsage.handle(stop, copilot, ENV, { seenOpts: { dir }, tmpDir: dir, dispatch });

        // Assert
        expect([first, second]).toEqual([true, false]);
        expect(dispatch).toHaveBeenCalledWith(stop, "copilot", { hook: "usage", tmpDir: dir });
    });

    it("keeps nothing from a transcript it cannot read, and sends nothing without a transcript", async () => {
        // Arrange
        const agentUsage = require("../hooks/agent-usage");
        const postUsage = jest.fn();
        const dispatch = jest.fn();
        const stop = agentIo.normalizeEvent(payload("Stop", { transcript_path: TRANSCRIPT, session_id: `broken-${Date.now()}` }), copilot);
        const bare = agentIo.normalizeEvent(payload("Stop", { session_id: `bare-${Date.now()}` }), copilot);

        // Act
        const kept = agentUsage.recordTranscript(stop, copilot, { seenOpts: { dir }, readFile: () => { throw new Error("ENOENT"); } });
        const sent = await agentUsage.report(stop, copilot, ENV, { seenOpts: { dir }, readFile: () => { throw new Error("ENOENT"); }, postUsage, audit: jest.fn() });
        const started = agentUsage.handle(bare, copilot, ENV, { seenOpts: { dir }, tmpDir: dir, dispatch });

        // Assert
        expect(kept).toBe(0);
        expect(sent).toBe(false);
        expect(postUsage).not.toHaveBeenCalled();
        expect(started).toBe(false);
        expect(dispatch).not.toHaveBeenCalled();
    });
});

describe("copilot hooks template (hooks/agents/copilot.hooks.json)", () => {
    // The config-file events Copilot documents, camelCase and their PascalCase aliases.
    const COPILOT_EVENTS = [
        "sessionStart", "sessionEnd", "userPromptSubmitted", "preToolUse", "postToolUse", "postToolUseFailure", "agentStop", "subagentStart",
        "subagentStop", "preCompact", "permissionRequest", "errorOccurred", "notification",
        "SessionStart", "SessionEnd", "UserPromptSubmit", "PreToolUse", "PostToolUse", "PostToolUseFailure", "Stop", "SubagentStop", "PreCompact",
    ];
    const template = () => JSON.parse(fs.readFileSync(path.join(ROOT, "hooks/agents/copilot.hooks.json"), "utf8"));
    const handlers = () => Object.entries(template().hooks).flatMap(([event, list]) => list.map((hook) => ({ event, hook })));
    // Copilot anchors a matcher as ^(?:PATTERN)$.
    const matcherOf = (event) => new RegExp(`^(?:${handlers().find((h) => h.event === event).hook.matcher})$`);

    it("is a version 1 hooks file with only events Copilot documents", () => {
        // Act
        const file = template();

        // Assert
        expect(file.version).toBe(1);
        expect(Object.keys(file.hooks).sort()).toEqual(["PostToolUse", "PostToolUseFailure", "PreCompact", "PreToolUse", "SessionEnd", "SessionStart", "Stop", "UserPromptSubmit", "subagentStart"]);
        expect(Object.keys(file.hooks).every((event) => COPILOT_EVENTS.includes(event))).toBe(true);
    });

    it("every hook runs agent-hook.js for the copilot adapter, with a hook it knows", () => {
        // Act
        const all = handlers();

        // Assert
        expect(all.length).toBe(16);
        for (const { hook } of all) {
            const match = /^node "\$\{PLUGIN_ROOT\}\/hooks\/agent-hook\.js" ([a-z-]+) --agent copilot( --event [A-Za-z]+)?$/.exec(hook.command);
            expect(match).not.toBeNull();
            expect(entry.HOOKS).toHaveProperty(match[1]);
            expect(hook.type).toBe("command");
            expect(hook.timeoutSec).toBeLessThanOrEqual(10);
        }
    });

    it("captures and reports usage on Stop, PreCompact and SessionEnd, and gives subagentStart the event its camelCase payload lacks", () => {
        // Act
        const commandsOf = (event) => handlers().filter((h) => h.event === event).map((h) => h.hook.command.split("agent-hook.js\" ")[1]);
        const commandOf = (event) => handlers().find((h) => h.event === event).hook.command;

        // Assert
        for (const event of ["Stop", "PreCompact", "SessionEnd"]) expect(commandsOf(event)).toEqual(["capture --agent copilot", "usage --agent copilot"]);
        expect(commandsOf("UserPromptSubmit")).toEqual(["prompt-context --agent copilot", "memory-answer --agent copilot"]);
        expect(commandOf("subagentStart")).toContain("subagent-start --agent copilot --event SubagentStart");
        expect(commandsOf("PostToolUse")).toEqual(["error-recall --agent copilot --event PostToolUse", "mcp-freshness --agent copilot --event PostToolUse", "secret-alert --agent copilot --event PostToolUse"]);
    });

    it("Prism looks only at Bash and Read, the recall on success only at the shell, the freshness only at Khala's queries", () => {
        // Act
        const pre = matcherOf("PreToolUse");
        const post = matcherOf("PostToolUse");
        const fresh = new RegExp(`^(?:${handlers().filter((h) => h.event === "PostToolUse")[1].hook.matcher})$`);

        // Assert
        expect(["Bash", "Read"].every((tool) => pre.test(tool))).toBe(true);
        expect(["Readme", "view", "Write", "Edit", "Grep"].some((tool) => pre.test(tool))).toBe(false);
        expect(["Bash", "bash", "powershell"].every((tool) => post.test(tool))).toBe(true);
        expect(["view", "Read", "bash_session"].some((tool) => post.test(tool))).toBe(false);
        expect(["khala-search_memory", "khala-get_context"].every((tool) => fresh.test(tool))).toBe(true);
        expect(["khala-list_projects", "other-search_memory", "Bash"].some((tool) => fresh.test(tool))).toBe(false);
    });

    it("leaves no Copilot plugin manifest or hooks file where Copilot CLI or Devin would pick one up", () => {
        // Act / Assert
        for (const file of [".plugin", "plugin.json", "hooks.json", ".github/plugin", ".github/hooks", ".github/copilot"]) {
            expect(fs.existsSync(path.join(ROOT, file))).toBe(false);
        }
    });
});
