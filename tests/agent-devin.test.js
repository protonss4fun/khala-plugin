"use strict";

// Tests for the Devin adapter and the pieces it brought to the agent core (rule 05, AAA). The
// payloads follow docs.devin.ai/cli/extensibility/hooks (overview and lifecycle-hooks, read
// 2026-12-08): every event carries `session_id` and, after the first prompt, `prompt_id`; the shell
// is `exec` with `{ command, shell_id }`; PostToolUse's `tool_response` is `{ success, output,
// error }`; there is no `cwd` (the project is DEVIN_PROJECT_DIR). The `read` arguments are not
// documented: `file_path` / `path` are the adapter's guess. No real `devin` run backs them.

const fs = require("fs");
const os = require("os");
const path = require("path");

const devin = require("../hooks/agents/devin");
const agents = require("../hooks/agents");
const entry = require("../hooks/agent-hook");
const agentIo = require("../hooks/agent-io");

const ROOT = path.join(__dirname, "..");
const SESSION = "3f8d1c2a-5b7e-4c1d-9a2f-0e6b8d4c7a11";
const PROMPT_ID = "b71e9d40-2c3a-4f5e-8d6b-1a9c7e3f5d22";
const PROJECT = "/repo/proj";
const ENV = { KHALA_API_KEY: "p4f_live_x", KHALA_URL: "https://khala.test", KHALA_PROJECT: "proj", DEVIN_PROJECT_DIR: PROJECT };

/** A payload as Devin documents it: the event, the session and the prompt, plus the event's own fields. */
const payload = (event, extra = {}) => ({ hook_event_name: event, session_id: SESSION, prompt_id: PROMPT_ID, ...extra });
const exec = (command, response) => ({
    tool_name: "exec",
    tool_input: { command, shell_id: "main" },
    ...(response === undefined ? {} : { tool_response: response }),
});
const read = (input) => ({ tool_name: "read", tool_input: input });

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
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "khala-devin-"));
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

describe("devin adapter — registry and shapes", () => {
    it("is registered under the `--agent devin` name", () => {
        // Act / Assert
        expect(agents.devin).toBe(devin);
        expect(entry.adapterOf("devin")).toBe(devin);
        expect(devin.cwdEnv).toBe("DEVIN_PROJECT_DIR");
        expect(devin.output).toEqual({ context: "nested", deny: "decision", mcpOutput: null, systemMessage: false, events: { PostToolUseFailure: "PostToolUse" } });
        expect(devin).not.toHaveProperty("transcriptText");
        expect(devin).not.toHaveProperty("tokenUsage");
    });

    it("names Devin's shell and read as Claude Code's Bash and Read, and nothing else", () => {
        // Act / Assert
        expect(devin.toolName("exec")).toBe("Bash");
        expect(devin.toolName("read")).toBe("Read");
        expect(devin.toolName("notebook_read")).toBe("notebook_read");
        expect(devin.toolName("mcp__khala__search_memory")).toBe("mcp__khala__search_memory");
        expect(devin.toolName("toString")).toBe("toString");
    });

    it("hands Prism a read's file under `file_path`, and nothing when an argument is unknown", () => {
        // Act / Assert
        expect(devin.toolInput("Read", { file_path: "/a.js" })).toEqual({ file_path: "/a.js" });
        expect(devin.toolInput("Read", { path: "/a.js", offset: 10, limit: 20 })).toEqual({ file_path: "/a.js", offset: 10, limit: 20 });
        expect(devin.toolInput("Read", { file_path: "/a.js", path: "/b.js" })).toEqual({ file_path: "/a.js" });
        expect(devin.toolInput("Read", { path: 7 })).toEqual({});
        expect(devin.toolInput("Read", { file_path: "/a.js", start_line: 10 })).toEqual({});
        expect(devin.toolInput("Bash", { command: "ls", shell_id: "main" })).toEqual({ command: "ls", shell_id: "main" });
    });

    it("turns the shell's answer into Claude Code's Bash shape and leaves other answers alone", () => {
        // Act / Assert
        expect(devin.toolResponse("Bash", { success: true, output: "ok\n", error: null })).toEqual({ stdout: "ok\n", stderr: "" });
        expect(devin.toolResponse("Bash", { success: false, output: 3, error: "exit 1" })).toEqual({ stdout: "", stderr: "exit 1" });
        expect(devin.toolResponse("Bash", "raw")).toBe("raw");
        expect(devin.toolResponse("Read", { success: true, output: "x" })).toEqual({ success: true, output: "x" });
    });

    it("reads the error of a failed call: its `error`, else its output", () => {
        // Act / Assert
        expect(devin.toolError({ success: false, output: "log", error: "ENOENT" })).toBe("ENOENT");
        expect(devin.toolError({ success: false, output: "npm ERR! test failed", error: null })).toBe("npm ERR! test failed");
        expect(devin.toolError({ success: false, output: "  ", error: "" })).toBeUndefined();
        expect(devin.toolError({ success: true, output: "x", error: "y" })).toBeUndefined();
        expect(devin.toolError(null)).toBeUndefined();
        expect(devin.toolError("failed")).toBeUndefined();
    });
});

