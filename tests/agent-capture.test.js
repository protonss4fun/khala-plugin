"use strict";

// Tests for the capture in other agents (rule 05, AAA). The promise: what the agent's transcript
// gained since the last capture goes once to /observations/infer when it is due, nothing is sent
// twice, a failure is retried later, and without a credential nothing happens at all.

const fs = require("fs");
const os = require("os");
const path = require("path");

const agentCapture = require("../hooks/agent-capture");
const { distilledOffset, recordDistilled } = require("../hooks/distill-transcript");
const { MIN_PART_CHARS } = require("../hooks/capture-parts");

const ADAPTER = { name: "fake", transcriptText: (raw) => raw.trim() };
const ENV = { KHALA_API_KEY: "k", KHALA_URL: "https://khala.test", KHALA_PROJECT: "proj" };

let dir;
let transcript;
beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "khala-agent-capture-"));
    transcript = path.join(dir, "rollout.jsonl");
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

const deps = (extra = {}) => ({ tmpDir: dir, seenOpts: { dir }, audit: () => undefined, lockWaitMs: 0, ...extra });
const event = (name = "SessionEnd") => ({ hook_event_name: name, session_id: "s1", transcript_path: transcript, cwd: dir });
const posting = (ok = true) => {
    const sent = [];
    const post = async (args) => {
        sent.push(args);
        args.onResult({ status: ok ? 200 : 400, count: ok ? 2 : undefined });
        return ok;
    };
    return { sent, post };
};

describe("agent-capture — restricted project", () => {
    it("sends nothing when the project is blocked for the account", async () => {
        // Arrange
        fs.writeFileSync(transcript, `${"x".repeat(MIN_PART_CHARS)}\n`);
        const { sent, post } = posting();
        const trail = [];
        const store = { ownerOf: jest.fn(() => "o1"), loadAlerts: () => null, loadAccess: jest.fn(() => "none") };

        // Act
        const result = await agentCapture.run(event(), ADAPTER, ENV, deps({ postInference: post, store, audit: (e) => trail.push(e) }));

        // Assert
        expect(result).toBe(false);
        expect(sent).toHaveLength(0);
        expect(store.loadAccess).toHaveBeenCalledWith("proj", { owner: "o1" });
        expect(trail).toEqual([expect.objectContaining({ outcome: "skipped", reason: "restricted" })]);
    });

    it("blocked, then released: the text written while blocked is never sent", async () => {
        // Arrange
        fs.writeFileSync(transcript, `${"o".repeat(MIN_PART_CHARS)}\n`);
        const { sent, post } = posting();
        let access = "none";
        const store = { ownerOf: () => "o1", loadAlerts: () => null, loadAccess: () => access };
        await agentCapture.run(event(), ADAPTER, ENV, deps({ postInference: post, store }));
        access = "open";
        fs.appendFileSync(transcript, `${"n".repeat(MIN_PART_CHARS)}\n`);

        // Act
        await agentCapture.run(event(), ADAPTER, ENV, deps({ postInference: post, store }));

        // Assert
        expect(sent).toHaveLength(1);
        expect(sent[0].transcript).toBe("n".repeat(MIN_PART_CHARS));
    });

    it("blocked on a turn that is not due yet: that text is skipped too, never sent after the release", async () => {
        // Arrange — a Stop with less than a part: "not due" used to return before the gate, keeping the offset
        fs.writeFileSync(transcript, `${"o".repeat(10)}\n`);
        const { sent, post } = posting();
        let access = "none";
        const store = { ownerOf: () => "o1", loadAlerts: () => null, loadAccess: () => access };
        const trail = [];
        await agentCapture.run(event("Stop"), ADAPTER, ENV, deps({ postInference: post, store, audit: (e) => trail.push(e) }));
        access = "open";
        fs.appendFileSync(transcript, `${"n".repeat(MIN_PART_CHARS)}\n`);

        // Act
        await agentCapture.run(event("SessionEnd"), ADAPTER, ENV, deps({ postInference: post, store }));

        // Assert
        expect(trail[0]).toMatchObject({ outcome: "skipped", reason: "restricted" });
        expect(sent).toHaveLength(1);
        expect(sent[0].transcript).toBe("n".repeat(MIN_PART_CHARS));
    });

    it("blocked: the offset stops at the last complete line, so a line still being written is not cut", async () => {
        // Arrange
        fs.writeFileSync(transcript, `${"o".repeat(10)}\npartial`);
        const store = { ownerOf: () => "o1", loadAlerts: () => null, loadAccess: () => "none" };

        // Act
        await agentCapture.run(event("Stop"), ADAPTER, ENV, deps({ postInference: jest.fn(), store }));

        // Assert
        expect(distilledOffset("s1", deps())).toBe(11);
    });

    it("still sends when the stored access is not none", async () => {
        // Arrange
        fs.writeFileSync(transcript, `${"x".repeat(MIN_PART_CHARS)}\n`);
        const { sent, post } = posting();
        const store = { ownerOf: jest.fn(() => "o1"), loadAlerts: () => null, loadAccess: jest.fn(() => "member") };

        // Act
        const result = await agentCapture.run(event(), ADAPTER, ENV, deps({ postInference: post, store }));

        // Assert
        expect(result).toBe(true);
        expect(sent).toHaveLength(1);
    });
});

