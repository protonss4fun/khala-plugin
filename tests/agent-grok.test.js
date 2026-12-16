"use strict";

// Tests for the Grok Build Agents Window adapter (rule 05, AAA). The payloads follow
// docs.grok.com/build/agents-window/hooks (read 2026-12-08): every event carries
// `conversation_id`, `generation_id`, `model`, `hook_event_name` (camelCase), `cursor_version`,
// `workspace_roots`, `user_email` and `transcript_path`; the session events add `session_id`
// (equal to `conversation_id`), the tool events `tool_name`, `tool_input`, `tool_use_id` and
// `cwd`; postToolUse's `tool_output` is a JSON string (a shell's: `{ exitCode, stdout }`);
// postToolUseFailure has `error_message`, `failure_type` and `is_interrupt`. The `Read` tool's
// arguments, an MCP tool's `tool_output` and the transcript's format are not documented: those
// fixtures are the adapter's guess. No real Grok Build run backs them.

const fs = require("fs");
const os = require("os");
const path = require("path");

const grok = require("../hooks/agents/grok");
const agents = require("../hooks/agents");
const entry = require("../hooks/agent-hook");
const agentIo = require("../hooks/agent-io");
const agentCapture = require("../hooks/agent-capture");

const ROOT = path.join(__dirname, "..");
const CONVERSATION = "668320d2-2fd8-4888-b33c-2a466fec86e7";
const TRANSCRIPT = "/home/dev/.cursor/projects/proj/agent-transcripts/668320d2-2fd8-4888-b33c-2a466fec86e7.jsonl";
const CWD = "/repo/proj";
// Random session ids: with the memory control group on, one in ten would get no memory (memory-arm.js).
const ENV = { KHALA_MEMORY_CONTROL: "0", KHALA_API_KEY: "p4f_live_x", KHALA_URL: "https://khala.test", KHALA_PROJECT: "proj" };

/** The fields every Agents Window event carries, plus the event's own. */
const payload = (event, extra = {}) => ({
    conversation_id: CONVERSATION,
    generation_id: "490b90b7-a2ce-4c2c-bb76-cb77b125df2f",
    model: "claude-sonnet-4-5",
    hook_event_name: event,
    cursor_version: "1.7.2",
    workspace_roots: [CWD],
    user_email: "dev@example.com",
    transcript_path: TRANSCRIPT,
    ...extra,
});
const tool = (name, input, extra = {}) => ({ tool_name: name, tool_input: input, tool_use_id: "abc123", cwd: CWD, ...extra });
const shell = (command, extra = {}) => tool("Shell", { command, working_directory: CWD }, extra);
const shellOutput = (exitCode, stdout, extra = {}) => ({ tool_output: JSON.stringify({ exitCode, stdout, ...extra }), duration: 1234 });

// A JSONL transcript in the shape the parser takes (role + content): a guess, see transcriptText.
const msg = (role, content) => JSON.stringify({ role, message: { content } });
const TRANSCRIPT_LINES = [
    msg("user", [{ type: "text", text: "Read big.js please" }]),
    msg("assistant", [{ type: "text", text: "" }, { type: "tool_use", name: "Read", input: { path: "big.js" } }]),
    JSON.stringify({ role: "tool", message: { content: "user" } }),
    msg("assistant", "  The file has 400 functions.  "),
    '{"role":"user","message":{"content":"cut',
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
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "khala-grok-"));
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

