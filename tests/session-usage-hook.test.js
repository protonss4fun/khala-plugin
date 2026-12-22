"use strict";

// Tests for the session usage hook (rule 05, AAA). What is pinned: only numbers are read from the
// transcript, each request counts once, the hook reports at most once per interval, and nothing
// here can break a turn.

const fs = require("fs");
const os = require("os");
const path = require("path");

const transcript = require("../hooks/usage-transcript");
const usage = require("../hooks/session-usage");

const ENV = { KHALA_API_KEY: "p4f_live_x", KHALA_URL: "http://localhost:5001", KHALA_PROJECT: "khala" };

const NOW = Date.parse("2026-12-02T15:00:00Z");

function line({ id = "msg_1", model = "claude-opus-5-5", ts = "2026-12-02T10:00:00.000Z", usageOf = {}, type = "assistant", sessionId = "s1" } = {}) {
    return JSON.stringify({
        type,
        sessionId,
        timestamp: ts,
        message: {
            id,
            model,
            content: [{ type: "text", text: "SECRET ANSWER TEXT" }],
            usage: { input_tokens: 2, cache_creation_input_tokens: 0, cache_read_input_tokens: 0, output_tokens: 0, ...usageOf },
        },
    });
}

function collect(lines, sessionId = "s1") {
    const collector = transcript.createCollector(sessionId, { now: NOW });
    lines.forEach((l) => collector.add(l));
    return collector.buckets();
}

describe("usage-transcript — what one line reports", () => {
    it("splits cache writes by duration and reads the four meters", () => {
        // Act
        const request = transcript.requestOf(
            line({
                usageOf: {
                    input_tokens: 3,
                    cache_creation_input_tokens: 150,
                    cache_creation: { ephemeral_5m_input_tokens: 50, ephemeral_1h_input_tokens: 100 },
                    cache_read_input_tokens: 4000,
                    output_tokens: 70,
                },
            })
        );

        // Assert
        expect(request).toEqual({
            id: "msg_1",
            date: "2026-12-02",
            model: "claude-opus-5-5",
            // The line records no branch.
            branch: "",
            meters: { inputTokens: 3, cacheWrite5mTokens: 50, cacheWrite1hTokens: 100, cacheReadTokens: 4000, outputTokens: 70 },
        });
    });

    it("counts cache writes without the split as 5-minute ones", () => {
        // Act
        const meters = transcript.metersOf({ input_tokens: 1, cache_creation_input_tokens: 80, output_tokens: 2 });

        // Assert
        expect(meters).toMatchObject({ cacheWrite5mTokens: 80, cacheWrite1hTokens: 0 });
    });

    it.each([
        ["a user line", line({ type: "user" })],
        ["a synthetic model", line({ model: "<synthetic>" })],
        ["a line without a timestamp", JSON.stringify({ type: "assistant", message: { id: "m", model: "claude-opus-5-5", usage: {} } })],
        ["a line without usage", JSON.stringify({ type: "assistant", timestamp: "2026-12-02T10:00:00Z", message: { id: "m", model: "claude-opus-5-5" } })],
        ["a line without a message id", JSON.stringify({ type: "assistant", timestamp: "2026-12-02T10:00:00Z", message: { model: "claude-opus-5-5", usage: {} } })],
        ["broken JSON that mentions usage", '{"usage": '],
        ["an empty line", ""],
    ])("reports nothing for %s", (_label, text) => {
        // Act / Assert
        expect(transcript.requestOf(text)).toBeNull();
    });

    it("turns negative, fractional and non-numeric meters into safe integers", () => {
        // Act
        const meters = transcript.metersOf({ input_tokens: -5, cache_read_input_tokens: "12", output_tokens: 7.9 });

        // Assert
        expect(meters).toMatchObject({ inputTokens: 0, cacheReadTokens: 0, outputTokens: 7 });
    });
});

describe("usage-transcript — adding up", () => {
    it("counts a message split over several lines once, with the highest value of each meter", () => {
        // Arrange: the same id three times, the output count growing as the answer streams
        const lines = [
            line({ usageOf: { output_tokens: 1, cache_read_input_tokens: 500 } }),
            line({ usageOf: { output_tokens: 40, cache_read_input_tokens: 500 } }),
            line({ usageOf: { output_tokens: 12, cache_read_input_tokens: 500 } }),
        ];

        // Act
        const buckets = collect(lines);

        // Assert
        expect(buckets).toEqual([
            { date: "2026-12-02", model: "claude-opus-5-5", inputTokens: 2, cacheWrite5mTokens: 0, cacheWrite1hTokens: 0, cacheReadTokens: 500, outputTokens: 40, requests: 1 },
        ]);
    });

    it("groups by UTC day and model, oldest day first", () => {
        // Act
        const buckets = collect([
            line({ id: "a", ts: "2026-12-01T23:59:59.000Z" }),
            line({ id: "b", ts: "2026-12-02T00:00:01.000Z" }),
            line({ id: "c", ts: "2026-12-01T08:00:00.000Z", model: "claude-haiku-5-5" }),
            line({ id: "d", ts: "2026-12-01T09:00:00.000Z", model: "Claude-Opus-5-5" }),
        ]);

        // Assert
        expect(buckets.map((b) => [b.date, b.model, b.requests])).toEqual([
            ["2026-12-01", "claude-haiku-5-5", 1],
            ["2026-12-01", "claude-opus-5-5", 2],
            ["2026-12-02", "claude-opus-5-5", 1],
        ]);
    });

    it("skips the lines a resumed or forked session copied from the earlier one", () => {
        // Arrange: the copies keep the earlier session's id
        const lines = [
            line({ id: "old-1", sessionId: "earlier" }),
            line({ id: "old-2", sessionId: "earlier" }),
            line({ id: "new-1" }),
        ];

        // Act
        const buckets = collect(lines, "s1");

        // Assert
        expect(buckets.map((b) => b.requests)).toEqual([1]);
    });

    it("counts every line when no session is named", () => {
        // Act
        const collector = transcript.createCollector(undefined, { now: NOW });
        [line({ id: "a", sessionId: "x" }), line({ id: "b", sessionId: "y" })].forEach((l) => collector.add(l));

        // Assert
        expect(collector.buckets()[0].requests).toBe(2);
    });

    it("leaves out a day that does not exist (a corrupted timestamp)", () => {
        // Act
        const buckets = collect([line({ id: "bad", ts: "2026-02-30T10:00:00.000Z" }), line({ id: "good" })]);

        // Assert
        expect(buckets.map((b) => b.date)).toEqual(["2026-12-02"]);
    });

    it("leaves out a day the server would refuse: older than 399 days, or after today", () => {
        // Act
        const buckets = collect([
            line({ id: "ancient", ts: "2025-10-01T10:00:00.000Z" }),
            line({ id: "edge", ts: "2025-10-30T10:00:00.000Z" }),
            line({ id: "today" }),
            line({ id: "tomorrow", ts: "2026-12-03T10:00:00.000Z" }),
            line({ id: "later", ts: "2026-12-05T10:00:00.000Z" }),
        ]);

        // Assert
        expect(buckets.map((b) => b.date)).toEqual(["2025-10-30", "2026-12-02"]);
    });

    it("never carries any text of the transcript", () => {
        // Act
        const buckets = collect([line({ usageOf: { output_tokens: 5 } })]);

        // Assert
        expect(JSON.stringify(buckets)).not.toContain("SECRET");
        expect(Object.keys(buckets[0]).sort()).toEqual(
            ["cacheReadTokens", "cacheWrite1hTokens", "cacheWrite5mTokens", "date", "inputTokens", "model", "outputTokens", "requests"].sort()
        );
    });
});

