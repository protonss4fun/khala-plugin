"use strict";

// Tests for the Grok Build Terminal UI adapter (rule 05, AAA). The payloads are the ones a real
// `grok -p` run (grok 2.0.15, 2026-12-08) wrote to a recording hook, trimmed: Claude Code's event
// names and snake_case aliases beside Grok's camelCase keys, `read_file` with `target_file`,
// `run_terminal_command` whose answer is `{ type: "Bash", output: [bytes], output_for_prompt,
// exit_code }`, and `khala__search_memory` whose input wraps the call and whose answer is
// `{ success: { content: [{ text: { text } }] } }`. usage.json is the file the same run left in
// `agent-host/sessions/<session>/`.

const fs = require("fs");
const os = require("os");
const path = require("path");

const tui = require("../hooks/agents/grok-tui");
const agents = require("../hooks/agents");
const entry = require("../hooks/agent-hook");
const agentIo = require("../hooks/agent-io");
const agentUsage = require("../hooks/agent-usage");
const sessionContext = require("../hooks/session-context");
const sessionSeen = require("../hooks/session-seen");

const ROOT = path.join(__dirname, "..");
const SESSION = "e05f376e-ab3c-40ff-bdc7-9f0bcdc490dc";
const AGENT_HOST = "/home/dev/.grok/agent-host";
const TRANSCRIPT = `${AGENT_HOST}/projects/home-dev-proj/agent-transcripts/${SESSION}/${SESSION}.jsonl`;
// Random session ids: with the memory control group on, one in ten would get no memory (memory-arm.js).
const ENV = { KHALA_MEMORY_CONTROL: "0", KHALA_API_KEY: "p4f_live_x", KHALA_URL: "https://khala.test", KHALA_PROJECT: "proj" };

/** The fields every TUI event carries (camelCase and Claude Code's aliases), plus the event's own. */
const payload = (event, extra = {}, sessionId = SESSION) => ({
    hookEventName: event.replace(/[A-Z]/g, (c, i) => `${i ? "_" : ""}${c.toLowerCase()}`),
    sessionId,
    cwd: "/home/dev/proj",
    workspaceRoot: "/home/dev/proj",
    timestamp: "2026-12-08T19:52:20.000000+00:00",
    permissionMode: "bypassPermissions",
    transcriptPath: TRANSCRIPT,
    hook_event_name: event,
    session_id: sessionId,
    transcript_path: TRANSCRIPT,
    permission_mode: "bypassPermissions",
    ...extra,
});
const tool = (name, input, extra = {}) => ({ toolName: name, toolInput: input, tool_name: name, tool_input: input, tool_use_id: "call-1", ...extra });
const bytes = (text) => [...Buffer.from(text, "utf8")];
const shellAnswer = (command, output, exitCode) => ({
    type: "Bash",
    output: bytes(output),
    output_for_prompt: JSON.stringify({ output, exitCode }),
    exit_code: exitCode,
    command,
    truncated: false,
    signal: null,
    timed_out: false,
    description: `Run ${command}`,
});
const mcpAnswer = (text) => ({ success: { content: [{ text: { text } }] } });
const MAKE_FAILED = "cat dist/out.txt\ncat: dist/out.txt: No such file or directory\nmake: *** [build] Error 1\n";

const USAGE_JSON = JSON.stringify({
    sessionId: SESSION,
    session: { inputTokens: 112193, outputTokens: 542, cachedReadTokens: 82944, modelCalls: 7 },
    turns: [
        {
            turnNumber: 1,
            endedAt: "2026-12-08T19:52:42.762248+00:00",
            turnId: "9bfa014a-a481-49d0-a1c1-e93823fdffe7",
            modelUsage: { "grok-4.7": { inputTokens: 112193, outputTokens: 542, cachedReadTokens: 82944, cacheCreationTokens: 0, reasoningTokens: 344, modelCalls: 7 } },
        },
        { turnNumber: 2, endedAt: "2026-12-09T00:00:01+00:00", modelUsage: { "grok-4.7": { inputTokens: 1000, outputTokens: 10, cachedReadTokens: 400, cacheCreationTokens: 100 } } },
    ],
});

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
const unique = (name) => `${name}-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}`;

let dir;
beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "khala-grok-tui-"));
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

