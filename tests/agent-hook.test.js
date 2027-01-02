"use strict";

// Tests for the entry point of the Khala hooks in other agents (rule 05, AAA). The promise: the
// hook named on the command runs as under Claude Code, on the agent's payload, and its answer
// comes out in the agent's format; anything unknown or broken leaves the agent's session alone.

const fs = require("fs");
const os = require("os");
const path = require("path");

const entry = require("../hooks/agent-hook");
const agentCapture = require("../hooks/agent-capture");

const FAKE = {
    name: "fake",
    events: { postToolUse: "PostToolUse" },
    toolName: (name) => (name === "MCP:search_memory" ? "mcp__khala__search_memory" : name),
    output: { context: "snake", deny: "permission", mcpOutput: "snake" },
    transcriptText: (raw) => raw,
};
const ADAPTERS = { fake: FAKE };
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

describe("agent-hook — parseArgs and adapterOf", () => {
    it("reads the hook, --agent and --event in any order", () => {
        // Act / Assert
        expect(entry.parseArgs(["--agent", "codex", "read-gate", "--event", "PreToolUse"])).toEqual({ agent: "codex", hook: "read-gate", event: "PreToolUse" });
        expect(entry.parseArgs([])).toEqual({});
    });

    it("knows only the adapters in the registry, never a name from the object prototype", () => {
        // Act / Assert
        expect(entry.adapterOf("fake", ADAPTERS)).toBe(FAKE);
        expect(entry.adapterOf("toString", ADAPTERS)).toBeNull();
        expect(entry.adapterOf(undefined, ADAPTERS)).toBeNull();
        expect(entry.adapterOf("claude")).toBeNull();
    });

    it("takes the last JSON line a hook wrote", () => {
        // Act / Assert
        expect(entry.lastJson('{"a":1}\n{"b":2}\n')).toEqual({ b: 2 });
        expect(entry.lastJson("")).toBeNull();
        expect(entry.lastJson("not json")).toBeNull();
    });
});