describe("usage-transcript — reading the session's files", () => {
    let dir;
    beforeEach(() => {
        dir = fs.mkdtempSync(path.join(os.tmpdir(), "khala-usage-test-"));
    });
    afterEach(() => {
        fs.rmSync(dir, { recursive: true, force: true });
    });

    it("adds the subagents' requests to the main transcript's, and a request seen in both counts once", async () => {
        // Arrange
        const main = path.join(dir, "sess.jsonl");
        fs.writeFileSync(main, [line({ id: "a" }), "not json", line({ id: "b" })].join("\n"));
        fs.mkdirSync(path.join(dir, "sess", "subagents"), { recursive: true });
        fs.writeFileSync(path.join(dir, "sess", "subagents", "agent-1.jsonl"), [line({ id: "c", model: "claude-haiku-5-5" }), line({ id: "a" })].join("\n"));
        fs.writeFileSync(path.join(dir, "sess", "subagents", "notes.txt"), line({ id: "z" }));

        // Act
        const { buckets } = await usage.readUsage(main, "s1", { now: NOW });

        // Assert
        expect(buckets.map((b) => [b.model, b.requests])).toEqual([
            ["claude-haiku-5-5", 1],
            ["claude-opus-5-5", 2],
        ]);
    });

    it("answers no rows for a transcript that does not exist", async () => {
        // Act / Assert
        await expect(usage.readUsage(path.join(dir, "missing.jsonl"), "s1")).resolves.toEqual({ buckets: [], branches: null });
    });
});

describe("session-usage — when the hook reports", () => {
    const event = (name, extra = {}) => ({ hook_event_name: name, session_id: "s1", transcript_path: "/t/s1.jsonl", cwd: "/repo/khala", ...extra });
    const statAt = (mtimeMs) => () => ({ mtimeMs });
    const missing = () => {
        throw new Error("ENOENT");
    };

    it.each([["SessionEnd"], ["PreCompact"]])("always reports on %s, even right after a report", (name) => {
        // Act / Assert
        expect(usage.shouldReport(event(name), { dir: "/tmp/x", now: 1000, stat: statAt(999) })).toBe(true);
    });

    it("reports on Stop only when the interval has passed since the last report", () => {
        // Arrange
        const now = 10_000_000;

        // Act / Assert
        expect(usage.shouldReport(event("Stop"), { dir: "/tmp/x", now, stat: statAt(now - usage.DEFAULT_INTERVAL_MS + 1) })).toBe(false);
        expect(usage.shouldReport(event("Stop"), { dir: "/tmp/x", now, stat: statAt(now - usage.DEFAULT_INTERVAL_MS) })).toBe(true);
        expect(usage.shouldReport(event("Stop"), { dir: "/tmp/x", now, stat: missing })).toBe(true);
    });

    it.each([
        ["no session id", { session_id: "" }],
        ["no transcript path", { transcript_path: undefined }],
    ])("does not report an event with %s", (_label, extra) => {
        // Act / Assert
        expect(usage.shouldReport(event("SessionEnd", extra), { dir: "/tmp/x", stat: missing })).toBe(false);
    });

    it("keeps the session id out of the mark's path except as safe characters", () => {
        // Act
        const file = usage.markPath("../../etc/passwd", "/tmp/x");

        // Assert
        expect(path.dirname(file)).toBe("/tmp/x");
        expect(path.basename(file)).toBe("khala-usage-last-______etc_passwd");
    });
});