describe("grok-tui adapter — registry and shapes", () => {
    it("is registered under `--agent grok-tui`, answering every hook on PostToolUse and showing systemMessage", () => {
        // Act / Assert
        expect(agents["grok-tui"]).toBe(tui);
        expect(entry.adapterOf("grok-tui")).toBe(tui);
        expect(tui.output).toEqual({
            context: "nested",
            deny: "toolOutput",
            mcpOutput: "toolOutput",
            systemMessage: true,
            events: { PreToolUse: "PostToolUse", PostToolUseFailure: "PostToolUse" },
        });
        expect(tui).not.toHaveProperty("events");
        expect(tui).not.toHaveProperty("tokenUsage");
    });

    it.each([
        ["read_file", "Read"],
        ["run_terminal_command", "Bash"],
        ["khala__search_memory", "mcp__khala__search_memory"],
        ["khala__get_context", "mcp__khala__get_context"],
        ["mcp__khala__get_context", "mcp__khala__get_context"],
        ["list_dir", "list_dir"],
        ["GetDynamicTools", "GetDynamicTools"],
        ["a b__c", "a b__c"],
    ])("names the TUI's %s as %s", (name, expected) => {
        // Act / Assert
        expect(tui.toolName(name)).toBe(expected);
    });
});

describe("grok-tui adapter — normalizeEvent on real payloads", () => {
    it("turns read_file's target_file into Read's file_path, keeping a slice's offset and limit", () => {
        // Arrange
        const whole = payload("PreToolUse", tool("read_file", { target_file: "/home/dev/proj/README.md" }));
        const slice = payload("PostToolUse", tool("read_file", { limit: 11, offset: 10, target_file: "/home/dev/proj/big.js" }));

        // Act
        const a = agentIo.normalizeEvent(whole, tui);
        const b = agentIo.normalizeEvent(slice, tui);

        // Assert
        expect(a).toEqual({ hook_event_name: "PreToolUse", session_id: SESSION, transcript_path: TRANSCRIPT, cwd: "/home/dev/proj", tool_name: "Read", tool_input: { file_path: "/home/dev/proj/README.md" } });
        expect(b.tool_input).toEqual({ file_path: "/home/dev/proj/big.js", offset: 10, limit: 11 });
    });

    it("drops the file of a read_file with an argument Prism does not know, so the read passes", () => {
        // Act
        const event = agentIo.normalizeEvent(payload("PostToolUse", tool("read_file", { target_file: "/x/big.js", start_line: 1 })), tui);

        // Assert
        expect(event.tool_input).toEqual({});
    });

    it("hands a shell that exited non-zero to the hooks as PostToolUseFailure, with the text the model read", () => {
        // Arrange
        const failed = payload("PostToolUse", tool("run_terminal_command", { command: "make build", description: "Run make build" }, { tool_response: shellAnswer("make build", MAKE_FAILED, 2) }));

        // Act
        const event = agentIo.normalizeEvent(failed, tui);

        // Assert
        expect(event.hook_event_name).toBe("PostToolUseFailure");
        expect(event.error).toBe(MAKE_FAILED.trim());
        expect(event.tool_name).toBe("Bash");
        expect(event.tool_input).toEqual({ command: "make build", description: "Run make build" });
        expect(event.tool_response).toEqual({ stdout: MAKE_FAILED, stderr: "" });
    });

    it("keeps a shell that succeeded, or failed silently, as PostToolUse", () => {
        // Arrange
        const ok = payload("PostToolUse", tool("run_terminal_command", { command: "cat README.md" }, { tool_response: shellAnswer("cat README.md", "# proj\n", 0) }));
        const quiet = payload("PostToolUse", tool("run_terminal_command", { command: "grep -q x f" }, { tool_response: shellAnswer("grep -q x f", "", 1) }));

        // Act
        const a = agentIo.normalizeEvent(ok, tui);
        const b = agentIo.normalizeEvent(quiet, tui);

        // Assert
        expect(a.hook_event_name).toBe("PostToolUse");
        expect(a.tool_response).toEqual({ stdout: "# proj\n", stderr: "" });
        expect(b.hook_event_name).toBe("PostToolUse");
        expect(b).not.toHaveProperty("error");
    });

    it("reads a shell's raw bytes when output_for_prompt is missing or broken", () => {
        // Arrange
        const answer = { ...shellAnswer("npm test", "FAIL add.test.js\n", 1), output_for_prompt: "{broken" };

        // Act
        const event = agentIo.normalizeEvent(payload("PostToolUse", tool("run_terminal_command", { command: "npm test" }, { tool_response: answer })), tui);

        // Assert
        expect(event.tool_response).toEqual({ stdout: "FAIL add.test.js\n", stderr: "" });
        expect(event.error).toBe("FAIL add.test.js");
    });

    it("unwraps an MCP call's arguments and answer for the Khala tools", () => {
        // Arrange
        const input = { tool_name: "khala__search_memory", tool_input: { query: "grok hooks" } };
        const event = payload("PostToolUse", tool("khala__search_memory", input, { tool_response: mcpAnswer('{"data":[]}') }));

        // Act
        const normalized = agentIo.normalizeEvent(event, tui);

        // Assert
        expect(normalized.tool_name).toBe("mcp__khala__search_memory");
        expect(normalized.tool_input).toEqual({ query: "grok hooks" });
        expect(normalized.tool_response).toBe('{"data":[]}');
    });

    it("reads a shell answer over 128 KiB, which comes as the model's text, as stdout of a call that did not fail", () => {
        // Act
        const event = agentIo.normalizeEvent(payload("PostToolUse", tool("run_terminal_command", { command: "npm test" }, { tool_response: "FAIL x\n" })), tui);

        // Assert
        expect(event.hook_event_name).toBe("PostToolUse");
        expect(event.tool_response).toEqual({ stdout: "FAIL x\n", stderr: "" });
    });

    it.each([
        [{ success: { content: '{"data":[]}' } }, '{"data":[]}'],
        [{ success: { content: [{ type: "text", text: "a" }, { text: { text: "b" } }, { image: {} }] } }, "a\nb"],
    ])("reads an MCP answer's text from %j", (response, expected) => {
        // Act
        const event = agentIo.normalizeEvent(payload("PostToolUse", tool("khala__get_context", { tool_input: "not an object" }, { tool_response: response })), tui);

        // Assert
        expect(event.tool_response).toBe(expected);
        expect(event.tool_input).toEqual({ tool_input: "not an object" });
    });

    it("leaves an answer it does not know as it came", () => {
        // Arrange
        const read = { type: "ReadFile", FileContent: { content: "1→# proj\n", total_lines: 1 } };

        // Act
        const a = agentIo.normalizeEvent(payload("PostToolUse", tool("read_file", { target_file: "/x" }, { tool_response: read })), tui);
        const b = agentIo.normalizeEvent(payload("PostToolUse", tool("khala__get_context", {}, { tool_response: { error: "boom" } })), tui);

        // Assert
        expect(a.tool_response).toEqual(read);
        expect(b.tool_response).toEqual({ error: "boom" });
    });
});

