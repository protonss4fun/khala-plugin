"use strict";

// Tests for a host that opens the agent once per message (rule 05, AAA). The promise: with
// KHALA_IDLE_MINUTES, the SessionEnd of each answer does not close the conversation; its messages are
// distilled together once it stays quiet, nothing short is dropped, and without the variable the
// capture works as before.

const fs = require("fs");
const os = require("os");
const path = require("path");

const distill = require("../hooks/session-distill");
const agentIdle = require("../hooks/agent-idle");
const agentCapture = require("../hooks/agent-capture");
const entry = require("../hooks/agent-hook");
const sessionStart = require("../hooks/session-start");
const { createLocalStore } = require("../hooks/local-store");
const { distilledOffset } = require("../hooks/distill-transcript");

const MINUTE = 60 * 1000;
const PLAIN = Object.freeze({ KHALA_API_KEY: "p4f_live_x", KHALA_URL: "http://localhost:5001", KHALA_PROJECT: "khala" });
const HOST = Object.freeze({ ...PLAIN, KHALA_IDLE_MINUTES: "15" });

let dir;
let transcript;
let deps;
let clock;
let onSleep;

beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "khala-goes-on-"));
    transcript = path.join(dir, "s1.jsonl");
    clock = Date.now();
    onSleep = () => undefined;
    deps = {
        readdir: () => [],
        loadErrorCounts: () => ({}),
        distill: jest.fn(() => [{ type: "decision", title: "Kept" }]),
        postIngest: jest.fn(async () => true),
        fallback: jest.fn(),
        store: createLocalStore({ baseDir: path.join(dir, "store") }),
        seenOpts: { dir },
        tmpDir: dir,
        lockPollMs: 5,
        audit: jest.fn(),
        idle: {
            tmpDir: dir,
            now: () => clock,
            isAlive: () => true,
            sleep: async (ms) => {
                clock += ms;
                await onSleep();
            },
        },
    };
});

afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

const say = (content) => fs.appendFileSync(transcript, `${JSON.stringify({ type: "user", message: { content } })}\n`);
const ended = (name = "SessionEnd") => JSON.stringify({ transcript_path: transcript, cwd: "/repos/khala", session_id: "s1", hook_event_name: name });
const steps = () => deps.audit.mock.calls.map(([line]) => `${line.step}:${line.outcome}`);

describe("idleMsOf", () => {
    it.each([
        [undefined, 0],
        ["", 0],
        ["abc", 0],
        ["0", 0],
        ["-5", 0],
        ["15", 15 * MINUTE],
        ["999", 120 * MINUTE],
    ])("reads KHALA_IDLE_MINUTES=%s as %s ms", (value, expected) => {
        expect(agentIdle.idleMsOf({ KHALA_IDLE_MINUTES: value })).toBe(expected);
    });
});

