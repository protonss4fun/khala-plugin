"use strict";

// Tests for the Codex adapter and the pieces it brought to the agent core (rule 05, AAA). The
// payloads are the ones a real `codex exec` (codex-cli 0.144.6) handed its hooks on 2026-12-08,
// with the paths shortened; PostModelRequest, which that version does not send, follows the schema
// in openai/codex (codex-rs/hooks/schema/generated/model-request.command.input.schema.json).

const fs = require("fs");
const os = require("os");
const path = require("path");

const codex = require("../hooks/agents/codex");
const agents = require("../hooks/agents");
const entry = require("../hooks/agent-hook");
const agentIo = require("../hooks/agent-io");
const agentCapture = require("../hooks/agent-capture");
const agentUsage = require("../hooks/agent-usage");
const sessionUsage = require("../hooks/session-usage");

const ROOT = path.join(__dirname, "..");
const SESSION = "01a2567a-ca19-79f1-9511-f86042536b73";
const TRANSCRIPT = "/home/dev/.codex/sessions/2026/12/08/rollout-2026-12-08T13-26-57-01a2567a.jsonl";
const CWD = "/repo/proj";
// Random session ids: with the memory control group on, one in ten would get no memory (memory-arm.js).
const ENV = { KHALA_MEMORY_CONTROL: "0", KHALA_API_KEY: "p4f_live_x", KHALA_URL: "https://khala.test", KHALA_PROJECT: "proj" };

/** A payload as Codex sends it: the fields every event carries, plus the event's own. */
const payload = (event, extra = {}) => ({
    session_id: SESSION,
    transcript_path: TRANSCRIPT,
    cwd: CWD,
    hook_event_name: event,
    model: "gpt-5.5",
    permission_mode: "bypassPermissions",
    ...extra,
});
const turn = { turn_id: "01a2567a-ca7e-7012-80fe-fa18214cdb60" };
const bash = (command, response) => ({ ...turn, tool_name: "Bash", tool_input: { command }, tool_use_id: "call_0", ...(response === undefined ? {} : { tool_response: response }) });
const modelRequest = (usage, extra = {}) =>
    payload("PostModelRequest", {
        ...turn,
        thread_id: SESSION,
        request_id: "req-1",
        attempt_number: 1,
        kind: "sampling",
        status: "completed",
        error: null,
        response_id: "resp_1",
        token_usage: usage,
        ...extra,
    });
// The example of codex-rs/codex-api (sse/responses.rs): input counts the cache reads and writes.
const USAGE = { input_tokens: 100, cached_input_tokens: 40, cache_write_input_tokens: 60, output_tokens: 10, reasoning_output_tokens: 5, total_tokens: 110 };

// Lines of a real rollout, abridged: the conversation is in the `event_msg` lines.
const ROLLOUT = [
    JSON.stringify({ timestamp: "2026-12-08T16:26:57.581Z", type: "session_meta", payload: { id: SESSION, cwd: CWD, base_instructions: { text: "You are Codex" } } }),
    JSON.stringify({ timestamp: "2026-12-08T16:26:57.600Z", type: "response_item", payload: { type: "message", role: "developer", content: [{ type: "input_text", text: "Khala memory — observations" }] } }),
    JSON.stringify({ timestamp: "2026-12-08T16:26:57.610Z", type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: "<environment_context>" }] } }),
    JSON.stringify({ timestamp: "2026-12-08T16:26:57.667Z", type: "event_msg", payload: { type: "user_message", message: "Read big.js please", images: [] } }),
    JSON.stringify({ timestamp: "2026-12-08T16:26:57.700Z", type: "response_item", payload: { type: "function_call", name: "exec_command", arguments: "{\"cmd\":\"cat big.js\"}", call_id: "call_0" } }),
    JSON.stringify({ timestamp: "2026-12-08T16:26:57.828Z", type: "event_msg", payload: { type: "token_count", info: { last_token_usage: { input_tokens: 100 } } } }),
    JSON.stringify({ timestamp: "2026-12-08T16:26:58.007Z", type: "event_msg", payload: { type: "agent_message", message: "  The file has 400 functions.  ", phase: null } }),
    JSON.stringify({ timestamp: "2026-12-08T16:26:58.008Z", type: "event_msg", payload: { type: "agent_message", message: "" } }),
    '{"timestamp":"2026-12-08T16:26:58.010Z","type":"event_msg","payload":{"type":"user_message","message":"cut',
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
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "khala-codex-"));
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