describe("grok-tui adapter — formatOutput", () => {
    it("turns a denial into the tool's new result, under PostToolUse", () => {
        // Act
        const answer = agentIo.formatOutput({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: "Map of big.js" } }, tui);

        // Assert
        expect(answer).toEqual({ hookSpecificOutput: { hookEventName: "PostToolUse", updatedToolOutput: "Map of big.js" } });
    });

    it("says the error recall's context under PostToolUse, and a rewritten MCP answer as its text", () => {
        // Act
        const recall = agentIo.formatOutput({ hookSpecificOutput: { hookEventName: "PostToolUseFailure", additionalContext: "seen before" } }, tui);
        const mcp = agentIo.formatOutput({ hookSpecificOutput: { hookEventName: "PostToolUse", updatedMCPToolOutput: '{"data":[]}' } }, tui);

        // Assert
        expect(recall).toEqual({ hookSpecificOutput: { hookEventName: "PostToolUse", additionalContext: "seen before" } });
        expect(mcp).toEqual({ hookSpecificOutput: { hookEventName: "PostToolUse", updatedToolOutput: '{"data":[]}' } });
    });

    it("keeps session start's systemMessage, the one part of it the TUI shows", () => {
        // Act
        const answer = agentIo.formatOutput({ systemMessage: "Khala: 3 observations", hookSpecificOutput: { hookEventName: "SessionStart", additionalContext: "memory" } }, tui);

        // Assert
        expect(answer).toEqual({ systemMessage: "Khala: 3 observations", hookSpecificOutput: { hookEventName: "SessionStart", additionalContext: "memory" } });
    });
});