describe("session-usage — dispatch", () => {
    const raw = JSON.stringify({ hook_event_name: "SessionEnd", session_id: "s1", transcript_path: "/t/s1.jsonl", cwd: "/repo/khala" });
    function deps(overrides = {}) {
        return {
            tmpDir: "/tmp/state",
            stat: () => {
                throw new Error("ENOENT");
            },
            writeFile: jest.fn(),
            markFile: jest.fn(),
            spawn: jest.fn(() => ({ unref: jest.fn() })),
            ...overrides,
        };
    }

    it("writes the event to a private file, marks the session and starts a detached worker", () => {
        // Arrange
        const d = deps();

        // Act
        const file = usage.dispatch(raw, ENV, d);

        // Assert
        expect(path.dirname(file)).toBe("/tmp/state");
        expect(path.basename(file)).toMatch(/^khala-usage-\d+-\d+\.json$/);
        expect(d.writeFile).toHaveBeenCalledWith(file, raw);
        expect(d.markFile).toHaveBeenCalledWith("/tmp/state/khala-usage-last-s1");
        const [, args, options] = d.spawn.mock.calls[0];
        expect(args[0]).toMatch(/session-usage\.js$/);
        expect(options).toMatchObject({ detached: true, stdio: "ignore" });
        expect(options.env).toMatchObject({ KHALA_USAGE_WORKER: "1", KHALA_USAGE_EVENT_FILE: file });
    });

    it.each([
        ["KHALA_SESSION_USAGE=0", { ...ENV, KHALA_SESSION_USAGE: "0" }],
        ["no credential", { KHALA_URL: "http://localhost:5001" }],
        ["a distiller's child session", { ...ENV, KHALA_DISTILLING: "1" }],
    ])("dispatches nothing with %s", (_label, env) => {
        // Arrange
        const d = deps();

        // Act / Assert
        expect(usage.dispatch(raw, env, d)).toBeNull();
        expect(d.spawn).not.toHaveBeenCalled();
    });

    // Reported a moment ago; the bar's lock, only when `barLockAt` says when it was taken.
    const statOf = (barLockAt = null) => (file) => {
        if (path.basename(file).startsWith("khala-usage-last-")) return { mtimeMs: Date.now() };
        if (barLockAt !== null && path.basename(file).startsWith("khala-bar-usage-")) return { mtimeMs: barLockAt };
        throw new Error("ENOENT");
    };

    it("a Stop inside the interval starts the worker for the bar alone, with its lock, without marking a report", () => {
        // Arrange
        const d = deps({ stat: statOf() });
        const stop = JSON.stringify({ hook_event_name: "Stop", session_id: "s1", transcript_path: "/t/s1.jsonl" });

        // Act
        const file = usage.dispatch(stop, ENV, d);

        // Assert
        expect(file).not.toBeNull();
        expect(d.markFile).toHaveBeenCalledTimes(1);
        expect(d.markFile).toHaveBeenCalledWith("/tmp/state/khala-bar-usage-s1");
        expect(d.spawn.mock.calls[0][2].env).toMatchObject({ KHALA_USAGE_WORKER: "1", KHALA_USAGE_MODE: "bar", KHALA_BAR_LOCK: "/tmp/state/khala-bar-usage-s1" });
    });

    it("while the session's bar worker runs, another Stop starts none; a lock over 2 minutes old is taken again", () => {
        // Arrange
        const stop = JSON.stringify({ hook_event_name: "Stop", session_id: "s1", transcript_path: "/t/s1.jsonl" });
        const busy = deps({ stat: statOf(Date.now() - 30_000) });
        const stale = deps({ stat: statOf(Date.now() - 3 * 60_000) });

        // Act
        const none = usage.dispatch(stop, ENV, busy);
        const again = usage.dispatch(stop, ENV, stale);

        // Assert
        expect(none).toBeNull();
        expect(busy.spawn).not.toHaveBeenCalled();
        expect(busy.writeFile).not.toHaveBeenCalled();
        expect(again).not.toBeNull();
        expect(stale.spawn.mock.calls[0][2].env.KHALA_USAGE_MODE).toBe("bar");
    });

    it("a due report runs in report mode, even with a stray KHALA_USAGE_MODE or KHALA_BAR_LOCK in the environment", () => {
        // Arrange
        const d = deps();

        // Act
        usage.dispatch(raw, { ...ENV, KHALA_USAGE_MODE: "bar", KHALA_BAR_LOCK: "/home/x/.ssh/id_rsa" }, d);

        // Assert
        expect(d.spawn.mock.calls[0][2].env).toMatchObject({ KHALA_USAGE_MODE: "report", KHALA_BAR_LOCK: "" });
    });

    it("dispatches nothing for an event without a session or a transcript", () => {
        // Arrange
        const d = deps();

        // Act / Assert
        expect(usage.dispatch(JSON.stringify({ hook_event_name: "Stop", session_id: "s1" }), ENV, d)).toBeNull();
        expect(d.spawn).not.toHaveBeenCalled();
    });

    it.each([["broken JSON", "{"], ["an empty event", ""]])("never throws on %s", (_label, input) => {
        // Act / Assert
        expect(usage.dispatch(input, ENV, deps())).toBeNull();
    });

    it("never throws when the worker cannot be started", () => {
        // Arrange
        const d = deps({
            spawn: () => {
                throw new Error("EAGAIN");
            },
        });

        // Act / Assert
        expect(usage.dispatch(raw, ENV, d)).toBeNull();
    });
});