describe("codex adapter — registry and shapes", () => {
    it("is registered under the `--agent codex` name", () => {
        // Act / Assert
        expect(agents.codex).toBe(codex);
        expect(entry.adapterOf("codex")).toBe(codex);
        expect(codex.output).toEqual({ context: "nested", deny: "nested", mcpOutput: null, systemMessage: false });
    });

    it("turns a shell's output string into Claude Code's Bash shape and leaves other answers alone", () => {
        // Act / Assert
        expect(codex.toolResponse("Bash", "ls: x: No such file or directory\n")).toEqual({ stdout: "ls: x: No such file or directory\n", stderr: "" });
        expect(codex.toolResponse("mcp__khala__search_memory", [{ type: "text", text: "a" }])).toEqual([{ type: "text", text: "a" }]);
        expect(codex.toolResponse("Bash", { stdout: "x" })).toEqual({ stdout: "x" });
    });

    it("counts input without the cache, as the usage report does", () => {
        // Act / Assert
        expect(codex.tokenUsage(USAGE)).toEqual({ inputTokens: 0, cacheWrite5mTokens: 60, cacheWrite1hTokens: 0, cacheReadTokens: 40, outputTokens: 10 });
        expect(codex.tokenUsage({ input_tokens: 1200.7, cached_input_tokens: 200, output_tokens: -3 })).toEqual({
            inputTokens: 1000, cacheWrite5mTokens: 0, cacheWrite1hTokens: 0, cacheReadTokens: 200, outputTokens: 0,
        });
        expect(codex.tokenUsage(null)).toBeNull();
        expect(codex.tokenUsage("100")).toBeNull();
    });
});

describe("codex adapter — transcriptText (rollout JSONL)", () => {
    it("keeps only what the person typed and what the agent answered", () => {
        // Act
        const text = codex.transcriptText(ROLLOUT);

        // Assert
        expect(text).toBe("user: Read big.js please\n\nassistant: The file has 400 functions.");
    });

    it("reads nothing out of an empty or foreign input", () => {
        // Act / Assert
        expect(codex.transcriptText("")).toBe("");
        expect(codex.transcriptText(undefined)).toBe("");
        expect(codex.transcriptText('{"type":"event_msg","payload":{"type":"user_message","message":7}}')).toBe("");
        expect(codex.transcriptText('{"type":"response_item","payload":{"type":"user_message","message":"event_msg"}}')).toBe("");
    });
});

describe("codex adapter — normalizeEvent", () => {
    it("hands the hooks Codex's shell call as Claude Code's Bash event", () => {
        // Act
        const event = agentIo.normalizeEvent(payload("PostToolUse", bash("ls /nope", "ls: /nope: No such file or directory\n")), codex);

        // Assert
        expect(event).toEqual({
            hook_event_name: "PostToolUse",
            session_id: SESSION,
            transcript_path: TRANSCRIPT,
            cwd: CWD,
            model: "gpt-5.5",
            tool_name: "Bash",
            tool_input: { command: "ls /nope" },
            tool_response: { stdout: "ls: /nope: No such file or directory\n", stderr: "" },
        });
    });

    it("keeps a model request's usage and ids, and drops them when they are not what the schema says", () => {
        // Act
        const kept = agentIo.normalizeEvent(modelRequest(USAGE), codex);
        const dropped = agentIo.normalizeEvent(modelRequest("x", { request_id: 1, response_id: null, attempt_number: "1", model: 5 }), codex);

        // Assert
        expect(kept).toMatchObject({ hook_event_name: "PostModelRequest", model: "gpt-5.5", token_usage: USAGE, request_id: "req-1", response_id: "resp_1", attempt_number: 1 });
        expect(dropped).not.toHaveProperty("token_usage");
        expect(dropped).not.toHaveProperty("request_id");
        expect(dropped).not.toHaveProperty("response_id");
        expect(dropped).not.toHaveProperty("attempt_number");
        expect(dropped).not.toHaveProperty("model");
    });
});

