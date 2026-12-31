"use strict";

// Tests for the cost by branch on the plugin side (rule 05, AAA). What is pinned: the branch of a
// request is the one its transcript line records, a commit or a pull request counts only when the
// session clearly made it on that branch, only names, counts and one address leave the machine,
// and nothing is sent unless the org (or the machine) asks for it.

const fs = require("fs");
const os = require("os");
const path = require("path");

const transcript = require("../hooks/usage-transcript");
const deliveries = require("../hooks/usage-deliveries");
const usage = require("../hooks/session-usage");
const settings = require("../hooks/memory-settings");
const { git, createRepository, commit } = require("./git-kit");

const NOW = Date.parse("2026-12-03T15:00:00Z");
const PR = "https://github.com/acme/khala/pull/168";
let seq = 0;

/** One assistant line with a usage, as Claude Code writes it. */
function request({ branch, id, model = "claude-opus-5-5", ts = "2026-12-03T10:00:00.000Z", output = 100, sessionId = "s1", cwd = "/repo" } = {}) {
    seq += 1;
    return JSON.stringify({
        type: "assistant",
        sessionId,
        cwd,
        ...(branch === undefined ? {} : { gitBranch: branch }),
        timestamp: ts,
        message: { id: id || `msg_${seq}`, model, content: [{ type: "text", text: "SECRET ANSWER" }], usage: { input_tokens: 0, output_tokens: output } },
    });
}

function branchesOf(lines, sessionId = "s1") {
    const collector = transcript.createCollector(sessionId, { now: NOW });
    lines.forEach((line) => collector.add(line));
    return collector.branches();
}

describe("usage-transcript — the branch of a request", () => {
    it("takes the branch its line records, and none for a detached checkout or a name the server would refuse", () => {
        // Act / Assert
        expect(transcript.branchOf({ gitBranch: "feat/cost" })).toBe("feat/cost");
        expect(transcript.branchOf({ gitBranch: "Fix/JIRA-12_x.y" })).toBe("Fix/JIRA-12_x.y");
        for (const gitBranch of ["HEAD", "", "has space", "a~b", "a:b", "x\u0007", "a​b", "a".repeat(256), 42, null, undefined]) {
            expect(transcript.branchOf({ gitBranch })).toBe("");
        }
        expect(transcript.branchOf(null)).toBe("");
    });

    it("adds the same requests up per branch, with the requests that had no branch apart", () => {
        // Act
        const split = branchesOf([
            request({ branch: "feat/cost", output: 100 }),
            request({ branch: "feat/cost", output: 50, model: "claude-haiku-5-5" }),
            request({ branch: "main", output: 10 }),
            request({ branch: "HEAD", output: 7 }),
            request({ output: 3 }),
        ]);

        // Assert: the branch that used the most first
        expect(split.map((entry) => [entry.scope, entry.branch, entry.buckets.map((b) => [b.model, b.outputTokens, b.requests])])).toEqual([
            ["branch", "feat/cost", [["claude-haiku-5-5", 50, 1], ["claude-opus-5-5", 100, 1]]],
            ["none", undefined, [["claude-opus-5-5", 10, 2]]],
            ["branch", "main", [["claude-opus-5-5", 10, 1]]],
        ]);
        // Only numbers, model ids, days and branch names: no text of the session.
        expect(JSON.stringify(split)).not.toContain("SECRET");
    });

    it("keeps a request with the branch of its first line, and counts it once", () => {
        // Arrange: the same message id on two lines, the second after the folder changed
        const split = branchesOf([request({ id: "m1", branch: "feat/cost", output: 10 }), request({ id: "m1", branch: "main", output: 80 })]);

        // Assert
        expect(split).toHaveLength(1);
        expect(split[0]).toMatchObject({ scope: "branch", branch: "feat/cost" });
        expect(split[0].buckets[0]).toMatchObject({ outputTokens: 80, requests: 1 });
    });

    it("adds up to the session's totals: every request is in exactly one entry", () => {
        // Arrange
        const lines = [request({ branch: "a", output: 5 }), request({ branch: "b", output: 7 }), request({ output: 11 }), request({ branch: "a", output: 13 })];
        const collector = transcript.createCollector("s1", { now: NOW });
        lines.forEach((line) => collector.add(line));

        // Act
        const total = collector.buckets().reduce((sum, b) => sum + b.outputTokens, 0);
        const split = collector.branches().flatMap((entry) => entry.buckets).reduce((sum, b) => sum + b.outputTokens, 0);

        // Assert
        expect([total, split]).toEqual([36, 36]);
    });

    it("leaves a day outside the server's window, and a line of another session, out of the split", () => {
        // Act / Assert
        expect(branchesOf([request({ branch: "old", ts: "2020-01-01T10:00:00.000Z" }), request({ branch: "theirs", sessionId: "other" })])).toEqual([]);
    });

    it("stops at the rows one report takes in all, keeping the heaviest branches", () => {
        // Arrange: five branches of 100 rows each; a report takes 400 rows
        const lines = Array.from({ length: 5 }, (_, b) =>
            Array.from({ length: 100 }, (_, i) => request({ branch: `b-${b}`, model: `claude-opus-5-5-${i}`, output: 1000 - b }))
        ).flat();

        // Act
        const split = branchesOf(lines);

        // Assert
        expect(split.map((entry) => entry.branch)).toEqual(["b-0", "b-1", "b-2", "b-3"]);
    });

    it("counts the length of a branch name the way the server does", () => {
        // Act / Assert: 200 emoji are 200 code points but 400 UTF-16 units
        expect(transcript.branchOf({ gitBranch: "😀".repeat(200) })).toBe("");
        expect(transcript.branchOf({ gitBranch: "a".repeat(255) })).toBe("a".repeat(255));
    });

    it("sends at most what the server takes in one report, the heaviest branches first", () => {
        // Arrange: more branches than fit; one of them alone has more rows than a report takes
        const many = Array.from({ length: transcript.MAX_BRANCHES + 20 }, (_, i) => request({ branch: `b-${i}`, output: 1000 - i }));
        const wide = Array.from({ length: transcript.MAX_BUCKETS + 1 }, (_, i) => request({ branch: "wide", model: `claude-opus-5-5-${i}`, output: 5000 }));

        // Act
        const split = branchesOf([...many, ...wide]);

        // Assert
        expect(split).toHaveLength(transcript.MAX_BRANCHES);
        expect(split[0].branch).toBe("b-0");
        expect(split.some((entry) => entry.branch === "wide")).toBe(false);
        expect(split.reduce((sum, entry) => sum + entry.buckets.length, 0)).toBeLessThanOrEqual(transcript.MAX_BRANCH_BUCKETS);
    });
});

