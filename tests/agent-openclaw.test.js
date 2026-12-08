"use strict";

// Tests for the OpenClaw adapter and its native plugin (rule 05, AAA). The shapes are the ones a
// real OpenClaw 2026.12.5 gave on 2026-12-08 (runtime `claude-cli`, `agent exec` and the Gateway):
// `read` with `{ path }`, `exec` with `{ command }`, a tool result `{ content, details }` with
// `details.exitCode`, `llm_output.usage` `{ input, output, cacheRead, cacheWrite, cacheWrite1h }`,
// and the hooks' `ctx` with `sessionId`, `sessionKey` and `workspaceDir`.

const fs = require("fs");
const os = require("os");
const path = require("path");

const openclaw = require("../hooks/agents/openclaw");
const plugin = require("../hooks/agents/openclaw-plugin");
const agents = require("../hooks/agents");
const entry = require("../hooks/agent-hook");
const agentIo = require("../hooks/agent-io");

const ROOT = path.join(__dirname, "..");
const WORKSPACE = "/repo/proj";
const CTX = { sessionId: "s-1", sessionKey: "agent:main:main", workspaceDir: WORKSPACE };

describe("openclaw adapter — registry and shapes", () => {
    it("is registered under the `--agent openclaw` name", () => {
        // Act / Assert
        expect(agents.openclaw).toBe(openclaw);
        expect(entry.adapterOf("openclaw")).toBe(openclaw);
        expect(openclaw.output).toEqual({ context: "nested", deny: "nested", mcpOutput: null, systemMessage: false });
    });

    it("names read and exec as Read and Bash, and the Khala MCP tools as Claude Code's", () => {
        // Act / Assert
        expect(openclaw.toolName("read")).toBe("Read");
        expect(openclaw.toolName("exec")).toBe("Bash");
        expect(openclaw.toolName("khala__get_context")).toBe("mcp__khala__get_context");
        expect(openclaw.toolName("github__get_context")).toBe("github__get_context");
        expect(openclaw.toolName("write")).toBe("write");
    });

    it("reads `read`'s path as file_path and leaves the other tools' input alone", () => {
        // Act / Assert
        expect(openclaw.toolInput("Read", { path: "/repo/proj/a.js", offset: 10, limit: 5 })).toEqual({ file_path: "/repo/proj/a.js", offset: 10, limit: 5 });
        expect(openclaw.toolInput("Bash", { command: "ls" })).toEqual({ command: "ls" });
    });

    it("reads exec's text result as stdout and a non-zero exit code as the failure", () => {
        // Arrange
        const failed = { content: [{ type: "text", text: "Error: Cannot find module './missing'" }], details: { exitCode: 1 } };
        const ok = { content: [{ type: "text", text: "a.js" }], details: { exitCode: 0 } };

        // Act / Assert
        expect(openclaw.toolResponse("Bash", failed)).toEqual({ stdout: "Error: Cannot find module './missing'", stderr: "" });
        expect(openclaw.toolError(failed)).toBe("Error: Cannot find module './missing'");
        expect(openclaw.toolError({ content: [], details: { exitCode: 2 } })).toBe("exit code 2");
        expect(openclaw.toolError(ok)).toBeUndefined();
        expect(openclaw.toolError(null)).toBeUndefined();
    });

    it("turns llm_output's usage into the report's meters, the 1-hour writes apart", () => {
        // Act / Assert
        expect(openclaw.tokenUsage({ input: 3, output: 400, cacheRead: 20000, cacheWrite: 1500, cacheWrite1h: 1000 })).toEqual({
            inputTokens: 3,
            cacheWrite5mTokens: 500,
            cacheWrite1hTokens: 1000,
            cacheReadTokens: 20000,
            outputTokens: 400,
        });
        expect(openclaw.tokenUsage(null)).toBeNull();
    });

    it("reads the plugin's transcript as `role: text` blocks", () => {
        // Arrange
        const jsonl = [
            JSON.stringify({ role: "user", content: "why?" }),
            JSON.stringify({ role: "assistant", content: [{ type: "text", text: "because" }, { type: "tool_use" }] }),
            JSON.stringify({ role: "tool", content: "x" }),
            "not json",
        ].join("\n");

        // Act / Assert
        expect(openclaw.transcriptText(jsonl)).toBe("user: why?\n\nassistant: because");
    });

    it("turns a failed exec through agent-io into PostToolUseFailure", () => {
        // Act
        const event = agentIo.normalizeEvent(
            { hook_event_name: "PostToolUse", session_id: "s", tool_name: "exec", tool_input: { command: "node x" }, tool_response: { content: [{ type: "text", text: "boom" }], details: { exitCode: 1 } } },
            openclaw
        );

        // Assert
        expect(event).toMatchObject({ hook_event_name: "PostToolUseFailure", tool_name: "Bash", error: "boom" });
    });
});