describe("session-usage — the event file", () => {
    it("accepts only its own event files, directly inside the private directory", () => {
        // Act / Assert
        expect(usage.isEventFile("/tmp/state/khala-usage-12-34.json", "/tmp/state")).toBe(true);
        expect(usage.isEventFile("/tmp/state/khala-usage-last-s1", "/tmp/state")).toBe(false);
        expect(usage.isEventFile("/tmp/state/sub/khala-usage-12-34.json", "/tmp/state")).toBe(false);
        expect(usage.isEventFile("/tmp/state/../khala-usage-1-2.json", "/tmp/state")).toBe(false);
        expect(usage.isEventFile("/etc/passwd", "/tmp/state")).toBe(false);
        expect(usage.isEventFile(undefined, "/tmp/state")).toBe(false);
    });

    it("reads the event and deletes the file; any other path reads as empty and is left alone", () => {
        // Arrange
        const readFile = jest.fn(() => "EVENT");
        const remove = jest.fn();

        // Act
        const own = usage.readEventFile("/tmp/state/khala-usage-1-2.json", { tmpDir: "/tmp/state", readFile, remove });
        const other = usage.readEventFile("/etc/passwd", { tmpDir: "/tmp/state", readFile, remove });

        // Assert
        expect(own).toBe("EVENT");
        expect(other).toBe("");
        expect(remove).toHaveBeenCalledTimes(1);
        expect(remove).toHaveBeenCalledWith("/tmp/state/khala-usage-1-2.json");
    });
});

describe("session-usage — the bar's cost", () => {
    const raw = JSON.stringify({ hook_event_name: "Stop", session_id: "s1", transcript_path: "/t/s1.jsonl", cwd: "/repo/khala" });
    const row = (model, date, n) => ({ date, model, inputTokens: n, cacheWrite5mTokens: 2 * n, cacheWrite1hTokens: 3 * n, cacheReadTokens: 4 * n, outputTokens: 5 * n, requests: 1 });

    it("adds the days up per model, in the bar state's shape", () => {
        // Act
        const out = usage.barUsageOf([row("claude-opus-5-5", "2026-12-01", 1), row("claude-opus-5-5", "2026-12-02", 10), row("claude-haiku-5-5", "2026-12-02", 7)]);

        // Assert
        expect(out).toEqual({
            "claude-opus-5-5": { input: 11, write5m: 22, write1h: 33, read: 44, output: 55 },
            "claude-haiku-5-5": { input: 7, write5m: 14, write1h: 21, read: 28, output: 35 },
        });
    });

    it("in bar mode, leaves the tokens for the bar and sends nothing", async () => {
        // Arrange
        const deps = {
            readUsage: jest.fn(async () => ({ buckets: [row("claude-opus-5-5", "2026-12-02", 1)], branches: null })),
            recordUsage: jest.fn(),
            postUsage: jest.fn(),
            postFollowups: jest.fn(),
            audit: jest.fn(),
        };

        // Act
        await usage.report(raw, { ...ENV, KHALA_USAGE_MODE: "bar" }, deps);

        // Assert
        expect(deps.readUsage).toHaveBeenCalledWith("/t/s1.jsonl", "s1");
        expect(deps.recordUsage).toHaveBeenCalledWith("s1", { "claude-opus-5-5": { input: 1, write5m: 2, write1h: 3, read: 4, output: 5 } });
        expect(deps.postUsage).not.toHaveBeenCalled();
        expect(deps.audit).not.toHaveBeenCalled();
    });

    it("a full report also leaves the tokens for the bar", async () => {
        // Arrange
        const deps = {
            readUsage: jest.fn(async () => ({ buckets: [row("claude-opus-5-5", "2026-12-02", 1)], branches: null })),
            recordUsage: jest.fn(),
            postUsage: jest.fn(async () => ({ outcome: "recorded", status: 200, ms: 1 })),
            audit: jest.fn(),
        };

        // Act
        await usage.report(raw, ENV, deps);

        // Assert
        expect(deps.recordUsage).toHaveBeenCalledWith("s1", { "claude-opus-5-5": { input: 1, write5m: 2, write1h: 3, read: 4, output: 5 } });
        expect(deps.postUsage).toHaveBeenCalled();
    });

    it("in bar mode, frees the session's lock when done, and never deletes a file that is not a lock of its folder", async () => {
        // Arrange
        const os = require("os");
        const fs = require("fs");
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), "khala-bar-lock-"));
        const elsewhere = fs.mkdtempSync(path.join(os.tmpdir(), "khala-bar-other-"));
        const lock = path.join(dir, "khala-bar-usage-s1");
        const other = path.join(dir, "notes.txt");
        const foreign = path.join(elsewhere, "khala-bar-usage-s1");
        for (const file of [lock, other, foreign]) fs.writeFileSync(file, "keep");
        const deps = { readUsage: jest.fn(async () => ({ buckets: [], branches: null })), recordUsage: jest.fn(), tmpDir: dir };

        // Act
        for (const file of [lock, other, foreign]) await usage.report(raw, { ...ENV, KHALA_USAGE_MODE: "bar", KHALA_BAR_LOCK: file }, deps);

        // Assert
        expect(fs.existsSync(lock)).toBe(false);
        expect(fs.readFileSync(other, "utf8")).toBe("keep");
        expect(fs.readFileSync(foreign, "utf8")).toBe("keep");
        for (const d of [dir, elsewhere]) fs.rmSync(d, { recursive: true, force: true });
    });

    it("takes the lock only once: a second hook at the same moment gets no turn", () => {
        // Arrange
        const os = require("os");
        const fs = require("fs");
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), "khala-bar-lock-"));

        // Act
        const first = usage.takeBarTurn("s1", { dir, stat: () => { throw new Error("ENOENT"); } });
        const second = usage.takeBarTurn("s1", { dir, stat: () => { throw new Error("ENOENT"); } });

        // Assert
        expect(first).toBe(path.join(dir, "khala-bar-usage-s1"));
        expect(second).toBeNull();
        expect(fs.statSync(first).mode & 0o777).toBe(0o600);
        fs.rmSync(dir, { recursive: true, force: true });
    });

    it("frees the lock even when the transcript cannot be read", async () => {
        // Arrange
        const os = require("os");
        const fs = require("fs");
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), "khala-bar-lock-"));
        const lock = path.join(dir, "khala-bar-usage-s1");
        fs.writeFileSync(lock, "");
        const deps = { readUsage: jest.fn(async () => { throw new Error("EACCES"); }), recordUsage: jest.fn(), tmpDir: dir };

        // Act
        await usage.report(raw, { ...ENV, KHALA_USAGE_MODE: "bar", KHALA_BAR_LOCK: lock }, deps);

        // Assert
        expect(fs.existsSync(lock)).toBe(false);
        fs.rmSync(dir, { recursive: true, force: true });
    });

    it("writes the real bar state, with numbers only", async () => {
        // Arrange
        const bar = require("../hooks/bar-state");
        const deps = { readUsage: jest.fn(async () => ({ buckets: [row("claude-opus-5-5", "2026-12-02", 1)], branches: null })) };

        // Act
        await usage.report(JSON.stringify({ hook_event_name: "Stop", session_id: "s-bar-cost", transcript_path: "/t/x.jsonl" }), { ...ENV, KHALA_USAGE_MODE: "bar" }, deps);

        // Assert
        expect(bar.load("s-bar-cost").usage).toEqual({ "claude-opus-5-5": { input: 1, write5m: 2, write1h: 3, read: 4, output: 5 } });
    });

    it("never throws when the bar state cannot be written, and the report still goes", async () => {
        // Arrange
        const deps = {
            readUsage: jest.fn(async () => ({ buckets: [row("claude-opus-5-5", "2026-12-02", 1)], branches: null })),
            recordUsage: jest.fn(() => {
                throw new Error("EACCES");
            }),
            postUsage: jest.fn(async () => ({ outcome: "recorded", status: 200, ms: 1 })),
            audit: jest.fn(),
        };

        // Act
        await usage.report(raw, ENV, deps);

        // Assert
        expect(deps.postUsage).toHaveBeenCalled();
    });
});