describe("devin adapter — normalizeEvent", () => {
    it("hands the hooks Devin's shell call as Claude Code's Bash event in the project folder", () => {
        // Act
        const event = agentIo.normalizeEvent(payload("PreToolUse", exec("cat big.js")), devin, { env: ENV });

        // Assert
        expect(event).toEqual({
            hook_event_name: "PreToolUse",
            session_id: SESSION,
            cwd: PROJECT,
            tool_name: "Bash",
            tool_input: { command: "cat big.js", shell_id: "main" },
        });
    });

    it("turns a PostToolUse whose call failed into Claude Code's PostToolUseFailure", () => {
        // Arrange
        const failed = payload("PostToolUse", exec("npm test", { success: false, output: "", error: "TypeError: x is not a function" }));

        // Act
        const event = agentIo.normalizeEvent(failed, devin, { event: "PostToolUse", env: ENV });

        // Assert
        expect(event).toMatchObject({
            hook_event_name: "PostToolUseFailure",
            error: "TypeError: x is not a function",
            tool_name: "Bash",
            tool_input: { command: "npm test" },
            tool_response: { stdout: "", stderr: "TypeError: x is not a function" },
        });
    });

    it("keeps a call that succeeded as PostToolUse, and leaves other events and agents alone", () => {
        // Arrange
        const ok = payload("PostToolUse", exec("npm test | tail", { success: true, output: "FAIL x", error: null }));
        const failedOther = payload("PreToolUse", exec("ls", { success: false, error: "boom" }));

        // Act
        const succeeded = agentIo.normalizeEvent(ok, devin, { env: ENV });
        const notPost = agentIo.normalizeEvent(failedOther, devin, { env: ENV });
        const noToolError = agentIo.normalizeEvent({ ...failedOther, hook_event_name: "PostToolUse" }, { ...devin, toolError: undefined }, { env: ENV });

        // Assert
        expect(succeeded).toMatchObject({ hook_event_name: "PostToolUse", tool_response: { stdout: "FAIL x", stderr: "" } });
        expect(succeeded).not.toHaveProperty("error");
        expect(notPost.hook_event_name).toBe("PreToolUse");
        expect(noToolError.hook_event_name).toBe("PostToolUse");
    });
});

describe("devin adapter — formatOutput", () => {
    it("says a denial as `decision: block` with the reason", () => {
        // Act
        const answer = agentIo.formatOutput({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: "Map of big.js" } }, devin);

        // Assert
        expect(answer).toEqual({ decision: "block", reason: "Map of big.js" });
    });

    it("answers a failure's context under Devin's PostToolUse, and leaves the summary and MCP rewrites out", () => {
        // Act
        const recall = agentIo.formatOutput({ hookSpecificOutput: { hookEventName: "PostToolUseFailure", additionalContext: "the fix" } }, devin);
        const start = agentIo.formatOutput({ systemMessage: "Khala 3 observations", hookSpecificOutput: { hookEventName: "SessionStart", additionalContext: "memory" } }, devin);
        const mcp = agentIo.formatOutput({ hookSpecificOutput: { hookEventName: "PostToolUse", updatedMCPToolOutput: [{ type: "text", text: "x" }] } }, devin);

        // Assert
        expect(recall).toEqual({ hookSpecificOutput: { hookEventName: "PostToolUse", additionalContext: "the fix" } });
        expect(start).toEqual({ hookSpecificOutput: { hookEventName: "SessionStart", additionalContext: "memory" } });
        expect(mcp).toBeNull();
    });
});