describe("the distillation worker under a host that opens one process per message", () => {
    it("reads the messages of one conversation together, once, after it goes quiet", async () => {
        // Arrange — a second answer ends while the first one's worker waits
        say("The orders service owns the retry of the refunds from this week on, not the gateway.");
        let isFirst = true;
        onSleep = async () => {
            if (!isFirst) return;
            isFirst = false;
            say("And the limit of that retry is five attempts, one per hour, for every merchant.");
            await distill.work(ended(), HOST, deps);
        };

        // Act
        await distill.work(ended(), HOST, deps);

        // Assert
        expect(deps.distill).toHaveBeenCalledTimes(1);
        const read = deps.distill.mock.calls[0][0].transcript;
        expect(read).toContain("owns the retry");
        expect(read).toContain("five attempts");
        expect(distilledOffset("s1", deps)).toBe(fs.statSync(transcript).size);
    });

    it("keeps a stretch too short to distill and reads it with the next message", async () => {
        // Arrange
        say("ok");
        await distill.work(ended(), HOST, deps);
        expect(deps.distill).not.toHaveBeenCalled();
        expect(steps()).toContain("skip:deferred");
        expect(distilledOffset("s1", deps)).toBe(0);
        say("The orders service owns the retry of the refunds from this week on, not the gateway.");

        // Act
        await distill.work(ended(), HOST, deps);

        // Assert
        expect(deps.distill.mock.calls[0][0].transcript).toContain("user: ok");
    });

    it("does not wait when a part is already due by size", async () => {
        // Arrange
        say("x".repeat(31000));
        const calls = [];
        onSleep = () => calls.push(deps.distill.mock.calls.length);

        // Act
        await distill.work(ended(), HOST, deps);

        // Assert
        expect(calls[0]).toBe(1);
        expect(deps.distill).toHaveBeenCalledTimes(1);
    });

    it("tries again when the quiet conversation could not be delivered", async () => {
        // Arrange
        say("The orders service owns the retry of the refunds from this week on, not the gateway.");
        deps.distill.mockReturnValueOnce(null);
        deps.fallback.mockResolvedValue(false);

        // Act
        await distill.work(ended(), HOST, deps);

        // Assert
        expect(deps.distill).toHaveBeenCalledTimes(2);
        expect(deps.postIngest).toHaveBeenCalledTimes(1);
    });

    describe("a conversation whose worker died with the machine", () => {
        const left = "The orders service owns the retry of the refunds from this week on, not the gateway.";
        const other = () => path.join(dir, "s2.jsonl");
        const leave = async (env) => {
            fs.writeFileSync(other(), `${JSON.stringify({ type: "user", message: { content: left } })}\n`);
            agentIdle.startTurn({ session_id: "s2", transcript_path: other(), cwd: "/repos/khala", hook_event_name: "UserPromptSubmit" }, { name: "claude", idleMs: 15 * MINUTE }, { tmpDir: dir, now: () => clock - 2 * 60 * MINUTE, env });
        };

        it("is read by the next answer of another conversation, once", async () => {
            // Arrange
            await leave(HOST);
            say("ok");

            // Act
            await distill.work(ended(), HOST, deps);
            await distill.work(ended(), HOST, deps);

            // Assert
            expect(deps.distill).toHaveBeenCalledTimes(1);
            expect(deps.distill.mock.calls[0][0].transcript).toContain("owns the retry");
            expect(distilledOffset("s2", deps)).toBe(fs.statSync(other()).size);
            expect(fs.existsSync(path.join(dir, `${agentIdle.PREFIX}s2.json`))).toBe(false);
        });

        it.each([
            ["the login of another account", { CLAUDE_CONFIG_DIR: "/accounts/other" }],
            ["another project", { CLAUDE_PROJECT_DIR: "/repos/payroll" }],
            ["another Khala credential", { KHALA_API_KEY: "p4f_live_y" }],
            ["another Khala server", { KHALA_URL: "http://localhost:5002" }],
            ["another fixed Khala project", { KHALA_PROJECT: "payroll" }],
        ])("is never read with %s", async (_name, other) => {
            // Arrange
            await leave({ ...HOST, ...other });
            say("ok");

            // Act
            await distill.work(ended(), HOST, deps);

            // Assert
            expect(deps.distill).not.toHaveBeenCalled();
            expect(fs.existsSync(path.join(dir, `${agentIdle.PREFIX}s2.json`))).toBe(true);
        });
    });

    it("leaves a live conversation to its own worker", async () => {
        // Arrange — s2 is being answered right now
        const other = path.join(dir, "s2.jsonl");
        fs.writeFileSync(other, "{}\n");
        agentIdle.startTurn({ session_id: "s2", transcript_path: other, cwd: "/repos/khala", hook_event_name: "UserPromptSubmit" }, { name: "claude", idleMs: 15 * MINUTE }, { tmpDir: dir, now: () => clock, env: HOST });
        say("ok");

        // Act
        await distill.work(ended(), HOST, deps);

        // Assert
        expect(fs.existsSync(path.join(dir, `${agentIdle.PREFIX}s2.json`))).toBe(true);
        expect(deps.audit.mock.calls.some(([line]) => line.session === "s2" || line.sessionId === "s2")).toBe(false);
    });

    it("gives up a left conversation that keeps failing", async () => {
        // Arrange
        const other = path.join(dir, "s2.jsonl");
        fs.writeFileSync(other, "{}\n");
        const adapter = { name: "fake", idleMs: 15 * MINUTE };
        const event = (id) => ({ session_id: id, transcript_path: id === "s2" ? other : transcript, cwd: dir });
        say("ok");
        agentIdle.startTurn({ ...event("s2"), hook_event_name: "UserPromptSubmit" }, adapter, { tmpDir: dir, now: () => clock - 2 * 60 * MINUTE, env: HOST });
        const capture = jest.fn(async (read, _adapter, _env, { onOutcome }) => {
            if (read.session_id === "s2") onOutcome({ outcome: "failed" });
            return false;
        });
        const answer = async () => {
            clock += 60 * MINUTE;
            await agentIdle.follow({ ...event("s1"), hook_event_name: "Stop" }, adapter, HOST, { ...deps.idle, capture });
        };

        // Act
        for (let turn = 0; turn < 6; turn++) await answer();

        // Assert
        const tries = capture.mock.calls.filter(([read]) => read.session_id === "s2").length;
        expect(tries).toBe(3 * (agentIdle.IDLE_RETRIES + 1));
    });

    it("an error already distilled does not make a later trivial stretch worth it", async () => {
        // Arrange — the error is of an earlier stretch, and this one does not show it
        deps.loadErrorCounts = () => ({ "0123456789abcdef": { tool: "Bash", count: 5 } });
        say("ok");

        // Act
        await distill.work(ended(), HOST, deps);

        // Assert
        expect(deps.distill).not.toHaveBeenCalled();
    });

    it("still distills before a compaction at once", async () => {
        // Arrange
        say("The orders service owns the retry of the refunds from this week on, not the gateway.");
        const slept = jest.fn();
        onSleep = slept;

        // Act
        await distill.work(ended("PreCompact"), HOST, deps);

        // Assert
        expect(deps.distill).toHaveBeenCalledTimes(1);
        expect(slept).not.toHaveBeenCalled();
    });

    it("without the variable, closes at the first SessionEnd as before", async () => {
        // Arrange
        say("ok");

        // Act
        await distill.work(ended(), PLAIN, deps);

        // Assert
        expect(steps()).toContain("skip:not worth");
        expect(distilledOffset("s1", deps)).toBe(fs.statSync(transcript).size);
    });
});