describe("session-usage — the report", () => {
    const raw = JSON.stringify({ hook_event_name: "SessionEnd", session_id: "s1", transcript_path: "/t/s1.jsonl", cwd: "/repo/khala" });
    const buckets = [{ date: "2026-12-02", model: "claude-opus-5-5", inputTokens: 2, cacheWrite5mTokens: 0, cacheWrite1hTokens: 0, cacheReadTokens: 9, outputTokens: 4, requests: 1 }];
    const SUITE_FETCH = global.fetch;
    afterEach(() => {
        global.fetch = SUITE_FETCH;
    });

    it("sends the totals of the session and writes one audit line", async () => {
        // Arrange
        const deps = {
            readUsage: jest.fn(async () => ({ buckets: buckets, branches: null })),
            postUsage: jest.fn(async () => ({ outcome: "recorded", status: 200, ms: 12 })),
            audit: jest.fn(),
        };

        // Act
        await usage.report(raw, ENV, deps);

        // Assert
        expect(deps.readUsage).toHaveBeenCalledWith("/t/s1.jsonl", "s1", { byBranch: false });
        // `s1` is drawn into the memory treatment group (memory-arm.js), on by default.
        expect(deps.postUsage).toHaveBeenCalledWith({ url: "http://localhost:5001", apiKey: "p4f_live_x", projectId: "khala", sessionId: "s1", memoryArm: "treatment", buckets });
        expect(deps.audit).toHaveBeenCalledWith({ hook: "usage", step: "report", session: "s1", project: "khala", outcome: "recorded", status: 200, ms: 12, count: 1 });
    });

    it("sends nothing when the project is blocked for the account; only the bar's cost stays on this machine", async () => {
        // Arrange
        const deps = {
            store: { ownerOf: jest.fn(() => "o1"), loadAccess: jest.fn(() => "none") },
            readUsage: jest.fn(async () => ({ buckets, branches: null })),
            recordUsage: jest.fn(),
            postUsage: jest.fn(),
            postFollowups: jest.fn(),
            audit: jest.fn(),
        };

        // Act
        await usage.report(raw, ENV, deps);

        // Assert
        expect(deps.readUsage).toHaveBeenCalledWith("/t/s1.jsonl", "s1");
        expect(deps.recordUsage).toHaveBeenCalledWith("s1", expect.any(Object));
        expect(deps.postUsage).not.toHaveBeenCalled();
        expect(deps.postFollowups).not.toHaveBeenCalled();
        expect(deps.audit).toHaveBeenCalledWith({ hook: "usage", step: "report", session: "s1", project: "khala", outcome: "skipped", reason: "restricted" });
    });

    it.each([
        ["postUsage", "/metrics/session-usage", () => usage.postUsage],
        ["postFollowups", "/metrics/read-gate/followups", () => usage.postFollowups],
    ])("%s: a 404 PROJECT_RESTRICTED is 'restricted'; a 404 without the code stays 'rejected'", async (_name, endpoint, pick) => {
        // Arrange
        const args = { url: "http://localhost:5001", apiKey: "p4f_live_x", projectId: "usage-restricted", sessionId: "s1", buckets, followups: [] };
        global.fetch = jest.fn().mockResolvedValueOnce({ ok: false, status: 404, json: async () => ({ name: "NotFoundError", cause: { errors: [{ error: "PROJECT_RESTRICTED", message: "x" }] }, requestId: "r1" }) }).mockResolvedValueOnce({ ok: false, status: 404, json: async () => ({ name: "NotFoundError", cause: { errors: [{ error: "NOT_FOUND", message: "x" }] }, requestId: "r1" }) });

        // Act
        const restricted = await pick()(args);
        const plain = await pick()(args);

        // Assert
        expect(global.fetch.mock.calls[0][0]).toContain(endpoint);
        expect(restricted).toMatchObject({ outcome: "restricted", status: 404 });
        expect(plain).toMatchObject({ outcome: "rejected", status: 404 });
    });

    it("sends more rows than one report takes in several reports, oldest first", async () => {
        // Arrange
        const many = Array.from({ length: 450 }, (_, i) => ({ ...buckets[0], model: `m-${String(i).padStart(3, "0")}` }));
        const deps = {
            readUsage: jest.fn(async () => ({ buckets: many, branches: null })),
            postUsage: jest.fn(async () => ({ outcome: "recorded", status: 200, ms: 5 })),
            audit: jest.fn(),
        };

        // Act
        await usage.report(raw, ENV, deps);

        // Assert
        expect(deps.postUsage.mock.calls.map(([body]) => body.buckets.length)).toEqual([200, 200, 50]);
        expect(deps.postUsage.mock.calls[0][0].buckets[0].model).toBe("m-000");
        expect(deps.audit).toHaveBeenCalledTimes(1);
        expect(deps.audit.mock.calls[0][0]).toMatchObject({ outcome: "recorded", count: 450 });
    });

    it("stops at the first report that does not go through and says so in the trail", async () => {
        // Arrange
        const many = Array.from({ length: 450 }, (_, i) => ({ ...buckets[0], model: `m-${i}` }));
        const deps = {
            readUsage: jest.fn(async () => ({ buckets: many, branches: null })),
            postUsage: jest.fn().mockResolvedValueOnce({ outcome: "recorded", status: 200, ms: 5 }).mockResolvedValueOnce({ outcome: "rejected", status: 429, ms: 5 }),
            audit: jest.fn(),
        };

        // Act
        await usage.report(raw, ENV, deps);

        // Assert
        expect(deps.postUsage).toHaveBeenCalledTimes(2);
        // Only the rows the server took are counted
        expect(deps.audit.mock.calls[0][0]).toMatchObject({ outcome: "rejected", status: 429, count: 200 });
    });

    it("sends nothing when the transcript has no request yet", async () => {
        // Arrange
        const deps = { readUsage: jest.fn(async () => ({ buckets: [], branches: null })), postUsage: jest.fn(), audit: jest.fn() };

        // Act
        await usage.report(raw, ENV, deps);

        // Assert: nothing sent, and the trail says why
        expect(deps.postUsage).not.toHaveBeenCalled();
        expect(deps.audit).toHaveBeenCalledWith({ hook: "usage", step: "report", session: "s1", project: "khala", outcome: "empty", count: 0 });
    });

    it("without a project (here, no credential to name one), says skipped in the trail, and the bar still gets the session's tokens", async () => {
        // Arrange
        const deps = { readUsage: jest.fn(async () => ({ buckets, branches: null })), recordUsage: jest.fn(), postUsage: jest.fn(), audit: jest.fn() };

        // Act
        await usage.report(raw, {}, deps);

        // Assert
        expect(deps.postUsage).not.toHaveBeenCalled();
        expect(deps.recordUsage).toHaveBeenCalledWith("s1", expect.any(Object));
        expect(deps.audit).toHaveBeenCalledWith({ hook: "usage", step: "report", session: "s1", outcome: "skipped", reason: "no project" });
    });

    it.each([["broken JSON", "{"], ["no credential", raw, {}]])("never throws on %s", async (_label, input, env = ENV) => {
        // Arrange
        const deps = { readUsage: jest.fn(async () => ({ buckets: buckets, branches: null })), postUsage: jest.fn(), audit: jest.fn() };

        // Act / Assert
        await expect(usage.report(input, env, deps)).resolves.toBeUndefined();
        expect(deps.postUsage).not.toHaveBeenCalled();
    });

    it("never throws when reading the transcript fails", async () => {
        // Arrange
        const deps = { readUsage: jest.fn(async () => { throw new Error("EIO"); }), postUsage: jest.fn(), audit: jest.fn() };

        // Act / Assert
        await expect(usage.report(raw, ENV, deps)).resolves.toBeUndefined();
    });

    it("postUsage posts only the numbers, with the hook headers, and answers what the server said", async () => {
        // Arrange
        global.fetch = jest.fn(async () => ({ ok: true, status: 200 }));

        // Act
        const result = await usage.postUsage({ url: "http://k/", apiKey: "p4f_live_x", projectId: "khala", sessionId: "s1", buckets });
        const [url, options] = global.fetch.mock.calls[0];

        // Assert
        expect(result).toMatchObject({ outcome: "recorded", status: 200 });
        expect(url).toBe("http://k/metrics/session-usage");
        expect(options.method).toBe("POST");
        expect(options.headers).toMatchObject({ "x-api-key": "p4f_live_x", "x-khala-source": "hook" });
        expect(JSON.parse(options.body)).toEqual({ projectId: "khala", sessionId: "s1", buckets });
    });

    it("postUsage answers rejected with the status, and failed with the error class, instead of throwing", async () => {
        // Arrange
        global.fetch = jest.fn(async () => ({ ok: false, status: 400 }));

        // Act
        const rejected = await usage.postUsage({ url: "http://k", apiKey: "k", projectId: "p", sessionId: "s", buckets });
        global.fetch = jest.fn(async () => {
            throw Object.assign(new Error("boom http://secret"), { name: "TimeoutError" });
        });
        const failed = await usage.postUsage({ url: "http://k", apiKey: "k", projectId: "p", sessionId: "s", buckets });

        // Assert
        expect(rejected).toMatchObject({ outcome: "rejected", status: 400 });
        expect(failed).toMatchObject({ outcome: "failed", reason: "TimeoutError" });
    });
});

