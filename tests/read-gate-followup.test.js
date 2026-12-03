"use strict";

// Tests for the read gate's follow-up (rule 05, AAA). What is pinned: only reads of a denied file
// made AFTER its denial count, each tool result counts once, only numbers and the denied path leave,
// and nothing here can break the session's usage report.

const fs = require("fs");
const os = require("os");
const path = require("path");

const followup = require("../hooks/read-gate-followup");
const usage = require("../hooks/session-usage");

const ENV = { KHALA_API_KEY: "p4f_live_x", KHALA_URL: "http://localhost:5001", KHALA_PROJECT: "khala" };
const ROOT = "/repo/khala";
const at = (minute, second = 0) => `2026-12-03T10:${String(minute).padStart(2, "0")}:${String(second).padStart(2, "0")}.000Z`;

const entry = (type, timestamp, content, extra = {}) => JSON.stringify({ type, sessionId: "s1", cwd: ROOT, timestamp, message: { content }, ...extra });
const use = (id, name, input, timestamp, extra) => entry("assistant", timestamp, [{ type: "tool_use", id, name, input }], extra);
const result = (id, content, timestamp, { error = false, ...extra } = {}) =>
    entry("user", timestamp, [{ type: "tool_result", tool_use_id: id, content, ...(error ? { is_error: true } : {}) }], extra);
const denial = (id, rel, timestamp, via = "Read") =>
    result(id, `PreToolUse:${via} hook error: Khala: ${rel} is large. Use its map instead of reading the whole file:\n\nMap of ${rel} (lines):`, timestamp, { error: true });

/** A whole read of `rel` that the gate denies at minute 1. */
const denied = (rel = "api/a.js") => [use("d1", "Read", { file_path: `${ROOT}/${rel}` }, at(1)), denial("d1", rel, at(1, 1))];

function collect(lines, files = ["api/a.js"], sessionId = "s1") {
    const collector = followup.createCollector(sessionId, { root: ROOT, files });
    lines.forEach((l) => collector.add(l));
    return collector.followups();
}