describe("agent-capture — isDue", () => {
    it("sends what is left at SessionEnd and PreCompact from the minimum on", () => {
        // Act / Assert
        expect(agentCapture.isDue(event("SessionEnd"), MIN_PART_CHARS, { env: {}, deps: deps() })).toBe(true);
        expect(agentCapture.isDue(event("PreCompact"), MIN_PART_CHARS - 1, { env: {}, deps: deps() })).toBe(false);
    });

    it("sends at Stop a part's worth of text, or the minimum once the interval passed", () => {
        // Arrange
        const now = Date.now();
        recordDistilled("s1", 0, { seenOpts: { dir }, now: () => now - 16 * 60 * 1000 });

        // Act / Assert
        expect(agentCapture.isDue(event("Stop"), 30000, { env: {}, deps: deps(), now })).toBe(true);
        expect(agentCapture.isDue(event("Stop"), MIN_PART_CHARS, { env: {}, deps: deps(), now })).toBe(true);
        expect(agentCapture.isDue(event("Stop"), MIN_PART_CHARS, { env: {}, deps: deps(), now: now - 15 * 60 * 1000 })).toBe(false);
    });
});

describe("agent-capture — Idle (agent-idle.js)", () => {
    it("sends what is pending from the minimum on, before the interval and without a part's worth", () => {
        // Arrange
        const now = Date.now();
        recordDistilled("s1", 0, { seenOpts: { dir }, now: () => now });

        // Act / Assert
        expect(agentCapture.isDue(event("Idle"), MIN_PART_CHARS, { env: {}, deps: deps(), now })).toBe(true);
        expect(agentCapture.isDue(event("Idle"), MIN_PART_CHARS - 1, { env: {}, deps: deps(), now })).toBe(false);
    });

    it("tries again a part the server failed at Stop, and audits the step as idle", async () => {
        // Arrange
        fs.writeFileSync(transcript, `${"x".repeat(MIN_PART_CHARS)}\n`);
        const failing = posting(false);
        const working = posting(true);
        const now = Date.now();
        recordDistilled("s1", 0, { seenOpts: { dir }, now: () => now - 16 * 60 * 1000 });
        const trail = [];
        await agentCapture.run(event("Stop"), ADAPTER, ENV, deps({ postInference: failing.post, now: () => now }));

        // Act
        const result = await agentCapture.run(event("Idle"), ADAPTER, ENV, deps({ postInference: working.post, now: () => now + 1000, audit: (e) => trail.push(e) }));

        // Assert
        expect(failing.sent).toHaveLength(1);
        expect(result).toBe(true);
        expect(working.sent).toHaveLength(1);
        expect(trail).toEqual([expect.objectContaining({ step: "idle", outcome: "accepted" })]);
    });

    it("leaves a line still being written for the next capture: the session goes on", async () => {
        // Arrange
        fs.writeFileSync(transcript, `${"x".repeat(MIN_PART_CHARS)}\npartial`);
        const { sent, post } = posting();

        // Act
        await agentCapture.run(event("Idle"), ADAPTER, ENV, deps({ postInference: post }));

        // Assert
        expect(sent).toHaveLength(1);
        expect(sent[0].transcript).not.toContain("partial");
        expect(distilledOffset("s1", { seenOpts: { dir } })).toBe(MIN_PART_CHARS + 1);
    });
});

