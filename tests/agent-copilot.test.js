"use strict";

// Tests for the GitHub Copilot adapter (rule 05, AAA). The payloads follow
// docs.github.com/en/copilot/reference/hooks-reference (read 2026-12-08): the PascalCase alias
// hands snake_case fields (`session_id`, an ISO `timestamp`, `cwd`, `tool_name` with Claude Code's
// name in PreToolUse, `tool_input` parsed, `tool_result: { result_type, text_result_for_llm }`,
// `error` as a string, `transcript_path`); `subagentStart` has no alias and comes in camelCase
// (`sessionId`, a timestamp in ms, `transcriptPath`, `agentName`). The `view` and `bash` arguments
// are not documented: `path` and `command` are the adapter's guess. The events.jsonl lines follow
// the generated session-events.ts of github/copilot-sdk. No real `copilot` run backs them.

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
const ENV = { KHALA_API_KEY: "p4f_live_x", KHALA_URL: "https://khala.test", KHALA_PROJECT: "proj" };

/** A payload of the PascalCase alias: the fields every event carries, plus the event's own. */
const payload = (event, extra = {}) => ({ hook_event_name: event, session_id: SESSION, timestamp: "2026-12-08T17:02:11.418Z", cwd: CWD, ...extra });
const bash = (command, extra = {}) => ({ tool_name: "Bash", tool_input: { command, description: "Run it" }, ...extra });
const view = (input) => ({ tool_name: "Read", tool_input: input });
const result = (text) => ({ tool_result: { result_type: "success", text_result_for_llm: text } });
/** subagentStart's camelCase payload (no PascalCase alias). */
const subagentStart = { sessionId: SESSION, timestamp: 1765213331418, cwd: CWD, transcriptPath: TRANSCRIPT, agentName: "explore", agentDisplayName: "Explore" };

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
    it("is registered under the `--agent copilot` name, with top-level answers and no usage", () => {
        // Act / Assert
        expect(agents.copilot).toBe(copilot);
        expect(entry.adapterOf("copilot")).toBe(copilot);
        expect(copilot.output).toEqual({ context: "flat", deny: "flat", mcpOutput: null, systemMessage: false });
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

    it("hands Prism a view's file under `file_path`, and nothing when an argument is unknown", () => {
        // Act / Assert
        expect(copilot.toolInput("Read", { path: "/a.js" })).toEqual({ file_path: "/a.js" });
        expect(copilot.toolInput("Read", { file_path: "/a.js", offset: 10, limit: 20 })).toEqual({ file_path: "/a.js", offset: 10, limit: 20 });
        expect(copilot.toolInput("Read", { file_path: "/a.js", path: "/b.js" })).toEqual({ file_path: "/a.js" });
        expect(copilot.toolInput("Read", { path: ["/a.js"] })).toEqual({});
        expect(copilot.toolInput("Read", { path: "/a.js", view_range: [1, 40] })).toEqual({});
        expect(copilot.toolInput("Bash", { command: "ls", description: "List" })).toEqual({ command: "ls", description: "List" });
    });

    it("turns the shell's tool_result into Claude Code's Bash shape and leaves other answers alone", () => {
        // Act / Assert
        expect(copilot.toolResponse("Bash", { result_type: "success", text_result_for_llm: "ok\n" })).toEqual({ stdout: "ok\n", stderr: "" });
        expect(copilot.toolResponse("Bash", { result_type: "success" })).toEqual({ result_type: "success" });
        expect(copilot.toolResponse("Bash", null)).toBeNull();
        expect(copilot.toolResponse("Read", { result_type: "success", text_result_for_llm: "x" })).toEqual({ result_type: "success", text_result_for_llm: "x" });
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
        expect(event).toEqual({ hook_event_name: "SubagentStart", session_id: SESSION, transcript_path: TRANSCRIPT, cwd: CWD });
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

    it("leaves an MCP rewrite out: the docs do not say modifiedResult reaches MCP tools", () => {
        // Act
        const mcp = agentIo.formatOutput({ hookSpecificOutput: { hookEventName: "PostToolUse", updatedMCPToolOutput: [{ type: "text", text: "x" }] } }, copilot);

        // Assert
        expect(mcp).toBeNull();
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
        expect(Object.keys(file.hooks).sort()).toEqual(["PostToolUse", "PostToolUseFailure", "PreCompact", "PreToolUse", "SessionStart", "Stop", "subagentStart"]);
        expect(Object.keys(file.hooks).every((event) => COPILOT_EVENTS.includes(event))).toBe(true);
    });

    it("every hook runs agent-hook.js for the copilot adapter, with a hook it knows", () => {
        // Act
        const all = handlers();

        // Assert
        expect(all.length).toBe(7);
        for (const { hook } of all) {
            const match = /^node "\$\{PLUGIN_ROOT\}\/hooks\/agent-hook\.js" ([a-z-]+) --agent copilot( --event [A-Za-z]+)?$/.exec(hook.command);
            expect(match).not.toBeNull();
            expect(entry.HOOKS).toHaveProperty(match[1]);
            expect(hook.type).toBe("command");
            expect(hook.timeoutSec).toBeLessThanOrEqual(10);
        }
        expect(all.map((h) => h.hook.command).join("\n")).not.toMatch(/prompt-context|memory-answer|mcp-freshness|usage/);
    });

    it("captures on Stop and PreCompact, and gives subagentStart the event its camelCase payload lacks", () => {
        // Act
        const commandOf = (event) => handlers().find((h) => h.event === event).hook.command;

        // Assert
        expect(commandOf("Stop")).toContain(" capture --agent copilot");
        expect(commandOf("PreCompact")).toContain(" capture --agent copilot");
        expect(commandOf("subagentStart")).toContain("subagent-start --agent copilot --event SubagentStart");
        expect(commandOf("PostToolUse")).toContain("--event PostToolUse");
    });

    it("Prism looks only at Bash and Read, and the recall on success only at the shell", () => {
        // Act
        const pre = matcherOf("PreToolUse");
        const post = matcherOf("PostToolUse");

        // Assert
        expect(["Bash", "Read"].every((tool) => pre.test(tool))).toBe(true);
        expect(["Readme", "view", "Write", "Edit", "Grep"].some((tool) => pre.test(tool))).toBe(false);
        expect(["Bash", "bash", "powershell"].every((tool) => post.test(tool))).toBe(true);
        expect(["view", "Read", "bash_session"].some((tool) => post.test(tool))).toBe(false);
    });

    it("leaves no Copilot plugin manifest or hooks file where Copilot CLI or Devin would pick one up", () => {
        // Act / Assert
        for (const file of [".plugin", "plugin.json", "hooks.json", ".github/plugin", ".github/hooks", ".github/copilot"]) {
            expect(fs.existsSync(path.join(ROOT, file))).toBe(false);
        }
    });
});
