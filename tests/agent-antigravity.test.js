"use strict";

// Tests for the Antigravity adapter and its invocation hooks (rule 05, AAA). The payloads are the
// ones a real Antigravity CLI 1.5.26 sent on 2026-12-08 (`agy -p`): camelCase fields, the tool in
// `toolCall: { id, name, args }`, PostToolUse's undocumented `result` with the command's exit code,
// and a subagent's own `conversationId` under the main one's `rootConversationId`.

const fs = require("fs");
const os = require("os");
const path = require("path");

const antigravity = require("../hooks/agents/antigravity");
const invocation = require("../hooks/agents/antigravity-invocation");
const agents = require("../hooks/agents");
const entry = require("../hooks/agent-hook");
const agentIo = require("../hooks/agent-io");

const ROOT = path.join(__dirname, "..");
const CONVERSATION = "21045527-e893-4cd5-8d78-f247932e1ea8";
const SUBAGENT = "21cff263-ab65-429c-bb29-39422ae2878d";
const PROJECT = "/repo/proj";
const ENV = { KHALA_API_KEY: "p4f_live_x", KHALA_URL: "https://khala.test", KHALA_PROJECT: "proj" };

/** A payload as Antigravity writes it: the common fields plus the event's own. */
const payload = (event, extra = {}) => ({
    hookEventName: event,
    conversationId: CONVERSATION,
    rootConversationId: CONVERSATION,
    workspacePaths: [PROJECT],
    cwd: PROJECT,
    transcriptPath: `/home/u/.gemini/antigravity-cli/brain/${CONVERSATION}/.system_generated/logs/transcript.jsonl`,
    modelName: "gemini-4-hydrogen-high",
    lastUserInput: "why does the read gate deny?",
    ...extra,
});
const call = (name, args, extra = {}) => ({ toolCall: { id: "call-1", name, args }, stepIdx: 3, ...extra });
/** What a real `node -e "require('./missing')"` returned in `result` (shortened stack). */
const FAILED = "Command exited with code 1.\n\nCommand output:\nnode:internal/modules/cjs/loader:1433\r\n  throw err;\r\n\r\nError: Cannot find module './missing'\r\n";
const sink = () => ({ data: "", write(text) { this.data += text; } });
const fakeModule = (answer) => {
    const module = { got: null };
    module.run = async (env, out, deps) => {
        module.got = JSON.parse(deps.input);
        if (answer) out.write(`${JSON.stringify(answer)}\n`);
    };
    return module;
};
const normalize = (p, event) => agentIo.normalizeEvent(p, antigravity, { event });

describe("antigravity adapter — registry and shapes", () => {
    it("is registered under the `--agent antigravity` name", () => {
        // Act / Assert
        expect(agents.antigravity).toBe(antigravity);
        expect(entry.adapterOf("antigravity")).toBe(antigravity);
        expect(antigravity.output).toEqual({ context: "inject", deny: "deny", mcpOutput: null, systemMessage: false });
    });

    it("names run_command and read_file as Bash and Read, and the Khala MCP tools as Claude Code's", () => {
        // Act / Assert
        expect(antigravity.toolName("run_command")).toBe("Bash");
        expect(antigravity.toolName("read_file")).toBe("Read");
        expect(antigravity.toolName("mcp_khala_get_context")).toBe("mcp__khala__get_context");
        expect(antigravity.toolName("mcp_github_get_context")).toBe("mcp_github_get_context");
        expect(antigravity.toolName("write_file")).toBe("write_file");
    });
});

