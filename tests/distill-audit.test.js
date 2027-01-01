"use strict";

// Tests of the audit trail of the capture path (rule 05, AAA). The promise: when a session's
// memory does not reach Khala, `~/.khala/audit.log` says at which step and why — the local
// `claude -p` (binary, timeout, exit code and its first line), the ingest (HTTP status, queued)
// or the server fallback (status, how many the server stored) — and never says what was in it.
//
// The CLI, the network and the audit writer are injected; nothing is executed, sent or written.

const fs = require("fs");
const os = require("os");
const path = require("path");

const mockStoreDir = fs.mkdtempSync(path.join(os.tmpdir(), "khala-distill-audit-"));
jest.mock("../hooks/local-store", () => {
    const actual = jest.requireActual("../hooks/local-store");
    return { ...actual, ...actual.createLocalStore({ baseDir: mockStoreDir }) };
});

const hook = require("../hooks/session-distill");
const capture = require("../hooks/session-capture");
const distillLocal = require("../hooks/distill-local");

const event = JSON.stringify({ transcript_path: "/tmp/t.jsonl", cwd: "/repos/khala", session_id: "1a2b3c4d-9999" });
const jsonl = [
    JSON.stringify({ type: "user", message: { content: "fixed the rate limit" } }),
    JSON.stringify({ type: "assistant", message: { content: [{ type: "tool_use", name: "Edit", input: { file_path: "/repos/khala/api/a.js" } }] } }),
].join("\n");
const env = { KHALA_API_KEY: "p4f_live_secret", KHALA_URL: "http://localhost:5001", KHALA_PROJECT: "khala" };
const base = () => ({ input: event, readFile: () => jsonl, readdir: () => [], loadErrorCounts: () => ({}) });

afterAll(() => {
    fs.rmSync(mockStoreDir, { recursive: true, force: true });
});

function steps(audit) {
    return audit.mock.calls.map(([entry]) => entry);
}