describe("grok adapter — registry and shapes", () => {
    it("is registered under the `--agent grok` name, with flat snake_case answers and no usage", () => {
        // Act / Assert
        expect(agents.grok).toBe(grok);
        expect(entry.adapterOf("grok")).toBe(grok);
        expect(grok.output).toEqual({ context: "snake", deny: "permission", mcpOutput: "snake", systemMessage: false });
        expect(grok.cwdEnv).toBe("CURSOR_PROJECT_DIR");
        expect(grok).not.toHaveProperty("tokenUsage");
    });

    it("names Shell, Read and the Khala MCP tools as the hooks know them, and keeps any other name", () => {
        // Act / Assert
        expect(grok.toolName("Shell")).toBe("Bash");
        expect(grok.toolName("Read")).toBe("Read");
        expect(grok.toolName("MCP:search_memory")).toBe("mcp__khala__search_memory");
        expect(grok.toolName("MCP:get_context")).toBe("mcp__khala__get_context");
        expect(grok.toolName("MCP:list_projects")).toBe("MCP:list_projects");
        expect(grok.toolName("Write")).toBe("Write");
        expect(grok.toolName("constructor")).toBe("constructor");
    });

    it("hands Prism a Read's file under `file_path`, and nothing when an argument is unknown", () => {
        // Act / Assert
        expect(grok.toolInput("Read", { file_path: "/a.js" })).toEqual({ file_path: "/a.js" });
        expect(grok.toolInput("Read", { path: "/a.js", offset: 10, limit: 20 })).toEqual({ file_path: "/a.js", offset: 10, limit: 20 });
        expect(grok.toolInput("Read", { target_file: "/a.js" })).toEqual({ file_path: "/a.js" });
        expect(grok.toolInput("Read", { file_path: "/a.js", path: "/b.js" })).toEqual({ file_path: "/a.js" });
        expect(grok.toolInput("Read", { path: ["/a.js"] })).toEqual({});
        expect(grok.toolInput("Read", { target_file: "/a.js", should_read_entire_file: true })).toEqual({});
        expect(grok.toolInput("Bash", { command: "ls", working_directory: CWD })).toEqual({ command: "ls", working_directory: CWD });
    });

    it("turns a shell's JSON tool_output into Claude Code's Bash shape", () => {
        // Act / Assert
        expect(grok.toolResponse("Bash", '{"exitCode":0,"stdout":"ok\\n"}')).toEqual({ stdout: "ok\n", stderr: "" });
        expect(grok.toolResponse("Bash", { exitCode: 1, stdout: "x", stderr: "boom" })).toEqual({ stdout: "x", stderr: "boom" });
        expect(grok.toolResponse("Bash", '{"exitCode":0}')).toEqual({ stdout: "", stderr: "" });
        expect(grok.toolResponse("Bash", "plain text")).toBe("plain text");
        expect(grok.toolResponse("Read", '{"content":"x"}')).toBe('{"content":"x"}');
    });

    it("hands an MCP answer as content blocks, whatever shape the tool_output has", () => {
        // Arrange
        const blocks = [{ type: "text", text: '{"data":[]}' }];

        // Act / Assert
        expect(grok.toolResponse("mcp__khala__search_memory", JSON.stringify({ content: blocks, isError: false }))).toEqual({ content: blocks, isError: false });
        expect(grok.toolResponse("mcp__khala__search_memory", JSON.stringify(blocks))).toEqual({ content: blocks });
        expect(grok.toolResponse("mcp__khala__search_memory", '{"data":[]}')).toEqual({ content: [{ type: "text", text: '{"data":[]}' }] });
        expect(grok.toolResponse("mcp__khala__get_context", { redacted: true })).toEqual({ content: [{ type: "text", text: '{"redacted":true}' }] });
    });

    it("reads a shell's non-zero exit as its error, and nothing else as one", () => {
        // Act / Assert
        expect(grok.toolError('{"exitCode":1,"stdout":"FAIL x","stderr":"TypeError: y"}')).toBe("TypeError: y");
        expect(grok.toolError('{"exitCode":2,"stdout":"FAIL x","stderr":"  "}')).toBe("FAIL x");
        expect(grok.toolError('{"exitCode":127}')).toBe("exit code 127");
        expect(grok.toolError('{"exitCode":0,"stdout":"FAIL x"}')).toBeUndefined();
        expect(grok.toolError('{"content":[]}')).toBeUndefined();
        expect(grok.toolError("not json")).toBeUndefined();
        expect(grok.toolError('"a string"')).toBeUndefined();
        expect(grok.toolError(undefined)).toBeUndefined();
    });
});