describe("antigravity adapter — payloads as Claude Code events", () => {
    it("lays out the common fields: session, project, transcript and prompt", () => {
        // Act
        const event = normalize(payload("SessionStart"), "SessionStart");

        // Assert
        expect(event).toEqual({
            hook_event_name: "SessionStart",
            session_id: CONVERSATION,
            transcript_path: payload("x").transcriptPath,
            cwd: PROJECT,
            prompt: "why does the read gate deny?",
            source: "startup",
        });
    });

    it("takes the project from workspacePaths when the payload has no cwd", () => {
        // Arrange
        const p = payload("PreInvocation");
        delete p.cwd;

        // Act / Assert
        expect(normalize(p, "UserPromptSubmit").cwd).toBe(PROJECT);
    });

    it("reads a whole read_file as a whole Read, and a line range as a slice", () => {
        // Act
        const whole = normalize(payload("PreToolUse", call("read_file", { Path: `${PROJECT}/big.js` })), "PreToolUse");
        const slice = normalize(payload("PreToolUse", call("read_file", { Path: `${PROJECT}/big.js`, StartLine: 301, EndLine: 600 })), "PreToolUse");
        const bytes = normalize(payload("PreToolUse", call("read_file", { Path: `${PROJECT}/big.js`, ByteOffset: 4096 })), "PreToolUse");

        // Assert
        expect(whole.tool_name).toBe("Read");
        expect(whole.tool_input).toEqual({ file_path: `${PROJECT}/big.js` });
        expect(slice.tool_input).toEqual({ file_path: `${PROJECT}/big.js`, offset: 301, limit: 300 });
        expect(bytes.tool_input).toEqual({ file_path: `${PROJECT}/big.js`, offset: 1 });
    });

    it("reads run_command's CommandLine as Bash's command", () => {
        // Act
        const event = normalize(payload("PreToolUse", call("run_command", { CommandLine: "cat big.js", WaitMsBeforeAsync: 5000 })), "PreToolUse");

        // Assert
        expect(event.tool_name).toBe("Bash");
        expect(event.tool_input).toEqual({ command: "cat big.js" });
    });

    it("unwraps call_mcp_tool on the Khala server, with or without the plugin prefix, and leaves others alone", () => {
        // Arrange
        const args = (server) => ({ ServerName: server, ToolName: "get_context", Arguments: { query: "why?" } });

        // Act
        const khala = normalize(payload("PreToolUse", call("call_mcp_tool", args("khala"))), "PreToolUse");
        const prefixed = normalize(payload("PreToolUse", call("call_mcp_tool", args("khala-plugin_khala"))), "PreToolUse");
        const other = normalize(payload("PreToolUse", call("call_mcp_tool", args("github"))), "PreToolUse");

        // Assert
        expect(khala.tool_name).toBe("mcp__khala__get_context");
        expect(khala.tool_input).toEqual({ query: "why?" });
        expect(prefixed.tool_name).toBe("mcp__khala__get_context");
        expect(other.tool_name).toBe("call_mcp_tool");
        expect(other.tool_input).toEqual(args("github"));
    });

    it("turns a command that exited non-zero into PostToolUseFailure, from `result` and not the empty `error`", () => {
        // Act
        const event = normalize(payload("PostToolUse", call("run_command", { CommandLine: "node -e x" }, { error: "", result: FAILED })), "PostToolUse");

        // Assert
        expect(event.hook_event_name).toBe("PostToolUseFailure");
        expect(event.error).toBe("exit code 1\nnode:internal/modules/cjs/loader:1433\n  throw err;\n\nError: Cannot find module './missing'");
        expect(event.tool_response.stdout).toContain("Cannot find module './missing'");
    });

    it("leaves a command that exited 0 as PostToolUse, with its output and no error", () => {
        // Act
        const ok = normalize(payload("PostToolUse", call("run_command", { CommandLine: "ls" }, { error: "", result: "Command exited with code 0.\n\nCommand output:\na.js\r\n" })), "PostToolUse");
        const odd = normalize(payload("PostToolUse", call("run_command", { CommandLine: "ls" }, { error: "", result: "The tool's output was truncated." })), "PostToolUse");

        // Assert
        expect(ok.hook_event_name).toBe("PostToolUse");
        expect(ok).not.toHaveProperty("error");
        expect(ok.tool_response).toEqual({ stdout: "a.js", stderr: "" });
        expect(odd.hook_event_name).toBe("PostToolUse");
        expect(odd.tool_response).toEqual({ stdout: "The tool's output was truncated.", stderr: "" });
    });

    it("reads a command that failed with no output as its exit code alone", () => {
        // Act
        const event = normalize(payload("PostToolUse", { ...call("run_command", { CommandLine: "false" }), result: "Command exited with code 1.\n\nCommand output:\n", error: "" }), "PostToolUse");

        // Assert
        expect(event).toMatchObject({ hook_event_name: "PostToolUseFailure", error: "exit code 1" });
    });

    it("keeps the tool's own failure in `error`", () => {
        // Act
        const event = normalize(payload("PostToolUse", call("run_command", { CommandLine: "x" }, { error: "sandbox refused" })), "PostToolUseFailure");

        // Assert
        expect(event.error).toBe("sandbox refused");
    });

    it("marks a subagent's conversation with agent_id, and not the main one", () => {
        // Act
        const sub = normalize(payload("PreToolUse", { conversationId: SUBAGENT, ...call("read_file", { Path: "/x" }) }), "PreToolUse");
        const main = normalize(payload("PreToolUse", call("read_file", { Path: "/x" })), "PreToolUse");

        // Assert
        expect(sub.agent_id).toBe(SUBAGENT);
        expect(sub.session_id).toBe(CONVERSATION);
        expect(main).not.toHaveProperty("agent_id");
        expect(main.session_id).toBe(CONVERSATION);
    });
});