describe("distill audit — the trail of one session", () => {
    it("records start, the local distillation and each ingest with its HTTP status", async () => {
        // Arrange
        const audit = jest.fn();
        const distill = jest.fn(({ report }) => {
            report({ outcome: "ok", count: 1, ms: 900 });
            return [{ type: "bugfix", title: "Rate limit", files: ["api/a.js"] }];
        });
        const postIngest = jest.fn(async ({ onResult }) => {
            onResult({ status: 202 });
            return "accepted";
        });

        // Act
        await hook.run(env, { ...base(), audit, distill, postIngest, fallback: jest.fn() });

        // Assert
        expect(steps(audit).filter((entry) => entry.step !== "drain")).toEqual([
            { hook: "distill", step: "start", session: "1a2b3c4d-9999", outcome: "read" },
            { hook: "distill", step: "local", session: "1a2b3c4d-9999", project: "khala", outcome: "ok", count: 1, ms: 900 },
            { hook: "distill", step: "ingest", session: "1a2b3c4d-9999", outcome: "accepted", project: "khala", count: 1, status: 202 },
        ]);
    });

    it("says the ingest was queued when the server did not answer", async () => {
        // Arrange
        const audit = jest.fn();
        const distill = () => [{ type: "bugfix", title: "Rate limit", files: ["api/a.js"] }];
        const postIngest = async ({ onResult }) => {
            onResult({ reason: "ECONNREFUSED" });
            return "retry";
        };
        // Its own queue: the queued batch must not reach the other tests' drain.
        const store = { drainQueue: async () => undefined, loadAlerts: () => null, enqueueIngest: () => true };

        // Act
        await hook.run(env, { ...base(), audit, distill, postIngest, store, fallback: jest.fn() });

        // Assert
        expect(steps(audit).find((entry) => entry.step === "ingest")).toMatchObject({ outcome: "queued", reason: "ECONNREFUSED" });
    });

    it("records the hand-off to the server when the local distillation fails", async () => {
        // Arrange
        const audit = jest.fn();
        const distill = ({ report }) => {
            report({ outcome: "failed", reason: "exit 1: weekly limit reached" });
            return null;
        };
        const fallback = jest.fn(async () => true);

        // Act
        await hook.run(env, { ...base(), audit, distill, postIngest: jest.fn(), fallback });

        // Assert
        const trail = steps(audit).filter((entry) => entry.step !== "drain");
        expect(trail.map((entry) => `${entry.step}:${entry.outcome}`)).toEqual(["start:read", "local:failed", "handoff:server inference"]);
        expect(trail[1].reason).toBe("exit 1: weekly limit reached");
        expect(fallback).toHaveBeenCalledTimes(1);
    });

    it("says why a session was not distilled at all", async () => {
        // Arrange — a session that touched no file and recorded nothing
        const audit = jest.fn();
        const chat = JSON.stringify({ type: "user", message: { content: "hi" } });
        const distill = jest.fn();

        // Act
        await hook.run(env, { ...base(), readFile: () => chat, audit, distill, fallback: jest.fn() });

        // Assert
        expect(distill).not.toHaveBeenCalled();
        expect(steps(audit).find((entry) => entry.step === "skip")).toMatchObject({ outcome: "not worth", project: "khala", lostChars: "user: hi".length });
    });

    it("says the credential was missing before handing off", async () => {
        // Arrange
        const audit = jest.fn();
        const { KHALA_API_KEY: _key, ...noKey } = env;

        // Act
        await hook.run(noKey, { ...base(), audit, fallback: jest.fn(async () => false) });

        // Assert
        expect(steps(audit).find((entry) => entry.step === "skip")).toMatchObject({ outcome: "handoff", reason: "no credential" });
    });

    it("records an unexpected error by its code, never by a message that carries a path", async () => {
        // Arrange
        const audit = jest.fn();
        const distill = () => {
            throw Object.assign(new Error("ENOENT: no such file, stat '/Users/ana/.claude/projects/-Users-ana-acme/x.jsonl'"), { code: "ENOENT" });
        };

        // Act
        await hook.run(env, { ...base(), audit, distill, fallback: jest.fn() });

        // Assert
        const last = steps(audit).pop();
        expect(last).toMatchObject({ step: "error", outcome: "failed", reason: "ENOENT" });
        expect(JSON.stringify(last)).not.toContain("/Users/ana");
    });

    it("records each queued upload it resends, so one the server rejects for good leaves a trace", async () => {
        // Arrange
        const audit = jest.fn();
        const store = {
            drainQueue: async (_id, resend) => resend({ projectId: "khala", observations: [{ type: "bugfix", title: "old" }], sessionId: "old" }),
            loadAlerts: () => null, enqueueIngest: () => true,
        };
        const postIngest = async ({ sessionId, onResult }) => {
            onResult({ status: sessionId === "old" ? 400 : 202 });
            return sessionId === "old" ? "rejected" : "accepted";
        };
        const distill = () => [{ type: "bugfix", title: "Rate limit", files: ["api/a.js"] }];

        // Act
        await hook.run(env, { ...base(), audit, distill, postIngest, store, fallback: jest.fn() });

        // Assert — tagged with the session that queued it, not the one that resent it
        expect(steps(audit).find((entry) => entry.step === "drain")).toMatchObject({ outcome: "rejected", project: "khala", count: 1, status: 400, session: "old" });
    });

    it("records an upload that still does not go in as still queued, with the network reason", async () => {
        // Arrange
        const audit = jest.fn();
        const store = {
            drainQueue: async (_id, resend) => resend({ projectId: "khala", observations: [{ type: "bugfix", title: "old" }], sessionId: "old" }),
            loadAlerts: () => null, enqueueIngest: () => true,
        };
        const postIngest = async ({ onResult }) => {
            onResult({ reason: "ECONNREFUSED" });
            return "retry";
        };

        // Act
        await hook.run(env, { ...base(), audit, distill: () => [], postIngest, store, fallback: jest.fn() });

        // Assert
        expect(steps(audit).find((entry) => entry.step === "drain")).toMatchObject({ outcome: "still queued", reason: "ECONNREFUSED", session: "old" });
    });

    it("never hands the key, the url or the transcript to the trail", async () => {
        // Arrange
        const audit = jest.fn();
        const distill = () => [{ type: "bugfix", title: "Rate limit", files: ["api/a.js"] }];

        // Act
        await hook.run(env, { ...base(), audit, distill, postIngest: async () => "accepted", fallback: jest.fn() });

        // Assert
        const text = JSON.stringify(steps(audit));
        expect(text).not.toMatch(/p4f_live_secret|localhost:5001|fixed the rate limit|Rate limit/);
    });

    it("dispatch records that the worker was spawned for the session", () => {
        // Arrange
        const audit = jest.fn();

        // Act
        hook.dispatch(event, { audit, writeFile: () => undefined, tmpDir: os.tmpdir(), spawn: () => ({ unref() {} }) });

        // Assert
        expect(steps(audit)).toEqual([{ hook: "distill", step: "dispatch", session: "1a2b3c4d-9999", outcome: "spawned" }]);
    });
});