describe("read-gate-followup — what counts", () => {
    it("reports a denied file the agent never touched again as measured, with nothing read", () => {
        // Act
        const rows = collect(denied());

        // Assert
        expect(rows).toEqual([{ path: "api/a.js", chars: 0, reads: 0, wholeRead: false }]);
    });

    it("adds up the ranges read after the denial, by the size of each tool result", () => {
        // Arrange
        const lines = [
            ...denied(),
            use("r1", "Read", { file_path: `${ROOT}/api/a.js`, offset: 10, limit: 40 }, at(2)),
            result("r1", "x".repeat(1200), at(2, 1)),
            use("r2", "Read", { file_path: `${ROOT}/api/a.js`, offset: 200, limit: 10 }, at(3)),
            result("r2", [{ type: "text", text: "y".repeat(300) }, { type: "image", source: {} }], at(3, 1)),
        ];

        // Act
        const rows = collect(lines);

        // Assert
        expect(rows).toEqual([{ path: "api/a.js", chars: 1500, reads: 2, wholeRead: false }]);
    });

    it("does not count what was read before the denial", () => {
        // Arrange
        const lines = [
            use("r0", "Read", { file_path: `${ROOT}/api/a.js`, offset: 1, limit: 5 }, at(0)),
            result("r0", "early".repeat(100), at(0, 1)),
            ...denied(),
        ];

        // Act / Assert
        expect(collect(lines)[0]).toMatchObject({ chars: 0, reads: 0 });
    });

    it("marks a whole read after the denial (the gate lets the repeat through)", () => {
        // Arrange
        const lines = [...denied(), use("r1", "Read", { file_path: `${ROOT}/api/a.js` }, at(2)), result("r1", "w".repeat(40000), at(2, 1))];

        // Act / Assert
        expect(collect(lines)).toEqual([{ path: "api/a.js", chars: 40000, reads: 1, wholeRead: true }]);
    });

    it("counts a Grep on the file and a Bash command that names it, and tells a whole cat apart", () => {
        // Arrange
        const lines = [
            ...denied(),
            use("g1", "Grep", { pattern: "record", path: `${ROOT}/api/a.js` }, at(2)),
            result("g1", "g".repeat(200), at(2, 1)),
            use("b1", "Bash", { command: "sed -n 10,20p api/a.js" }, at(3)),
            result("b1", "s".repeat(500), at(3, 1)),
            use("b2", "Bash", { command: `cat ${ROOT}/api/a.js` }, at(4)),
            result("b2", "c".repeat(9000), at(4, 1)),
        ];

        // Act / Assert
        expect(collect(lines)).toEqual([{ path: "api/a.js", chars: 9700, reads: 3, wholeRead: true }]);
    });

    it("finds the file under any spelling of its path: ./rel, relative to the line's cwd, after a cd", () => {
        // Arrange
        const lines = [
            ...denied(),
            use("b1", "Bash", { command: "sed -n 1,5p ./api/a.js" }, at(2)),
            result("b1", "a".repeat(10), at(2, 1)),
            use("b2", "Bash", { command: "head -20 a.js" }, at(3), { cwd: `${ROOT}/api` }),
            result("b2", "b".repeat(20), at(3, 1)),
            use("b3", "Bash", { command: "cd api && grep -n TODO a.js | head -3" }, at(4)),
            result("b3", "c".repeat(30), at(4, 1)),
            use("b4", "Bash", { command: "cd web; cat ../api/a.js" }, at(5)),
            result("b4", "d".repeat(40), at(5, 1)),
            use("b5", "Bash", { command: "wc -l < api/a.js; awk 'NR<3' <api/a.js" }, at(6)),
            result("b5", "e".repeat(50), at(6, 1)),
        ];

        // Act / Assert
        expect(collect(lines)).toEqual([{ path: "api/a.js", chars: 150, reads: 5, wholeRead: true }]);
    });

    it("does not count a command that names the file without printing it", () => {
        // Arrange
        const lines = [
            ...denied(),
            use("b1", "Bash", { command: "git add api/a.js && npm test" }, at(2)),
            result("b1", "t".repeat(9000), at(2, 1)),
            use("b2", "Bash", { command: "npx eslint api/a.js" }, at(3)),
            result("b2", "l".repeat(500), at(3, 1)),
            use("b3", "Bash", { command: "git commit -m 'fix: cat api/a.js'" }, at(4)),
            result("b3", "m".repeat(80), at(4, 1)),
            use("b4", "Bash", { command: "cat api/a.js > /tmp/copy.js; echo done" }, at(5)),
            result("b4", "done", at(5, 1)),
            use("b5", "Bash", { command: "sed -n 1,9p api/a.js" }, at(6), { cwd: `${ROOT}/web` }),
            result("b5", "another file".repeat(9), at(6, 1)),
        ];

        // Act / Assert
        expect(collect(lines)).toEqual([{ path: "api/a.js", chars: 0, reads: 0, wholeRead: false }]);
    });

    it("counts the output of a Bash read even when the command failed, but never as a whole read", () => {
        // Arrange
        const lines = [
            ...denied(),
            use("b1", "Bash", { command: "sed -n 1,400p api/a.js && false" }, at(2)),
            result("b1", "o".repeat(9000), at(2, 1), { error: true }),
            use("b2", "Bash", { command: "cat api/a.js && false" }, at(3)),
            result("b2", "p".repeat(100), at(3, 1), { error: true }),
        ];

        // Act / Assert
        expect(collect(lines)).toEqual([{ path: "api/a.js", chars: 9100, reads: 2, wholeRead: false }]);
    });

    it("takes the first argument of grep, rg, sed and awk for the pattern, not a file, unless -e or -f gives it", () => {
        // Act / Assert
        expect([...followup.bashReads("grep -rn a.js docs/ README.md", "/p")]).toEqual(["/p/docs", "/p/README.md"]);
        expect([...followup.bashReads("rg big.js", "/p")]).toEqual([]);
        expect([...followup.bashReads("sed -n 1,5p a.js", "/p")]).toEqual(["/p/a.js"]);
        expect([...followup.bashReads("awk 'NR<3' a.js", "/p")]).toEqual(["/p/a.js"]);
        expect([...followup.bashReads("grep -e foo a.js", "/p")]).toContain("/p/a.js");
        expect([...followup.bashReads("cat a.js b.js", "/p")]).toEqual(["/p/a.js", "/p/b.js"]);
    });

    it("does not count a search FOR the denied file's name as a read of it", () => {
        // Arrange
        const lines = [...denied("a.js"), use("b1", "Bash", { command: "grep -rn a.js docs/ README.md" }, at(2)), result("b1", "m".repeat(5000), at(2, 1))];

        // Act / Assert
        expect(collect(lines, ["a.js"])).toEqual([{ path: "a.js", chars: 0, reads: 0, wholeRead: false }]);
    });

    it("ends a cd made inside a subshell with the subshell", () => {
        // Act / Assert
        expect([...followup.bashReads("(cd api && ls); sed -n 1,5p api/a.js", "/p")]).toEqual(["/p/api/a.js"]);
        expect([...followup.bashReads("(cd api; cat b.js); cat c.js", "/p")]).toEqual(["/p/api/b.js", "/p/c.js"]);
    });

    it("does not count a Bash read the person refused or interrupted", () => {
        // Arrange
        const lines = [
            ...denied(),
            use("b1", "Bash", { command: "sed -n 1,9p api/a.js" }, at(2)),
            result("b1", "The user doesn't want to proceed with this tool use. The tool use was rejected.", at(2, 1), { error: true }),
            use("b2", "Bash", { command: "sed -n 1,9p api/a.js" }, at(3)),
            result("b2", "[Request interrupted by user for tool use]", at(3, 1), { error: true }),
        ];

        // Act / Assert
        expect(collect(lines)[0]).toMatchObject({ chars: 0, reads: 0 });
    });

    it("goes on after a line whose working directory is not text", () => {
        // Arrange
        const lines = [
            ...denied(),
            use("b1", "Bash", { command: "sed -n 1,9p api/a.js" }, at(2), { cwd: 5 }),
            result("b1", "x".repeat(30), at(2, 1)),
            use("r1", "Read", { file_path: `${ROOT}/api/a.js`, offset: 5, limit: 5 }, at(3)),
            result("r1", "y".repeat(40), at(3, 1)),
        ];

        // Act / Assert
        expect(collect(lines)[0]).toMatchObject({ chars: 70, reads: 2 });
    });

    it("leaves out a path longer than the server takes, so the others still go", () => {
        // Arrange
        const long = `${"d/".repeat(600)}a.js`;
        const lines = [...denied(), use("d9", "Read", { file_path: `${ROOT}/${long}` }, at(1, 5)), denial("d9", long, at(1, 6))];

        // Act / Assert
        expect(collect(lines, ["api/a.js", long]).map((row) => row.path)).toEqual(["api/a.js"]);
    });

    it("does not count a Bash read that another hook blocked: nothing ran", () => {
        // Arrange
        const lines = [
            ...denied(),
            use("b1", "Bash", { command: "cat api/a.js" }, at(2)),
            result("b1", "PreToolUse:Bash hook error: blocked by policy", at(2, 1), { error: true }),
        ];

        // Act / Assert
        expect(collect(lines)).toEqual([{ path: "api/a.js", chars: 0, reads: 0, wholeRead: false }]);
    });

    it("sees the command behind assignments, prefixes and a subshell, and a quoted > as a pattern", () => {
        // Act / Assert
        expect([...followup.bashReads("LC_ALL=C grep foo big.js", "/p")]).toEqual(["/p/big.js"]);
        expect([...followup.bashReads("timeout 5 cat big.js", "/p")]).toEqual(["/p/big.js"]);
        expect([...followup.bashReads("sudo env A=1 head -3 big.js", "/p")]).toEqual(["/p/big.js"]);
        expect([...followup.bashReads("(cd api && cat big.js)", "/p")]).toEqual(["/p/api/big.js"]);
        expect([...followup.bashReads('grep -n ">" big.js', "/p")]).toEqual(["/p/big.js"]);
        expect([...followup.bashReads("grep '>=' big.js", "/p")]).toEqual(["/p/big.js"]);
        expect([...followup.bashReads("sed -i s/a/b/ big.js; sed -ni 1p big.js; sed --in-place=.bak s/a/b/ big.js", "/p")]).toEqual([]);
    });

    it("takes a Read from line 1 without a limit as a whole read, as the gate does", () => {
        // Arrange
        const whole = [...denied(), use("r1", "Read", { file_path: `${ROOT}/api/a.js`, offset: 1 }, at(2)), result("r1", "w".repeat(40000), at(2, 1))];
        const tail = [...denied(), use("r1", "Read", { file_path: `${ROOT}/api/a.js`, offset: 300 }, at(2)), result("r1", "w".repeat(400), at(2, 1))];

        // Act / Assert
        expect(collect(whole)[0].wholeRead).toBe(true);
        expect(collect(tail)[0].wholeRead).toBe(false);
    });

    it("does not take an error that only quotes the gate's text for a denial", () => {
        // Arrange: a failed grep over a log that holds the gate's message for api/a.js
        const lines = [
            use("x1", "Bash", { command: "grep -n Khala /tmp/hook.log && false" }, at(1)),
            result("x1", "PreToolUse:Read hook error: Khala: api/a.js is large. Use its map", at(1, 1), { error: true }),
            use("r1", "Read", { file_path: `${ROOT}/api/a.js`, offset: 1, limit: 2 }, at(2)),
            result("r1", "x".repeat(10), at(2, 1)),
        ];

        // Act / Assert
        expect(collect(lines)).toEqual([]);
    });

    it("bashReads follows cd, skips output sent to a file and ignores commands that print nothing", () => {
        // Act / Assert
        expect([...followup.bashReads("cd lib && cat x.js | wc -l; tail -5 ../y.js", "/p")]).toEqual(["/p/lib/x.js", "/p/y.js"]);
        expect([...followup.bashReads("cat a.js > out.txt", "/p")]).toEqual([]);
        expect([...followup.bashReads("cat a.js 2> /dev/null", "/p")]).toContain("/p/a.js");
        expect([...followup.bashReads("git add a.js; rm a.js; echo a.js", "/p")]).toEqual([]);
        expect([...followup.bashReads("", "/p")]).toEqual([]);
    });

    it("does not take another file whose name only contains the denied one", () => {
        // Arrange
        const lines = [
            ...denied("a.js"),
            use("b1", "Bash", { command: "cat data.js lib/a.js a.json" }, at(2)),
            result("b1", "other".repeat(100), at(2, 1)),
            use("r1", "Read", { file_path: `${ROOT}/lib/a.js` }, at(3)),
            result("r1", "other".repeat(100), at(3, 1)),
        ];

        // Act / Assert
        expect(collect(lines, ["a.js"])).toEqual([{ path: "a.js", chars: 0, reads: 0, wholeRead: false }]);
    });

    it("splits one Bash result between the denied files the command names", () => {
        // Arrange
        const lines = [
            ...denied("api/a.js"),
            use("d2", "Read", { file_path: `${ROOT}/api/b.js` }, at(1, 2)),
            denial("d2", "api/b.js", at(1, 3)),
            use("b1", "Bash", { command: "grep -n TODO api/a.js api/b.js" }, at(2)),
            result("b1", "t".repeat(101), at(2, 1)),
        ];

        // Act
        const rows = collect(lines, ["api/a.js", "api/b.js"]);

        // Assert
        expect(rows).toEqual([
            { path: "api/a.js", chars: 51, reads: 1, wholeRead: false },
            { path: "api/b.js", chars: 51, reads: 1, wholeRead: false },
        ]);
    });

    it("skips a read that failed, and counts a repeated tool result once", () => {
        // Arrange
        const lines = [
            ...denied(),
            use("r1", "Read", { file_path: `${ROOT}/api/a.js`, offset: 1, limit: 2 }, at(2)),
            result("r1", "File does not exist", at(2, 1), { error: true }),
            use("r2", "Read", { file_path: `${ROOT}/api/a.js`, offset: 1, limit: 2 }, at(3)),
            result("r2", "ok".repeat(50), at(3, 1)),
            result("r2", "ok".repeat(50), at(3, 2)),
        ];

        // Act / Assert
        expect(collect(lines)[0]).toMatchObject({ chars: 100, reads: 1 });
    });

    it("leaves out a file whose denial is not in the transcript: unmeasured is not 'read nothing'", () => {
        // Arrange
        const lines = [use("r1", "Read", { file_path: `${ROOT}/api/a.js`, offset: 1, limit: 2 }, at(2)), result("r1", "x".repeat(10), at(2, 1))];

        // Act / Assert
        expect(collect(lines)).toEqual([]);
    });

    it("recognises a denial of a Bash whole read too, and only for the file the call targeted", () => {
        // Arrange
        const lines = [
            use("d1", "Bash", { command: "cat api/a.js" }, at(1)),
            denial("d1", "api/a.js", at(1, 1), "Bash"),
            // A whole read of another file whose denial text names api/abc.js: not that call's file.
            use("x1", "Read", { file_path: `${ROOT}/api/ab.js` }, at(1, 2)),
            denial("x1", "api/abc.js", at(1, 3)),
        ];

        // Act / Assert
        expect(collect(lines, ["api/a.js", "api/ab.js", "api/abc.js"]).map((row) => row.path)).toEqual(["api/a.js"]);
    });

    it("skips the lines a resumed session copied from the earlier one, and lines that are not turns", () => {
        // Arrange
        const lines = [
            ...denied(),
            use("r1", "Read", { file_path: `${ROOT}/api/a.js`, offset: 1, limit: 2 }, at(2), { sessionId: "earlier" }),
            result("r1", "x".repeat(10), at(2, 1), { sessionId: "earlier" }),
            use("r2", "Read", { file_path: `${ROOT}/api/a.js`, offset: 1, limit: 2 }, at(3)),
            result("r2", "y".repeat(10), at(3, 1), { type: "api-request-blob" }),
            `{"type":"api-request-blob","sessionId":"s1","timestamp":"${at(4)}","message":{"content":[{"type":"tool_result","tool_use_id":"r2","content":"blob"}]}}`,
            "not json with \"tool_result\"",
            "",
        ];

        // Act / Assert
        expect(collect(lines)[0]).toMatchObject({ chars: 0, reads: 0 });
    });

    it("resolves a relative Read path against the line's working directory", () => {
        // Arrange
        const lines = [
            ...denied(),
            use("r1", "Read", { file_path: "a.js", offset: 1, limit: 2 }, at(2), { cwd: `${ROOT}/api` }),
            result("r1", "z".repeat(70), at(2, 1)),
        ];

        // Act / Assert
        expect(collect(lines)[0]).toMatchObject({ chars: 70, reads: 1 });
    });

    it("never carries any text of the transcript", () => {
        // Arrange
        const lines = [...denied(), use("r1", "Read", { file_path: `${ROOT}/api/a.js`, offset: 1, limit: 2 }, at(2)), result("r1", "SECRET FILE CONTENT", at(2, 1))];

        // Act
        const rows = collect(lines);

        // Assert
        expect(JSON.stringify(rows)).not.toContain("SECRET");
        expect(Object.keys(rows[0]).sort()).toEqual(["chars", "path", "reads", "wholeRead"]);
    });

    it("resultChars reads a string, the text parts of a list, and nothing else", () => {
        // Act / Assert
        expect(followup.resultChars("abc")).toBe(3);
        expect(followup.resultChars([{ type: "text", text: "ab" }, null, { type: "image" }, { text: 5 }])).toBe(2);
        expect(followup.resultChars(undefined)).toBe(0);
        expect(followup.resultChars({ text: "abc" })).toBe(0);
    });
});