describe("codex adapter — the hooks through agent-hook", () => {
    it("gives the model the session-start context and leaves the person's summary out", async () => {
        // Arrange
        const module = fakeModule({ systemMessage: "\u001b[1mKhala\u001b[0m 3 observations", hookSpecificOutput: { hookEventName: "SessionStart", additionalContext: "Khala memory" } });
        const out = sink();

        // Act
        const answer = await entry.run(["session-start", "--agent", "codex"], ENV, out, { input: JSON.stringify(payload("SessionStart", { source: "startup" })), modules: { "session-start": module } });

        // Assert
        expect(module.got).toEqual({ hook_event_name: "SessionStart", session_id: SESSION, transcript_path: TRANSCRIPT, cwd: CWD, source: "startup", model: "gpt-5.5" });
        expect(answer).toEqual({ hookSpecificOutput: { hookEventName: "SessionStart", additionalContext: "Khala memory" } });
        expect(JSON.parse(out.data)).toEqual(answer);
    });

    it("gives a subagent and each prompt their context in Codex's nest", async () => {
        // Arrange
        const subagent = fakeModule({ hookSpecificOutput: { hookEventName: "SubagentStart", additionalContext: "same as the session" } });
        const prompt = fakeModule({ hookSpecificOutput: { hookEventName: "UserPromptSubmit", additionalContext: "the fact that covers it" } });
        const subPayload = payload("SubagentStart", { ...turn, agent_id: "a1", agent_type: "explorer" });

        // Act
        const sub = await entry.run(["subagent-start", "--agent", "codex"], ENV, sink(), { input: JSON.stringify(subPayload), modules: { "subagent-start": subagent } });
        const ask = await entry.run(["memory-answer", "--agent", "codex"], ENV, sink(), { input: JSON.stringify(payload("UserPromptSubmit", { ...turn, prompt: "why?" })), modules: { "memory-answer": prompt } });

        // Assert
        expect(subagent.got).toMatchObject({ hook_event_name: "SubagentStart", agent_id: "a1", session_id: SESSION });
        expect(sub).toEqual({ hookSpecificOutput: { hookEventName: "SubagentStart", additionalContext: "same as the session" } });
        expect(prompt.got).toMatchObject({ hook_event_name: "UserPromptSubmit", prompt: "why?" });
        expect(ask).toEqual({ hookSpecificOutput: { hookEventName: "UserPromptSubmit", additionalContext: "the fact that covers it" } });
    });

    it("leaves an MCP answer as it came: Codex fails a hook that rewrites it", async () => {
        // Arrange
        const module = fakeModule({ hookSpecificOutput: { hookEventName: "PostToolUse", updatedMCPToolOutput: [{ type: "text", text: "fresh only" }] } });

        // Act
        const answer = await entry.run(["mcp-freshness", "--agent", "codex"], ENV, sink(), {
            input: JSON.stringify(payload("PostToolUse", { tool_name: "mcp__khala__search_memory", tool_input: { query: "x" }, tool_response: [{ type: "text", text: "all" }] })),
            modules: { "mcp-freshness": module },
        });

        // Assert
        expect(answer).toBeNull();
    });
});