describe("grok adapter — transcriptText (not documented: a guess)", () => {
    it("keeps only the text the person typed and the agent answered", () => {
        // Act
        const text = grok.transcriptText(TRANSCRIPT_LINES);

        // Assert
        expect(text).toBe("user: Read big.js please\n\nassistant: The file has 400 functions.");
    });

    it("reads Claude Code's line shape too, and nothing out of a foreign or empty input", () => {
        // Act / Assert
        expect(grok.transcriptText(JSON.stringify({ type: "user", message: { role: "user", content: "hi" } }))).toBe("user: hi");
        expect(grok.transcriptText("")).toBe("");
        expect(grok.transcriptText(undefined)).toBe("");
        expect(grok.transcriptText("user:\nplain text transcript\n\nassistant:\nanswer")).toBe("");
        expect(grok.transcriptText(msg("user", 7))).toBe("");
        expect(grok.transcriptText('"user"')).toBe("");
        expect(grok.transcriptText(JSON.stringify({ type: "event", data: { content: "assistant" } }))).toBe("");
    });
});

describe("grok adapter — normalizeEvent", () => {
    it("hands the hooks preToolUse as Claude Code's event, with the conversation as the session", () => {
        // Act
        const event = agentIo.normalizeEvent(payload("preToolUse", shell("cat big.js")), grok);

        // Assert
        expect(event).toEqual({
            hook_event_name: "PreToolUse",
            session_id: CONVERSATION,
            transcript_path: TRANSCRIPT,
            cwd: CWD,
            model: "claude-sonnet-4-5",
            tool_name: "Bash",
            tool_input: { command: "cat big.js", working_directory: CWD },
        });
    });

    it("takes sessionStart's session_id and the project from workspace_roots, else CURSOR_PROJECT_DIR", () => {
        // Act
        const start = agentIo.normalizeEvent(payload("sessionStart", { session_id: CONVERSATION, is_background_agent: false, composer_mode: "agent" }), grok);
        const noRoots = agentIo.normalizeEvent({ hook_event_name: "sessionEnd", session_id: "s1", workspace_roots: [] }, grok, { env: { CURSOR_PROJECT_DIR: "/env/proj" } });

        // Assert
        expect(start).toMatchObject({ hook_event_name: "SessionStart", session_id: CONVERSATION, cwd: CWD });
        expect(noRoots).toMatchObject({ hook_event_name: "SessionEnd", session_id: "s1", cwd: "/env/proj" });
    });

    it("hands a shell's exit 0 as Bash stdout, and a non-zero exit as Claude Code's PostToolUseFailure", () => {
        // Act
        const ok = agentIo.normalizeEvent(payload("postToolUse", { ...shell("npm test | tail"), ...shellOutput(0, "FAIL x") }), grok);
        const failed = agentIo.normalizeEvent(payload("postToolUse", { ...shell("npm test"), ...shellOutput(1, "FAIL x") }), grok);

        // Assert
        expect(ok).toMatchObject({ hook_event_name: "PostToolUse", tool_name: "Bash", tool_response: { stdout: "FAIL x", stderr: "" } });
        expect(ok).not.toHaveProperty("error");
        expect(failed).toMatchObject({ hook_event_name: "PostToolUseFailure", tool_name: "Bash", error: "FAIL x" });
    });

    it("reads postToolUseFailure's error_message, and drops it for a denied call", () => {
        // Arrange
        const failure = (failureType) => payload("postToolUseFailure", { ...shell("npm test"), error_message: "Command timed out after 30s", failure_type: failureType, duration: 5000, is_interrupt: false });

        // Act
        const timeout = agentIo.normalizeEvent(failure("timeout"), grok);
        const denied = agentIo.normalizeEvent(failure("permission_denied"), grok);

        // Assert
        expect(timeout).toMatchObject({ hook_event_name: "PostToolUseFailure", error: "Command timed out after 30s", is_interrupt: false });
        expect(denied.hook_event_name).toBe("PostToolUseFailure");
        expect(denied).not.toHaveProperty("error");
    });
});