describe("read-gate-followup — reading the session's files", () => {
    let dir;
    beforeEach(() => {
        dir = fs.mkdtempSync(path.join(os.tmpdir(), "khala-followup-"));
    });
    afterEach(() => {
        fs.rmSync(dir, { recursive: true, force: true });
    });

    it("leaves a subagent's reads out unless the gate acts on subagents", async () => {
        // Arrange
        const main = path.join(dir, "s1.jsonl");
        fs.writeFileSync(main, `${denied().join("\n")}\n`);
        fs.mkdirSync(path.join(dir, "s1", "subagents"), { recursive: true });
        fs.writeFileSync(
            path.join(dir, "s1", "subagents", "agent-1.jsonl"),
            [use("a1", "Read", { file_path: `${ROOT}/api/a.js` }, at(5)), result("a1", "whole".repeat(10), at(5, 1))].join("\n")
        );

        // Act
        const rows = await followup.followupsOf(main, "s1", { root: ROOT, files: ["api/a.js"] });

        // Assert
        expect(rows).toEqual([{ path: "api/a.js", chars: 0, reads: 0, wholeRead: false }]);
    });

    it("with the gate on for subagents, counts their reads of the denied file by when they happened", async () => {
        // Arrange
        const main = path.join(dir, "s1.jsonl");
        fs.writeFileSync(main, `${denied().join("\n")}\n`);
        fs.mkdirSync(path.join(dir, "s1", "subagents"), { recursive: true });
        fs.writeFileSync(
            path.join(dir, "s1", "subagents", "agent-1.jsonl"),
            [
                use("a0", "Read", { file_path: `${ROOT}/api/a.js`, offset: 1, limit: 2 }, at(0)),
                result("a0", "before".repeat(10), at(0, 1)),
                use("a1", "Read", { file_path: `${ROOT}/api/a.js`, offset: 1, limit: 2 }, at(5)),
                result("a1", "after".repeat(10), at(5, 1)),
            ].join("\n")
        );

        // Act
        const rows = await followup.followupsOf(main, "s1", { root: ROOT, files: ["api/a.js"], subagents: true });

        // Assert
        expect(rows).toEqual([{ path: "api/a.js", chars: 50, reads: 1, wholeRead: false }]);
    });

    it("answers no rows without denied files, without touching the transcript", async () => {
        // Arrange
        const fsImpl = { readdirSync: jest.fn(), createReadStream: jest.fn() };

        // Act / Assert
        expect(await followup.followupsOf("/t/s1.jsonl", "s1", { root: ROOT, files: [] }, { fs: fsImpl })).toEqual([]);
        expect(fsImpl.createReadStream).not.toHaveBeenCalled();
    });

    it("answers no rows for a transcript that does not exist", async () => {
        // Act / Assert
        expect(await followup.followupsOf(path.join(dir, "missing.jsonl"), "s1", { root: ROOT, files: ["api/a.js"] })).toEqual([]);
    });
});