describe("session-usage — direct execution", () => {
    it("as the worker, reads the event file and reports it", async () => {
        // Arrange
        const env = { ...ENV, KHALA_USAGE_WORKER: "1", KHALA_USAGE_EVENT_FILE: "/tmp/state/khala-usage-1-2.json" };
        const deps = { readEvent: jest.fn(() => "EVENT"), report: jest.fn(async () => undefined), loadEnv: jest.fn(), dispatch: jest.fn() };

        // Act
        await usage.main(env, deps);

        // Assert: the worker never resolves the environment again nor dispatches
        expect(deps.readEvent).toHaveBeenCalledWith("/tmp/state/khala-usage-1-2.json");
        expect(deps.report).toHaveBeenCalledWith("EVENT", env);
        expect(deps.loadEnv).not.toHaveBeenCalled();
        expect(deps.dispatch).not.toHaveBeenCalled();
    });

    it.each([
        ["an empty event file", () => ""],
        ["an event file that cannot be read", () => { throw new Error("EACCES"); }],
    ])("as the worker, reports nothing with %s", async (_label, readEvent) => {
        // Arrange
        const deps = { readEvent, report: jest.fn() };

        // Act / Assert
        await expect(usage.main({ KHALA_USAGE_WORKER: "1" }, deps)).resolves.toBeUndefined();
        expect(deps.report).not.toHaveBeenCalled();
    });

    it("as the hook, loads the environment, reads the event from stdin and dispatches it", async () => {
        // Arrange
        const deps = { loadEnv: jest.fn(), readStdin: jest.fn(async () => "RAW"), dispatch: jest.fn(() => "file"), report: jest.fn() };

        // Act
        await usage.main(ENV, deps);

        // Assert
        expect(deps.loadEnv).toHaveBeenCalledWith(ENV);
        expect(deps.dispatch).toHaveBeenCalledWith("RAW", ENV);
        expect(deps.report).not.toHaveBeenCalled();
    });

    it("as the hook, never throws when stdin fails", async () => {
        // Arrange
        const deps = { loadEnv: jest.fn(), readStdin: jest.fn(async () => { throw new Error("EPIPE"); }), dispatch: jest.fn() };

        // Act / Assert
        await expect(usage.main(ENV, deps)).resolves.toBeUndefined();
        expect(deps.dispatch).not.toHaveBeenCalled();
    });
});