describe("agent-hook — run", () => {
    it("hands the hook a Claude Code event and writes its answer in the agent's format", async () => {
        // Arrange
        const module = fakeModule({ hookSpecificOutput: { hookEventName: "SessionStart", additionalContext: "memory" } });
        const out = sink();
        const input = JSON.stringify({ session_id: "s1", cwd: "/repo" });

        // Act
        const answer = await entry.run(["session-start", "--agent", "fake"], {}, out, { input, adapters: ADAPTERS, modules: { "session-start": module } });

        // Assert
        expect(module.got).toEqual({ hook_event_name: "SessionStart", session_id: "s1", cwd: "/repo" });
        expect(answer).toEqual({ additional_context: "memory" });
        expect(JSON.parse(out.data)).toEqual({ additional_context: "memory" });
    });

    it("gives error-recall the event the command declares", async () => {
        // Arrange
        const module = fakeModule(null);

        // Act
        await entry.run(["error-recall", "--agent", "fake", "--event", "PostToolUse"], {}, sink(), {
            input: JSON.stringify({ hook_event_name: "postToolUseFailure" }), adapters: ADAPTERS, modules: { "error-recall": module },
        });

        // Assert
        expect(module.got.hook_event_name).toBe("PostToolUse");
    });

    it("stays silent when the hook says nothing, or nothing the agent can take", async () => {
        // Arrange
        const out = sink();
        const systemOnly = fakeModule({ systemMessage: "for the person" });

        // Act
        const quiet = await entry.run(["read-gate", "--agent", "fake"], {}, out, { input: "{}", adapters: ADAPTERS, modules: { "read-gate": fakeModule(null) } });
        const dropped = await entry.run(["session-start", "--agent", "fake"], {}, out, { input: "{}", adapters: ADAPTERS, modules: { "session-start": systemOnly } });

        // Assert
        expect(quiet).toBeNull();
        expect(dropped).toBeNull();
        expect(out.data).toBe("");
    });

    it.each([
        ["an unknown agent", ["session-start", "--agent", "nope"]],
        ["no agent", ["session-start"]],
        ["an unknown hook", ["nope", "--agent", "fake"]],
    ])("does nothing for %s", async (label, argv) => {
        // Arrange
        const module = fakeModule({ hookSpecificOutput: { additionalContext: "x" } });
        const out = sink();

        // Act
        const answer = await entry.run(argv, {}, out, { input: "{}", adapters: ADAPTERS, modules: { "session-start": module } });

        // Assert
        expect(answer).toBeNull();
        expect(module.got).toBeNull();
        expect(out.data).toBe("");
    });

    it("never throws when the hook does", async () => {
        // Arrange
        const broken = { run: async () => { throw new Error("boom"); } };

        // Act
        const answer = await entry.run(["read-gate", "--agent", "fake"], {}, sink(), { input: "{}", adapters: ADAPTERS, modules: { "read-gate": broken } });

        // Assert
        expect(answer).toBeNull();
    });

    it("runs the real freshness hook on the agent's MCP payload and rewrites the answer its way", async () => {
        // Arrange: a fact written in 2020 citing a file that exists now, so it is stale.
        const root = fs.mkdtempSync(path.join(os.tmpdir(), "khala-agent-hook-"));
        fs.writeFileSync(path.join(root, "a.js"), "x");
        const result = { data: [{ id: "f1", kind: "observation", projectId: "proj", filesRead: ["a.js"], createdAt: "2020-01-01T00:00:00Z" }] };
        const input = JSON.stringify({
            hook_event_name: "postToolUse",
            cwd: root,
            tool_name: "MCP:search_memory",
            tool_response: [{ type: "text", text: JSON.stringify(result) }],
        });

        // Act
        const answer = await entry.run(["mcp-freshness", "--agent", "fake"], { KHALA_PROJECT: "proj" }, sink(), { input, adapters: ADAPTERS });

        // Assert
        const seen = JSON.parse(answer.updated_mcp_tool_output[0].text);
        expect(seen.data).toEqual([]);
        expect(seen.staleOmitted).toBe(1);
        fs.rmSync(root, { recursive: true, force: true });
    });

    it("hands a capture to the worker only with a credential", async () => {
        // Arrange
        const dispatched = [];
        const dispatch = (event, agent) => dispatched.push({ event, agent });
        const input = JSON.stringify({ session_id: "s1", transcript_path: "/t", cwd: "/repo" });

        // Act
        const withKey = await entry.run(["capture", "--agent", "fake", "--event", "SessionEnd"], { KHALA_API_KEY: "k" }, sink(), { input, adapters: ADAPTERS, dispatch });
        await entry.run(["capture", "--agent", "fake"], {}, sink(), { input, adapters: ADAPTERS, dispatch });
        await entry.run(["capture", "--agent", "fake"], { KHALA_API_KEY: "k", KHALA_AGENT_CAPTURE: "0" }, sink(), { input, adapters: ADAPTERS, dispatch });

        // Assert
        expect(withKey).toBeNull();
        expect(dispatched).toEqual([{ agent: "fake", event: { hook_event_name: "SessionEnd", session_id: "s1", transcript_path: "/t", cwd: "/repo" } }]);
    });
});