describe("agent-capture — onOutcome (agent-idle.js retries on it)", () => {
    it("reports a refused send and a busy lock, the same entries the audit gets", async () => {
        // Arrange
        fs.writeFileSync(transcript, `${"x".repeat(MIN_PART_CHARS)}\n`);
        const { post } = posting(false);
        const seen = [];
        const trail = [];
        const lockDir = `${require("../hooks/session-seen").seenPath("s1", "agent-capture", dir)}.lock`;

        // Act
        await agentCapture.run(event("Idle"), ADAPTER, ENV, deps({ postInference: post, onOutcome: (e) => seen.push(e), audit: (e) => trail.push(e) }));
        fs.mkdirSync(lockDir);
        await agentCapture.run(event("Idle"), ADAPTER, ENV, deps({ postInference: post, onOutcome: (e) => seen.push(e), audit: (e) => trail.push(e) }));

        // Assert
        expect(seen).toEqual(trail);
        expect(seen).toEqual([
            expect.objectContaining({ outcome: "rejected", status: 400 }),
            expect.objectContaining({ outcome: "skipped", reason: "busy" }),
        ]);
    });
});

describe("agent-capture — run", () => {
    it("sends the new conversation once and moves the session's offset", async () => {
        // Arrange
        fs.writeFileSync(transcript, `${"x".repeat(MIN_PART_CHARS)}\n`);
        const { sent, post } = posting();

        // Act
        const first = await agentCapture.run(event(), ADAPTER, ENV, deps({ postInference: post }));
        const again = await agentCapture.run(event(), ADAPTER, ENV, deps({ postInference: post }));

        // Assert
        expect(first).toBe(true);
        expect(again).toBe(false);
        expect(sent).toHaveLength(1);
        expect(sent[0]).toMatchObject({ apiKey: "k", url: "https://khala.test", projectId: "proj", sessionId: "s1" });
        expect(sent[0].transcript).toHaveLength(MIN_PART_CHARS);
        expect(distilledOffset("s1", { seenOpts: { dir } })).toBe(MIN_PART_CHARS + 1);
    });

    it("keeps the most recent characters when the conversation is longer than the API reads", async () => {
        // Arrange
        fs.writeFileSync(transcript, `${"a".repeat(10)}${"b".repeat(agentCapture.MAX_SENT_CHARS)}\n`);
        const { sent, post } = posting();

        // Act
        await agentCapture.run(event(), ADAPTER, ENV, deps({ postInference: post }));

        // Assert
        expect(sent[0].transcript).toBe("b".repeat(agentCapture.MAX_SENT_CHARS));
    });

    it("leaves the offset where it was when the server refuses, so the next capture retries", async () => {
        // Arrange
        fs.writeFileSync(transcript, `${"x".repeat(MIN_PART_CHARS)}\n`);
        const trail = [];
        const { post } = posting(false);

        // Act
        const result = await agentCapture.run(event(), ADAPTER, ENV, deps({ postInference: post, audit: (e) => trail.push(e) }));

        // Assert
        expect(result).toBe(false);
        expect(distilledOffset("s1", { seenOpts: { dir } })).toBe(0);
        expect(trail).toEqual([expect.objectContaining({ hook: "agent-capture", agent: "fake", outcome: "rejected", status: 400 })]);
    });

    it("does not send a short turn at Stop", async () => {
        // Arrange
        fs.writeFileSync(transcript, "short turn");
        const { sent, post } = posting();

        // Act
        const result = await agentCapture.run(event("Stop"), ADAPTER, ENV, deps({ postInference: post }));

        // Assert
        expect(result).toBe(false);
        expect(sent).toEqual([]);
    });

    it.each([
        ["no credential", {}, event(), ADAPTER],
        ["no transcript path", ENV, { ...event(), transcript_path: undefined }, ADAPTER],
        ["an adapter without a transcript parser", ENV, event(), { name: "devin" }],
        ["no event", ENV, null, ADAPTER],
    ])("stays silent with %s", async (label, env, ev, adapter) => {
        // Arrange
        const { sent, post } = posting();
        const trail = [];

        // Act
        const result = await agentCapture.run(ev, adapter, env, deps({ postInference: post, audit: (e) => trail.push(e) }));

        // Assert
        expect(result).toBe(false);
        expect(sent).toEqual([]);
        expect(trail[0].outcome).toBe("skipped");
    });

    it("skips when the project cannot be named", async () => {
        // Arrange
        fs.writeFileSync(transcript, `${"x".repeat(MIN_PART_CHARS)}\n`);
        const trail = [];
        const env = { KHALA_API_KEY: "k" };

        // Act
        const result = await agentCapture.run({ ...event(), cwd: "" }, ADAPTER, env, deps({ audit: (e) => trail.push(e) }));

        // Assert
        expect(result).toBe(false);
        expect(trail[0]).toMatchObject({ outcome: "skipped", reason: "no project" });
    });

    it("skips while another worker holds the session", async () => {
        // Arrange
        fs.writeFileSync(transcript, `${"x".repeat(MIN_PART_CHARS)}\n`);
        const { sent, post } = posting();
        let release;
        const slow = (args) => new Promise((resolve) => { release = () => resolve(post(args)); });
        const holding = agentCapture.run(event(), ADAPTER, ENV, deps({ postInference: slow }));
        await new Promise((resolve) => setImmediate(resolve));
        const trail = [];

        // Act
        const second = await agentCapture.run(event(), ADAPTER, ENV, deps({ postInference: post, audit: (e) => trail.push(e) }));
        release();
        await holding;

        // Assert
        expect(second).toBe(false);
        expect(trail[0]).toMatchObject({ outcome: "skipped", reason: "busy" });
        expect(sent).toHaveLength(1);
    });

    it("records a failure and never throws when the transcript cannot be read", async () => {
        // Arrange
        const trail = [];

        // Act
        const result = await agentCapture.run(event(), ADAPTER, ENV, deps({ audit: (e) => trail.push(e) }));

        // Assert
        expect(result).toBe(false);
        expect(trail[0]).toMatchObject({ outcome: "failed", reason: "ENOENT" });
    });
});