describe("distill audit — why the local claude -p failed", () => {
    const binaryEnv = { CLAUDE_CODE_PATH: __filename };

    it("reports a missing binary", () => {
        // Arrange
        const report = jest.fn();

        // Act
        const result = distillLocal.distillLocally({ transcript: "x", env: { PATH: "" }, exec: jest.fn(), report });

        // Assert
        expect(result).toBeNull();
        expect(report).toHaveBeenCalledWith({ outcome: "failed", reason: "claude binary not found" });
    });

    it("with alerts to look for, asks the model for the line it saw each one on, the value masked", () => {
        // Arrange
        const exec = jest.fn(() => '{"request":"","observations":[],"alerts":[]}');

        // Act
        distillLocal.distillLocally({ transcript: "x", env: binaryEnv, exec, report: jest.fn(), now: () => 0, alertPrompt: "watch routes" });

        // Assert
        const input = exec.mock.calls[0][2].input;
        expect(input).toContain('"why", "action", "seen", "file"?');
        expect(input).toContain('"seen" is the line where you saw it, copied as it was, with the value replaced by ••••.');
    });

    it("has the model sort what the person told before it answers, and keeps that sorting on this machine", () => {
        const told = '"told":[{"quote":"my cousin, {2} lists","about":"product"},{"quote":"a secret","about":"keep out"}]';
        const exec = jest.fn(() => `{${told},"request":"r","observations":[{"type":"decision","title":"Wish list capped at 45"}]}`);

        const found = distillLocal.distillLocally({ transcript: "the talk", env: binaryEnv, exec, report: jest.fn(), now: () => 0 });

        const asked = exec.mock.calls[0][2].input.split("</transcript>")[1];
        expect(asked).toContain('starts with "told"');
        expect(found).toEqual([{ type: "decision", title: "Wish list capped at 45", request: "r" }]);
    });

    it.each([
        ['{"told":[{"quote":"private talk","about":"private"}],"request":"r"}'],
        ['{"told":[{"quote":"private talk","about":"private"}],"request":"r","observations":"none"}'],
        ['{"told":[{"quote":"private talk","about":"private"}],"request":"r","observations":[{"type":"deci'],
        ['[{"quote":"private talk","about":"private"}]'],
    ])("never takes that sorting for the memories when the answer is malformed: %s", (answer) => {
        const found = distillLocal.distillLocally({ transcript: "x", env: binaryEnv, exec: () => answer, report: jest.fn(), now: () => 0 });

        expect(found).toBeNull();
    });

    it("reports the exit code and only the class of the stderr error, captured instead of shown", () => {
        // Arrange
        const report = jest.fn();
        const exec = jest.fn(() => {
            throw Object.assign(new Error("Command failed"), { status: 1, stderr: "\nTypeError: cannot read /Users/ana/secret.txt\nmore", stdout: "" });
        });

        // Act
        distillLocal.distillLocally({ transcript: "x", env: binaryEnv, exec, report, now: () => 0 });

        // Assert
        expect(report).toHaveBeenCalledWith({ outcome: "failed", reason: "exit 1: TypeError", ms: 0 });
        expect(exec.mock.calls[0][2].stdio).toEqual(["pipe", "pipe", "pipe"]);
    });

    it.each([
        ["AWS_SECRET_ACCESS_KEY=wJalr is not valid", "exit 1: unrecognized error"],
        ["ENOENT: no such file '/Users/ana/x'", "exit 1: ENOENT"],
        ["Error: ENOENT open '/x'", "exit 1: ENOENT"],
        ["sk_live_SECRET123Error: bad", "exit 1: unrecognized error"],
        ["EDGE_API_KEY is missing", "exit 1: unrecognized error"],
        ["Invalid API key · Please run /login", "exit 1: not logged in"],
        ["(node:1) Warning: deprecated\nYou've hit your weekly limit · resets 7am", "exit 1: usage limit reached"],
        ["\u001b[31mOAuth token has expired · Please run /login\u001b[0m", "exit 1: not logged in"],
        ["\u001b[?25l\u001b[31mYou've hit your weekly limit · resets 7am", "exit 1: usage limit reached"],
        ["Uncaught Error: ENOENT open '/x'", "exit 1: ENOENT"],
        ["APIConnectionError: Connection error.", "exit 1: APIConnectionError"],
        ["Uncaught TypeError: x is not a function", "exit 1: TypeError"],
        ["(node:1) Warning: deprecated\nTypeError: boom", "exit 1: TypeError"],
        ["[warn] slow start\nClaude AI usage limit reached", "exit 1: usage limit reached"],
        ["spinner\rNot logged in", "exit 1: not logged in"],
        ["⠋\r⠙\r⠹\r⠸\rNot logged in", "exit 1: not logged in"],
        ["[ERROR] boot\nNot logged in", "exit 1: not logged in"],
        ["Not logged in\r", "exit 1: not logged in"],
        ["TypeError: x\r\u001b[K", "exit 1: TypeError"],
        ['{"level":"warn"}\nNot logged in', "exit 1: not logged in"],
        ["/app/cli.js:12\n    foo();\n    ^\n\nTypeError: foo is not a function", "exit 1: TypeError"],
        [`/app/cli.js:1\n${"var a=1;".repeat(1000)}\n^\n\nReferenceError: x is not defined`, "exit 1: ReferenceError"],
        [`/app/cli.js:1\n${"var a=1;".repeat(9000)}\n^\n\nReferenceError: x is not defined`, "exit 1: ReferenceError"],
        ["/app/cli.js:12\nTypeError('x');\n^\n\nRangeError: y", "exit 1: RangeError"],
        [`${"⠋ Working...\r".repeat(60)}Not logged in`, "exit 1: not logged in"],
        [`${"\u001b[31m".repeat(120)}Not logged in`, "exit 1: not logged in"],
        [`${"\n".repeat(70000)}TypeError: x`, "exit 1: TypeError"],
        [`BadRequestError: 400 {"body":"${"x".repeat(9000)}"}`, "exit 1: BadRequestError"],
        ["APIConnectionError: Connection error.\nError: giving up", "exit 1: APIConnectionError"],
        ["/app/cli.js:12\n    RangeError,\n    ^\n\nError: boom", "exit 1: Error"],
        ['/app/cli.js:12\nTypeError("bad") || fail();\n^\n\nError: boom', "exit 1: Error"],
        [`TypeError: boom ${"x".repeat(9000)}\r\n`, "exit 1: TypeError"],
        [`spin\rTypeError: a ${"x".repeat(9000)}`, "exit 1: TypeError"],
        [`${"⠋ Working...\r".repeat(800)}Not logged in`, "exit 1: not logged in"],
        [`${"⠋ Working...\r".repeat(800)}Not logged in\r\u001b[K`, "exit 1: not logged in"],
        [`TypeError: a ${"x".repeat(9000)}\r\u001b[K`, "exit 1: TypeError"],
        ["TypeError: x\r\r\n", "exit 1: TypeError"],
        ["APIConnectionError: c\n    at f (x.js:1)\nError: giving up", "exit 1: APIConnectionError"],
        ["SyntaxError: bad\nfoo(\n^\n", "exit 1: SyntaxError"],
        ["\r\u001b[K\nNot logged in", "exit 1: not logged in"],
        ["\r \u001b[0m\nTypeError: x", "exit 1: TypeError"],
        ["\r\u001b[2K\r\u001b[1A\nError: x", "exit 1: Error"],
        ["\r\u001b[K", "exit 1"],
        ["\r\u001b[K\nTypeError: x", "exit 1: TypeError"],
        ["\r \r\u001b[K", "exit 1"],
        ["\u001b]0;claude\u0007Invalid API key", "exit 1: invalid api key"],
        ["MarcioRosaAcmeBankError: x", "exit 1: unrecognized error"],
        ["HunterpasswordError: x", "exit 1: unrecognized error"],
    ])("never copies stderr text: %p", (stderr, reason) => {
        // Act / Assert
        expect(distillLocal.failureReason({ status: 1, stderr, stdout: "" }, 1000)).toBe(reason);
    });

    it.each([
        ["You've hit your weekly limit · resets 7am (America/Sao_Paulo)", "usage limit reached"],
        ["Weekly limit reached ∙ resets 3pm", "usage limit reached"],
        ["Invalid API key · Please run /login", "not logged in"],
        ["API Error: 529 overloaded", "service unavailable"],
        ["Claude AI usage limit reached|1700000000", "usage limit reached"],
        ["Claude usage limit reached. Your limit will reset at 3pm", "usage limit reached"],
        ["You’ve hit your weekly limit · resets 7am", "usage limit reached"],
        ["Opus weekly limit reached ∙ resets Mon", "usage limit reached"],
        ["Credit balance is too low", "credit balance too low"],
        ["API Error: Repeated 529 Overloaded errors", "service unavailable"],
    ])("turns the CLI's own failure %p on stdout into a fixed label", (stdout, label) => {
        // Act
        const reason = distillLocal.failureReason({ status: 1, stderr: "", stdout }, 1000);

        // Assert
        expect(reason).toBe(`exit 1: ${label}`);
    });

    it.each([
        '{ "request": "Rotate the prod DB password hunter2',
        '{ "request": "Fix the rate limit in the login form",',
        "Add dialog input to catalog index",
        "Moved the service to port 15290",
        "The rate limit exceeded in the login handler was fixed",
        "Rate limit exceeded in the login handler was fixed",
        "The fix handles overloaded_error from the API",
        "API Error: 500 in checkout was fixed",
        "Sure.\nThe rate limit exceeded.\nDone",
        "Fixed it.\n\nPlease run /login.",
        '{ "a": 1 }\nNot logged in',
        "```json\nusage limit reached",
        "Done.\rNot logged in",
    ])("never copies or misreads stdout it does not recognize: %p", (stdout) => {
        // Act
        const reason = distillLocal.failureReason({ status: 1, stderr: "", stdout }, 1000);

        // Assert
        expect(reason).toBe("exit 1");
    });

    it("names the signal of a child killed by something other than the time cap", () => {
        // Act
        const reason = distillLocal.failureReason({ status: null, signal: "SIGKILL" }, 1000);

        // Assert
        expect(reason).toBe("killed by SIGKILL");
    });

    it("reports a timeout with the cap that was hit", () => {
        // Arrange
        const report = jest.fn();
        const exec = () => {
            throw Object.assign(new Error("spawnSync ETIMEDOUT"), { code: "ETIMEDOUT", signal: "SIGTERM", status: null });
        };

        // Act
        distillLocal.distillLocally({ transcript: "x", env: { ...binaryEnv, KHALA_DISTILL_TIMEOUT_MS: "45000" }, exec, report, now: () => 0 });

        // Assert
        expect(report.mock.calls[0][0].reason).toBe("timeout after 45000ms");
    });

    it("tells unreadable output apart from nothing durable", () => {
        // Arrange
        const unreadable = jest.fn();
        const empty = jest.fn();

        // Act
        distillLocal.distillLocally({ transcript: "x", env: binaryEnv, exec: () => "sorry, no JSON", report: unreadable, now: () => 0 });
        distillLocal.distillLocally({ transcript: "x", env: binaryEnv, exec: () => '{"request":"","observations":[]}', report: empty, now: () => 0 });

        // Assert
        expect(unreadable).toHaveBeenCalledWith({ outcome: "failed", reason: "unreadable output", ms: 0 });
        expect(empty).toHaveBeenCalledWith({ outcome: "none", count: 0, ms: 0 });
    });

    it("failureReason falls back to the error code, never the message, when there is no exit status", () => {
        // Act
        const coded = distillLocal.failureReason(Object.assign(new Error("spawn EACCES /Users/ana/bin/claude"), { code: "EACCES" }), 1000);
        const bare = distillLocal.failureReason(new Error("something /Users/ana/x"), 1000);

        // Assert
        expect(coded).toBe("EACCES");
        expect(bare).toBe("unknown");
    });
});