/** A plugin with its hooks run by a fake: what each Khala hook answers, and what it got. */
function setup(answers = {}) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "khala-openclaw-"));
    const calls = [];
    const runHook = jest.fn(async (hook, payload) => {
        calls.push({ hook, payload });
        const answer = answers[hook];
        return typeof answer === "function" ? answer(payload) : answer || null;
    });
    const handlers = {};
    const options = {};
    const created = plugin.createPlugin({ runHook, transcriptDir: () => dir });
    created.register({
        on(name, handler, opts) {
            handlers[name] = handler;
            options[name] = opts;
        },
    });
    return { dir, calls, handlers, options, created };
}
const context = (text) => ({ hookSpecificOutput: { hookEventName: "X", additionalContext: text } });

describe("openclaw plugin — registration", () => {
    it("exports OpenClaw's plugin shape and registers the hooks it uses", () => {
        // Act
        const { handlers, options, created, dir } = setup();

        // Assert
        expect(plugin.id).toBe("khala");
        expect(typeof plugin.register).toBe("function");
        expect(created.id).toBe("khala");
        expect(Object.keys(handlers).sort()).toEqual([
            "after_tool_call",
            "agent_end",
            "before_compaction",
            "before_message_write",
            "before_prompt_build",
            "before_tool_call",
            "llm_output",
            "session_end",
            "session_start",
            "subagent_spawned",
        ]);
        expect(options.before_tool_call.matcher).toEqual(["read", "exec"]);
        fs.rmSync(dir, { recursive: true, force: true });
    });

    it("is what openclaw.plugin.json and package.json point OpenClaw at", () => {
        // Arrange
        const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, "openclaw.plugin.json"), "utf8"));
        const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8"));

        // Act / Assert
        expect(manifest.id).toBe(plugin.id);
        expect(manifest.contracts).toEqual({ conversationAccess: ["read"] });
        expect(pkg.openclaw.extensions).toEqual(["./hooks/agents/openclaw-plugin.js"]);
        expect(require(path.join(ROOT, pkg.openclaw.extensions[0]))).toBe(plugin);
    });
});