describe("agent-capture — dispatch and readEventFile", () => {
    it("writes the event in the scratch directory and starts a detached worker for the agent", () => {
        // Arrange
        const spawned = [];
        const spawn = (cmd, args, opts) => {
            spawned.push({ cmd, args, opts });
            return { unref: () => undefined };
        };

        // Act
        const file = agentCapture.dispatch(event(), "fake", { tmpDir: dir, spawn });

        // Assert
        expect(path.dirname(file)).toBe(dir);
        expect(spawned[0].args.slice(1)).toEqual(["capture", "--agent", "fake"]);
        expect(spawned[0].opts).toMatchObject({ detached: true, stdio: "ignore" });
        expect(spawned[0].opts.env).toMatchObject({ [agentCapture.WORKER_ENV]: "1", [agentCapture.EVENT_FILE_ENV]: file });
        expect(agentCapture.readEventFile(file, { tmpDir: dir })).toEqual(event());
        expect(fs.existsSync(file)).toBe(false);
    });

    it("returns null instead of throwing when the worker cannot start", () => {
        // Act
        const file = agentCapture.dispatch(event(), "fake", { tmpDir: dir, spawn: () => { throw new Error("EAGAIN"); } });

        // Assert
        expect(file).toBeNull();
    });

    it("never reads a file outside the scratch directory or without the prefix", () => {
        // Arrange
        const outside = path.join(os.tmpdir(), `${agentCapture.EVENT_PREFIX}x.json`);
        const unprefixed = path.join(dir, "other.json");
        fs.writeFileSync(unprefixed, "{}");

        // Act / Assert
        expect(agentCapture.readEventFile(outside, { tmpDir: dir })).toBeNull();
        expect(agentCapture.readEventFile(unprefixed, { tmpDir: dir })).toBeNull();
        expect(agentCapture.readEventFile("", { tmpDir: dir })).toBeNull();
        expect(fs.existsSync(unprefixed)).toBe(true);
    });

    it("reads a broken event file as nothing, and deletes it", () => {
        // Arrange
        const file = path.join(dir, `${agentCapture.EVENT_PREFIX}broken.json`);
        fs.writeFileSync(file, "{");

        // Act / Assert
        expect(agentCapture.readEventFile(file, { tmpDir: dir })).toBeNull();
        expect(fs.existsSync(file)).toBe(false);
    });
});