describe("session-usage — the read gate's follow-up report", () => {
    const raw = JSON.stringify({ hook_event_name: "SessionEnd", session_id: "s1", transcript_path: "/t/s1.jsonl", cwd: ROOT });
    const buckets = [{ date: "2026-12-03", model: "claude-opus-5-5", inputTokens: 2, cacheWrite5mTokens: 0, cacheWrite1hTokens: 0, cacheReadTokens: 9, outputTokens: 4, requests: 1 }];
    const rows = [{ path: "api/a.js", chars: 1500, reads: 2, wholeRead: false }];
    const base = () => ({
        usageBuckets: jest.fn(async () => buckets),
        postUsage: jest.fn(async () => ({ outcome: "recorded", status: 200, ms: 1 })),
        deniedFiles: jest.fn(() => ["api/a.js"]),
        followupsOf: jest.fn(async () => rows),
        postFollowups: jest.fn(async () => ({ outcome: "recorded", status: 200, ms: 7 })),
        audit: jest.fn(),
    });
    const SUITE_FETCH = global.fetch;
    afterEach(() => {
        global.fetch = SUITE_FETCH;
    });

    it("measures the files the gate denied in the session, sends them and writes one audit line", async () => {
        // Arrange
        const deps = base();

        // Act
        await usage.report(raw, ENV, deps);

        // Assert
        expect(deps.deniedFiles).toHaveBeenCalledWith("s1");
        expect(deps.followupsOf).toHaveBeenCalledWith("/t/s1.jsonl", "s1", { root: ROOT, files: ["api/a.js"], subagents: false });
        expect(deps.postFollowups).toHaveBeenCalledWith({ url: "http://localhost:5001", apiKey: "p4f_live_x", projectId: "khala", sessionId: "s1", followups: rows });
        expect(deps.audit).toHaveBeenCalledWith({ hook: "read-gate", step: "followup", session: "s1", project: "khala", outcome: "recorded", status: 200, ms: 7, count: 1 });
        expect(deps.postUsage).toHaveBeenCalledTimes(1);
    });

    it("counts the subagents' transcripts when the gate is on for subagents", async () => {
        // Arrange
        const deps = base();

        // Act
        await usage.report(raw, { ...ENV, KHALA_READ_GATE_SUBAGENTS: "1" }, deps);

        // Assert
        expect(deps.followupsOf.mock.calls[0][2].subagents).toBe(true);
    });

    it("reads the denied files from the gate's own list for the session when none is injected", async () => {
        // Arrange: the list as the gate writes it (tests/setup-env.js points HOME at a scratch directory)
        const sessionSeen = require("../hooks/session-seen");
        const { SEEN_KIND } = require("../hooks/read-gate");
        const session = `followup-real-${process.pid}`;
        expect(sessionSeen.markSeen(session, SEEN_KIND, "api/a.js")).toBe(true);
        const deps = { ...base(), deniedFiles: undefined };
        const event = JSON.stringify({ hook_event_name: "SessionEnd", session_id: session, transcript_path: "/t/x.jsonl", cwd: ROOT });

        // Act
        await usage.report(event, ENV, deps);

        // Assert
        expect(deps.followupsOf).toHaveBeenCalledWith("/t/x.jsonl", session, { root: ROOT, files: ["api/a.js"], subagents: false });
        fs.rmSync(sessionSeen.seenPath(session, SEEN_KIND), { force: true });
    });

    it("sends nothing and writes no line for a session without a denial", async () => {
        // Arrange
        const deps = { ...base(), deniedFiles: jest.fn(() => []) };

        // Act
        await usage.report(raw, ENV, deps);

        // Assert
        expect(deps.followupsOf).not.toHaveBeenCalled();
        expect(deps.postFollowups).not.toHaveBeenCalled();
        expect(deps.audit.mock.calls.map(([line]) => line.step)).toEqual(["report"]);
    });

    it("sends nothing when no denial of the list is in the transcript", async () => {
        // Arrange
        const deps = { ...base(), followupsOf: jest.fn(async () => []) };

        // Act
        await usage.report(raw, ENV, deps);

        // Assert
        expect(deps.postFollowups).not.toHaveBeenCalled();
    });

    it("still reports the follow-ups when the session has no usage yet, or the usage report throws", async () => {
        // Arrange
        const empty = { ...base(), usageBuckets: jest.fn(async () => []) };
        const broken = { ...base(), usageBuckets: jest.fn(async () => { throw new Error("unreadable"); }) };

        // Act
        await usage.report(raw, ENV, empty);
        await usage.report(raw, ENV, broken);

        // Assert
        expect(empty.postFollowups).toHaveBeenCalledTimes(1);
        expect(broken.postFollowups).toHaveBeenCalledTimes(1);
    });

    it("never throws when measuring fails, and the usage report still went", async () => {
        // Arrange
        const deps = { ...base(), followupsOf: jest.fn(async () => { throw new Error("boom"); }) };

        // Act / Assert
        await expect(usage.report(raw, ENV, deps)).resolves.toBeUndefined();
        expect(deps.postUsage).toHaveBeenCalledTimes(1);
        expect(deps.postFollowups).not.toHaveBeenCalled();
    });

    it("sends more files than one report takes in several reports, and says in the trail when one fails", async () => {
        // Arrange
        const many = Array.from({ length: 250 }, (_, i) => ({ ...rows[0], path: `f${i}.js` }));
        const deps = {
            ...base(),
            followupsOf: jest.fn(async () => many),
            postFollowups: jest.fn().mockResolvedValueOnce({ outcome: "recorded", status: 200, ms: 1 }).mockResolvedValueOnce({ outcome: "rejected", status: 429, ms: 1 }),
        };

        // Act
        await usage.report(raw, ENV, deps);

        // Assert
        expect(deps.postFollowups.mock.calls.map(([body]) => body.followups.length)).toEqual([100, 100]);
        expect(deps.audit).toHaveBeenCalledWith(expect.objectContaining({ hook: "read-gate", step: "followup", outcome: "rejected", status: 429, count: 100 }));
    });

    it("postFollowups posts only the rows, with the hook headers, and answers what the server said", async () => {
        // Arrange
        global.fetch = jest.fn(async () => ({ ok: true, status: 200 }));

        // Act
        const answer = await usage.postFollowups({ url: "http://localhost:5001/", apiKey: "p4f_live_x", projectId: "khala", sessionId: "s1", followups: rows });

        // Assert
        const [url, options] = global.fetch.mock.calls[0];
        expect(url).toBe("http://localhost:5001/metrics/read-gate/followups");
        expect(options.method).toBe("POST");
        expect(JSON.parse(options.body)).toEqual({ projectId: "khala", sessionId: "s1", followups: rows });
        expect(options.headers["content-type"]).toBe("application/json");
        expect(JSON.stringify(options.headers)).toContain("p4f_live_x");
        expect(answer).toMatchObject({ outcome: "recorded", status: 200 });
    });

    it("postFollowups answers rejected with the status, and failed with the error class, instead of throwing", async () => {
        // Arrange
        global.fetch = jest.fn().mockResolvedValueOnce({ ok: false, status: 403 }).mockRejectedValueOnce(new TypeError("fetch failed"));

        // Act
        const rejected = await usage.postFollowups({ url: "http://x", apiKey: "k", projectId: "p", sessionId: "s", followups: rows });
        const failed = await usage.postFollowups({ url: "http://x", apiKey: "k", projectId: "p", sessionId: "s", followups: rows });

        // Assert
        expect(rejected).toMatchObject({ outcome: "rejected", status: 403 });
        expect(failed.outcome).toBe("failed");
        expect(typeof failed.reason).toBe("string");
    });
});