describe("antigravity adapter — answers in Antigravity's format", () => {
    it("says a denial as `decision: deny` with the reason for the model", () => {
        // Act
        const answer = agentIo.formatOutput({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: "Map of big.js" } }, antigravity);

        // Assert
        expect(answer).toEqual({ decision: "deny", reason: "Map of big.js" });
    });

    it("injects context as a system step", () => {
        // Act
        const answer = agentIo.formatOutput({ hookSpecificOutput: { hookEventName: "SessionStart", additionalContext: "Khala memory" } }, antigravity);

        // Assert
        expect(answer).toEqual({ injectSteps: [{ systemMessage: { systemMessage: "Khala memory" } }] });
    });

    it("hands the session-start context through agent-hook", async () => {
        // Arrange
        const module = fakeModule({ hookSpecificOutput: { hookEventName: "SessionStart", additionalContext: "Khala memory" } });

        // Act
        const answer = await entry.run(["session-start", "--agent", "antigravity", "--event", "SessionStart"], ENV, sink(), {
            input: JSON.stringify(payload("SessionStart")),
            modules: { "session-start": module },
        });

        // Assert
        expect(module.got).toMatchObject({ hook_event_name: "SessionStart", session_id: CONVERSATION, cwd: PROJECT, source: "startup" });
        expect(answer).toEqual({ injectSteps: [{ systemMessage: { systemMessage: "Khala memory" } }] });
    });
});

describe("antigravity adapter — the real subagent start", () => {
    it("hands a subagent the context the main conversation got at its start", async () => {
        // Arrange: what session start recorded for the main conversation
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), "khala-agy-ctx-"));
        const env = { ...ENV, KHALA_CREDENTIALS_FILE: path.join(dir, "credentials") };
        const sessionContext = require("../hooks/session-context");
        const contextStore = { loadSessionContext: (id) => sessionContext.loadSessionContext(id, { dir }) };
        sessionContext.saveSessionContext(CONVERSATION, "Khala memory of the main conversation", { dir });
        const subagentStart = require("../hooks/subagent-start");
        const module = { run: (e, out, deps) => subagentStart.run(e, out, { ...deps, contextStore }) };

        // Act
        const answer = await entry.run(["subagent-start", "--agent", "antigravity", "--event", "SubagentStart"], env, sink(), {
            input: JSON.stringify(payload("SessionStart", { conversationId: SUBAGENT })),
            modules: { "subagent-start": module },
        });

        // Assert
        expect(answer).toEqual({ injectSteps: [{ systemMessage: { systemMessage: expect.stringContaining("Khala memory of the main conversation") } }] });
        fs.rmSync(dir, { recursive: true, force: true });
    });
});