describe("codex adapter — Prism and the error recall, with the real hooks", () => {
    const SUITE_FETCH = global.fetch;
    afterEach(() => {
        global.fetch = SUITE_FETCH;
    });

    it("denies `cat` of a large file and hands the model its map in Codex's deny", async () => {
        // Arrange
        const lines = Array.from({ length: 1200 }, (_, i) => `export function handler${i}(input) { return input + ${i}; }`);
        fs.writeFileSync(path.join(dir, "big.js"), `${lines.join("\n")}\n`);
        global.fetch = jest.fn(async () => ({ ok: true, status: 200, json: async () => ({ data: [] }) }));
        const input = JSON.stringify(payload("PreToolUse", { ...bash("cat big.js"), cwd: dir, session_id: `prism-${process.pid}-${Date.now()}` }));

        // Act
        const answer = await entry.run(["read-gate", "--agent", "codex"], ENV, sink(), { input });

        // Assert
        expect(answer.hookSpecificOutput).toMatchObject({ hookEventName: "PreToolUse", permissionDecision: "deny" });
        expect(answer.hookSpecificOutput.permissionDecisionReason).toContain("Map of big.js");
    });

    it("recalls the fix of a failure a piped test printed, from Codex's output string", async () => {
        // Arrange
        const hit = { type: "bugfix", title: "add() returned 3", text: "Return a + b", score: 0.92, filesModified: ["src/add.js"] };
        global.fetch = jest.fn(async () => ({ ok: true, status: 200, json: async () => ({ data: [hit] }) }));
        const output = "> test\n> node test.js\n\nTypeError: expected 2 but got 3\n    at Object.<anonymous> (test.js:1:7)\n";
        const input = JSON.stringify(payload("PostToolUse", { ...bash("npm test 2>&1 | head -12", output), session_id: `recall-${process.pid}-${Date.now()}` }));

        // Act
        const answer = await entry.run(["error-recall", "--agent", "codex"], { ...ENV, KHALA_ERROR_RECALL: "1" }, sink(), { input });

        // Assert
        expect(JSON.parse(global.fetch.mock.calls[0][1].body).query).toBe("Bash:npm: TypeError: expected 2 but got 3");
        expect(answer.hookSpecificOutput.hookEventName).toBe("PostToolUse");
        expect(answer.hookSpecificOutput.additionalContext).toContain("this error (Bash:npm) has been seen in this project before");
    });
});

describe("codex adapter — silence", () => {
    it.each(["session-start", "subagent-start", "prompt-context", "memory-answer", "read-gate", "error-recall", "capture", "usage"])(
        "%s writes nothing and starts nothing without a credential",
        async (hook) => {
            // Arrange
            const out = sink();
            const dispatch = jest.fn();
            const usage = jest.fn(agentUsage.handle);
            const input = JSON.stringify(payload("PostToolUse", { ...bash("npm test | tail", "FAIL x"), cwd: dir, prompt: "why?", source: "startup" }));

            // Act
            const answer = await entry.run([hook, "--agent", "codex"], { KHALA_ERROR_RECALL: "1" }, out, { input, dispatch, usage });

            // Assert
            expect(answer).toBeNull();
            expect(out.data).toBe("");
            expect(dispatch).not.toHaveBeenCalled();
            if (hook === "usage") expect(usage.mock.results[0].value).toBe(false);
        },
    );

    it("stays silent on a payload that is not JSON", async () => {
        // Arrange
        const module = fakeModule({ hookSpecificOutput: { hookEventName: "SessionStart", additionalContext: "x" } });

        // Act
        const answer = await entry.run(["read-gate", "--agent", "codex"], ENV, sink(), { input: "not json", modules: { "read-gate": fakeModule(null) } });
        const broken = await entry.run(["session-start", "--agent", "codex"], ENV, sink(), {
            input: "{}",
            modules: { "session-start": { run: async () => { throw new Error("boom"); } } },
        });
        await entry.run(["session-start", "--agent", "codex"], ENV, sink(), { input: "", modules: { "session-start": module } });

        // Assert
        expect(answer).toBeNull();
        expect(broken).toBeNull();
        expect(module.got).toMatchObject({ hook_event_name: "SessionStart" });
    });
});