describe("openclaw plugin — context", () => {
    it("gives the first turn the session start, the prompt's context and the answer from memory", async () => {
        // Arrange
        const { handlers, calls, dir } = setup({ "session-start": context("Khala memory"), "prompt-context": context("snippets"), "memory-answer": null });

        // Act
        const result = await handlers.before_prompt_build({ prompt: "[Tue 2026-12-08 16:42 GMT-3] why does it fail?" }, CTX);

        // Assert
        expect(result).toEqual({ prependContext: "Khala memory\n\nsnippets" });
        expect(calls.map((c) => c.hook)).toEqual(["session-start", "prompt-context", "memory-answer"]);
        expect(calls[0].payload).toEqual({ session_id: "s-1", cwd: WORKSPACE, hook_event_name: "SessionStart", source: "startup" });
        expect(calls[1].payload.prompt).toBe("why does it fail?");
        fs.rmSync(dir, { recursive: true, force: true });
    });

    it("starts a session once, and stays silent when nothing answers", async () => {
        // Arrange
        const { handlers, calls, dir } = setup();

        // Act
        await handlers.before_prompt_build({ prompt: "one" }, CTX);
        const second = await handlers.before_prompt_build({ currentUserMessage: "two" }, CTX);

        // Assert
        expect(second).toBeUndefined();
        expect(calls.filter((c) => c.hook === "session-start")).toHaveLength(1);
        expect(calls[calls.length - 1].payload.prompt).toBe("two");
        fs.rmSync(dir, { recursive: true, force: true });
    });

    const CHILD = { ...CTX, sessionId: "s-child", sessionKey: "agent:main:subagent:1" };
    const spawn = (handlers) => handlers.subagent_spawned({ childSessionKey: CHILD.sessionKey }, { requesterSessionKey: CTX.sessionKey });

    it("gives a spawned subagent the subagent start, under its requester's session, and no prompt hooks", async () => {
        // Arrange
        const { handlers, calls, dir } = setup({ "subagent-start": context("subagent memory") });
        handlers.session_start({ sessionId: CTX.sessionId, sessionKey: CTX.sessionKey }, {});
        spawn(handlers);

        // Act
        const result = await handlers.before_prompt_build({ prompt: "task" }, CHILD);

        // Assert
        expect(result).toEqual({ prependContext: "subagent memory" });
        expect(calls.map((c) => c.hook)).toEqual(["subagent-start"]);
        expect(calls[0].payload).toEqual({ session_id: "s-1", cwd: WORKSPACE, hook_event_name: "SubagentStart", agent_id: CHILD.sessionKey });
        fs.rmSync(dir, { recursive: true, force: true });
    });

    it("hands a subagent, with the real subagent-start, the context its requester's session got", async () => {
        // Arrange: what session start recorded for the requester's session
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), "khala-openclaw-ctx-"));
        const sessionContext = require("../hooks/session-context");
        const subagentStart = require("../hooks/subagent-start");
        sessionContext.saveSessionContext("s-1", "Khala memory of the requester", { dir });
        const contextStore = { loadSessionContext: (id) => sessionContext.loadSessionContext(id, { dir }) };
        const runHook = async (hook, payload) => {
            const sink = { data: "", write(text) { this.data += text; } };
            await entry.run([hook, "--agent", "openclaw"], { KHALA_API_KEY: "p4f_live_x", KHALA_URL: "https://khala.test" }, sink, {
                input: JSON.stringify(payload),
                modules: { "subagent-start": { run: (env, out, deps) => subagentStart.run(env, out, { ...deps, contextStore }) } },
            });
            return entry.lastJson(sink.data);
        };
        const handlers = {};
        plugin.createPlugin({ runHook, transcriptDir: () => dir }).register({ on: (name, handler) => (handlers[name] = handler) });
        handlers.session_start({ sessionId: CTX.sessionId, sessionKey: CTX.sessionKey }, {});
        spawn(handlers);

        // Act
        const result = await handlers.before_prompt_build({ prompt: "task" }, CHILD);

        // Assert
        expect(result).toEqual({ prependContext: expect.stringContaining("Khala memory of the requester") });
        fs.rmSync(dir, { recursive: true, force: true });
    });

    it("knows a subagent by its session key when its hooks come before subagent_spawned", async () => {
        // Arrange
        const { handlers, calls, dir } = setup();

        // Act
        await handlers.before_prompt_build({ prompt: "task" }, CHILD);
        handlers.before_message_write({ message: { role: "user", content: "task" } }, { sessionKey: CHILD.sessionKey });
        handlers.agent_end({}, CHILD);

        // Assert
        expect(calls.map((c) => c.hook)).toEqual(["subagent-start"]);
        expect(calls[0].payload.agent_id).toBe(CHILD.sessionKey);
        expect(fs.readdirSync(dir)).toEqual([]);
        fs.rmSync(dir, { recursive: true, force: true });
    });

    it("marks a subagent's tool calls with agent_id and captures nothing of its conversation", async () => {
        // Arrange
        const { handlers, calls, dir } = setup();
        handlers.session_start({ sessionId: CTX.sessionId, sessionKey: CTX.sessionKey }, {});
        spawn(handlers);

        // Act
        await handlers.before_tool_call({ toolName: "read", toolCallId: "c1", params: { path: "/x" } }, CHILD);
        handlers.before_message_write({ message: { role: "assistant", content: "sub" } }, { sessionKey: CHILD.sessionKey });
        handlers.agent_end({}, CHILD);
        handlers.before_compaction({}, CHILD);
        handlers.session_end({ sessionId: CHILD.sessionId }, CHILD);

        // Assert
        expect(calls.map((c) => c.hook)).toEqual(["read-gate"]);
        expect(calls[0].payload).toMatchObject({ session_id: "s-1", agent_id: CHILD.sessionKey });
        expect(fs.readdirSync(dir)).toEqual([]);
        fs.rmSync(dir, { recursive: true, force: true });
    });

    it("strips only OpenClaw's date stamp from the prompt, not a bracket the person wrote", async () => {
        // Arrange
        const { handlers, calls, dir } = setup();

        // Act
        await handlers.before_prompt_build({ prompt: "[Project summary] what changed?" }, CTX);

        // Assert
        expect(calls.find((c) => c.hook === "prompt-context").payload.prompt).toBe("[Project summary] what changed?");
        fs.rmSync(dir, { recursive: true, force: true });
    });

    it("ignores a turn without a session", async () => {
        // Arrange
        const { handlers, calls, dir } = setup();

        // Act
        const result = await handlers.before_prompt_build({ prompt: "x" }, {});

        // Assert
        expect(result).toBeUndefined();
        expect(calls).toEqual([]);
        fs.rmSync(dir, { recursive: true, force: true });
    });
});

