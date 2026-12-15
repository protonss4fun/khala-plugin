"use strict";

// Tests for what a failed local distillation leads to (rule 05, AAA): the time the detached worker
// gives the server fallback, and the line the session start shows when the `claude` CLI is missing
// or logged out. Nothing is executed or sent: the CLI and the network are injected.

const fs = require("fs");
const os = require("os");
const path = require("path");

const audit = require("../hooks/audit-log");
const capture = require("../hooks/session-capture");
const distill = require("../hooks/session-distill");
const sessionStart = require("../hooks/session-start");
const { localFailureNotice } = require("../hooks/distill-notice");
const { createLocalStore, ownerOf } = require("../hooks/local-store");

const TRANSCRIPT = JSON.stringify({ type: "user", message: { content: "We decided it: from now on the order service retries three times, because the gateway drops about one call in a hundred. ".repeat(3) } });
const EVENT = { session_id: "s-1", transcript_path: "/tmp/t.jsonl", cwd: "/repos/app", hook_event_name: "SessionEnd" };
const NOT_FOUND = { hook: "distill", step: "local", outcome: "failed", reason: "claude binary not found" };
const LOGGED_OUT = { hook: "distill", step: "local", outcome: "failed", reason: "exit 1: not logged in" };
const OK = { hook: "distill", step: "local", outcome: "ok", count: 1 };

let dir;
let env;
beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "khala-notice-"));
    env = { KHALA_API_KEY: "p4f_live_x", KHALA_URL: "http://localhost:5001", KHALA_PROJECT: "app", KHALA_LANG: "en", KHALA_AUDIT_FILE: path.join(dir, "audit.log"), KHALA_MEMORY_CONTROL: "0", PATH: "" };
});
afterEach(() => {
    jest.restoreAllMocks();
    fs.rmSync(dir, { recursive: true, force: true });
});
const trail = (...entries) => entries.forEach((entry) => audit.record(entry, env));

describe("server fallback — time limit", () => {
    const answered = () => jest.spyOn(global, "fetch").mockResolvedValue({ ok: true, status: 200, json: async () => ({ inferred: 1 }) });

    it("gives the server 45 s in the detached worker: it may take 40 s to answer", async () => {
        // Arrange
        const fetched = answered();
        const timeout = jest.spyOn(AbortSignal, "timeout");

        // Act
        await distill.run(env, {
            input: JSON.stringify(EVENT),
            readFile: () => TRANSCRIPT,
            distill: () => null,
            audit: jest.fn(),
            tmpDir: dir,
            seenOpts: { dir },
            store: createLocalStore({ baseDir: dir }),
        });

        // Assert
        expect(fetched).toHaveBeenCalledTimes(1);
        expect(timeout.mock.calls).toEqual([[45000]]);
    });

    it("gives the same time to an event with no transcript path", async () => {
        const fallback = jest.fn(async () => true);
        await distill.run(env, { input: JSON.stringify({ session_id: "s-1" }), fallback, audit: jest.fn() });
        expect(fallback.mock.calls[0][1].timeoutMs).toBe(45000);
    });

    it("keeps 8 s where the capture runs inside a hook of the agent", async () => {
        // Arrange
        answered();
        const timeout = jest.spyOn(AbortSignal, "timeout");

        // Act
        await capture.run(env, { input: JSON.stringify(EVENT), readFile: () => TRANSCRIPT });

        // Assert
        expect(timeout.mock.calls).toEqual([[8000]]);
    });
});