describe("session start", () => {
    it.each([
        ["marks the answer in progress under such a host", HOST, true],
        ["marks nothing without the variable", PLAIN, false],
    ])("%s", async (_name, env, expected) => {
        // Arrange
        const input = JSON.stringify({ session_id: "s1", cwd: dir, source: "resume", hook_event_name: "SessionStart" });

        // Act
        await sessionStart.run({ ...env, KHALA_URL: "http://127.0.0.1:9" }, { write: () => true }, { input, tmpDir: dir, loadDigest: async () => null, store: deps.store });

        // Assert
        const file = path.join(dir, `${agentIdle.PREFIX}s1.json`);
        expect(fs.existsSync(file)).toBe(expected);
        if (expected) expect(JSON.parse(fs.readFileSync(file, "utf8")).busy).toBe(true);
    });
});

describe("the least a quiet conversation must have in the agents that send it to the server", () => {
    const idle = { session_id: "s1", hook_event_name: agentIdle.IDLE_EVENT };

    it.each([
        ["a few short messages", HOST, 200, true],
        ["less than that", HOST, 199, false],
        ["the same, without the variable", PLAIN, 1999, false],
        ["a part's worth, without the variable", PLAIN, 2000, true],
    ])("%s", (_name, env, chars, expected) => {
        expect(agentCapture.isDue(idle, chars, { env })).toBe(expected);
    });

    it("sends the short conversation", async () => {
        // Arrange
        fs.writeFileSync(transcript, `${"a".repeat(300)}\n`);
        const postInference = jest.fn(async () => true);
        const adapter = { name: "fake", transcriptText: (text) => text };
        const event = { ...idle, transcript_path: transcript, cwd: dir };

        // Act
        await agentCapture.run(event, adapter, HOST, { ...deps, postInference });

        // Assert
        expect(postInference).toHaveBeenCalledTimes(1);
    });
});

describe("the other agents (agent-hook.js)", () => {
    const ADAPTERS = { fake: { name: "fake", transcriptText: (text) => text } };
    const eventFile = (name) => {
        const file = path.join(dir, `${agentCapture.EVENT_PREFIX}1.json`);
        fs.writeFileSync(file, JSON.stringify({ session_id: "s1", hook_event_name: name }));
        return file;
    };

    it("takes SessionEnd as the end of a turn and follows the conversation", async () => {
        // Arrange
        const capture = jest.fn(async () => false);
        const idle = jest.fn(async () => false);

        // Act
        await entry.runWorker(["capture", "--agent", "fake"], { ...HOST, [agentCapture.EVENT_FILE_ENV]: eventFile("SessionEnd") }, { adapters: ADAPTERS, tmpDir: dir, capture, idle });

        // Assert
        expect(capture.mock.calls[0][0].hook_event_name).toBe("Stop");
        expect(idle.mock.calls[0][1].idleMs).toBe(15 * MINUTE);
    });

    it("keeps SessionEnd, and follows nothing, without the variable", async () => {
        // Arrange
        const capture = jest.fn(async () => false);
        const idle = jest.fn();

        // Act
        await entry.runWorker(["capture", "--agent", "fake"], { ...PLAIN, [agentCapture.EVENT_FILE_ENV]: eventFile("SessionEnd") }, { adapters: ADAPTERS, tmpDir: dir, capture, idle });

        // Assert
        expect(capture.mock.calls[0][0].hook_event_name).toBe("SessionEnd");
        expect(idle).not.toHaveBeenCalled();
    });

    it("gives the usage report the real event", async () => {
        // Arrange
        const report = jest.fn(async () => true);

        // Act
        await entry.runWorker(["usage", "--agent", "fake"], { ...HOST, [agentCapture.EVENT_FILE_ENV]: eventFile("SessionEnd") }, { adapters: ADAPTERS, tmpDir: dir, report });

        // Assert
        expect(report.mock.calls[0][0].hook_event_name).toBe("SessionEnd");
    });
});