describe("grok-tui adapter — the hooks through agent-hook", () => {
    const SUITE_FETCH = global.fetch;
    const writeBig = () => {
        const lines = Array.from({ length: 1200 }, (_, i) => `export function handler${i}(input) { return input + ${i}; }`);
        fs.writeFileSync(path.join(dir, "big.js"), `${lines.join("\n")}\n`);
    };
    const readEvent = (input, extra = {}) => JSON.stringify(payload("PostToolUse", { ...tool("read_file", input, extra), cwd: dir }, unique("read")));
    beforeEach(() => {
        global.fetch = jest.fn(async () => ({ ok: true, status: 200, json: async () => ({ data: [] }) }));
    });
    afterEach(() => {
        global.fetch = SUITE_FETCH;
    });

    it("hands the session-start hook the TUI's event, whatever its source, and passes its answer on", async () => {
        // Arrange
        const module = fakeModule({ systemMessage: "Khala: 3", hookSpecificOutput: { hookEventName: "SessionStart", additionalContext: "memory" } });
        const input = JSON.stringify(payload("SessionStart", { source: "new" }));

        // Act
        const answer = await entry.run(["session-start", "--agent", "grok-tui"], ENV, sink(), { input, modules: { "session-start": module } });

        // Assert
        expect(module.got).toEqual({ hook_event_name: "SessionStart", session_id: SESSION, transcript_path: TRANSCRIPT, cwd: "/home/dev/proj", source: "new" });
        expect(answer.systemMessage).toBe("Khala: 3");
    });

    it("replaces a whole read_file of a large file with its map, after the read", async () => {
        // Arrange
        writeBig();

        // Act
        const answer = await entry.run(["read-gate", "--agent", "grok-tui"], ENV, sink(), { input: readEvent({ target_file: path.join(dir, "big.js") }) });

        // Assert
        expect(Object.keys(answer)).toEqual(["hookSpecificOutput"]);
        expect(answer.hookSpecificOutput.hookEventName).toBe("PostToolUse");
        expect(answer.hookSpecificOutput.updatedToolOutput).toMatch(/^Khala: big\.js is large\./);
        expect(answer.hookSpecificOutput.updatedToolOutput).toContain("Map of big.js");
    });

    it("replaces `cat` of a large file in the terminal with its map", async () => {
        // Arrange
        writeBig();
        const input = JSON.stringify(
            payload("PostToolUse", { ...tool("run_terminal_command", { command: "cat big.js" }, { tool_response: shellAnswer("cat big.js", "export ...", 0) }), cwd: dir }, unique("cat"))
        );

        // Act
        const answer = await entry.run(["read-gate", "--agent", "grok-tui"], ENV, sink(), { input });

        // Assert
        expect(answer.hookSpecificOutput.updatedToolOutput).toContain("sed -n START,ENDp big.js");
    });

    it("lets a slice, an unknown argument and a small file through", async () => {
        // Arrange
        writeBig();
        fs.writeFileSync(path.join(dir, "small.js"), "export const a = 1;\n");
        const run = (input) => entry.run(["read-gate", "--agent", "grok-tui"], ENV, sink(), { input: readEvent(input) });

        // Act
        const slice = await run({ target_file: path.join(dir, "big.js"), offset: 10, limit: 11 });
        const unknown = await run({ target_file: path.join(dir, "big.js"), start_line: 1 });
        const small = await run({ target_file: path.join(dir, "small.js") });

        // Assert
        expect(slice).toBeNull();
        expect(unknown).toBeNull();
        expect(small).toBeNull();
    });

    it("recalls the fix of a shell that exited non-zero, with the context under PostToolUse", async () => {
        // Arrange
        const hit = { type: "bugfix", title: "dist is missing", text: "Run mkdir -p dist first", score: 0.99 };
        global.fetch = jest.fn(async () => ({ ok: true, status: 200, json: async () => ({ data: [hit] }) }));
        const answer = shellAnswer("make build", MAKE_FAILED, 2);
        const input = JSON.stringify(payload("PostToolUse", { ...tool("run_terminal_command", { command: "make build" }, { tool_response: answer }), cwd: dir }, unique("make")));

        // Act
        const output = await entry.run(["error-recall", "--agent", "grok-tui"], { ...ENV, KHALA_ERROR_RECALL: "1" }, sink(), { input });

        // Assert
        expect(JSON.parse(global.fetch.mock.calls[0][1].body).query).toMatch(/^Bash:make: /);
        expect(output.hookSpecificOutput.hookEventName).toBe("PostToolUse");
        expect(output.hookSpecificOutput.additionalContext).toContain("this error (Bash:make) has been seen in this project before");
    });

    it("takes a stale fact out of a Khala MCP answer and hands the rest back as the tool's new text", async () => {
        // Arrange
        const file = path.join(dir, "b.js");
        fs.writeFileSync(file, "x\n");
        const when = new Date("2026-12-01T10:00:00Z");
        fs.utimesSync(file, when, when);
        const fact = (id) => ({ id, kind: "observation", projectId: "proj", title: id, text: id, filesRead: ["b.js"], createdAt: "2026-11-30T12:00:00Z" });
        const result = { data: [fact("stale"), { ...fact("other"), projectId: "elsewhere" }] };
        const call = { tool_name: "khala__search_memory", tool_input: { query: "auth" } };
        const input = JSON.stringify(payload("PostToolUse", { ...tool("khala__search_memory", call, { tool_response: mcpAnswer(JSON.stringify(result)) }), cwd: dir }));

        // Act
        const answer = await entry.run(["mcp-freshness", "--agent", "grok-tui"], ENV, sink(), { input });

        // Assert
        expect(answer.hookSpecificOutput.hookEventName).toBe("PostToolUse");
        const seen = JSON.parse(answer.hookSpecificOutput.updatedToolOutput);
        expect(seen.data.map((item) => item.id)).toEqual(["other"]);
        expect(seen.staleOmitted).toBe(1);
    });

    it("gives the session-start context once, on the session's first tool call", async () => {
        // Arrange
        const session = unique("start");
        sessionContext.saveSessionContext(session, "Khala memory — observations");
        const input = JSON.stringify(payload("PostToolUse", tool("list_dir", { target_directory: "." }), session));

        // Act
        const first = await entry.run(["start-context", "--agent", "grok-tui"], ENV, sink(), { input });
        const second = await entry.run(["start-context", "--agent", "grok-tui"], ENV, sink(), { input });
        fs.rmSync(sessionContext.contextPath(session), { force: true });
        fs.rmSync(sessionSeen.seenPath(session, "start-context"), { force: true });

        // Assert
        expect(first).toEqual({ hookSpecificOutput: { hookEventName: "PostToolUse", additionalContext: "Khala memory — observations" } });
        expect(second).toBeNull();
    });

    it("gives the session-start context again after the TUI's PreCompact", async () => {
        // Arrange
        const session = unique("compact");
        sessionContext.saveSessionContext(session, "Khala memory — observations");
        const call = JSON.stringify(payload("PostToolUse", tool("list_dir", { target_directory: "." }), session));
        const compact = JSON.stringify(payload("PreCompact", { trigger: "auto" }, session));

        // Act
        const first = await entry.run(["start-context", "--agent", "grok-tui"], ENV, sink(), { input: call });
        const reset = await entry.run(["start-context", "--agent", "grok-tui"], ENV, sink(), { input: compact });
        const again = await entry.run(["start-context", "--agent", "grok-tui"], ENV, sink(), { input: call });
        fs.rmSync(sessionContext.contextPath(session), { force: true });
        fs.rmSync(sessionSeen.seenPath(session, "start-context"), { force: true });

        // Assert
        expect(first).not.toBeNull();
        expect(reset).toBeNull();
        expect(again).toEqual(first);
    });

    it("replaces a read in the terminal only when all the line ran was reading, and never a failed one", async () => {
        // Arrange
        writeBig();
        const run = (command, exitCode = 0) =>
            entry.run(["read-gate", "--agent", "grok-tui"], ENV, sink(), {
                input: JSON.stringify(payload("PostToolUse", { ...tool("run_terminal_command", { command }, { tool_response: shellAnswer(command, "out\n", exitCode) }), cwd: dir }, unique("line"))),
            });

        // Act
        const counted = await run("wc -l big.js && cat -n big.js");
        const sideEffect = await run("npm test; cat big.js");
        const write = await run("echo x >> notes.js && cat big.js");
        const failed = await run("cat big.js", 1);
        const background = await run("cat big.js & npm test");
        const substituted = await run("cat big.js $(npm test)");
        const merged = await run("cat big.js 2>&1");

        // Assert
        expect(counted.hookSpecificOutput.updatedToolOutput).toContain("Map of big.js");
        expect(sideEffect).toBeNull();
        expect(write).toBeNull();
        expect(failed).toBeNull();
        expect(background).toBeNull();
        expect(substituted).toBeNull();
        expect(merged.hookSpecificOutput.updatedToolOutput).toContain("Map of big.js");
    });

    it("leaves a subagent's calls and Stop alone: the TUI names the subagent by its subagentType", async () => {
        // Arrange
        writeBig();
        const dispatch = jest.fn();
        const read = JSON.stringify(payload("PostToolUse", { ...tool("read_file", { target_file: path.join(dir, "big.js") }), cwd: dir, subagentType: "explore" }, unique("sub")));
        const stop = JSON.stringify(payload("Stop", { reason: "end_turn", subagentType: "explore" }));

        // Act
        const prism = await entry.run(["read-gate", "--agent", "grok-tui"], ENV, sink(), { input: read });
        const capture = await entry.run(["capture", "--agent", "grok-tui"], ENV, sink(), { input: stop, dispatch });

        // Assert
        expect(agentIo.normalizeEvent(JSON.parse(stop), tui).agent_id).toBe("explore");
        expect(prism).toBeNull();
        expect(capture).toBeNull();
        expect(dispatch).not.toHaveBeenCalled();
    });
});

