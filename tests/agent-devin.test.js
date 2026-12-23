"use strict";

// Tests for the Devin adapter and the pieces it brought to the agent core (rule 05, AAA). The
// payloads are the ones a real Devin CLI 3000.16.16 sent on 2026-12-08 (`devin -p` and `devin acp`):
// every event carries `session_id` and, after the first prompt, `prompt_id`; the shell is `exec`
// with `{ command }`; `read` takes `{ file_path }` with `offset`/`limit`; PostToolUse's
// `tool_response` is `{ success, output, error }`, and a shell command that exits non-zero is still
// a `success` whose output ends with `Exit code: <n>`; an MCP tool is `mcp__<server>__<tool>` and
// its answer the server's text; there is no `cwd` (the project is DEVIN_PROJECT_DIR).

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
// The overflow folder Devin writes for the user running the tests.
const OVERFLOWS = `devin-overflows-${process.getuid()}`;
// Random session ids: with the memory control group on, one in ten would get no memory (memory-arm.js).
const ENV = { KHALA_MEMORY_CONTROL: "0", KHALA_API_KEY: "p4f_live_x", KHALA_URL: "https://khala.test", KHALA_PROJECT: "proj", DEVIN_PROJECT_DIR: PROJECT };

/** A payload as Devin documents it: the event, the session and the prompt, plus the event's own fields. */
const payload = (event, extra = {}) => ({ hook_event_name: event, session_id: SESSION, prompt_id: PROMPT_ID, ...extra });
const exec = (command, response) => ({
    tool_name: "exec",
    tool_input: { command, shell_id: "main" },
    ...(response === undefined ? {} : { tool_response: response }),
});
const read = (input) => ({ tool_name: "read", tool_input: input });
/** A shell's output as Devin writes it: a first line naming the shell, the text, the exit code. */
const shellOutput = (text, code = 0) => `Output from command in shell d7a262:\n${text}\n\nExit code: ${code}\n`;
/** The answer of a real `node -e "require('./missing')"` in Devin (shortened stack). */
const MISSING_MODULE = shellOutput(
    "node:internal/modules/cjs/loader:1433\n  throw err;\n  ^\n\nError: Cannot find module './missing'\nRequire stack:\n- /repo/proj/[eval]\n    at Function._resolveFilename (node:internal/modules/cjs/loader:1430:15)\n\nNode.js v22.23.5\n",
    1,
);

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
        expect(devin.output).toEqual({ context: "nested", deny: "decision", mcpOutput: "toolOutput", systemMessage: false, events: { PostToolUseFailure: "PostToolUse" } });
        expect(typeof devin.transcriptText).toBe("function");
        expect(typeof devin.syncTranscript).toBe("function");
        expect(devin.idleMs).toBe(10 * 60 * 1000);
        expect(devin).not.toHaveProperty("tokenUsage");
    });

    it("names Devin's shells and read as Claude Code's Bash and Read, and nothing else", () => {
        // Act / Assert
        expect(devin.toolName("exec")).toBe("Bash");
        expect(devin.toolName("shell_command")).toBe("Bash");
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

    it("turns the shell's answer into Claude Code's Bash shape, without Devin's first and last lines", () => {
        // Arrange
        const long = "Output from command in shell 22b35f. The full terminal output is being written live to /tmp/x/content.txt; read or grep it for anything omitted below. Preview:\nline 1\n\nExit code: 0\n";

        // Act / Assert
        expect(devin.toolResponse("Bash", { success: true, output: shellOutput("ok"), error: null })).toEqual({ stdout: "ok", stderr: "", exitCode: 0 });
        expect(devin.toolResponse("Bash", { success: true, output: long, error: null })).toEqual({ stdout: "line 1", stderr: "", exitCode: 0 });
        expect(devin.toolResponse("Bash", { success: true, output: "Output from command in shell d7a262:\nExit code: 1", error: null })).toEqual({ stdout: "", stderr: "", exitCode: 1 });
        expect(devin.toolResponse("Bash", { success: true, output: "no header\n", error: null })).toEqual({ stdout: "no header\n", stderr: "" });
        expect(devin.toolResponse("Bash", { success: false, output: 3, error: "exit 1" })).toEqual({ stdout: "", stderr: "exit 1" });
        expect(devin.toolResponse("Bash", "raw")).toBe("raw");
    });

    it("hands a Khala MCP tool's answer as its text, and leaves other answers alone", () => {
        // Act / Assert
        expect(devin.toolResponse("mcp__khala__get_context", { success: true, output: "{\"context\":\"x\"}", error: null })).toBe("{\"context\":\"x\"}");
        expect(devin.toolResponse("mcp__khala__search_memory", { success: false, output: null, error: "timeout" })).toEqual({ success: false, output: null, error: "timeout" });
        expect(devin.toolResponse("mcp__other__get_context", { success: true, output: "x" })).toEqual({ success: true, output: "x" });
        expect(devin.toolResponse("Read", { success: true, output: "x" })).toEqual({ success: true, output: "x" });
    });

    it("reads the whole Khala MCP answer from the file Devin names when it cut it", () => {
        // Arrange
        const file = path.join(dir, OVERFLOWS, "4e9a4ad4", "content.txt");
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, "{\"context\":\"whole answer\"}");
        const cut = (name) => `{"context":"whole… (13267 chars truncated)\n<truncation_notice>\nFull output written to: ${name}\n</truncation_notice>`;

        // Act
        const whole = devin.toolResponse("mcp__khala__get_context", { success: true, output: cut(file), error: null });
        const missing = devin.toolResponse("mcp__khala__get_context", { success: true, output: cut(file.replace("4e9a4ad4", "gone")), error: null });
        const escaping = devin.toolResponse("mcp__khala__get_context", { success: true, output: cut(`${dir}/${OVERFLOWS}/../${OVERFLOWS}/4e9a4ad4/content.txt`), error: null });
        fs.writeFileSync(path.join(dir, "secrets.txt"), "{\"context\":\"not an overflow\"}");
        const otherFile = devin.toolResponse("mcp__khala__get_context", { success: true, output: cut(path.join(dir, "secrets.txt")), error: null });

        // Assert
        expect(whole).toBe("{\"context\":\"whole answer\"}");
        expect(missing).toBe(cut(file.replace("4e9a4ad4", "gone")));
        expect(escaping).toContain("<truncation_notice>");
        expect(otherFile).toContain("<truncation_notice>");
    });

    it("leaves the cut answer when the overflow file is a link, too large or another user's folder", () => {
        // Arrange
        const cut = (name) => `{"context":"whole… (9 chars truncated)\n<truncation_notice>\nFull output written to: ${name}\n</truncation_notice>`;
        const place = (folder, id) => {
            const file = path.join(dir, folder, id, "content.txt");
            fs.mkdirSync(path.dirname(file), { recursive: true });
            return file;
        };
        const target = path.join(dir, "secrets.txt");
        fs.writeFileSync(target, "{\"context\":\"secret\"}");
        const link = place(OVERFLOWS, "link");
        fs.symlinkSync(target, link);
        const big = place(OVERFLOWS, "big");
        fs.writeFileSync(big, "x".repeat(1024 * 1024 + 1));
        const foreign = place(`devin-overflows-${process.getuid() + 1}`, "other");
        fs.writeFileSync(foreign, "{\"context\":\"someone else\"}");
        const answer = (file) => devin.toolResponse("mcp__khala__get_context", { success: true, output: cut(file), error: null });

        // Act / Assert
        expect(answer(link)).toBe(cut(link));
        expect(answer(big)).toBe(cut(big));
        expect(answer(foreign)).toBe(cut(foreign));
    });

    it("reads the error of a shell command that exited non-zero from its output", () => {
        // Act / Assert
        expect(devin.toolError({ success: true, output: MISSING_MODULE, error: null })).toMatch(/^node:internal[\s\S]*Error: Cannot find module '\.\/missing'[\s\S]*Node\.js v22\.23\.5$/);
        expect(devin.toolError({ success: true, output: shellOutput("boom", -1), error: null })).toBe("boom");
        expect(devin.toolError({ success: true, output: "Output from command in shell a1:\r\nFAIL x\r\n\r\nExit code: 1\r\n", error: null })).toBe("FAIL x");
    });

    it("reads no error from a zero exit, a silent failure, an output with no shell header, or no answer", () => {
        // Act / Assert
        expect(devin.toolError({ success: true, output: shellOutput("", 1), error: null })).toBeUndefined();
        expect(devin.toolError({ success: true, output: `Output from command in shell a1:\n${"\n".repeat(50000)}x`, error: null })).toBeUndefined();
        expect(devin.toolError({ success: true, output: shellOutput("FAIL x", 0), error: null })).toBeUndefined();
        expect(devin.toolError({ success: true, output: "an MCP answer\n\nExit code: 1\n", error: null })).toBeUndefined();
        expect(devin.toolError({ success: true, output: shellOutput("x", 1).replace(/Exit code: 1\n$/, ""), error: null })).toBeUndefined();
        expect(devin.toolError(null)).toBeUndefined();
        expect(devin.toolError("failed")).toBeUndefined();
    });

    it("reads the error of a call with `success: false`: its `error`, else its output", () => {
        // Act / Assert
        expect(devin.toolError({ success: false, output: "log", error: "ENOENT" })).toBe("ENOENT");
        expect(devin.toolError({ success: false, output: "npm ERR! test failed", error: null })).toBe("npm ERR! test failed");
        expect(devin.toolError({ success: false, output: shellOutput("boom", 2), error: null })).toBe("boom");
        expect(devin.toolError({ success: false, output: "  ", error: "" })).toBeUndefined();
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

    it("turns a shell command that exited non-zero into Claude Code's PostToolUseFailure", () => {
        // Arrange
        const failed = payload("PostToolUse", exec("node -e \"require('./missing')\"", { success: true, output: MISSING_MODULE, error: null }));

        // Act
        const event = agentIo.normalizeEvent(failed, devin, { event: "PostToolUse", env: ENV });

        // Assert
        expect(event.hook_event_name).toBe("PostToolUseFailure");
        expect(event.error).toContain("Error: Cannot find module './missing'");
        expect(event.error).not.toMatch(/Output from command|Exit code/);
        expect(event.tool_response).toEqual({ stdout: expect.stringContaining("Cannot find module './missing'"), stderr: "", exitCode: 1 });
        expect(event.tool_response.stdout).not.toMatch(/Exit code/);
    });

    it("hands a Khala MCP call to the hooks under its own name, with the answer as text", () => {
        // Arrange
        const call = payload("PostToolUse", {
            tool_name: "mcp__khala__get_context",
            tool_input: { query: "read gate" },
            tool_provenance: { type: "mcp", server: "khala", path: "/home/u/.config/devin/mcp_config.json" },
            tool_response: { success: true, output: "{\"context\":\"x\"}", error: null },
        });

        // Act
        const event = agentIo.normalizeEvent(call, devin, { env: ENV });

        // Assert
        expect(event).toMatchObject({ hook_event_name: "PostToolUse", tool_name: "mcp__khala__get_context", tool_response: "{\"context\":\"x\"}" });
        expect(event).not.toHaveProperty("error");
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

    it("answers a failure's context under Devin's PostToolUse, and leaves the summary out", () => {
        // Act
        const recall = agentIo.formatOutput({ hookSpecificOutput: { hookEventName: "PostToolUseFailure", additionalContext: "the fix" } }, devin);
        const start = agentIo.formatOutput({ systemMessage: "Khala 3 observations", hookSpecificOutput: { hookEventName: "SessionStart", additionalContext: "memory" } }, devin);

        // Assert
        expect(recall).toEqual({ hookSpecificOutput: { hookEventName: "PostToolUse", additionalContext: "the fix" } });
        expect(start).toEqual({ hookSpecificOutput: { hookEventName: "SessionStart", additionalContext: "memory" } });
    });

    it("says a rewritten MCP answer as `updatedToolOutput`, a string", () => {
        // Act
        const blocks = agentIo.formatOutput({ hookSpecificOutput: { hookEventName: "PostToolUse", updatedMCPToolOutput: [{ type: "text", text: "x" }] } }, devin);
        const text = agentIo.formatOutput({ hookSpecificOutput: { hookEventName: "PostToolUse", updatedMCPToolOutput: "{\"data\":[]}" } }, devin);

        // Assert
        expect(blocks).toEqual({ hookSpecificOutput: { hookEventName: "PostToolUse", updatedToolOutput: "x" } });
        expect(text).toEqual({ hookSpecificOutput: { hookEventName: "PostToolUse", updatedToolOutput: "{\"data\":[]}" } });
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

    it("recalls the fix of a shell command that exited non-zero, as Devin really reports it", async () => {
        // Arrange
        const hit = { type: "bugfix", title: "wrong require path", text: "The module is hooks/agent-io.js", score: 0.92 };
        global.fetch = jest.fn(async () => ({ ok: true, status: 200, json: async () => ({ data: [hit] }) }));
        const failed = exec("node -e \"require('./missing')\"", { success: true, output: MISSING_MODULE, error: null });
        const input = JSON.stringify({ ...payload("PostToolUse", failed), session_id: session("exit") });

        // Act
        const answer = await entry.run(["error-recall", "--agent", "devin", "--event", "PostToolUse"], { ...env(), KHALA_ERROR_RECALL: "1" }, sink(), { input });

        // Assert
        expect(global.fetch).toHaveBeenCalledTimes(1);
        expect(JSON.parse(global.fetch.mock.calls[0][1].body).query).toContain("Error: Cannot find module './missing'");
        expect(answer.hookSpecificOutput).toEqual({ hookEventName: "PostToolUse", additionalContext: expect.stringContaining("has been seen in this project before") });
    });

    it("recalls nothing for a shell command that exited 0", async () => {
        // Arrange
        const ok = exec("node -e 1", { success: true, output: shellOutput("done", 0), error: null });
        const input = JSON.stringify({ ...payload("PostToolUse", ok), session_id: session("ok") });

        // Act
        const answer = await entry.run(["error-recall", "--agent", "devin", "--event", "PostToolUse"], { ...env(), KHALA_ERROR_RECALL: "1" }, sink(), { input });

        // Assert
        expect(answer).toBeNull();
        expect(global.fetch).not.toHaveBeenCalled();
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

describe("devin adapter — fresh MCP answers, with the real hook", () => {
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
    const mcpCall = (tool, output) => payload("PostToolUse", { tool_name: tool, tool_input: { query: "capture" }, tool_response: { success: true, output, error: null } });
    const run = (input) => entry.run(["mcp-freshness", "--agent", "devin"], ENV, sink(), { input: JSON.stringify(input), modules: { "mcp-freshness": module } });

    it("takes a stale fact out of search_memory's answer through updatedToolOutput", async () => {
        // Arrange
        const text = JSON.stringify({ data: [fact("fresh", "a.js"), fact("stale", "b.js")] });

        // Act
        const answer = await run(mcpCall("mcp__khala__search_memory", text));

        // Assert
        expect(Object.keys(answer.hookSpecificOutput)).toEqual(["hookEventName", "updatedToolOutput"]);
        expect(answer.hookSpecificOutput.hookEventName).toBe("PostToolUse");
        expect(JSON.parse(answer.hookSpecificOutput.updatedToolOutput).data.map((item) => item.id)).toEqual(["fresh"]);
    });

    it("takes a stale fact out of a get_context answer Devin cut, from the whole answer", async () => {
        // Arrange
        const file = path.join(dir, OVERFLOWS, "a1b2", "content.txt");
        fs.mkdirSync(path.dirname(file), { recursive: true });
        const whole = { context: "fact fresh\n\n---\n\nfact stale", sources: [fact("fresh", "a.js"), fact("stale", "b.js")] };
        fs.writeFileSync(file, JSON.stringify(whole));
        const cut = `${JSON.stringify(whole).slice(0, 40)}… (900 chars truncated)\n<truncation_notice>\nFull output written to: ${file}\n</truncation_notice>`;

        // Act
        const answer = await run(mcpCall("mcp__khala__get_context", cut));

        // Assert
        const seen = JSON.parse(answer.hookSpecificOutput.updatedToolOutput);
        expect(seen.sources.map((source) => source.id)).toEqual(["fresh"]);
        expect(seen.context).toBe("fact fresh");
        expect(seen.staleOmitted).toBe(1);
    });

    it("leaves a fresh answer, a failed call and another server's tool as they came", async () => {
        // Arrange
        const fresh = JSON.stringify({ data: [fact("fresh", "a.js")] });
        const stale = JSON.stringify({ data: [fact("stale", "b.js")] });

        // Act
        const unchanged = await run(mcpCall("mcp__khala__search_memory", fresh));
        const failed = await run(payload("PostToolUse", { tool_name: "mcp__khala__search_memory", tool_response: { success: false, output: null, error: "timeout" } }));
        const other = await run(mcpCall("mcp__other__search_memory", stale));

        // Assert
        expect(unchanged).toBeNull();
        expect(failed).toBeNull();
        expect(other).toBeNull();
    });
});

describe("devin adapter — silence", () => {
    it.each(["session-start", "prompt-context", "memory-answer", "read-gate", "error-recall", "mcp-freshness"])(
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

describe("devin plugin manifest (.devin-plugin/plugin.json)", () => {
    const read = (file) => JSON.parse(fs.readFileSync(path.join(ROOT, file), "utf8"));

    it("loads only the Devin hooks template, never Claude Code's hooks/hooks.json, at the Claude Code plugin's version", () => {
        // Act
        const manifest = read(".devin-plugin/plugin.json");

        // Assert: without `exclusive`, Devin also loads hooks.json and hooks/hooks.json from the plugin root.
        expect(manifest.name).toBe("khala");
        expect(manifest.version).toBe(read(".claude-plugin/plugin.json").version);
        expect(manifest.hooks).toEqual({ paths: ["hooks/agents/devin.hooks.v1.json"], exclusive: true });
        expect(fs.existsSync(path.join(ROOT, manifest.hooks.paths[0]))).toBe(true);
        expect(fs.existsSync(path.join(ROOT, "hooks.json"))).toBe(false);
    });

    it("names its MCP server khala, so the freshness hook matches its tools, with no credential in the file", () => {
        // Act
        const manifest = read(".devin-plugin/plugin.json");

        // Assert
        expect(manifest.mcpServers).toEqual({ khala: { type: "http", url: "https://console.khala.p4f.app/api/mcp" } });
        expect(JSON.stringify(manifest)).not.toMatch(/p4f_live_|Bearer|Authorization/);
    });
});

describe("devin hooks template (hooks/agents/devin.hooks.v1.json)", () => {
    // The events Devin documents (lifecycle-hooks): a hook under any other name never fires.
    const DEVIN_EVENTS = ["PreToolUse", "PostToolUse", "PermissionRequest", "UserPromptSubmit", "Stop", "PreCompact", "PostCompaction", "SessionStart", "SessionTitle", "SessionEnd"];
    const template = () => JSON.parse(fs.readFileSync(path.join(ROOT, "hooks/agents/devin.hooks.v1.json"), "utf8"));
    const handlers = () => Object.entries(template()).flatMap(([event, groups]) => groups.flatMap((group) => group.hooks.map((hook) => ({ event, group, hook }))));

    it("is a hooks.v1 file: Devin's events at the top level, no wrapper", () => {
        // Act
        const events = Object.keys(template());

        // Assert
        expect(events.sort()).toEqual(["PostToolUse", "PreCompact", "PreToolUse", "SessionEnd", "SessionStart", "Stop", "UserPromptSubmit"]);
        expect(events.every((event) => DEVIN_EVENTS.includes(event))).toBe(true);
    });

    it("every hook runs agent-hook.js for the devin adapter, with a hook it knows", () => {
        // Act
        const all = handlers();

        // Assert
        expect(all.length).toBe(11);
        for (const { hook } of all) {
            const match = /^node "\$\{PLUGIN_ROOT\}\/hooks\/agent-hook\.js" ([a-z-]+) --agent devin( --event (?:PostToolUse|PreCompact|SessionEnd))?$/.exec(hook.command);
            expect(match).not.toBeNull();
            expect(entry.HOOKS).toHaveProperty(match[1]);
            expect(hook.type).toBe("command");
            expect(hook.timeout).toBeLessThanOrEqual(10);
        }
        // No usage (Devin reports none to hooks), no subagent event.
        expect(all.map((h) => h.hook.command).join("\n")).not.toMatch(/ usage |subagent-start/);
    });

    it("captures at every turn (Stop), before a compaction and at the end, each under its own event", () => {
        // Act
        const captures = handlers().filter((h) => / capture /.test(h.hook.command));

        // Assert — the capture reads the end events as final: what is left goes, whatever its size
        expect(captures.map((h) => [h.event, h.hook.command.replace(/^.* capture /, "")])).toEqual([
            ["Stop", "--agent devin"],
            ["PreCompact", "--agent devin --event PreCompact"],
            ["SessionEnd", "--agent devin --event SessionEnd"],
        ]);
        expect(captures.every((h) => h.group.matcher === undefined)).toBe(true);
    });

    it("Prism looks only at the shells and read, the recall only at the shells, the freshness only at Khala's queries", () => {
        // Arrange
        const matcherOf = (event, hook) => new RegExp(handlers().find((h) => h.event === event && h.hook.command.includes(` ${hook} `)).group.matcher);

        // Act
        const pre = matcherOf("PreToolUse", "read-gate");
        const recall = matcherOf("PostToolUse", "error-recall");
        const fresh = matcherOf("PostToolUse", "mcp-freshness");

        // Assert
        expect(["read", "exec", "shell_command"].every((tool) => pre.test(tool))).toBe(true);
        expect(["read_subagent", "notebook_read", "mcp_read_resource", "edit", "run_subagent"].some((tool) => pre.test(tool))).toBe(false);
        expect(["exec", "shell_command"].every((tool) => recall.test(tool))).toBe(true);
        expect(recall.test("read")).toBe(false);
        expect(handlers().find((h) => h.hook.command.includes(" error-recall ")).hook.command).toContain("--event PostToolUse");
        expect(["mcp__khala__search_memory", "mcp__khala__get_context"].every((tool) => fresh.test(tool))).toBe(true);
        expect(["mcp__khala__list_projects", "mcp__other__get_context", "mcp_call_tool", "exec"].some((tool) => fresh.test(tool))).toBe(false);
    });

    it("leaves no hooks.json or plugin.json at the repository root (Devin's and Copilot's plugin roots)", () => {
        // Act / Assert: the Devin plugin's manifest lives in .devin-plugin/ and loads only its own hooks.
        expect(fs.existsSync(path.join(ROOT, "hooks.json"))).toBe(false);
        expect(fs.existsSync(path.join(ROOT, "plugin.json"))).toBe(false);
    });
});