describe("antigravity adapter — Prism with the real read gate", () => {
    const SUITE_FETCH = global.fetch;
    let dir;

    beforeEach(() => {
        dir = fs.mkdtempSync(path.join(os.tmpdir(), "khala-agy-"));
        const lines = Array.from({ length: 1200 }, (_, i) => `export function handler${i}(input) { return input + ${i}; }`);
        fs.writeFileSync(path.join(dir, "big.js"), `${lines.join("\n")}\n`);
        global.fetch = jest.fn(async () => ({ ok: true, status: 200, json: async () => ({ data: [] }) }));
    });
    afterEach(() => {
        global.fetch = SUITE_FETCH;
        fs.rmSync(dir, { recursive: true, force: true });
    });
    const input = (args, extra = {}) => {
        const id = `c-${process.pid}-${Math.random()}`;
        return JSON.stringify(payload("PreToolUse", { cwd: dir, workspacePaths: [dir], conversationId: id, rootConversationId: id, ...call("read_file", args), ...extra }));
    };

    it("denies a whole read_file of a large file with its map", async () => {
        // Act
        const answer = await entry.run(["read-gate", "--agent", "antigravity", "--event", "PreToolUse"], ENV, sink(), { input: input({ Path: path.join(dir, "big.js") }) });

        // Assert
        expect(answer).toEqual({ decision: "deny", reason: expect.stringContaining("Map of big.js") });
    });

    it("lets a line range and a subagent's whole read through", async () => {
        // Arrange
        const file = path.join(dir, "big.js");

        // Act
        const slice = await entry.run(["read-gate", "--agent", "antigravity", "--event", "PreToolUse"], ENV, sink(), { input: input({ Path: file, StartLine: 1, EndLine: 300 }) });
        const sub = await entry.run(["read-gate", "--agent", "antigravity", "--event", "PreToolUse"], ENV, sink(), { input: input({ Path: file }, { rootConversationId: "main" }) });

        // Assert
        expect(slice).toBeNull();
        expect(sub).toBeNull();
    });
});

describe("antigravity adapter — transcript", () => {
    const steps = [
        { step_index: 0, type: "USER_INPUT", created_at: "2026-12-08T20:07:11Z", content: "<USER_REQUEST>\nWhy?\n</USER_REQUEST>\n<ADDITIONAL_METADATA>x</ADDITIONAL_METADATA>" },
        { step_index: 1, type: "SYSTEM_MESSAGE", created_at: "2026-12-08T20:07:13Z", content: "The following system message was injected by a SessionStart hook: Khala memory" },
        { step_index: 2, type: "PLANNER_RESPONSE", created_at: "2026-12-08T20:07:13Z", model: "gemini-4-hydrogen-high", input_tokens: 12016, cache_read_tokens: 0, output_tokens: 528, tool_calls: [{}] },
        { step_index: 3, type: "GENERIC", created_at: "2026-12-08T20:07:19Z", content: "Command exited with code 0." },
        { step_index: 4, type: "PLANNER_RESPONSE", created_at: "2026-12-08T20:07:35Z", model: "gemini-4-hydrogen-high", input_tokens: 4211, cache_read_tokens: 42099, output_tokens: 2621, content: "Because the file is large." },
    ];
    const jsonl = `${steps.map((s) => JSON.stringify(s)).join("\n")}\nnot json\n`;

    it("keeps the person's requests and the model's answers, not the injected context nor the tools", () => {
        // Act / Assert
        expect(antigravity.transcriptText(jsonl)).toBe("user: Why?\n\nassistant: Because the file is large.");
        expect(antigravity.transcriptText("")).toBe("");
    });

    it("reads each model request's usage, input without cache", () => {
        // Act
        const usage = antigravity.transcriptUsage(jsonl);

        // Assert
        expect(usage).toEqual([
            { key: "step-2", date: "2026-12-08", model: "gemini-4-hydrogen-high", meters: { inputTokens: 12016, cacheWrite5mTokens: 0, cacheWrite1hTokens: 0, cacheReadTokens: 0, outputTokens: 528 } },
            { key: "step-4", date: "2026-12-08", model: "gemini-4-hydrogen-high", meters: { inputTokens: 4211, cacheWrite5mTokens: 0, cacheWrite1hTokens: 0, cacheReadTokens: 42099, outputTokens: 2621 } },
        ]);
    });

    it("skips a request with no model or date", () => {
        // Arrange
        const broken = JSON.stringify({ step_index: 9, type: "PLANNER_RESPONSE", input_tokens: 5 });

        // Act / Assert
        expect(antigravity.transcriptUsage(broken)).toEqual([]);
    });
});