describe("grok-tui adapter — usage from usage.json", () => {
    it("finds usage.json beside the transcripts, else under GROK_HOME", () => {
        // Act
        const beside = tui.usagePath({ session_id: SESSION, transcript_path: TRANSCRIPT });
        const home = tui.usagePath({ session_id: SESSION }, { GROK_HOME: "/opt/grok" });
        const elsewhere = tui.usagePath({ session_id: SESSION, transcript_path: "/tmp/x.jsonl" }, { GROK_HOME: "/opt/grok" });

        // Assert
        expect(beside).toBe(`${AGENT_HOST}/sessions/${SESSION}/usage.json`);
        expect(home).toBe(`/opt/grok/agent-host/sessions/${SESSION}/usage.json`);
        expect(elsewhere).toBe(home);
    });

    it.each([[undefined], [""], ["../../etc"], ["a/b"], [42]])("has no usage file for the session id %p", (id) => {
        // Act / Assert
        expect(tui.usagePath({ session_id: id, transcript_path: TRANSCRIPT })).toBeNull();
    });

    it("reads each turn's usage per model, cache reads out of the input", () => {
        // Act
        const entries = tui.transcriptUsage(USAGE_JSON);

        // Assert
        expect(entries).toEqual([
            {
                key: "9bfa014a-a481-49d0-a1c1-e93823fdffe7:grok-4.7",
                date: "2026-12-08",
                model: "grok-4.7",
                meters: { inputTokens: 29249, cacheWrite5mTokens: 0, cacheWrite1hTokens: 0, cacheReadTokens: 82944, outputTokens: 542 },
            },
            {
                key: "turn-2:grok-4.7",
                date: "2026-12-09",
                model: "grok-4.7",
                meters: { inputTokens: 500, cacheWrite5mTokens: 100, cacheWrite1hTokens: 0, cacheReadTokens: 400, outputTokens: 10 },
            },
        ]);
    });

    it.each([["not json"], ["{}"], ['{"turns":[{"turnId":"t","endedAt":"x","modelUsage":{}}]}'], ['{"turns":[null,{"turnId":"t","endedAt":"2026-12-08","modelUsage":{"m":null}}]}']])(
        "reads no usage from %s",
        (json) => {
            // Act / Assert
            expect(tui.transcriptUsage(json)).toEqual([]);
        }
    );

    it("reports the session's usage from usage.json, not from the transcript", async () => {
        // Arrange
        const read = jest.fn(() => USAGE_JSON);
        const postUsage = jest.fn(async () => ({ outcome: "recorded" }));
        const event = { hook_event_name: "SessionEnd", session_id: unique("usage"), transcript_path: TRANSCRIPT, cwd: dir };
        const usageFile = `${AGENT_HOST}/sessions/${event.session_id}/usage.json`;

        // Act
        const recorded = await agentUsage.report(event, tui, ENV, { seenOpts: { dir }, readFile: read, postUsage, audit: jest.fn() });

        // Assert
        expect(recorded).toBe(true);
        expect(read).toHaveBeenCalledWith(usageFile);
        expect(postUsage.mock.calls[0][0].buckets).toEqual([
            expect.objectContaining({ date: "2026-12-08", model: "grok-4.7", inputTokens: 29249, cacheReadTokens: 82944, outputTokens: 542, requests: 1 }),
            expect.objectContaining({ date: "2026-12-09", model: "grok-4.7", requests: 1 }),
        ]);
    });
});