describe("codex adapter — capture from the rollout", () => {
    it("dispatches Stop with the rollout's path, and the worker sends its conversation", async () => {
        // Arrange
        const dispatch = jest.fn();
        const rollout = path.join(dir, "rollout.jsonl");
        const long = "word ".repeat(500);
        fs.writeFileSync(rollout, `${ROLLOUT}\n${JSON.stringify({ type: "event_msg", payload: { type: "agent_message", message: long } })}\n`);
        const post = jest.fn(async () => true);

        // Act
        await entry.run(["capture", "--agent", "codex"], ENV, sink(), { input: JSON.stringify(payload("Stop", { ...turn, stop_hook_active: false, last_assistant_message: "done" })), dispatch });
        const sent = await agentCapture.run({ ...dispatch.mock.calls[0][0], hook_event_name: "SessionEnd", transcript_path: rollout, session_id: `cap-${Date.now()}` }, codex, ENV, {
            tmpDir: dir, seenOpts: { dir }, postInference: post, audit: jest.fn(),
        });

        // Assert
        expect(dispatch.mock.calls[0]).toEqual([expect.objectContaining({ hook_event_name: "Stop", transcript_path: TRANSCRIPT, session_id: SESSION, cwd: CWD }), "codex"]);
        expect(sent).toBe(true);
        expect(post.mock.calls[0][0].transcript).toMatch(/^user: Read big\.js please\n\nassistant: The file has 400 functions\.\n\nassistant: word/);
        expect(post.mock.calls[0][0].projectId).toBe("proj");
    });

    it("starts the usage worker with its own hook name", () => {
        // Arrange
        const spawned = [];

        // Act
        agentCapture.dispatch({ session_id: "s1" }, "codex", { tmpDir: dir, hook: "usage", spawn: (cmd, args) => spawned.push(args) && { unref: () => undefined } });

        // Assert
        expect(spawned[0].slice(1)).toEqual(["usage", "--agent", "codex"]);
    });
});