describe("antigravity invocation hooks", () => {
    let calls;
    const answers = {};
    const runHook = async (argv, env, out, deps) => {
        calls.push({ hook: argv[0], event: argv[4], input: JSON.parse(deps.input) });
        const text = answers[argv[0]];
        if (text) out.write(`${JSON.stringify({ injectSteps: [{ systemMessage: { systemMessage: text } }] })}\n`);
        return null;
    };
    const run = (mode, p) => invocation.main(mode, { input: JSON.stringify(p), env: process.env, out: sink(), runHook });
    const step = (text) => ({ systemMessage: { systemMessage: text } });

    beforeEach(() => {
        calls = [];
        for (const key of Object.keys(answers)) delete answers[key];
    });
    afterEach(() => fs.rmSync(invocation.statePath(CONVERSATION, process.env), { force: true }));

    it("start: session-start for a conversation, subagent-start for a subagent's", async () => {
        // Arrange
        answers["session-start"] = "Khala memory";

        // Act
        const main = await run("start", payload("SessionStart"));
        await run("start", payload("SessionStart", { conversationId: SUBAGENT }));

        // Assert
        expect(main).toEqual({ injectSteps: [step("Khala memory")] });
        expect(calls.map((c) => [c.hook, c.event])).toEqual([
            ["session-start", "SessionStart"],
            ["subagent-start", "SubagentStart"],
        ]);
    });

    it("pre: answers a new prompt once, not each model request of the same turn", async () => {
        // Arrange
        answers["prompt-context"] = "snippets";
        answers["memory-answer"] = "the fact";

        // Act
        const first = await run("pre", payload("PreInvocation"));
        const again = await run("pre", payload("PreInvocation"));
        const next = await run("pre", payload("PreInvocation", { lastUserInput: "and now?" }));

        // Assert
        expect(first).toEqual({ injectSteps: [step("snippets"), step("the fact")] });
        expect(again).toBeNull();
        expect(next).toEqual({ injectSteps: [step("snippets"), step("the fact")] });
        expect(calls.map((c) => c.hook)).toEqual(["prompt-context", "memory-answer", "prompt-context", "memory-answer"]);
    });

    it("post keeps the error notice and the next pre delivers it once", async () => {
        // Arrange
        await run("pre", payload("PreInvocation"));
        answers["error-recall"] = "this failed before: install the module";
        const failed = payload("PostToolUse", call("run_command", { CommandLine: "node x" }, { error: "", result: FAILED }));

        // Act
        const posted = await run("post", failed);
        const delivered = await run("pre", payload("PreInvocation"));
        const after = await run("pre", payload("PreInvocation"));

        // Assert
        expect(posted).toBeNull();
        expect(calls.find((c) => c.hook === "error-recall").event).toBe("PostToolUse");
        expect(delivered).toEqual({ injectSteps: [step("this failed before: install the module")] });
        expect(after).toBeNull();
    });

    it("keeps a notice that arrives while pre is still answering a new prompt", async () => {
        // Arrange: the prompt's context is slow, and a command fails meanwhile
        let release;
        const slow = new Promise((resolve) => (release = resolve));
        const slowHook = async (argv, env, out, deps) => {
            if (argv[0] === "prompt-context") await slow;
            return runHook(argv, env, out, deps);
        };
        answers["error-recall"] = "this failed before";
        const failed = payload("PostToolUse", call("run_command", { CommandLine: "node x" }, { error: "", result: FAILED }));

        // Act
        const answering = invocation.main("pre", { input: JSON.stringify(payload("PreInvocation")), env: process.env, out: sink(), runHook: slowHook });
        await run("post", failed);
        release();
        const first = await answering;
        const next = await run("pre", payload("PreInvocation"));

        // Assert: delivered once, by one of the two
        const delivered = [first, next].filter(Boolean).flatMap((answer) => answer.injectSteps);
        expect(delivered).toEqual([step("this failed before")]);
    });

    it("keeps the notice of each of several failed commands, and leaves no lock behind", async () => {
        // Arrange
        await run("pre", payload("PreInvocation"));
        answers["error-recall"] = "this failed before";
        const failed = payload("PostToolUse", call("run_command", { CommandLine: "node x" }, { error: "", result: FAILED }));

        // Act
        await Promise.all([run("post", failed), run("post", failed), run("post", failed)]);
        const delivered = await run("pre", payload("PreInvocation"));

        // Assert
        expect(delivered.injectSteps).toHaveLength(3);
        expect(fs.existsSync(`${invocation.statePath(CONVERSATION, process.env)}.lock`)).toBe(false);
    });

    it("post names the tool's own failure PostToolUseFailure", async () => {
        // Act
        await run("post", payload("PostToolUse", call("run_command", { CommandLine: "x" }, { error: "refused" })));

        // Assert
        expect(calls[0]).toMatchObject({ hook: "error-recall", event: "PostToolUseFailure" });
    });

    it("stays silent on an unknown mode, a payload without conversation, or one that is not JSON", async () => {
        // Act
        const unknown = await run("other", payload("PreInvocation"));
        const anonymous = await run("pre", { hookEventName: "PreInvocation", lastUserInput: "x" });
        const broken = await invocation.main("pre", { input: "{", out: sink(), runHook });

        // Assert
        expect(unknown).toBeNull();
        expect(anonymous).toBeNull();
        expect(broken).toBeNull();
        expect(calls).toEqual([]);
    });

    it("stays silent when a hook fails", async () => {
        // Arrange
        const failing = async () => {
            throw new Error("boom");
        };

        // Act
        const answer = await invocation.main("start", { input: JSON.stringify(payload("SessionStart")), out: sink(), runHook: failing });

        // Assert
        expect(answer).toBeNull();
    });
});