describe("localFailureNotice", () => {
    it.each([
        ["the CLI is missing", NOT_FOUND, "`claude` command was not found"],
        ["the CLI is logged out", LOGGED_OUT, "`claude` command is not logged in"],
    ])("says what to do when %s", (_name, entry, expected) => {
        trail(OK, entry, { hook: "distill", step: "handoff", outcome: "server inference" }, { hook: "infer", step: "infer", outcome: "accepted" });
        const notice = localFailureNotice(env);
        expect(notice).toContain(expected);
        expect(notice).toContain("`claude auth login`");
    });

    it.each([
        ["there is no trail", []],
        ["the last one worked", [LOGGED_OUT, OK]],
        ["the last failure is of another kind", [LOGGED_OUT, { ...LOGGED_OUT, reason: "timeout after 45000ms" }]],
    ])("says nothing when %s", (_name, entries) => {
        trail(...entries);
        expect(localFailureNotice(env)).toBe("");
    });

    it("says nothing about a missing CLI that has been installed since", () => {
        trail(NOT_FOUND);
        expect(localFailureNotice({ ...env, CLAUDE_CODE_PATH: __filename })).toBe("");
    });

    it.each([
        ["pt-BR", "sem login"],
        ["es", "sin sesión iniciada"],
    ])("speaks the person's language: %s", (locale, expected) => {
        trail(LOGGED_OUT);
        expect(localFailureNotice({ ...env, KHALA_LANG: locale })).toContain(expected);
    });

    it("is shown once per failure, and at most once a day", () => {
        // Arrange
        const day = 24 * 60 * 60 * 1000;
        const now = Date.now();
        trail(LOGGED_OUT);

        // Act / Assert — the same failure is never repeated, not even days later (the login may be done)
        expect(localFailureNotice(env, now + 1000)).not.toBe("");
        expect(localFailureNotice(env, now + 2000)).toBe("");
        expect(localFailureNotice(env, now + 3 * day)).toBe("");

        // A new failure waits for the next day
        jest.spyOn(Date.prototype, "toISOString").mockReturnValueOnce("2100-01-01T00:00:00.000Z");
        trail(LOGGED_OUT);
        expect(localFailureNotice(env, now + day / 2)).toBe("");
        expect(localFailureNotice(env, now + 2 * day)).not.toBe("");
    });

    it("KHALA_AUDIT=0 turns it off, whatever the trail still holds", () => {
        trail(LOGGED_OUT);
        expect(localFailureNotice({ ...env, KHALA_AUDIT: "0" })).toBe("");
    });

    it("says nothing about an invalid API key: a login does not fix it", () => {
        const error = Object.assign(new Error("x"), { status: 1, stderr: "Invalid API key · Fix external API key", stdout: "" });
        const reason = distill.failureReason(error, 1000);
        trail({ ...LOGGED_OUT, reason });
        expect(reason).toBe("exit 1: invalid api key");
        expect(localFailureNotice(env)).toBe("");
    });
});

describe("session start — the notice", () => {
    async function start(extra = {}, answer = null) {
        const digest = { observations: [{ id: "o", type: "decision", title: "Retry three times", files: [], createdAt: "2026-12-15T10:00:00Z" }] };
        jest.spyOn(global, "fetch").mockImplementation(answer || (async () => ({ ok: true, status: 200, json: async () => digest })));
        let text = "";
        await sessionStart.run({ ...env, ...extra }, { write: (chunk) => (text += chunk) }, {
            input: JSON.stringify({ session_id: "s-1", cwd: dir }),
            store: { ...createLocalStore({ baseDir: dir }), ownerOf },
            buildProjectMap: () => "",
            barState: { prune: jest.fn(), recordProject: jest.fn(), recordAccess: jest.fn() },
            contextStore: { saveSessionContext: jest.fn() },
            privateTmp: { pruneOld: jest.fn() },
        });
        return text ? JSON.parse(text) : null;
    }

    it("is shown alone when Khala does not answer and there is no local copy", async () => {
        // Arrange
        const down = async () => {
            throw new Error("down");
        };

        // Act / Assert
        expect(await start({}, down)).toBeNull();
        trail(LOGGED_OUT);
        expect(await start({}, down)).toEqual({ systemMessage: expect.stringContaining("not logged in") });
    });

    it("goes to the person only, never to the model", async () => {
        // Arrange
        trail(LOGGED_OUT);

        // Act
        const output = await start({ KHALA_SESSION_CONTEXT: "full" });

        // Assert
        expect(output.systemMessage).toContain("not logged in");
        expect(JSON.stringify(output.hookSpecificOutput || {})).not.toContain("logged in");
    });

    it("a restricted project still prints nothing at all", async () => {
        trail(LOGGED_OUT);
        const restricted = async () => ({ ok: true, status: 200, json: async () => ({ observations: [], projectAccess: "none" }) });
        expect(await start({}, restricted)).toBeNull();
    });

    it("leaves the summary as it was when the last distillation worked", async () => {
        trail(OK);
        expect((await start()).systemMessage).not.toContain("claude auth login");
    });

    it("is left out in another agent, which never runs the local distillation", async () => {
        trail(LOGGED_OUT);
        expect((await start({ KHALA_CLIENT_AGENT: "grok" })).systemMessage).not.toContain("claude auth login");
    });
});