describe("devin adapter — the hooks through agent-hook", () => {
    it("gives the model the session-start context, in the project of DEVIN_PROJECT_DIR", async () => {
        // Arrange
        const module = fakeModule({ systemMessage: "Khala 3 observations", hookSpecificOutput: { hookEventName: "SessionStart", additionalContext: "Khala memory" } });
        const start = { hook_event_name: "SessionStart", session_id: SESSION, source: "startup" };
        const out = sink();

        // Act
        const answer = await entry.run(["session-start", "--agent", "devin"], ENV, out, { input: JSON.stringify(start), modules: { "session-start": module } });

        // Assert
        expect(module.got).toEqual({ hook_event_name: "SessionStart", session_id: SESSION, cwd: PROJECT, source: "startup" });
        expect(answer).toEqual({ hookSpecificOutput: { hookEventName: "SessionStart", additionalContext: "Khala memory" } });
        expect(JSON.parse(out.data)).toEqual(answer);
    });

    it("gives each prompt its snippets and the answer from memory", async () => {
        // Arrange
        const context = fakeModule({ hookSpecificOutput: { hookEventName: "UserPromptSubmit", additionalContext: "snippets" } });
        const memory = fakeModule({ hookSpecificOutput: { hookEventName: "UserPromptSubmit", additionalContext: "the fact that covers it" } });
        const input = JSON.stringify(payload("UserPromptSubmit", { prompt: "why?" }));

        // Act
        const snippets = await entry.run(["prompt-context", "--agent", "devin"], ENV, sink(), { input, modules: { "prompt-context": context } });
        const answer = await entry.run(["memory-answer", "--agent", "devin"], ENV, sink(), { input, modules: { "memory-answer": memory } });

        // Assert
        expect(context.got).toEqual({ hook_event_name: "UserPromptSubmit", session_id: SESSION, cwd: PROJECT, prompt: "why?" });
        expect(snippets).toEqual({ hookSpecificOutput: { hookEventName: "UserPromptSubmit", additionalContext: "snippets" } });
        expect(answer).toEqual({ hookSpecificOutput: { hookEventName: "UserPromptSubmit", additionalContext: "the fact that covers it" } });
    });
});

describe("devin adapter — Prism and the error recall, with the real hooks", () => {
    const SUITE_FETCH = global.fetch;
    const env = () => ({ ...ENV, DEVIN_PROJECT_DIR: dir });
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

    it("blocks a whole `read` of a large file and hands the model its map", async () => {
        // Arrange
        writeBig();
        const input = JSON.stringify({ ...payload("PreToolUse", read({ file_path: path.join(dir, "big.js") })), session_id: session("read") });

        // Act
        const answer = await entry.run(["read-gate", "--agent", "devin"], env(), sink(), { input });

        // Assert
        expect(answer.decision).toBe("block");
        expect(answer.reason).toContain("Map of big.js");
    });

    it("blocks `cat` of a large file in Devin's shell, relative to the project", async () => {
        // Arrange
        writeBig();
        const input = JSON.stringify({ ...payload("PreToolUse", exec("cat big.js")), session_id: session("exec") });

        // Act
        const answer = await entry.run(["read-gate", "--agent", "devin"], env(), sink(), { input });

        // Assert
        expect(answer).toEqual({ decision: "block", reason: expect.stringContaining("Map of big.js") });
    });

    it("lets a slice, or a read with an argument it does not know, through", async () => {
        // Arrange
        writeBig();
        const file = path.join(dir, "big.js");
        const slice = JSON.stringify({ ...payload("PreToolUse", read({ path: file, offset: 100, limit: 50 })), session_id: session("slice") });
        const unknown = JSON.stringify({ ...payload("PreToolUse", read({ file_path: file, view_range: [1, 40] })), session_id: session("unknown") });

        // Act
        const sliced = await entry.run(["read-gate", "--agent", "devin"], env(), sink(), { input: slice });
        const ranged = await entry.run(["read-gate", "--agent", "devin"], env(), sink(), { input: unknown });

        // Assert
        expect(sliced).toBeNull();
        expect(ranged).toBeNull();
    });

    it("recalls the fix of a shell call that failed, under Devin's PostToolUse", async () => {
        // Arrange
        const hit = { type: "bugfix", title: "add() returned 3", text: "Return a + b", score: 0.92, filesModified: ["src/add.js"] };
        global.fetch = jest.fn(async () => ({ ok: true, status: 200, json: async () => ({ data: [hit] }) }));
        const failed = exec("npm test", { success: false, output: "", error: "TypeError: expected 2 but got 3\n    at Object.<anonymous> (test.js:1:7)" });
        const input = JSON.stringify({ ...payload("PostToolUse", failed), session_id: session("failed") });

        // Act
        const answer = await entry.run(["error-recall", "--agent", "devin", "--event", "PostToolUse"], { ...env(), KHALA_ERROR_RECALL: "1" }, sink(), { input });

        // Assert
        expect(JSON.parse(global.fetch.mock.calls[0][1].body).query).toBe("Bash:npm: TypeError: expected 2 but got 3 at Object.<anonymous> (test.js)");
        expect(answer.hookSpecificOutput.hookEventName).toBe("PostToolUse");
        expect(answer.hookSpecificOutput.additionalContext).toContain("this error (Bash:npm) has been seen in this project before");
    });

    it("recalls the fix of a failure a piped test printed in a call that succeeded", async () => {
        // Arrange
        const hit = { type: "bugfix", title: "add() returned 3", text: "Return a + b", score: 0.92 };
        global.fetch = jest.fn(async () => ({ ok: true, status: 200, json: async () => ({ data: [hit] }) }));
        const output = "> test\n> node test.js\n\nTypeError: expected 2 but got 3\n";
        const input = JSON.stringify({ ...payload("PostToolUse", exec("npm test 2>&1 | tail -20", { success: true, output, error: null })), session_id: session("piped") });

        // Act
        const answer = await entry.run(["error-recall", "--agent", "devin", "--event", "PostToolUse"], { ...env(), KHALA_ERROR_RECALL: "1" }, sink(), { input });

        // Assert
        expect(JSON.parse(global.fetch.mock.calls[0][1].body).query).toBe("Bash:npm: TypeError: expected 2 but got 3");
        expect(answer.hookSpecificOutput.hookEventName).toBe("PostToolUse");
    });
});