describe("antigravity hooks template (hooks/agents/antigravity.hooks.json)", () => {
    const template = JSON.parse(fs.readFileSync(path.join(ROOT, "hooks/agents/antigravity.hooks.json"), "utf8"));
    const commands = Object.values(template.khala).flatMap((entries) => entries.flatMap((e) => (e.hooks ? e.hooks : [e])).map((h) => h.command));

    it("uses only Antigravity's events, in one named group", () => {
        // Act / Assert
        expect(Object.keys(template)).toEqual(["khala"]);
        expect(Object.keys(template.khala).sort()).toEqual(["PostToolUse", "PreInvocation", "PreToolUse", "SessionStart", "Stop"]);
    });

    it("runs scripts that exist, from ${PLUGIN_ROOT}, with the antigravity adapter", () => {
        // Act / Assert
        for (const command of commands) {
            const script = /\$\{PLUGIN_ROOT\}\/([^"]+)"/.exec(command)[1];
            expect(fs.existsSync(path.join(ROOT, script))).toBe(true);
            if (script === "hooks/agent-hook.js") expect(command).toContain("--agent antigravity");
        }
    });

    it("watches only the shell and the reader", () => {
        // Act / Assert
        expect(template.khala.PreToolUse[0].matcher).toBe("^(run_command|read_file)$");
        expect(template.khala.PostToolUse[0].matcher).toBe("^run_command$");
    });
});