describe("agent-capture — review fixes", () => {
    it("does not resend at every Stop a part the server failed, until the interval passes", async () => {
        // Arrange
        fs.writeFileSync(transcript, `${"x".repeat(30000)}\n`);
        const { sent, post } = posting(false);
        const now = Date.now();
        const at = (ms) => deps({ postInference: post, now: () => now + ms });

        // Act
        await agentCapture.run(event("Stop"), ADAPTER, ENV, at(0));
        await agentCapture.run(event("Stop"), ADAPTER, ENV, at(1000));
        await agentCapture.run(event("Stop"), ADAPTER, ENV, at(16 * 60 * 1000));

        // Assert
        expect(sent).toHaveLength(2);
    });

    it("still sends what is left at SessionEnd after a failed part", async () => {
        // Arrange
        fs.writeFileSync(transcript, `${"x".repeat(30000)}\n`);
        const failing = posting(false);
        const working = posting(true);

        // Act
        await agentCapture.run(event("Stop"), ADAPTER, ENV, deps({ postInference: failing.post }));
        const final = await agentCapture.run(event("SessionEnd"), ADAPTER, ENV, deps({ postInference: working.post }));

        // Assert
        expect(final).toBe(true);
        expect(working.sent).toHaveLength(1);
    });

    it("leaves a line still being written at Stop for the next capture", async () => {
        // Arrange
        fs.writeFileSync(transcript, `${"x".repeat(30000)}\n{"half":`);
        const { sent, post } = posting();

        // Act
        await agentCapture.run(event("Stop"), ADAPTER, ENV, deps({ postInference: post }));

        // Assert
        expect(sent[0].transcript).toBe("x".repeat(30000));
        expect(distilledOffset("s1", { seenOpts: { dir } })).toBe(30001);
    });

    it("does not read the transcript at Stop when too few bytes came since the last capture", async () => {
        // Arrange
        fs.writeFileSync(transcript, "short turn\n");
        const seen = [];
        const adapter = { name: "fake", transcriptText: (raw) => seen.push(raw) && raw };

        // Act
        await agentCapture.run(event("Stop"), adapter, ENV, deps());

        // Assert
        expect(seen).toEqual([]);
    });

    it("is off with KHALA_AGENT_CAPTURE=0", async () => {
        // Arrange
        fs.writeFileSync(transcript, `${"x".repeat(MIN_PART_CHARS)}\n`);
        const { sent, post } = posting();
        const trail = [];

        // Act
        const result = await agentCapture.run(event(), ADAPTER, { ...ENV, KHALA_AGENT_CAPTURE: "0" }, deps({ postInference: post, audit: (e) => trail.push(e) }));

        // Assert
        expect(result).toBe(false);
        expect(sent).toEqual([]);
        expect(trail[0]).toMatchObject({ outcome: "skipped", reason: "off" });
        expect(agentCapture.isEnabled({ KHALA_AGENT_CAPTURE: "false" })).toBe(false);
        expect(agentCapture.isEnabled({})).toBe(true);
    });

    it("names its event files so the weekly prune of khala- files removes the orphans", () => {
        // Assert
        expect(agentCapture.EVENT_PREFIX.startsWith("khala-")).toBe(true);
    });
});

describe("agent-capture — the last line at the end of a session", () => {
    it("sends a last line with no newline at SessionEnd: no later capture would read it", async () => {
        // Arrange
        fs.writeFileSync(transcript, "x".repeat(MIN_PART_CHARS));
        const { sent, post } = posting();

        // Act
        await agentCapture.run(event("SessionEnd"), ADAPTER, ENV, deps({ postInference: post }));

        // Assert
        expect(sent[0].transcript).toBe("x".repeat(MIN_PART_CHARS));
        expect(distilledOffset("s1", { seenOpts: { dir } })).toBe(MIN_PART_CHARS);
    });
});
