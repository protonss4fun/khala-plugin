"use strict";

// The secret alert in the other agents: each one's own payload goes in through agent-hook.js, and
// its own answer comes out with the notice and without the value. The matchers of each hook file
// take the tools whose answers are read.

const fs = require("fs");
const os = require("os");
const path = require("path");
const entry = require("../hooks/agent-hook");
const secretAlert = require("../hooks/secret-alert");
const invocation = require("../hooks/agents/antigravity-invocation");
const { createPlugin } = require("../hooks/agents/openclaw-plugin");

const ROOT = path.join(__dirname, "..");
const UUID = "00000000-0000-4000-8000-000000000001";
const LINE = `CLIENT_SECRET=${UUID}`;
const ENV = { KHALA_API_KEY: `p4f_${"live"}_fakekey`, KHALA_URL: "http://localhost:5001", KHALA_PROJECT: "shop", KHALA_SESSION_ALERTS: "1", KHALA_LANG: "en" };
const NOTICE = "Khala caught a secret exposed in this session. Classification: Passwords and access › Keys and tokens · high severity. CLIENT_SECRET in the output of a command.";

let dir;
// The real hook, with its state in a temp folder.
const modules = { "secret-alert": { run: (env, out, deps) => secretAlert.run(env, out, { ...deps, stateDir: dir, audit: () => undefined }) } };
const sink = () => ({ data: "", write(text) { this.data += text; } });

beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "khala-agent-secret-"));
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

const nested = (answer) => answer.hookSpecificOutput.additionalContext;

describe("a shell command that printed a credential", () => {
    it.each([
        ["codex", { tool_name: "Bash", tool_input: { command: "printenv" }, tool_response: LINE }, nested],
        ["copilot", { tool_name: "Bash", tool_input: { command: "printenv" }, tool_result: { result_type: "success", text_result_for_llm: `${LINE}\n<shellId: 0 completed with exit code 0>` } }, (answer) => answer.additionalContext],
        ["devin", { tool_name: "exec", tool_input: { command: "printenv" }, tool_response: { success: true, output: `Output from command in shell d7a262:\n${LINE}\n\nExit code: 0\n`, error: null } }, nested],
        ["grok", { tool_name: "Shell", tool_input: { command: "printenv" }, tool_output: JSON.stringify({ exitCode: 0, stdout: LINE }) }, (answer) => answer.additional_context],
        ["grok-tui", { toolName: "run_terminal_command", toolInput: { command: "printenv" }, tool_response: { type: "Bash", output: [...Buffer.from(LINE)], exit_code: 0 } }, nested],
    ])("%s tells the model, without the value", async (agent, call, textOf) => {
        const payload = { hook_event_name: "PostToolUse", session_id: "s1", cwd: dir, ...call };

        const answer = await entry.run(["secret-alert", "--agent", agent, "--event", "PostToolUse"], ENV, sink(), { input: JSON.stringify(payload), modules });

        expect(textOf(answer)).toContain(NOTICE);
        expect(JSON.stringify(answer)).not.toContain(UUID);
    });

    it("grok reads what a failed command printed before its error", async () => {
        const call = { tool_name: "Shell", tool_input: { command: "npm start" }, tool_output: JSON.stringify({ exitCode: 1, stdout: LINE, stderr: "boom" }) };

        const answer = await entry.run(["secret-alert", "--agent", "grok", "--event", "PostToolUse"], ENV, sink(), { input: JSON.stringify({ session_id: "s1", cwd: dir, ...call }), modules });

        expect(answer.additional_context).toContain(NOTICE);
    });

    it("antigravity keeps the notice for the next request of the model", async () => {
        const conversationId = `secret-${process.pid}-${Date.now()}`;
        const runHook = (argv, env, out, deps) => (argv[0] === "secret-alert" ? entry.run(argv, env, out, { ...deps, modules }) : null);
        const send = (mode, payload) => invocation.main(mode, { input: JSON.stringify({ conversationId, workspacePaths: [dir], ...payload }), env: ENV, out: sink(), runHook });

        const posted = await send("post", { hookEventName: "PostToolUse", toolCall: { name: "run_command", args: { CommandLine: "printenv" } }, result: LINE, error: "" });
        const delivered = await send("pre", { hookEventName: "PreInvocation", lastUserInput: "" });
        fs.rmSync(invocation.statePath(conversationId, ENV), { force: true });

        expect(posted).toBeNull();
        expect(JSON.stringify(delivered.injectSteps)).toContain(NOTICE);
        expect(JSON.stringify(delivered)).not.toContain(UUID);
    });

    it("openclaw keeps the notice for the session's next turn", async () => {
        const handlers = {};
        const runHook = (hook, payload, { event } = {}) =>
            hook === "secret-alert" ? entry.run([hook, "--agent", "openclaw", ...(event ? ["--event", event] : [])], ENV, sink(), { input: JSON.stringify(payload), modules }) : null;
        createPlugin({ runHook, transcriptDir: () => dir }).register({ on: (name, handler) => (handlers[name] = handler) });
        const ctx = { sessionId: "s1", sessionKey: "agent:main:main", workspaceDir: dir };

        await handlers.after_tool_call({ toolName: "exec", toolCallId: "t1", params: { command: "printenv" }, result: { content: [{ type: "text", text: LINE }], details: { exitCode: 0 } } }, ctx);
        const next = await handlers.before_prompt_build({ prompt: "and now?" }, ctx);

        expect(next.prependContext).toContain(NOTICE);
        expect(next.prependContext).not.toContain(UUID);
    });
});

describe("the tools each hook file sends to the alert", () => {
    const json = (file) => JSON.parse(fs.readFileSync(path.join(ROOT, file), "utf8"));
    /** The matchers of the alert's entries, whatever the shape of the file. */
    const matchersOf = (value, matcher) => {
        if (Array.isArray(value)) return value.flatMap((item) => matchersOf(item, matcher));
        if (!value || typeof value !== "object") return [];
        const own = value.matcher || matcher;
        if (typeof value.command === "string") return /secret-alert/.test(value.command) ? [own] : [];
        return Object.values(value).flatMap((item) => matchersOf(item, own));
    };

    it.each([
        ["hooks/hooks.json", 2, ["Bash", "Read", "Grep", "mcp__notes__read"], ["Edit", "Write"]],
        [".codex-plugin/hooks.json", 1, ["Bash", "mcp__notes__read"], ["apply_patch"]],
        [".cursor-plugin/hooks.json", 2, ["Shell", "Read", "MCP:read"], ["Write"]],
        [".grok-plugin/hooks.json", 1, ["read_file", "run_terminal_command", "notes__read"], ["list_dir"]],
        ["hooks/agents/copilot.hooks.json", 2, ["Bash", "powershell", "Read", "view", "notes-read"], ["Edit"]],
        ["hooks/agents/devin.hooks.v1.json", 1, ["read", "exec", "shell_command", "mcp__notes__read"], ["edit"]],
    ])("%s", (file, count, taken, left) => {
        const matchers = matchersOf(json(file));

        expect(matchers).toHaveLength(count);
        for (const matcher of matchers) {
            const matches = (name) => new RegExp(`^(?:${matcher})$`).test(name);
            expect(taken.filter((name) => !matches(name))).toEqual([]);
            expect(left.filter(matches)).toEqual([]);
        }
    });
});