describe("grok adapter — formatOutput", () => {
    it("says context as additional_context and a denial as permission with a message for the model", () => {
        // Act
        const start = agentIo.formatOutput({ systemMessage: "Khala 3 observations", hookSpecificOutput: { hookEventName: "SessionStart", additionalContext: "memory" } }, grok);
        const deny = agentIo.formatOutput({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: "Map of big.js" } }, grok);

        // Assert
        expect(start).toEqual({ additional_context: "memory" });
        expect(deny).toEqual({ permission: "deny", agent_message: "Map of big.js", user_message: agentIo.DENY_USER_MESSAGE });
    });
});

describe("grok adapter — the hooks through agent-hook", () => {
    const SUITE_FETCH = global.fetch;
    const session = (name) => `${name}-${process.pid}-${Date.now()}-${Math.random()}`;
    const writeBig = () => {
        const lines = Array.from({ length: 1200 }, (_, i) => `export function handler${i}(input) { return input + ${i}; }`);
        fs.writeFileSync(path.join(dir, "big.js"), `${lines.join("\n")}\n`);
    };
    beforeEach(() => {
        global.fetch = jest.fn(async () => ({ ok: true, status: 200, json: async () => ({ data: [] }) }));
    });
    afterEach(() => {
        global.fetch = SUITE_FETCH;
    });

    it("gives the model the session-start context as additional_context", async () => {
        // Arrange
        const module = fakeModule({ systemMessage: "Khala 3 observations", hookSpecificOutput: { hookEventName: "SessionStart", additionalContext: "Khala memory" } });
        const out = sink();
        const input = JSON.stringify(payload("sessionStart", { session_id: CONVERSATION, is_background_agent: false, composer_mode: "agent" }));

        // Act
        const answer = await entry.run(["session-start", "--agent", "grok"], ENV, out, { input, modules: { "session-start": module } });

        // Assert
        expect(module.got).toEqual({ hook_event_name: "SessionStart", session_id: CONVERSATION, transcript_path: TRANSCRIPT, cwd: CWD, model: "claude-sonnet-4-5" });
        expect(answer).toEqual({ additional_context: "Khala memory" });
        expect(JSON.parse(out.data)).toEqual(answer);
    });

    it("denies a whole Read of a large file and hands the model its map", async () => {
        // Arrange
        writeBig();
        const input = JSON.stringify(payload("preToolUse", { ...tool("Read", { file_path: path.join(dir, "big.js") }), cwd: dir, conversation_id: session("read") }));

        // Act
        const answer = await entry.run(["read-gate", "--agent", "grok"], ENV, sink(), { input });

        // Assert
        expect(answer).toEqual({ permission: "deny", agent_message: expect.stringContaining("Map of big.js"), user_message: agentIo.DENY_USER_MESSAGE });
    });

    it("denies `cat` of a large file in the Shell, relative to the project", async () => {
        // Arrange
        writeBig();
        const input = JSON.stringify(payload("preToolUse", { ...shell("cat big.js"), cwd: dir, conversation_id: session("cat") }));

        // Act
        const answer = await entry.run(["read-gate", "--agent", "grok"], ENV, sink(), { input });

        // Assert
        expect(answer.permission).toBe("deny");
        expect(answer.agent_message).toContain("Map of big.js");
    });

    it("lets a ranged Read, an unknown argument and a directory through", async () => {
        // Arrange
        writeBig();
        const file = path.join(dir, "big.js");
        const run = (input) => entry.run(["read-gate", "--agent", "grok"], ENV, sink(), { input: JSON.stringify(payload("preToolUse", { ...tool("Read", input), cwd: dir, conversation_id: session("pass") })) });

        // Act
        const sliced = await run({ file_path: file, offset: 100, limit: 50 });
        const unknown = await run({ target_file: file, start_line_one_indexed: 1 });
        const folder = await run({ file_path: dir });

        // Assert
        expect(sliced).toBeNull();
        expect(unknown).toBeNull();
        expect(folder).toBeNull();
    });

    it("recalls the fix of a call that failed, from postToolUseFailure's error_message", async () => {
        // Arrange
        const hit = { type: "bugfix", title: "add() returned 3", text: "Return a + b", score: 0.92, filesModified: ["src/add.js"] };
        global.fetch = jest.fn(async () => ({ ok: true, status: 200, json: async () => ({ data: [hit] }) }));
        const failed = { ...shell("npm test"), cwd: dir, error_message: "TypeError: expected 2 but got 3\n    at Object.<anonymous> (test.js:1:7)", failure_type: "error", is_interrupt: false };
        const input = JSON.stringify(payload("postToolUseFailure", { ...failed, conversation_id: session("failed") }));

        // Act
        const answer = await entry.run(["error-recall", "--agent", "grok"], { ...ENV, KHALA_ERROR_RECALL: "1" }, sink(), { input });

        // Assert
        expect(JSON.parse(global.fetch.mock.calls[0][1].body).query).toBe("Bash:npm: TypeError: expected 2 but got 3 at Object.<anonymous> (test.js)");
        expect(Object.keys(answer)).toEqual(["additional_context"]);
        expect(answer.additional_context).toContain("this error (Bash:npm) has been seen in this project before");
    });

    it("recalls the fix of a shell that exited non-zero, from postToolUse's tool_output", async () => {
        // Arrange
        const hit = { type: "bugfix", title: "add() returned 3", text: "Return a + b", score: 0.92 };
        global.fetch = jest.fn(async () => ({ ok: true, status: 200, json: async () => ({ data: [hit] }) }));
        const input = JSON.stringify(payload("postToolUse", { ...shell("npm test"), ...shellOutput(1, "TypeError: expected 2 but got 3\n"), cwd: dir, conversation_id: session("exit") }));

        // Act
        const answer = await entry.run(["error-recall", "--agent", "grok"], { ...ENV, KHALA_ERROR_RECALL: "1" }, sink(), { input });

        // Assert
        expect(JSON.parse(global.fetch.mock.calls[0][1].body).query).toBe("Bash:npm: TypeError: expected 2 but got 3");
        expect(answer.additional_context).toContain("this error (Bash:npm) has been seen in this project before");
    });

    it("recalls the fix of a failure a piped test printed, from an exit-0 tool_output", async () => {
        // Arrange
        const hit = { type: "bugfix", title: "add() returned 3", text: "Return a + b", score: 0.92 };
        global.fetch = jest.fn(async () => ({ ok: true, status: 200, json: async () => ({ data: [hit] }) }));
        const output = "> test\n> node test.js\n\nTypeError: expected 2 but got 3\n";
        const input = JSON.stringify(payload("postToolUse", { ...shell("npm test 2>&1 | tail -20"), ...shellOutput(0, output), cwd: dir, conversation_id: session("piped") }));

        // Act
        const answer = await entry.run(["error-recall", "--agent", "grok"], { ...ENV, KHALA_ERROR_RECALL: "1" }, sink(), { input });

        // Assert
        expect(JSON.parse(global.fetch.mock.calls[0][1].body).query).toBe("Bash:npm: TypeError: expected 2 but got 3");
        expect(answer.additional_context).toContain("this error (Bash:npm) has been seen in this project before");
    });

    it("does not look up Prism's own denial, which comes back as a permission_denied failure", async () => {
        // Arrange
        const denied = { ...tool("Read", { file_path: path.join(dir, "big.js") }), cwd: dir, error_message: "Denied by hook", failure_type: "permission_denied", is_interrupt: false };
        const input = JSON.stringify(payload("postToolUseFailure", { ...denied, conversation_id: session("denied") }));

        // Act
        const answer = await entry.run(["error-recall", "--agent", "grok"], { ...ENV, KHALA_ERROR_RECALL: "1" }, sink(), { input });

        // Assert
        expect(answer).toBeNull();
        expect(global.fetch).not.toHaveBeenCalled();
    });
});