describe("devin adapter — silence", () => {
    it.each(["session-start", "prompt-context", "memory-answer", "read-gate", "error-recall"])(
        "%s writes nothing without a credential",
        async (hook) => {
            // Arrange
            const out = sink();
            const input = JSON.stringify(payload("PostToolUse", { ...exec("npm test", { success: false, error: "FAIL x" }), prompt: "why?", source: "startup" }));

            // Act
            const answer = await entry.run([hook, "--agent", "devin"], { KHALA_ERROR_RECALL: "1", DEVIN_PROJECT_DIR: dir }, out, { input });

            // Assert
            expect(answer).toBeNull();
            expect(out.data).toBe("");
        },
    );

    it("stays silent on a payload that is not JSON or a hook that throws", async () => {
        // Act
        const notJson = await entry.run(["read-gate", "--agent", "devin"], ENV, sink(), { input: "not json", modules: { "read-gate": fakeModule(null) } });
        const broken = await entry.run(["session-start", "--agent", "devin"], ENV, sink(), {
            input: "{}",
            modules: { "session-start": { run: async () => { throw new Error("boom"); } } },
        });

        // Assert
        expect(notJson).toBeNull();
        expect(broken).toBeNull();
    });
});

describe("devin hooks template (hooks/agents/devin.hooks.v1.json)", () => {
    // The events Devin documents (lifecycle-hooks): a hook under any other name never fires.
    const DEVIN_EVENTS = ["PreToolUse", "PostToolUse", "PermissionRequest", "UserPromptSubmit", "Stop", "PostCompaction", "SessionStart", "SessionEnd"];
    const template = () => JSON.parse(fs.readFileSync(path.join(ROOT, "hooks/agents/devin.hooks.v1.json"), "utf8"));
    const handlers = () => Object.entries(template()).flatMap(([event, groups]) => groups.flatMap((group) => group.hooks.map((hook) => ({ event, group, hook }))));

    it("is a hooks.v1 file: Devin's events at the top level, no wrapper", () => {
        // Act
        const events = Object.keys(template());

        // Assert
        expect(events.sort()).toEqual(["PostToolUse", "PreToolUse", "SessionStart", "UserPromptSubmit"]);
        expect(events.every((event) => DEVIN_EVENTS.includes(event))).toBe(true);
    });

    it("every hook runs agent-hook.js for the devin adapter, with a hook it knows", () => {
        // Act
        const all = handlers();

        // Assert
        expect(all.length).toBe(5);
        for (const { hook } of all) {
            const match = /^node "\$\{PLUGIN_ROOT\}\/hooks\/agent-hook\.js" ([a-z-]+) --agent devin( --event PostToolUse)?$/.exec(hook.command);
            expect(match).not.toBeNull();
            expect(entry.HOOKS).toHaveProperty(match[1]);
            expect(hook.type).toBe("command");
            expect(hook.timeout).toBeLessThanOrEqual(10);
        }
        expect(all.map((h) => h.hook.command).join("\n")).not.toMatch(/mcp-freshness|capture|usage|subagent-start/);
    });

    it("Prism looks only at read and exec, and the recall only at exec", () => {
        // Arrange
        const matcherOf = (event) => new RegExp(handlers().find((h) => h.event === event).group.matcher);

        // Act
        const pre = matcherOf("PreToolUse");
        const post = matcherOf("PostToolUse");

        // Assert
        expect(["read", "exec"].every((tool) => pre.test(tool))).toBe(true);
        expect(["read_subagent", "notebook_read", "mcp_read_resource", "edit"].some((tool) => pre.test(tool))).toBe(false);
        expect(post.test("exec")).toBe(true);
        expect(post.test("read")).toBe(false);
        expect(handlers().find((h) => h.event === "PostToolUse").hook.command).toContain("--event PostToolUse");
    });

    it("leaves no hooks.json or plugin.json at the repository root (Devin's and Copilot's plugin roots)", () => {
        // Act / Assert
        expect(fs.existsSync(path.join(ROOT, "hooks.json"))).toBe(false);
        expect(fs.existsSync(path.join(ROOT, "plugin.json"))).toBe(false);
        expect(fs.existsSync(path.join(ROOT, ".devin-plugin"))).toBe(false);
    });
});