describe("agent-usage — PostModelRequest → the session's totals", () => {
    const seenOpts = () => ({ dir });
    const normalized = (raw) => agentIo.normalizeEvent(raw, codex);

    it("keeps each request and attempt once, per UTC day and model", () => {
        // Arrange
        const now = Date.parse("2026-12-08T23:59:00Z");

        // Act
        const kept = [
            agentUsage.handle(normalized(modelRequest(USAGE)), codex, ENV, { seenOpts: seenOpts(), now }),
            agentUsage.handle(normalized(modelRequest(USAGE)), codex, ENV, { seenOpts: seenOpts(), now }),
            agentUsage.handle(normalized(modelRequest(USAGE, { attempt_number: 2 })), codex, ENV, { seenOpts: seenOpts(), now }),
            agentUsage.handle(normalized(modelRequest({ input_tokens: 10, cached_input_tokens: 0, output_tokens: 1 }, { request_id: "req-2", model: "GPT-5.5-mini" })), codex, ENV, { seenOpts: seenOpts(), now }),
        ];

        // Assert
        expect(kept).toEqual([true, true, true, true]);
        expect(agentUsage.bucketsOf(SESSION, seenOpts())).toEqual([
            { date: "2026-12-08", model: "gpt-5.5", inputTokens: 0, cacheWrite5mTokens: 120, cacheWrite1hTokens: 0, cacheReadTokens: 80, outputTokens: 20, requests: 2 },
            { date: "2026-12-08", model: "gpt-5.5-mini", inputTokens: 10, cacheWrite5mTokens: 0, cacheWrite1hTokens: 0, cacheReadTokens: 0, outputTokens: 1, requests: 1 },
        ]);
    });

    it("keeps nothing without usage, an id or a model the server takes", () => {
        // Act / Assert
        expect(agentUsage.handle(normalized(modelRequest(null)), codex, ENV, { seenOpts: seenOpts() })).toBe(false);
        expect(agentUsage.handle(normalized(modelRequest(USAGE, { request_id: undefined, response_id: null })), codex, ENV, { seenOpts: seenOpts() })).toBe(false);
        expect(agentUsage.handle(normalized(modelRequest(USAGE, { model: "<synthetic model>" })), codex, ENV, { seenOpts: seenOpts() })).toBe(false);
        expect(agentUsage.record(normalized(modelRequest(USAGE)), { name: "x" }, { seenOpts: seenOpts() })).toBe(false);
        expect(agentUsage.handle(null, codex, ENV)).toBe(false);
        expect(agentUsage.bucketsOf(SESSION, seenOpts())).toEqual([]);
    });

    it("falls back to the response id when the request has none", () => {
        // Act
        const kept = agentUsage.handle(normalized(modelRequest(USAGE, { request_id: undefined })), codex, ENV, { seenOpts: seenOpts() });

        // Assert
        expect(kept).toBe(true);
        expect(Object.keys(require("../hooks/session-seen").loadCounts(SESSION, agentUsage.STATE_KIND, seenOpts()))).toEqual(["resp_1#1"]);
    });

    it("is off with KHALA_SESSION_USAGE=0 and without a credential", () => {
        // Act / Assert
        expect(agentUsage.handle(normalized(modelRequest(USAGE)), codex, { ...ENV, KHALA_SESSION_USAGE: "0" }, { seenOpts: seenOpts() })).toBe(false);
        expect(agentUsage.handle(normalized(modelRequest(USAGE)), codex, {}, { seenOpts: seenOpts() })).toBe(false);
        expect(agentUsage.bucketsOf(SESSION, seenOpts())).toEqual([]);
    });

    it("reports on Stop at most once per interval, and always at the end", () => {
        // Arrange
        agentUsage.handle(normalized(modelRequest(USAGE)), codex, ENV, { seenOpts: seenOpts() });
        const dispatch = jest.fn(() => "event-file");
        const deps = { seenOpts: seenOpts(), tmpDir: dir, dispatch };
        const stop = normalized(payload("Stop", turn));

        // Act
        const first = agentUsage.handle(stop, codex, ENV, deps);
        const second = agentUsage.handle(stop, codex, ENV, deps);
        const end = agentUsage.handle(normalized(payload("SessionEnd", { reason: "other" })), codex, ENV, deps);

        // Assert
        expect([first, second, end]).toEqual([true, false, true]);
        expect(dispatch).toHaveBeenCalledTimes(2);
        expect(dispatch.mock.calls[0]).toEqual([stop, "codex", { hook: "usage", tmpDir: dir }]);
        expect(fs.existsSync(sessionUsage.markPath(SESSION, dir))).toBe(true);
    });

    it("dispatches nothing for a session with no usage kept", () => {
        // Arrange
        const dispatch = jest.fn();

        // Act
        const sent = agentUsage.handle(normalized(payload("SessionEnd", { reason: "other" })), codex, ENV, { seenOpts: seenOpts(), tmpDir: dir, dispatch });

        // Assert
        expect(sent).toBe(false);
        expect(dispatch).not.toHaveBeenCalled();
    });

    it("never throws when the mark cannot be written", () => {
        // Arrange
        agentUsage.handle(normalized(modelRequest(USAGE)), codex, ENV, { seenOpts: seenOpts() });

        // Act
        const sent = agentUsage.handle(normalized(payload("PreCompact", { trigger: "auto" })), codex, ENV, {
            seenOpts: seenOpts(), tmpDir: dir, markFile: () => { throw new Error("EACCES"); },
        });

        // Assert
        expect(sent).toBe(false);
    });
});