describe("session-usage — the memory control group and the injected observations go with the usage", () => {
    const memoryArm = require("../hooks/memory-arm");
    const sessionSeen = require("../hooks/session-seen");
    const buckets = [{ date: "2026-12-14", model: "claude-opus-5-5", inputTokens: 2, cacheWrite5mTokens: 0, cacheWrite1hTokens: 0, cacheReadTokens: 9, outputTokens: 4, requests: 1 }];
    const event = (sessionId) => JSON.stringify({ hook_event_name: "SessionEnd", session_id: sessionId, transcript_path: "/t/x.jsonl", cwd: "/repo/khala" });
    const common = (sessionId) => ({ url: "http://localhost:5001", apiKey: "p4f_live_x", projectId: "khala", sessionId, buckets });
    // The read gate's control group stays off in ENV: only the memory fields are under test here.
    const base = (extra = {}) => ({
        readUsage: jest.fn(async () => ({ buckets, branches: null })),
        postUsage: jest.fn(async () => ({ outcome: "recorded", status: 200, ms: 1 })),
        deniedFiles: jest.fn(() => []),
        audit: jest.fn(),
        ...extra,
    });
    let serial = 0;
    function sessionIn(group) {
        for (;;) {
            serial += 1;
            const id = `usage-memory-${process.pid}-${serial}`;
            if ((memoryArm.memoryDrawOf(id) < memoryArm.CONTROL_SHARE_PERCENT) === (group === "control")) return id;
        }
    }
    const SUITE_FETCH = global.fetch;
    afterEach(() => {
        global.fetch = SUITE_FETCH;
    });

    it("sends the session's memory group, and renews its kept decision", async () => {
        // Arrange
        const control = sessionIn("control");
        const treatment = sessionIn("treatment");
        const deps = base({ keepMemoryDecision: jest.fn() });

        // Act
        await usage.report(event(control), ENV, deps);
        await usage.report(event(treatment), ENV, deps);

        // Assert
        expect(deps.postUsage.mock.calls.map(([body]) => body)).toEqual([
            { ...common(control), memoryArm: "control" },
            { ...common(treatment), memoryArm: "treatment" },
        ]);
        expect(deps.keepMemoryDecision.mock.calls).toEqual([[control], [treatment]]);
    });

    it("sends no group while the control group is off, and still renews the decision kept", async () => {
        // Arrange
        const session = sessionIn("control");
        const deps = base({ keepMemoryDecision: jest.fn() });

        // Act
        await usage.report(event(session), { ...ENV, KHALA_MEMORY_CONTROL: "0" }, deps);

        // Assert
        expect(deps.postUsage).toHaveBeenCalledWith(common(session));
        expect(deps.keepMemoryDecision).toHaveBeenCalledWith(session);
    });

    it("sends the observations injected in the session, each once, the latest 200 at most", async () => {
        // Arrange
        const session = sessionIn("treatment");
        const ids = Array.from({ length: 250 }, (_, i) => `obs-${i}`);
        sessionSeen.markAllSeen(session, memoryArm.INJECTED_KIND, ["obs-0", "obs-0", ...ids]);
        const deps = base();

        // Act
        await usage.report(event(session), ENV, deps);

        // Assert
        const sent = deps.postUsage.mock.calls[0][0].injectedObservationIds;
        expect(memoryArm.MAX_INJECTED_IDS).toBe(200);
        expect(sent).toEqual(ids.slice(-200));
        expect(new Set(sent).size).toBe(sent.length);
    });

    it("sends the ids with the first report only, and the group with every report, when the rows go in several", async () => {
        // Arrange
        const session = sessionIn("treatment");
        sessionSeen.markAllSeen(session, memoryArm.INJECTED_KIND, ["obs-a", "obs-b"]);
        const many = Array.from({ length: 250 }, (_, i) => ({ ...buckets[0], model: `m-${i}` }));
        const deps = base({ readUsage: jest.fn(async () => ({ buckets: many, branches: null })) });

        // Act
        await usage.report(event(session), ENV, deps);

        // Assert
        expect(deps.postUsage.mock.calls.map(([body]) => [body.memoryArm, body.injectedObservationIds])).toEqual([
            ["treatment", ["obs-a", "obs-b"]],
            ["treatment", undefined],
        ]);
    });

    it("sends the usage again without the memory fields first when the server refuses the report's shape", async () => {
        // Arrange: an API from before the memory control group answers 400 to the new fields
        const session = sessionIn("control");
        const refused = { outcome: "rejected", status: 400, ms: 1 };
        const deps = base({ postUsage: jest.fn().mockResolvedValueOnce(refused).mockResolvedValueOnce({ outcome: "recorded", status: 200, ms: 1 }) });

        // Act
        await usage.report(event(session), ENV, deps);

        // Assert
        expect(deps.postUsage.mock.calls.map(([body]) => body)).toEqual([{ ...common(session), memoryArm: "control" }, common(session)]);
        expect(deps.audit).toHaveBeenCalledWith(expect.objectContaining({ outcome: "recorded", reason: "sent without the memory group" }));
    });

    it("keeps the memory group when another part is what the server refuses: only that part goes", async () => {
        // Arrange: the server refuses Prism's experiment, not the memory fields
        const session = sessionIn("treatment");
        const refused = { outcome: "rejected", status: 400, ms: 1 };
        const audit = jest.fn();
        const deps = base({
            audit,
            armOf: jest.fn(() => "control"),
            gateFiles: jest.fn(() => 2),
            postUsage: jest.fn(async (body) => (body.arm ? refused : { outcome: "recorded", status: 200, ms: 1 })),
        });

        // Act
        await usage.report(event(session), ENV, deps);

        // Assert: the memory fields alone first, then back with them, without the experiment
        expect(deps.postUsage.mock.calls.map(([body]) => body)).toEqual([
            { ...common(session), arm: "control", gateFiles: 2, memoryArm: "treatment" },
            { ...common(session), arm: "control", gateFiles: 2 },
            { ...common(session), memoryArm: "treatment" },
        ]);
        expect(audit).toHaveBeenCalledWith(expect.objectContaining({ hook: "usage", step: "report", outcome: "recorded", reason: "sent without the experiment" }));
    });

    it("keeps the memory group when the split by branch is what the server refuses", async () => {
        // Arrange
        const session = sessionIn("control");
        sessionSeen.markAllSeen(session, memoryArm.INJECTED_KIND, ["obs-1"]);
        const branches = [{ scope: "branch", branch: "feat/x", buckets }];
        const refused = { outcome: "rejected", status: 400, ms: 1 };
        const deps = base({
            isOn: jest.fn(() => true),
            readUsage: jest.fn(async () => ({ buckets, branches })),
            postUsage: jest.fn(async (body) => (body.branches ? refused : { outcome: "recorded", status: 200, ms: 1 })),
        });

        // Act
        await usage.report(event(session), ENV, deps);

        // Assert
        const last = deps.postUsage.mock.calls.at(-1)[0];
        expect(last).toEqual({ ...common(session), memoryArm: "control", injectedObservationIds: ["obs-1"] });
        expect(deps.audit).toHaveBeenCalledWith(expect.objectContaining({ outcome: "recorded", reason: "sent without the branches" }));
    });

    it("sends the usage alone as a last resort when the memory fields and another part are both refused", async () => {
        // Arrange: an old server that knows neither the experiment nor the memory fields
        const session = sessionIn("treatment");
        const refused = { outcome: "rejected", status: 400, ms: 1 };
        const deps = base({
            armOf: jest.fn(() => "control"),
            gateFiles: jest.fn(() => 2),
            postUsage: jest.fn(async (body) => (body.arm || body.memoryArm ? refused : { outcome: "recorded", status: 200, ms: 1 })),
        });

        // Act
        await usage.report(event(session), ENV, deps);

        // Assert
        expect(deps.postUsage.mock.calls.at(-1)[0]).toEqual(common(session));
        expect(deps.postUsage).toHaveBeenCalledTimes(4);
        expect(deps.audit).toHaveBeenCalledWith(expect.objectContaining({ outcome: "recorded", reason: "sent without the memory group and the experiment" }));
    });

    it("still reports the usage when working out the memory fields fails", async () => {
        // Arrange
        const session = sessionIn("treatment");
        const failingGroup = base({ memoryArmOf: jest.fn(() => { throw new Error("boom"); }) });
        const failingIds = base({ injectedIds: jest.fn(() => { throw new Error("boom"); }) });

        // Act
        await usage.report(event(session), ENV, failingGroup);
        await usage.report(event(session), ENV, failingIds);

        // Assert
        expect(failingGroup.postUsage).toHaveBeenCalledWith(common(session));
        expect(failingIds.postUsage).toHaveBeenCalledWith(common(session));
    });

    it("postUsage puts the memory fields in the body only when there are any", async () => {
        // Arrange
        global.fetch = jest.fn(async () => ({ ok: true, status: 200 }));
        const body = { url: "http://k", apiKey: "p4f_live_x", projectId: "khala", sessionId: "s1", buckets };

        // Act
        await usage.postUsage({ ...body, memoryArm: "treatment", injectedObservationIds: ["o1", "o2"] });
        await usage.postUsage({ ...body, injectedObservationIds: [] });

        // Assert
        expect(JSON.parse(global.fetch.mock.calls[0][1].body)).toEqual({ projectId: "khala", sessionId: "s1", memoryArm: "treatment", injectedObservationIds: ["o1", "o2"], buckets });
        expect(JSON.parse(global.fetch.mock.calls[1][1].body)).toEqual({ projectId: "khala", sessionId: "s1", buckets });
    });
});