describe("grok adapter — fresh MCP answers, end to end", () => {
    const CREATED = "2026-11-30T12:00:00Z";
    const fact = (id, file) => ({ id, kind: "observation", projectId: "proj", title: id, text: `fact ${id}`, filesRead: [file], createdAt: CREATED });
    const touch = (file, iso) => {
        fs.writeFileSync(path.join(dir, file), "x\n");
        const when = new Date(iso);
        fs.utimesSync(path.join(dir, file), when, when);
    };
    const mcpEvent = (name, result) =>
        JSON.stringify(payload("postToolUse", { ...tool(name, { query: "auth" }), cwd: dir, tool_output: JSON.stringify({ content: [{ type: "text", text: JSON.stringify(result) }] }), duration: 120 }));

    it("takes the stale fact out of search_memory and hands the rest back as updated_mcp_tool_output", async () => {
        // Arrange
        touch("a.js", "2026-11-30T10:00:00Z");
        touch("b.js", "2026-12-01T10:00:00Z");
        const result = { data: [fact("fresh", "a.js"), fact("stale", "b.js")], pagination: { count: 2 } };

        // Act
        const answer = await entry.run(["mcp-freshness", "--agent", "grok"], ENV, sink(), { input: mcpEvent("MCP:search_memory", result) });

        // Assert
        expect(Object.keys(answer)).toEqual(["updated_mcp_tool_output"]);
        expect(answer.updated_mcp_tool_output.content).toHaveLength(1);
        const seen = JSON.parse(answer.updated_mcp_tool_output.content[0].text);
        expect(seen.data.map((item) => item.id)).toEqual(["fresh"]);
        expect(seen.staleOmitted).toBe(1);
    });

    it("rewrites an answer that came as the tool's bare text, into an object", async () => {
        // Arrange
        touch("b.js", "2026-12-01T10:00:00Z");
        const result = { context: "fact stale", sources: [fact("stale", "b.js")], count: 1 };
        const input = JSON.stringify(payload("postToolUse", { ...tool("MCP:get_context", { query: "auth" }), cwd: dir, tool_output: JSON.stringify(result) }));

        // Act
        const answer = await entry.run(["mcp-freshness", "--agent", "grok"], ENV, sink(), { input });

        // Assert
        const seen = JSON.parse(answer.updated_mcp_tool_output.content[0].text);
        expect(seen).toMatchObject({ context: "", sources: [], count: 0, staleOmitted: 1 });
    });

    it("leaves a fresh answer, another server's tool and a cloud-redacted output as they came", async () => {
        // Arrange
        touch("a.js", "2026-11-30T10:00:00Z");
        const fresh = { data: [fact("fresh", "a.js")] };
        const redacted = JSON.stringify(payload("postToolUse", { ...tool("MCP:search_memory", {}), cwd: dir, tool_output: '{"redacted":true}' }));

        // Act
        const kept = await entry.run(["mcp-freshness", "--agent", "grok"], ENV, sink(), { input: mcpEvent("MCP:search_memory", fresh) });
        const other = await entry.run(["mcp-freshness", "--agent", "grok"], ENV, sink(), { input: mcpEvent("MCP:query_docs", { data: [fact("stale", "b.js")] }) });
        const cloud = await entry.run(["mcp-freshness", "--agent", "grok"], ENV, sink(), { input: redacted });

        // Assert
        expect(kept).toBeNull();
        expect(other).toBeNull();
        expect(cloud).toBeNull();
    });
});