describe("grok-tui adapter — capture", () => {
    it("reads the TUI's transcript with the Agents Window parser", () => {
        // Arrange
        const line = (role, content) => JSON.stringify({ role, message: { content } });
        const jsonl = [
            line("user", [{ type: "text", text: "<user_query>\nLeia big.js\n</user_query>" }]),
            line("assistant", [{ type: "text", text: "Vou ler." }, { type: "tool_use", name: "Read", input: { path: "big.js" } }]),
        ].join("\n");

        // Act
        const text = tui.transcriptText(jsonl);

        // Assert
        expect(text).toBe("user: <user_query>\nLeia big.js\n</user_query>\n\nassistant: Vou ler.");
    });

    it("hands Stop to the capture worker with the transcript's path", async () => {
        // Arrange
        const dispatch = jest.fn();
        const input = JSON.stringify(payload("Stop", { reason: "end_turn", stop_hook_active: false }));

        // Act
        const answer = await entry.run(["capture", "--agent", "grok-tui"], ENV, sink(), { input, dispatch });

        // Assert
        expect(answer).toBeNull();
        expect(dispatch).toHaveBeenCalledWith({ hook_event_name: "Stop", session_id: SESSION, transcript_path: TRANSCRIPT, cwd: "/home/dev/proj" }, "grok-tui");
    });
});