describe("session-usage — the report with the cost by branch", () => {
    let dir;
    beforeEach(() => {
        dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "khala-branches-")));
    });
    afterEach(() => {
        fs.rmSync(dir, { recursive: true, force: true });
    });

    const today = new Date().toISOString();
    const write = (lines) => {
        const file = path.join(dir, "s1.jsonl");
        fs.writeFileSync(file, lines.flat().join("\n"));
        return file;
    };

    /** A repository the session was opened in, and a Bash call of it that makes `work` and prints `output`. */
    const opened = () => {
        const repo = createRepository(dir);
        git(repo, "remote", "add", "origin", "git@github.com:acme/khala.git");
        git(repo, "checkout", "-q", "-b", "feat/cost");
        const state = path.join(dir, "state");
        fs.mkdirSync(state);
        let calls = 0;
        const call = (command, work, { output = "", sessionId = "s1" } = {}) => {
            calls += 1;
            const shared = { tool_name: "Bash", session_id: sessionId, cwd: repo, tool_use_id: `toolu_${calls}`, tool_input: { command } };
            deliveries.mark({ ...shared, hook_event_name: "PreToolUse" }, { dir: state });
            work();
            deliveries.settle({ ...shared, hook_event_name: "PostToolUse", tool_response: { stdout: output, stderr: "" } }, { dir: state });
        };
        return { repo, state, call };
    };

    it("reads the totals and the split in one pass, with what was delivered on each branch", async () => {
        // Arrange
        const { repo, state, call } = opened();
        call('git commit -q -m "one"', () => commit(repo, "one"));
        call("gh pr create --fill", () => {}, { output: `${PR}\n` });
        const file = write([request({ branch: "feat/cost", output: 100, ts: today, cwd: repo }), request({ branch: "main", output: 10, ts: today, cwd: repo }), request({ output: 5, ts: today, cwd: repo })]);

        // Act
        const { buckets, branches } = await usage.readUsage(file, "s1", { byBranch: true, stateDir: state });

        // Assert
        expect(buckets.map((b) => [b.outputTokens, b.requests])).toEqual([[115, 3]]);
        // Nothing of the session's text, of a commit message, of a command or of a folder leaves with it.
        expect(JSON.stringify({ buckets, branches })).not.toMatch(/SECRET|git commit|gh pr|khala-branches|[0-9a-f]{40}/);
        expect(branches.map(({ buckets: rows, ...entry }) => [entry, rows[0].outputTokens])).toEqual([
            [{ scope: "branch", branch: "feat/cost", commits: 1, prUrl: PR }, 100],
            [{ scope: "branch", branch: "main" }, 10],
            [{ scope: "none" }, 5],
        ]);
    });

    it("counts no commit of another session, of another repository, or on a branch the session spent nothing on", async () => {
        // Arrange
        const { repo, state, call } = opened();
        const other = createRepository(dir, "other");
        git(other, "checkout", "-q", "-b", "feat/cost");
        call('git commit -q -m "theirs"', () => commit(repo, "theirs"), { sessionId: "s0" });
        call('git commit -q -m "now"', () => commit(repo, "now"));
        call('git commit -q -m "elsewhere"', () => {
            git(repo, "checkout", "-q", "-b", "feat/unspent");
            commit(repo, "unspent");
        });

        // Act: the same session, read as opened in this repository and then in the other one
        const here = await usage.readUsage(write([request({ branch: "feat/cost", output: 100, ts: today, cwd: repo })]), "s1", { byBranch: true, stateDir: state });
        const there = await usage.readUsage(write([request({ branch: "feat/cost", output: 100, ts: today, cwd: other })]), "s1", { byBranch: true, stateDir: state });

        // Assert
        expect(here.branches.map(({ branch, commits }) => [branch, commits])).toEqual([["feat/cost", 1]]);
        expect(there.branches.map(({ branch, commits }) => [branch, commits])).toEqual([["feat/cost", undefined]]);
    });

    it("reads no split, and no note, unless it is asked for", async () => {
        // Arrange
        const { repo, state, call } = opened();
        call('git commit -q -m "one"', () => commit(repo, "one"));
        const file = write([request({ branch: "feat/cost", ts: today, cwd: repo })]);

        // Act / Assert
        expect((await usage.readUsage(file, "s1", { stateDir: state })).branches).toBeNull();
        expect((await usage.readUsage(file, "s1", { byBranch: false, stateDir: state })).branches).toBeNull();
    });

    it("gives the split without deliveries for a session opened outside a repository", async () => {
        // Arrange
        const file = write([request({ branch: "feat/cost", ts: today, cwd: dir })]);

        // Act
        const { branches } = await usage.readUsage(file, "s1", { byBranch: true, stateDir: dir });

        // Assert
        expect(branches.map(({ buckets: _rows, ...entry }) => entry)).toEqual([{ scope: "branch", branch: "feat/cost" }]);
    });

    it("gives no split for a session without a request in the window", async () => {
        // Arrange
        const file = write([request({ branch: "feat/cost", ts: "2020-01-01T10:00:00.000Z" })]);

        // Act / Assert
        expect(await usage.readUsage(file, "s1", { byBranch: true })).toEqual({ buckets: [], branches: null });
    });

    const ENV = { KHALA_API_KEY: "p4f_live_x", KHALA_URL: "http://localhost:5001", KHALA_PROJECT: "khala" };
    const event = JSON.stringify({ session_id: "s1", transcript_path: "/t/s1.jsonl", hook_event_name: "Stop", cwd: "/repo" });
    const bucket = (i = 0) => ({ date: "2026-12-03", model: `claude-opus-5-5-${i}`, inputTokens: 1, cacheWrite5mTokens: 0, cacheWrite1hTokens: 0, cacheReadTokens: 0, outputTokens: 1, requests: 1 });
    const split = [{ scope: "branch", branch: "feat/cost", commits: 2, prUrl: PR, buckets: [bucket()] }];
    const recorded = { outcome: "recorded", status: 200, ms: 1 };
    const base = (over = {}) => ({
        readUsage: jest.fn(async () => ({ buckets: [bucket()], branches: split })),
        isOn: jest.fn(() => true),
        armOf: jest.fn(() => null),
        memoryArmOf: jest.fn(() => null),
        keepDecision: jest.fn(),
        postUsage: jest.fn(async () => recorded),
        deniedFiles: jest.fn(() => []),
        audit: jest.fn(),
        ...over,
    });

    it("asks the org's setting, reads by branch and sends the split with the report", async () => {
        // Arrange
        const deps = base({ isOn: jest.fn((key) => key === "costByBranch") });

        // Act
        await usage.report(event, ENV, deps);

        // Assert
        expect(deps.isOn).toHaveBeenCalledWith("costByBranch", ENV, expect.objectContaining({ apiKey: "p4f_live_x" }));
        expect(deps.readUsage).toHaveBeenCalledWith("/t/s1.jsonl", "s1", { byBranch: true });
        expect(deps.postUsage).toHaveBeenCalledTimes(1);
        expect(deps.postUsage.mock.calls[0][0]).toMatchObject({ projectId: "khala", sessionId: "s1", branches: split, buckets: [bucket()] });
        expect(deps.audit).toHaveBeenCalledWith(expect.objectContaining({ hook: "usage", outcome: "recorded", count: 1 }));
    });

    it("sends nothing about branches when the org does not ask, or the setting cannot be read", async () => {
        // Arrange
        const off = base({ isOn: jest.fn(() => false), readUsage: jest.fn(async () => ({ buckets: [bucket()], branches: null })) });
        const broken = base({ isOn: jest.fn(() => { throw new Error("EACCES"); }), readUsage: jest.fn(async () => ({ buckets: [bucket()], branches: null })) });

        // Act
        await usage.report(event, ENV, off);
        await usage.report(event, ENV, broken);

        // Assert
        for (const deps of [off, broken]) {
            expect(deps.readUsage).toHaveBeenCalledWith("/t/s1.jsonl", "s1", { byBranch: false });
            expect(deps.postUsage.mock.calls[0][0].branches).toBeUndefined();
        }
    });

    it("sends the split once, with the first report of a session that needs several", async () => {
        // Arrange
        const many = Array.from({ length: transcript.MAX_BUCKETS + 5 }, (_, i) => bucket(i));
        const deps = base({ readUsage: jest.fn(async () => ({ buckets: many, branches: split })) });

        // Act
        await usage.report(event, ENV, deps);

        // Assert
        expect(deps.postUsage).toHaveBeenCalledTimes(2);
        expect(deps.postUsage.mock.calls[0][0].branches).toBe(split);
        expect(deps.postUsage.mock.calls[1][0].branches).toBeUndefined();
    });

    const refused = { outcome: "rejected", status: 400, ms: 1 };

    it("sends the usage without the split to a server that refuses the shape, keeping the experiment, and says so", async () => {
        // Arrange: the session is in the read gate's experiment too
        const deps = base({ armOf: jest.fn(() => "treatment"), gateFiles: jest.fn(() => 3), postUsage: jest.fn().mockResolvedValueOnce(refused).mockResolvedValueOnce(recorded) });

        // Act
        await usage.report(event, ENV, deps);

        // Assert
        expect(deps.postUsage).toHaveBeenCalledTimes(2);
        expect(deps.postUsage.mock.calls[1][0]).toMatchObject({ arm: "treatment", gateFiles: 3, buckets: [bucket()] });
        expect(deps.postUsage.mock.calls[1][0].branches).toBeUndefined();
        expect(deps.audit).toHaveBeenCalledWith(expect.objectContaining({ outcome: "recorded", reason: "sent without the branches" }));
    });

    it("does not send again a report that failed for another reason than its shape", async () => {
        // Arrange
        const deps = base({ postUsage: jest.fn().mockResolvedValueOnce({ outcome: "rejected", status: 500, ms: 1 }) });

        // Act
        await usage.report(event, ENV, deps);

        // Assert
        expect(deps.postUsage).toHaveBeenCalledTimes(1);
        expect(deps.postUsage.mock.calls[0][0].branches).toBe(split);
        expect(deps.audit).toHaveBeenCalledWith(expect.objectContaining({ outcome: "rejected", status: 500 }));
    });

    it("does not blame the experiment either for a later report that was refused", async () => {
        // Arrange: in the experiment, no split; the first report is taken, the second refused
        const many = Array.from({ length: transcript.MAX_BUCKETS + 5 }, (_, i) => bucket(i));
        const deps = base({
            armOf: jest.fn(() => "control"),
            gateFiles: jest.fn(() => 1),
            readUsage: jest.fn(async () => ({ buckets: many, branches: null })),
            postUsage: jest.fn().mockResolvedValueOnce(recorded).mockResolvedValueOnce(refused),
        });

        // Act
        await usage.report(event, ENV, deps);

        // Assert
        expect(deps.postUsage).toHaveBeenCalledTimes(2);
        expect(deps.audit).not.toHaveBeenCalledWith(expect.objectContaining({ reason: expect.stringContaining("without") }));
    });

    it("does not say the split was left out when the server took it and refused a later report", async () => {
        // Arrange: the first report (with the split) is taken, the second is refused
        const many = Array.from({ length: transcript.MAX_BUCKETS + 5 }, (_, i) => bucket(i));
        const deps = base({ readUsage: jest.fn(async () => ({ buckets: many, branches: split })), postUsage: jest.fn().mockResolvedValueOnce(recorded).mockResolvedValueOnce(refused) });

        // Act
        await usage.report(event, ENV, deps);

        // Assert
        expect(deps.postUsage).toHaveBeenCalledTimes(2);
        expect(deps.audit).toHaveBeenCalledWith(expect.objectContaining({ outcome: "rejected", count: transcript.MAX_BUCKETS }));
        expect(deps.audit).not.toHaveBeenCalledWith(expect.objectContaining({ reason: expect.stringContaining("without") }));
    });

    it("drops the experiment too when the server still refuses, and names both", async () => {
        // Arrange
        const deps = base({
            armOf: jest.fn(() => "control"),
            gateFiles: jest.fn(() => 1),
            postUsage: jest.fn().mockResolvedValueOnce(refused).mockResolvedValueOnce(refused).mockResolvedValueOnce(recorded),
        });

        // Act
        await usage.report(event, ENV, deps);

        // Assert
        expect(deps.postUsage).toHaveBeenCalledTimes(3);
        expect(deps.postUsage.mock.calls[2][0].arm).toBeUndefined();
        expect(deps.postUsage.mock.calls[2][0].branches).toBeUndefined();
        expect(deps.audit).toHaveBeenCalledWith(expect.objectContaining({ outcome: "recorded", reason: "sent without the branches and the experiment" }));
    });

    it("says nothing was left out when the report is still refused in the end", async () => {
        // Arrange
        const deps = base({ postUsage: jest.fn(async () => refused) });

        // Act
        await usage.report(event, ENV, deps);

        // Assert
        expect(deps.postUsage).toHaveBeenCalledTimes(2);
        expect(deps.audit).toHaveBeenCalledWith(expect.objectContaining({ outcome: "rejected" }));
        expect(deps.audit.mock.calls[0][0].reason).toBeUndefined();
    });

    it("puts the split in the body only when there is one", async () => {
        // Arrange
        const fetchMock = jest.spyOn(global, "fetch").mockResolvedValue({ ok: true, status: 200 });

        // Act
        await usage.postUsage({ url: "http://localhost:5001", apiKey: "k", projectId: "khala", sessionId: "s1", buckets: [bucket()], branches: split });
        await usage.postUsage({ url: "http://localhost:5001", apiKey: "k", projectId: "khala", sessionId: "s1", buckets: [bucket()] });

        // Assert
        const bodies = fetchMock.mock.calls.map(([, options]) => JSON.parse(options.body));
        expect(bodies[0].branches).toEqual(split);
        expect("branches" in bodies[1]).toBe(false);
        fetchMock.mockRestore();
    });
});

describe("env-fallback — the machine's switch for the cost by branch", () => {
    it("can be set from the settings file like the other switches", () => {
        // Act / Assert
        const source = fs.readFileSync(path.join(__dirname, "..", "hooks", "env-fallback.js"), "utf8");
        expect(source).toContain('"KHALA_COST_BY_BRANCH"');
    });
});

describe("memory-settings — cost by branch", () => {
    it("is off by default, on when the machine says so, and never guessed", () => {
        // Act / Assert
        expect(settings.SETTINGS.costByBranch).toEqual({ variable: "KHALA_COST_BY_BRANCH", defaultOn: false });
        expect(settings.isOn("costByBranch", {})).toBe(false);
        expect(settings.isOn("costByBranch", { KHALA_COST_BY_BRANCH: "1" })).toBe(true);
        expect(settings.isOn("costByBranch", { KHALA_COST_BY_BRANCH: "0" })).toBe(false);
        expect(settings.cleanSettings({ costByBranch: true, readGate: true })).toEqual({ costByBranch: true, readGate: true });
        expect(settings.cleanSettings({ costByBranch: "yes" })).toBeNull();
    });
});
