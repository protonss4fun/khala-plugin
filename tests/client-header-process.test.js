"use strict";

// The agent in x-khala-client, end to end (rule 05, AAA): the real processes each agent runs send
// their own agent to the API, never Claude Code's. A stub server records the header of every call.

const fs = require("fs");
const http = require("http");
const os = require("os");
const path = require("path");
const { spawn } = require("child_process");

const ROOT = path.join(__dirname, "..");
const VERSION = require("../.claude-plugin/plugin.json").version;

function stubServer() {
    const seen = [];
    const server = http.createServer((req, res) => {
        seen.push(req.headers["x-khala-client"]);
        res.setHeader("content-type", "application/json");
        res.end("{}");
    });
    return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve({ server, seen })));
}

function runProcess(args, input, env) {
    return new Promise((resolve) => {
        const child = spawn(process.execPath, args, { env, cwd: env.HOME, stdio: ["pipe", "ignore", "ignore"] });
        child.on("close", resolve);
        child.stdin.end(input);
    });
}

describe("x-khala-client from the processes each agent runs", () => {
    let stub;
    let env;

    beforeEach(async () => {
        stub = await stubServer();
        const home = fs.mkdtempSync(path.join(os.tmpdir(), "khala-client-agent-"));
        env = {
            PATH: process.env.PATH,
            HOME: home,
            KHALA_API_KEY: `p4f_live_${"a".repeat(64)}`,
            KHALA_URL: `http://127.0.0.1:${stub.server.address().port}`,
            KHALA_PROJECT_ID: "probe",
        };
    });

    afterEach(() => {
        stub.server.close();
        fs.rmSync(env.HOME, { recursive: true, force: true });
    });

    it("Antigravity's in-process hooks (session start, each prompt) say antigravity", async () => {
        // Arrange
        const payload = JSON.stringify({
            conversationId: "c1",
            rootConversationId: "c1",
            cwd: env.HOME,
            workspacePaths: [env.HOME],
            lastUserInput: "how does the billing retry queue work in this project?",
        });
        const script = path.join(ROOT, "hooks", "agents", "antigravity-invocation.js");

        // Act
        await runProcess([script, "start"], payload, env);
        await runProcess([script, "pre"], payload, env);

        // Assert
        expect(stub.seen.length).toBeGreaterThan(0);
        expect(new Set(stub.seen)).toEqual(new Set([`khala-plugin/${VERSION} (antigravity)`]));
    }, 20_000);

    it("a hook run through agent-hook.js says the agent of --agent", async () => {
        // Arrange
        const payload = JSON.stringify({ session_id: "s1", cwd: env.HOME, hook_event_name: "SessionStart" });

        // Act
        await runProcess([path.join(ROOT, "hooks", "agent-hook.js"), "session-start", "--agent", "codex"], payload, env);

        // Assert
        expect(stub.seen.length).toBeGreaterThan(0);
        expect(new Set(stub.seen)).toEqual(new Set([`khala-plugin/${VERSION} (codex)`]));
    }, 20_000);
});