describe("agent-hook — runWorker", () => {
    it("captures the event the hook left in the scratch directory", async () => {
        // Arrange
        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "khala-agent-worker-"));
        const file = path.join(tmpDir, `${agentCapture.EVENT_PREFIX}1.json`);
        fs.writeFileSync(file, JSON.stringify({ session_id: "s1" }));
        const calls = [];

        // Act
        const result = await entry.runWorker(["capture", "--agent", "fake"], { [agentCapture.EVENT_FILE_ENV]: file }, {
            adapters: ADAPTERS, tmpDir, capture: async (event, adapter) => calls.push({ event, adapter: adapter.name }) > 0,
        });

        // Assert
        expect(result).toBe(true);
        expect(calls).toEqual([{ event: { session_id: "s1" }, adapter: "fake" }]);
        expect(fs.existsSync(file)).toBe(false);
        fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    it("for an agent with idleMs, follows the session after its own capture and keeps the capture's result", async () => {
        // Arrange
        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "khala-agent-worker-"));
        const file = path.join(tmpDir, `${agentCapture.EVENT_PREFIX}1.json`);
        fs.writeFileSync(file, JSON.stringify({ session_id: "s1", hook_event_name: "Stop" }));
        const order = [];
        const capture = async () => order.push("capture") > 0;
        const idle = jest.fn(async () => order.push("idle") && false);
        const adapters = { idler: { ...FAKE, name: "idler", idleMs: 1000 } };

        // Act
        const result = await entry.runWorker(["capture", "--agent", "idler"], { [agentCapture.EVENT_FILE_ENV]: file }, { adapters, tmpDir, capture, idle });

        // Assert
        expect(result).toBe(true);
        expect(order).toEqual(["capture", "idle"]);
        expect(idle).toHaveBeenCalledWith({ session_id: "s1", hook_event_name: "Stop" }, adapters.idler, expect.any(Object), { capture, tmpDir, at: expect.any(Number) });
        fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    it("still follows the session when its own capture failed, and stamps the turn from when the worker began", async () => {
        // Arrange
        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "khala-agent-worker-"));
        const file = path.join(tmpDir, `${agentCapture.EVENT_PREFIX}1.json`);
        fs.writeFileSync(file, JSON.stringify({ session_id: "s1", hook_event_name: "Stop" }));
        const before = Date.now();
        const idle = jest.fn(async () => false);
        const adapters = { idler: { ...FAKE, name: "idler", idleMs: 1000 } };

        // Act
        const result = await entry.runWorker(["capture", "--agent", "idler"], { [agentCapture.EVENT_FILE_ENV]: file }, {
            adapters, tmpDir, idle, capture: async () => {
                throw new Error("boom");
            },
        });

        // Assert
        expect(result).toBe(false);
        expect(idle).toHaveBeenCalledTimes(1);
        expect(idle.mock.calls[0][3].at).toBeGreaterThanOrEqual(before);
        fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    it("does not follow the session for an agent without idleMs", async () => {
        // Arrange
        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "khala-agent-worker-"));
        const file = path.join(tmpDir, `${agentCapture.EVENT_PREFIX}1.json`);
        fs.writeFileSync(file, JSON.stringify({ session_id: "s1", hook_event_name: "Stop" }));
        const idle = jest.fn();

        // Act
        await entry.runWorker(["capture", "--agent", "fake"], { [agentCapture.EVENT_FILE_ENV]: file }, { adapters: ADAPTERS, tmpDir, capture: async () => true, idle });

        // Assert
        expect(idle).not.toHaveBeenCalled();
        fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    it("does nothing without a known agent or a readable event", async () => {
        // Act / Assert
        await expect(entry.runWorker(["capture", "--agent", "nope"], {}, { adapters: ADAPTERS })).resolves.toBe(false);
        await expect(entry.runWorker(["capture", "--agent", "fake"], {}, { adapters: ADAPTERS })).resolves.toBe(false);
    });
});

describe("agent-hook: the agent in the client header", () => {
    it("names the adapter for every API call of the run (hooks and the workers they start)", () => {
        // Arrange
        const env = {};

        // Act
        entry.exportAgent(["session-start", "--agent", "antigravity"], env);

        // Assert
        expect(env.KHALA_CLIENT_AGENT).toBe("antigravity");
    });

    it("no --agent: leaves the environment alone", () => {
        // Arrange
        const env = { KHALA_CLIENT_AGENT: "codex" };

        // Act
        entry.exportAgent(["session-start"], env);

        // Assert
        expect(env).toEqual({ KHALA_CLIENT_AGENT: "codex" });
    });
});

describe("agent-hook: the turn in progress (agent-idle.js)", () => {
    it("hands every event to startTurn before the hook runs", async () => {
        // Arrange
        const startTurn = jest.fn();
        const input = JSON.stringify({ hook_event_name: "UserPromptSubmit", session_id: "s1", prompt: "hi" });

        // Act
        await entry.run(["prompt-context", "--agent", "fake"], {}, sink(), { input, adapters: ADAPTERS, startTurn, modules: { "prompt-context": fakeModule(null) } });

        // Assert
        expect(startTurn).toHaveBeenCalledWith(expect.objectContaining({ hook_event_name: "UserPromptSubmit", session_id: "s1" }), FAKE, { env: expect.any(Object) });
    });
});