describe("agent-usage — report (the worker)", () => {
    const seenOpts = () => ({ dir });
    const stop = () => agentIo.normalizeEvent(payload("Stop", turn), codex);

    it("sends nothing when the project is blocked for the account", async () => {
        // Arrange
        agentUsage.record(agentIo.normalizeEvent(modelRequest(USAGE), codex), codex, { seenOpts: seenOpts(), now: Date.parse("2026-12-08T12:00:00Z") });
        const postUsage = jest.fn();
        const audit = jest.fn();

        // Act
        const sent = await agentUsage.report(stop(), codex, ENV, { seenOpts: seenOpts(), postUsage, audit, store: { ownerOf: () => "o1", loadAccess: () => "none" } });

        // Assert
        expect(sent).toBe(false);
        expect(postUsage).not.toHaveBeenCalled();
        expect(audit).toHaveBeenCalledWith(expect.objectContaining({ hook: "usage", outcome: "skipped", reason: "restricted" }));
    });

    it("sends the session's totals to the usage endpoint and writes the outcome", async () => {
        // Arrange
        agentUsage.record(agentIo.normalizeEvent(modelRequest(USAGE), codex), codex, { seenOpts: seenOpts(), now: Date.parse("2026-12-08T12:00:00Z") });
        const postUsage = jest.fn(async () => ({ outcome: "recorded", status: 200, ms: 3 }));
        const audit = jest.fn();

        // Act
        const sent = await agentUsage.report(stop(), codex, ENV, { seenOpts: seenOpts(), postUsage, audit });

        // Assert
        expect(sent).toBe(true);
        expect(postUsage).toHaveBeenCalledWith({
            apiKey: "p4f_live_x", url: "https://khala.test", projectId: "proj", sessionId: SESSION,
            buckets: [{ date: "2026-12-08", model: "gpt-5.5", inputTokens: 0, cacheWrite5mTokens: 60, cacheWrite1hTokens: 0, cacheReadTokens: 40, outputTokens: 10, requests: 1 }],
        });
        expect(audit).toHaveBeenCalledWith(expect.objectContaining({ hook: "usage", agent: "codex", outcome: "recorded", count: 1 }));
    });

    it("says why it sent nothing: no credential, no project, no usage, a failure", async () => {
        // Arrange
        const audit = jest.fn();
        const postUsage = jest.fn(async () => { throw new Error("socket hang up"); });

        // Act
        const results = [
            await agentUsage.report(stop(), codex, {}, { seenOpts: seenOpts(), audit }),
            await agentUsage.report({ ...stop(), cwd: undefined }, codex, { KHALA_API_KEY: "k" }, { seenOpts: seenOpts(), audit }),
            await agentUsage.report(stop(), codex, ENV, { seenOpts: seenOpts(), audit }),
        ];
        agentUsage.record(agentIo.normalizeEvent(modelRequest(USAGE), codex), codex, { seenOpts: seenOpts() });
        results.push(await agentUsage.report(stop(), codex, ENV, { seenOpts: seenOpts(), audit, postUsage }));

        // Assert
        expect(results).toEqual([false, false, false, false]);
        expect(audit.mock.calls.map(([e]) => [e.outcome, e.reason])).toEqual([
            ["skipped", "no credential"], ["skipped", "no project"], ["empty", undefined], ["failed", "Error"],
        ]);
    });

    it("counts a subagent's model request too: only Stop and UserPromptSubmit are main-session only", async () => {
        // Arrange
        const usage = jest.fn(() => true);

        // Act
        const answer = await entry.run(["usage", "--agent", "codex"], ENV, sink(), { input: JSON.stringify({ ...modelRequest(USAGE), agent_id: "a1" }), usage });

        // Assert
        expect(answer).toBeNull();
        expect(usage).toHaveBeenCalledTimes(1);
        expect(usage.mock.calls[0][0]).toMatchObject({ hook_event_name: "PostModelRequest", agent_id: "a1" });
    });

    it("runs from agent-hook: the hook keeps or dispatches, the worker reports", async () => {
        // Arrange
        const usage = jest.fn(() => true);
        const report = jest.fn(async () => true);
        const file = path.join(dir, `${agentCapture.EVENT_PREFIX}u.json`);
        fs.writeFileSync(file, JSON.stringify({ session_id: SESSION }));

        // Act
        const answer = await entry.run(["usage", "--agent", "codex"], ENV, sink(), { input: JSON.stringify(modelRequest(USAGE)), usage });
        const worked = await entry.runWorker(["usage", "--agent", "codex"], { [agentCapture.EVENT_FILE_ENV]: file }, { tmpDir: dir, report });

        // Assert
        expect(answer).toBeNull();
        expect(usage.mock.calls[0][0]).toMatchObject({ hook_event_name: "PostModelRequest", token_usage: USAGE });
        expect(usage.mock.calls[0][1]).toBe(codex);
        expect(worked).toBe(true);
        expect(report).toHaveBeenCalledWith({ session_id: SESSION }, codex, expect.any(Object));
    });
});