describe("openclaw plugin — Prism and the error recall", () => {
    const deny = { hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: "Map of big.js" } };

    it("blocks a read Prism denies, with the reason, on the absolute path", async () => {
        // Arrange
        const { handlers, calls, dir } = setup({ "read-gate": deny });

        // Act
        const result = await handlers.before_tool_call({ toolName: "read", toolCallId: "t1", params: { path: "hooks/big.js" } }, CTX);

        // Assert
        expect(result).toEqual({ block: true, blockReason: "Map of big.js" });
        expect(calls[0].payload).toEqual({ session_id: "s-1", cwd: WORKSPACE, hook_event_name: "PreToolUse", tool_name: "read", tool_input: { path: "/repo/proj/hooks/big.js" } });
        fs.rmSync(dir, { recursive: true, force: true });
    });

    it("gives the hooks that wait less time than OpenClaw gives their handler", async () => {
        // Arrange
        const runHook = jest.fn(async () => null);
        const handlers = {};
        const limits = {};
        plugin.createPlugin({ runHook, transcriptDir: () => os.tmpdir() }).register({
            on(name, handler, opts) {
                handlers[name] = handler;
                limits[name] = opts && opts.timeoutMs;
            },
        });

        // Act
        await handlers.before_tool_call({ toolName: "exec", params: { command: "ls" } }, CTX);
        await handlers.before_prompt_build({ prompt: "x" }, CTX);

        // Assert
        const timeouts = Object.fromEntries(runHook.mock.calls.map(([hook, , opts]) => [hook, opts.timeoutMs]));
        expect(timeouts["read-gate"]).toBeLessThan(limits.before_tool_call);
        expect(timeouts["session-start"]).toBeLessThan(limits.before_prompt_build);
        expect(timeouts["prompt-context"]).toBeLessThan(limits.before_prompt_build);
        expect(timeouts["memory-answer"]).toBeLessThan(limits.before_prompt_build);
    });

    it("lets the call through when Prism is silent", async () => {
        // Arrange
        const { handlers, dir } = setup();

        // Act / Assert
        expect(await handlers.before_tool_call({ toolName: "exec", params: { command: "ls" } }, CTX)).toBeUndefined();
        fs.rmSync(dir, { recursive: true, force: true });
    });

    it("does not recall the denial as an error", async () => {
        // Arrange
        const { handlers, calls, dir } = setup({ "read-gate": deny });
        await handlers.before_tool_call({ toolName: "read", toolCallId: "t1", params: { path: "/x" } }, CTX);

        // Act
        await handlers.after_tool_call({ toolName: "read", toolCallId: "t1", error: "blocked: Map of big.js" }, CTX);

        // Assert
        expect(calls.map((c) => c.hook)).toEqual(["read-gate"]);
        fs.rmSync(dir, { recursive: true, force: true });
    });

    it("keeps a failed command's notice for the next turn", async () => {
        // Arrange
        const { handlers, calls, dir } = setup({ "error-recall": context("this failed before: install it") });
        const result = { content: [{ type: "text", text: "Cannot find module" }], details: { exitCode: 1 } };

        // Act
        await handlers.after_tool_call({ toolName: "exec", toolCallId: "t2", params: { command: "node x" }, result }, CTX);
        const next = await handlers.before_prompt_build({ prompt: "and now?" }, CTX);
        const after = await handlers.before_prompt_build({ prompt: "again" }, CTX);

        // Assert
        expect(calls[0].payload).toMatchObject({ hook_event_name: "PostToolUse", tool_name: "exec", tool_response: result });
        expect(next).toEqual({ prependContext: "this failed before: install it" });
        expect(after).toBeUndefined();
        fs.rmSync(dir, { recursive: true, force: true });
    });

    it("sends a tool's own error as PostToolUseFailure", async () => {
        // Arrange
        const { handlers, calls, dir } = setup();

        // Act
        await handlers.after_tool_call({ toolName: "exec", toolCallId: "t3", params: {}, error: "timeout" }, CTX);

        // Assert
        expect(calls[0].payload).toMatchObject({ hook_event_name: "PostToolUseFailure", error: "timeout" });
        fs.rmSync(dir, { recursive: true, force: true });
    });
});