describe("distill audit — the server fallback (/observations/infer)", () => {
    const inferEvent = JSON.stringify({ transcript_path: "/tmp/t.jsonl", cwd: "/repos/khala", session_id: "s2" });
    const transcriptJsonl = JSON.stringify({ type: "user", message: { content: "fixed it" } });
    let realFetch;

    beforeEach(() => {
        realFetch = global.fetch;
    });

    afterEach(() => {
        global.fetch = realFetch;
    });

    it("records the HTTP status and how many observations the server stored", async () => {
        // Arrange
        const audit = jest.fn();
        global.fetch = jest.fn(async () => ({ ok: true, status: 200, json: async () => ({ inferred: 0 }) }));

        // Act
        const delivered = await capture.run(env, { input: inferEvent, readFile: () => transcriptJsonl, audit });

        // Assert
        expect(delivered).toBe(true);
        expect(steps(audit)).toEqual([{ hook: "infer", step: "infer", session: "s2", outcome: "accepted", project: "khala", status: 200, count: 0 }]);
    });

    it("records a refusal with its status", async () => {
        // Arrange
        const audit = jest.fn();
        global.fetch = jest.fn(async () => ({ ok: false, status: 503 }));

        // Act
        const delivered = await capture.run(env, { input: inferEvent, readFile: () => transcriptJsonl, audit });

        // Assert
        expect(delivered).toBe(false);
        expect(steps(audit)[0]).toMatchObject({ outcome: "rejected", status: 503 });
    });

    it("records a timeout by its name, not by a message that could carry the url", async () => {
        // Arrange
        const audit = jest.fn();
        global.fetch = jest.fn(async () => {
            throw Object.assign(new Error("The operation was aborted due to timeout"), { name: "TimeoutError" });
        });

        // Act
        await capture.run(env, { input: inferEvent, readFile: () => transcriptJsonl, audit });

        // Assert
        expect(steps(audit)[0]).toMatchObject({ outcome: "failed", reason: "TimeoutError" });
    });

    it("records a skip without a credential", async () => {
        // Arrange
        const audit = jest.fn();

        // Act
        await capture.run({}, { input: inferEvent, audit });

        // Assert
        expect(steps(audit)[0]).toMatchObject({ hook: "infer", outcome: "skipped", reason: "no credential" });
    });
});