describe("grok-tui adapter — silence", () => {
    it.each(["session-start", "start-context", "read-gate", "error-recall", "mcp-freshness", "capture", "usage"])(
        "%s writes nothing and starts nothing without a credential",
        async (hook) => {
            // Arrange
            const out = sink();
            const dispatch = jest.fn();
            const input = JSON.stringify(payload("PostToolUse", tool("run_terminal_command", { command: "make" }, { tool_response: shellAnswer("make", MAKE_FAILED, 2) })));

            // Act
            const answer = await entry.run([hook, "--agent", "grok-tui"], { KHALA_ERROR_RECALL: "1", KHALA_CREDENTIALS_FILE: path.join(dir, "none") }, out, { input, dispatch });

            // Assert
            expect(answer).toBeNull();
            expect(out.data).toBe("");
            expect(dispatch).not.toHaveBeenCalled();
        }
    );

    it("stays silent on a payload that is not JSON or a hook that throws", async () => {
        // Act
        const notJson = await entry.run(["read-gate", "--agent", "grok-tui"], ENV, sink(), { input: "not json", modules: { "read-gate": fakeModule(null) } });
        const broken = await entry.run(["start-context", "--agent", "grok-tui"], ENV, sink(), {
            input: "{}",
            modules: { "start-context": { run: async () => { throw new Error("boom"); } } },
        });

        // Assert
        expect(notJson).toBeNull();
        expect(broken).toBeNull();
    });
});