describe("openclaw plugin — transcript, capture and usage", () => {
    const read = (file) => fs.readFileSync(file, "utf8").trim().split("\n").map((line) => JSON.parse(line));

    it("writes the person's and the model's messages and captures them at the end of the turn", () => {
        // Arrange
        const { handlers, calls, dir } = setup();

        // Act
        handlers.before_message_write({ message: { role: "user", content: "why?", timestamp: 1 } }, CTX);
        handlers.before_message_write({ message: { role: "toolResult", content: "x" } }, CTX);
        handlers.before_message_write({ message: { role: "assistant", content: [{ type: "text", text: "because" }], timestamp: 2 } }, CTX);
        handlers.agent_end({}, CTX);

        // Assert
        const [capture, usage] = calls;
        expect(capture.hook).toBe("capture");
        expect(usage.hook).toBe("usage");
        expect(capture.payload).toMatchObject({ session_id: "s-1", hook_event_name: "Stop" });
        expect(capture.payload.transcript_path).toBe(path.join(dir, "khala-openclaw-s-1.jsonl"));
        expect(read(capture.payload.transcript_path)).toEqual([
            { role: "user", content: "why?", timestamp: 1 },
            { role: "assistant", content: [{ type: "text", text: "because" }], timestamp: 2 },
        ]);
        fs.rmSync(dir, { recursive: true, force: true });
    });

    it("writes each session of a session key to its own file (`/new`)", () => {
        // Arrange
        const { handlers, calls, dir } = setup();
        const KEY = { sessionKey: CTX.sessionKey };
        handlers.session_start({ sessionId: "s-1", sessionKey: CTX.sessionKey }, {});
        handlers.before_message_write({ message: { role: "user", content: "first" } }, KEY);

        // Act: OpenClaw names the next session before the old one ends
        handlers.session_start({ sessionId: "s-2", sessionKey: CTX.sessionKey }, {});
        handlers.session_end({ sessionId: "s-1", reason: "new" }, { ...CTX, sessionId: "s-1" });
        handlers.before_message_write({ message: { role: "user", content: "second" } }, KEY);
        handlers.agent_end({}, { ...CTX, sessionId: "s-2" });

        // Assert
        const ended = calls.find((c) => c.hook === "capture" && c.payload.hook_event_name === "SessionEnd");
        const next = calls.find((c) => c.hook === "capture" && c.payload.hook_event_name === "Stop");
        expect(ended.payload).toMatchObject({ session_id: "s-1", transcript_path: path.join(dir, "khala-openclaw-s-1.jsonl") });
        expect(next.payload).toMatchObject({ session_id: "s-2", transcript_path: path.join(dir, "khala-openclaw-s-2.jsonl") });
        expect(read(ended.payload.transcript_path)).toEqual([{ role: "user", content: "first" }]);
        expect(read(next.payload.transcript_path)).toEqual([{ role: "user", content: "second" }]);
        fs.rmSync(dir, { recursive: true, force: true });
    });

    it("goes on in the session's file after a Gateway restart, where the capture kept its offset", () => {
        // Arrange: a first Gateway process wrote the session's first turn
        const first = setup();
        first.handlers.session_start({ sessionId: "s-1", sessionKey: CTX.sessionKey }, {});
        first.handlers.before_message_write({ message: { role: "user", content: "before" } }, { sessionKey: CTX.sessionKey });
        const handlers = {};
        const calls = [];
        const runHook = async (hook, payload) => calls.push({ hook, payload }) && null;
        plugin.createPlugin({ runHook, transcriptDir: () => first.dir }).register({ on: (name, handler) => (handlers[name] = handler) });

        // Act: the new process sees the message before it knows the key's session
        handlers.before_message_write({ message: { role: "user", content: "after" } }, { sessionKey: CTX.sessionKey });
        handlers.agent_end({}, CTX);

        // Assert
        expect(calls[0].payload.transcript_path).toBe(path.join(first.dir, "khala-openclaw-s-1.jsonl"));
        expect(read(calls[0].payload.transcript_path)).toEqual([{ role: "user", content: "before" }, { role: "user", content: "after" }]);
        fs.rmSync(first.dir, { recursive: true, force: true });
    });

    it("reports each model request's usage", () => {
        // Arrange
        const { handlers, calls, dir } = setup();
        const usage = { input: 3, output: 400, cacheRead: 20000, cacheWrite: 1500, cacheWrite1h: 1000 };

        // Act
        handlers.llm_output({ sessionId: "s-1", model: "claude-sonnet-4-6", usage, runId: "r1" }, CTX);
        handlers.llm_output({ sessionId: "s-1", model: "x" }, CTX);

        // Assert
        expect(calls).toEqual([
            { hook: "usage", payload: { session_id: "s-1", cwd: WORKSPACE, hook_event_name: "PostModelRequest", model: "claude-sonnet-4-6", token_usage: usage, request_id: "r1" } },
        ]);
        fs.rmSync(dir, { recursive: true, force: true });
    });

    it("captures before a compaction", () => {
        // Arrange
        const { handlers, calls, dir } = setup();

        // Act
        handlers.before_compaction({}, CTX);
        handlers.before_compaction({}, {});

        // Assert
        expect(calls).toHaveLength(1);
        expect(calls[0].payload.hook_event_name).toBe("PreCompact");
        fs.rmSync(dir, { recursive: true, force: true });
    });

    it("keeps OpenClaw's message when the transcript cannot be written", () => {
        // Arrange
        const { handlers, dir } = setup();
        fs.rmSync(dir, { recursive: true, force: true });

        handlers.session_start({ sessionId: "s-1", sessionKey: CTX.sessionKey }, {});

        // Act / Assert
        expect(() => handlers.before_message_write({ message: { role: "user", content: "x" } }, CTX)).not.toThrow();
    });
});