describe("grok adapter — silence", () => {
    it.each(["session-start", "read-gate", "error-recall", "capture"])("%s writes nothing and starts nothing without a credential", async (hook) => {
        // Arrange
        const out = sink();
        const dispatch = jest.fn();
        const input = JSON.stringify(payload("postToolUseFailure", { ...shell("npm test"), cwd: dir, session_id: CONVERSATION, error_message: "FAIL x", failure_type: "error" }));

        // Act
        const answer = await entry.run([hook, "--agent", "grok"], { KHALA_ERROR_RECALL: "1" }, out, { input, dispatch });

        // Assert
        expect(answer).toBeNull();
        expect(out.data).toBe("");
        expect(dispatch).not.toHaveBeenCalled();
    });

    it("stays silent on a payload that is not JSON or a hook that throws", async () => {
        // Act
        const notJson = await entry.run(["read-gate", "--agent", "grok"], ENV, sink(), { input: "not json", modules: { "read-gate": fakeModule(null) } });
        const broken = await entry.run(["session-start", "--agent", "grok"], ENV, sink(), {
            input: "{}",
            modules: { "session-start": { run: async () => { throw new Error("boom"); } } },
        });

        // Assert
        expect(notJson).toBeNull();
        expect(broken).toBeNull();
    });
});