describe("grok Terminal UI plugin (.grok-plugin/)", () => {
    // The events the TUI documents (10-hooks.md).
    const TUI_EVENTS = [
        "SessionStart", "UserPromptSubmit", "PreToolUse", "PostToolUse", "PostToolUseFailure", "PermissionDenied", "Stop", "StopFailure",
        "StopCancelled", "Notification", "SubagentStart", "SubagentStop", "PreCompact", "PostCompact", "SessionEnd",
    ];
    const read = (file) => JSON.parse(fs.readFileSync(path.join(ROOT, file), "utf8"));
    const handlers = () =>
        Object.entries(read(".grok-plugin/hooks.json").hooks).flatMap(([event, groups]) => groups.flatMap((group) => group.hooks.map((hook) => ({ event, matcher: group.matcher, hook }))));
    const matcherOf = (hook) => new RegExp(handlers().find((h) => h.hook.command.includes(` ${hook} `)).matcher);

    it("has a manifest that points the hooks away from Claude Code's hooks/hooks.json, at the Claude Code plugin's version", () => {
        // Act
        const manifest = read(".grok-plugin/plugin.json");

        // Assert
        expect(manifest.name).toBe("khala");
        expect(manifest.version).toBe(read(".claude-plugin/plugin.json").version);
        expect(manifest.hooks).toBe("./.grok-plugin/hooks.json");
        expect(manifest.mcpServers).toEqual({
            khala: { type: "http", url: "https://console.khala.p4f.app/api/mcp", headersHelper: 'node "${GROK_PLUGIN_ROOT}/hooks/mcp-headers.js" --agent grok' },
        });
        expect(JSON.stringify(manifest)).not.toMatch(/p4f_live_|Bearer/);
    });

    it("wires only events the TUI documents, and none whose context it drops", () => {
        // Act
        const events = Object.keys(read(".grok-plugin/hooks.json").hooks).sort();

        // Assert
        expect(events).toEqual(["PostToolUse", "PreCompact", "SessionEnd", "SessionStart", "Stop"]);
        expect(events.every((event) => TUI_EVENTS.includes(event))).toBe(true);
    });

    it("every hook runs agent-hook.js for the grok-tui adapter from the plugin root, with a hook it knows", () => {
        // Act
        const all = handlers();

        // Assert
        expect(all.length).toBe(14);
        for (const { hook } of all) {
            const match = /^(?:test -e "[^"]+" \|\| )?node "\$\{GROK_PLUGIN_ROOT\}\/hooks\/agent-hook\.js" ([a-z-]+) --agent grok-tui$/.exec(hook.command);
            expect(match).not.toBeNull();
            expect(entry.HOOKS).toHaveProperty(match[1]);
            expect(hook.type).toBe("command");
            expect(hook.timeout).toBeLessThanOrEqual(10);
            expect(hook).not.toHaveProperty("statusMessage");
        }
        expect(all.map((h) => h.hook.command).join("\n")).not.toMatch(/prompt-context|memory-answer|subagent-start/);
        expect(all.filter((h) => h.event === "SessionStart").every((h) => h.matcher === undefined)).toBe(true);
        expect(all.filter((h) => h.hook.command.includes(" start-context ")).map((h) => h.event).sort()).toEqual(["PostToolUse", "PreCompact", "SessionStart"]);
        for (const hook of ["capture", "usage"]) {
            expect(all.filter((h) => h.hook.command.includes(` ${hook} `)).map((h) => h.event).sort()).toEqual(["PreCompact", "SessionEnd", "Stop"]);
        }
    });

    it("Prism looks at read_file and the terminal, the recall at the terminal, freshness at the Khala MCP tools, the start context at every tool", () => {
        // Act
        const prism = matcherOf("read-gate");
        const recall = matcherOf("error-recall");
        const fresh = matcherOf("mcp-freshness");
        const start = handlers().find((h) => h.event === "PostToolUse" && h.hook.command.includes(" start-context "));

        // Assert
        expect(["read_file", "run_terminal_command"].every((name) => prism.test(name))).toBe(true);
        expect(["read_file_x", "list_dir", "khala__search_memory"].some((name) => prism.test(name))).toBe(false);
        expect(recall.test("run_terminal_command")).toBe(true);
        expect(recall.test("read_file")).toBe(false);
        expect(["khala__search_memory", "khala__get_context"].every((name) => fresh.test(name))).toBe(true);
        expect(["khala__list_projects", "other__search_memory"].some((name) => fresh.test(name))).toBe(false);
        expect(start.event).toBe("PostToolUse");
        expect(start.matcher).toBeUndefined();
    });

    it("its start-context command skips Node once the session's claim file exists, and runs it before", () => {
        // Arrange
        const { spawnSync } = require("child_process");
        const command = handlers().find((h) => h.event === "PostToolUse" && h.hook.command.includes(" start-context ")).hook.command;
        const root = path.join(dir, "plugin");
        fs.mkdirSync(path.join(root, "hooks"), { recursive: true });
        // A stand-in agent-hook.js that says it ran.
        fs.writeFileSync(path.join(root, "hooks", "agent-hook.js"), 'process.stdout.write("ran")');
        const env = { PATH: process.env.PATH, HOME: dir, GROK_SESSION_ID: SESSION, GROK_PLUGIN_ROOT: root };
        const run = () => spawnSync("sh", ["-c", command], { env, input: "{}", encoding: "utf8" }).stdout;

        // Act
        const before = run();
        const claim = sessionSeen.seenPath(SESSION, "start-context", path.join(dir, ".khala", "tmp"));
        fs.mkdirSync(path.dirname(claim), { recursive: true });
        fs.writeFileSync(claim, "{}");
        const after = run();

        // Assert
        expect(before).toBe("ran");
        expect(after).toBe("");
    });
});