describe("openclaw plugin — never breaks OpenClaw's turn", () => {
    const register = (runHook) => {
        const handlers = {};
        plugin.createPlugin({ runHook, transcriptDir: () => os.tmpdir() }).register({ on: (name, handler) => (handlers[name] = handler) });
        return handlers;
    };

    it("answers nothing when a hook rejects or throws, awaited or not", async () => {
        // Arrange
        const rejecting = register(async () => {
            throw new Error("boom");
        });
        const throwing = register(() => {
            throw new Error("boom");
        });

        // Act / Assert
        for (const handlers of [rejecting, throwing]) {
            await expect(handlers.before_tool_call({ toolName: "read", params: { path: "/x" } }, CTX)).resolves.toBeUndefined();
            await expect(handlers.before_prompt_build({ prompt: "x" }, CTX)).resolves.toBeUndefined();
            await expect(handlers.after_tool_call({ toolName: "exec", params: {} }, CTX)).resolves.toBeUndefined();
            expect(() => handlers.llm_output({ usage: { input: 1 } }, CTX)).not.toThrow();
            expect(() => handlers.agent_end({}, CTX)).not.toThrow();
            expect(() => handlers.session_end({ sessionId: "s-1" }, CTX)).not.toThrow();
        }
        await new Promise((resolve) => setImmediate(resolve));
    });

    it("answers nothing on an event it cannot read", async () => {
        // Arrange
        const handlers = register(async () => null);
        const cyclic = {};
        cyclic.self = cyclic;

        // Act / Assert
        expect(await handlers.before_tool_call(null, CTX)).toBeUndefined();
        expect(await handlers.before_tool_call({ toolName: "read" }, null)).toBeUndefined();
        expect(handlers.before_message_write({ message: { role: "user", content: cyclic } }, CTX)).toBeUndefined();
        expect(handlers.session_start(null, null)).toBeUndefined();
    });

    it("starts no process for a payload that cannot be serialized", async () => {
        // Arrange: the real child-process runner
        const handlers = {};
        plugin.register({ on: (name, handler) => (handlers[name] = handler) });
        const cyclic = {};
        cyclic.self = cyclic;

        // Act
        const result = await handlers.before_tool_call({ toolName: "exec", params: cyclic }, { sessionId: "cyclic", workspaceDir: os.tmpdir() });

        // Assert
        expect(result).toBeUndefined();
    });

    it("keeps a session in use when many others came after it", () => {
        // Arrange
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), "khala-openclaw-use-"));
        const handlers = {};
        plugin.createPlugin({ runHook: async () => null, transcriptDir: () => dir }).register({ on: (name, handler) => (handlers[name] = handler) });
        handlers.session_start({ sessionId: "busy", sessionKey: "key-busy" }, {});

        // Act: the busy session ends a turn among a thousand new sessions
        for (let i = 0; i < 600; i += 1) handlers.session_start({ sessionId: `a-${i}`, sessionKey: `key-a-${i}` }, {});
        handlers.agent_end({}, { sessionId: "busy", sessionKey: "key-busy", workspaceDir: WORKSPACE });
        for (let i = 0; i < 600; i += 1) handlers.session_start({ sessionId: `b-${i}`, sessionKey: `key-b-${i}` }, {});
        handlers.before_message_write({ message: { role: "user", content: "still here" } }, { sessionKey: "key-busy" });

        // Assert
        expect(fs.readdirSync(dir)).toEqual(["khala-openclaw-busy.jsonl"]);
        fs.rmSync(dir, { recursive: true, force: true });
    });

    it("keeps only the last messages of a key whose session never shows up", () => {
        // Arrange
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), "khala-openclaw-early-"));
        const handlers = {};
        plugin.createPlugin({ runHook: async () => null, transcriptDir: () => dir }).register({ on: (name, handler) => (handlers[name] = handler) });

        // Act
        for (let i = 0; i < 250; i += 1) handlers.before_message_write({ message: { role: "user", content: `m${i}` } }, { sessionKey: CTX.sessionKey });
        handlers.agent_end({}, CTX);

        // Assert
        const lines = fs.readFileSync(path.join(dir, "khala-openclaw-s-1.jsonl"), "utf8").trim().split("\n").map((line) => JSON.parse(line).content);
        expect(lines).toHaveLength(200);
        expect(lines[0]).toBe("m50");
        expect(lines[199]).toBe("m249");
        fs.rmSync(dir, { recursive: true, force: true });
    });

    it("keeps its collections bounded in a long-lived Gateway", async () => {
        // Arrange
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), "khala-openclaw-cap-"));
        const calls = [];
        const handlers = {};
        const runHook = async (hook, payload) => calls.push({ hook, payload }) && null;
        plugin.createPlugin({ runHook, transcriptDir: () => dir }).register({ on: (name, handler) => (handlers[name] = handler) });
        handlers.session_start({ sessionId: "old", sessionKey: "key-old" }, {});

        // Act: more sessions than the plugin keeps
        for (let i = 0; i < 1000; i += 1) handlers.session_start({ sessionId: `s-${i}`, sessionKey: `key-${i}` }, {});
        handlers.before_message_write({ message: { role: "user", content: "late" } }, { sessionKey: "key-old" });
        handlers.before_message_write({ message: { role: "user", content: "kept" } }, { sessionKey: "key-999" });

        // Assert: the oldest key was dropped (its message waits for the session), the newest writes
        expect(fs.readdirSync(dir)).toEqual(["khala-openclaw-s-999.jsonl"]);
        fs.rmSync(dir, { recursive: true, force: true });
    });
});

describe("openclaw plugin — the real hooks, in a child process", () => {
    it("runs agent-hook and stays silent when the hook has nothing to say", async () => {
        // Arrange
        const handlers = {};
        plugin.register({ on: (name, handler) => (handlers[name] = handler) });
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), "khala-openclaw-real-"));
        fs.writeFileSync(path.join(dir, "small.js"), "export const a = 1;\n");

        // Act
        const result = await handlers.before_tool_call({ toolName: "read", toolCallId: "r1", params: { path: "small.js" } }, { sessionId: "real", workspaceDir: dir });

        // Assert
        expect(result).toBeUndefined();
        fs.rmSync(dir, { recursive: true, force: true });
    });
});