describe("codex plugin files", () => {
    const read = (file) => JSON.parse(fs.readFileSync(path.join(ROOT, file), "utf8"));
    const handlers = () => Object.entries(read(".codex-plugin/hooks.json").hooks).flatMap(([event, groups]) => groups.flatMap((group) => group.hooks.map((hook) => ({ event, group, hook }))));

    it("the Codex manifest points Codex at its own hooks, never at Claude Code's", () => {
        // Act
        const manifest = read(".codex-plugin/plugin.json");

        // Assert
        expect(manifest.name).toBe(read(".claude-plugin/plugin.json").name);
        expect(manifest.hooks).toBe("./.codex-plugin/hooks.json");
        expect(manifest).not.toHaveProperty("mcpServers");
    });

    it("every Codex hook runs agent-hook.js for the codex adapter, with a hook it knows", () => {
        // Act
        const all = handlers();

        // Assert
        expect(all.length).toBeGreaterThan(0);
        for (const { hook } of all) {
            const match = /^node "\$\{PLUGIN_ROOT\}\/hooks\/agent-hook\.js" ([a-z-]+) --agent codex$/.exec(hook.command);
            expect(match).not.toBeNull();
            expect(entry.HOOKS).toHaveProperty(match[1]);
            expect(hook.type).toBe("command");
        }
    });

    it("SessionEnd fits Codex's 3-second cap, and Prism and the recall look only at the shell", () => {
        // Act
        const all = handlers();

        // Assert
        expect(all.filter((h) => h.event === "SessionEnd").every((h) => h.hook.timeout <= 3)).toBe(true);
        const ofShell = all.filter((h) => (h.event === "PreToolUse" || h.event === "PostToolUse") && !h.hook.command.includes(" secret-alert "));
        expect(ofShell.every((h) => h.group.matcher === "Bash")).toBe(true);
        expect(all.map((h) => h.hook.command)).not.toContainEqual(expect.stringContaining("mcp-freshness"));
    });
});

describe("agent-usage — the memory control group goes with the usage of the other agents", () => {
    const seenOpts = () => ({ dir });
    const stop = () => agentIo.normalizeEvent(payload("Stop", turn), codex);
    const ON = { ...ENV, KHALA_MEMORY_CONTROL: "1" };
    const memoryDeps = { memoryArmOf: () => "control", keepMemoryDecision: jest.fn(), injectedIds: () => ["o1", "o2"] };

    it("sends the session's group and the observations injected in it", async () => {
        // Arrange
        agentUsage.record(agentIo.normalizeEvent(modelRequest(USAGE), codex), codex, { seenOpts: seenOpts(), now: Date.parse("2026-12-08T12:00:00Z") });
        const postUsage = jest.fn(async () => ({ outcome: "recorded", status: 200, ms: 3 }));

        // Act
        const sent = await agentUsage.report(stop(), codex, ON, { seenOpts: seenOpts(), postUsage, audit: jest.fn(), ...memoryDeps });

        // Assert
        expect(sent).toBe(true);
        expect(postUsage).toHaveBeenCalledWith(expect.objectContaining({ sessionId: SESSION, memoryArm: "control", injectedObservationIds: ["o1", "o2"] }));
        expect(memoryDeps.keepMemoryDecision).toHaveBeenCalledWith(SESSION);
    });

    it("sends the usage again without them when the server refuses the report's shape", async () => {
        // Arrange
        agentUsage.record(agentIo.normalizeEvent(modelRequest(USAGE), codex), codex, { seenOpts: seenOpts(), now: Date.parse("2026-12-08T12:00:00Z") });
        const postUsage = jest.fn().mockResolvedValueOnce({ outcome: "rejected", status: 400, ms: 1 }).mockResolvedValueOnce({ outcome: "recorded", status: 200, ms: 1 });
        const audit = jest.fn();

        // Act
        const sent = await agentUsage.report(stop(), codex, ON, { seenOpts: seenOpts(), postUsage, audit, ...memoryDeps });

        // Assert
        expect(sent).toBe(true);
        expect(postUsage.mock.calls[1][0]).not.toHaveProperty("memoryArm");
        expect(postUsage.mock.calls[1][0]).not.toHaveProperty("injectedObservationIds");
        expect(audit).toHaveBeenCalledWith(expect.objectContaining({ outcome: "recorded", reason: "sent without the memory group" }));
    });
});