describe("grok adapter — capture", () => {
    it("dispatches stop with the transcript's path, and the worker sends its conversation at sessionEnd", async () => {
        // Arrange
        const dispatch = jest.fn();
        const file = path.join(dir, "transcript.jsonl");
        fs.writeFileSync(file, `${TRANSCRIPT_LINES}\n${msg("assistant", [{ type: "text", text: "word ".repeat(500) }])}\n`);
        const post = jest.fn(async () => true);
        const stop = payload("stop", { status: "completed", loop_count: 0 });

        // Act
        await entry.run(["capture", "--agent", "grok"], ENV, sink(), { input: JSON.stringify(stop), dispatch });
        const end = agentIo.normalizeEvent(
            payload("sessionEnd", { session_id: `cap-${Date.now()}`, transcript_path: file, reason: "user_close", duration_ms: 45000, is_background_agent: false, final_status: "completed" }),
            grok,
        );
        const sent = await agentCapture.run(end, grok, ENV, { tmpDir: dir, seenOpts: { dir }, postInference: post, audit: jest.fn() });

        // Assert
        expect(dispatch.mock.calls[0]).toEqual([{ hook_event_name: "Stop", session_id: CONVERSATION, transcript_path: TRANSCRIPT, cwd: CWD, model: "claude-sonnet-4-5" }, "grok"]);
        expect(end.hook_event_name).toBe("SessionEnd");
        expect(sent).toBe(true);
        expect(post.mock.calls[0][0].transcript).toMatch(/^user: Read big\.js please\n\nassistant: The file has 400 functions\.\n\nassistant: word/);
        expect(post.mock.calls[0][0].projectId).toBe("proj");
    });

    it("sends nothing from a transcript in another format", async () => {
        // Arrange
        const other = path.join(dir, "transcript.txt");
        fs.writeFileSync(other, `user:\n${"word ".repeat(1000)}\n\nassistant:\nok\n`);
        const post = jest.fn(async () => true);
        const event = agentIo.normalizeEvent(payload("preCompact", { transcript_path: other, trigger: "auto", conversation_id: `other-${Date.now()}` }), grok);

        // Act
        const sent = await agentCapture.run(event, grok, ENV, { tmpDir: dir, seenOpts: { dir }, postInference: post, audit: jest.fn() });

        // Assert
        expect(event.hook_event_name).toBe("PreCompact");
        expect(sent).toBe(false);
        expect(post).not.toHaveBeenCalled();
    });
});

describe("grok Agents Window plugin (.cursor-plugin/)", () => {
    // The events the Agents Window documents.
    const GROK_EVENTS = [
        "sessionStart", "sessionEnd", "preToolUse", "postToolUse", "postToolUseFailure", "subagentStart", "subagentStop", "beforeShellExecution",
        "afterShellExecution", "beforeMCPExecution", "afterMCPExecution", "beforeReadFile", "afterFileEdit", "beforeSubmitPrompt", "preCompact", "stop",
        "afterAgentResponse", "afterAgentThought", "beforeTabFileRead", "afterTabFileEdit", "workspaceOpen",
    ];
    const read = (file) => JSON.parse(fs.readFileSync(path.join(ROOT, file), "utf8"));
    const handlers = () => Object.entries(read(".cursor-plugin/hooks.json").hooks).flatMap(([event, list]) => list.map((hook) => ({ event, hook })));
    const matcherOf = (event, hook) => new RegExp(handlers().find((h) => h.event === event && h.hook.command.includes(` ${hook} `)).hook.matcher);

    it("has a manifest that points the hooks away from Claude Code's hooks/hooks.json", () => {
        // Act
        const manifest = read(".cursor-plugin/plugin.json");

        // Assert
        expect(manifest.name).toBe("khala");
        expect(manifest.name).toMatch(/^[a-z0-9]([a-z0-9.-]*[a-z0-9])?$/);
        expect(manifest.hooks).toBe("./.cursor-plugin/hooks.json");
        expect(manifest).not.toHaveProperty("mcpServers");
        expect(JSON.stringify(manifest)).not.toMatch(/p4f_live_|Bearer/);
    });

    it("is a version 1 hooks file with only events the Agents Window documents", () => {
        // Act
        const file = read(".cursor-plugin/hooks.json");

        // Assert
        expect(file.version).toBe(1);
        expect(Object.keys(file.hooks).sort()).toEqual(["postToolUse", "postToolUseFailure", "preCompact", "preToolUse", "sessionEnd", "sessionStart", "stop"]);
        expect(Object.keys(file.hooks).every((event) => GROK_EVENTS.includes(event))).toBe(true);
        expect(Object.keys(file.hooks).every((event) => grok.events[event])).toBe(true);
    });

    it("every hook runs agent-hook.js for the grok adapter from the plugin root, with a hook it knows", () => {
        // Act
        const all = handlers();

        // Assert
        expect(all.length).toBe(10);
        for (const { hook } of all) {
            const match = /^node "\$\{CURSOR_PLUGIN_ROOT\}\/hooks\/agent-hook\.js" ([a-z-]+) --agent grok$/.exec(hook.command);
            expect(match).not.toBeNull();
            expect(entry.HOOKS).toHaveProperty(match[1]);
            expect(hook.timeout).toBeLessThanOrEqual(10);
        }
        expect(all.map((h) => h.hook.command).join("\n")).not.toMatch(/prompt-context|memory-answer|subagent-start|usage/);
        expect(all.filter((h) => h.hook.command.includes(" capture ")).map((h) => h.event).sort()).toEqual(["preCompact", "sessionEnd", "stop"]);
    });

    it("Prism looks only at Shell and Read, the recall on success at Shell, freshness at the Khala MCP tools", () => {
        // Act
        const pre = matcherOf("preToolUse", "read-gate");
        const recall = matcherOf("postToolUse", "error-recall");
        const fresh = matcherOf("postToolUse", "mcp-freshness");

        // Assert
        expect(["Shell", "Read"].every((name) => pre.test(name))).toBe(true);
        expect(["Write", "Grep", "Readme", "MCP:Read"].some((name) => pre.test(name))).toBe(false);
        expect(recall.test("Shell")).toBe(true);
        expect(["Read", "MCP:search_memory"].some((name) => recall.test(name))).toBe(false);
        expect(["MCP:search_memory", "MCP:get_context"].every((name) => fresh.test(name))).toBe(true);
        expect(["MCP:list_projects", "Shell", "MCP:search_memory_x"].some((name) => fresh.test(name))).toBe(false);
    });

    it("leaves no root plugin.json, hooks.json or mcp.json that Devin, Copilot or the Agents Window would pick up", () => {
        // Act / Assert
        for (const file of ["plugin.json", "hooks.json", "mcp.json", ".cursor"]) {
            expect(fs.existsSync(path.join(ROOT, file))).toBe(false);
        }
    });
});
