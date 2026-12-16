"use strict";

// Tests for the offer to pick up the work in hooks/session-start.js (rule 05, AAA): where it goes in
// the output of each kind of start, and that nothing changes when there is nothing to offer.

const fs = require("fs");
const os = require("os");
const path = require("path");
const hook = require("../hooks/session-start");
const memoryArm = require("../hooks/memory-arm");
const { createLocalStore, ownerOf } = require("../hooks/local-store");
const { saveWork } = require("../hooks/work-store");
const { saveNotices } = require("../hooks/alert-notices");

const ENV = Object.freeze({ KHALA_API_KEY: "p4f_live_x", KHALA_URL: "http://localhost:5001", KHALA_PROJECT: "shop", KHALA_LANG: "en", CLAUDE_PROJECT_DIR: "/repo" });
const AUTH = { url: ENV.KHALA_URL, apiKey: ENV.KHALA_API_KEY };
const MODEL = "unfinished work from another session";
const PERSON = "Khala · you stopped here";

let dir;
let store;
let contextStore;

beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "khala-start-work-"));
    store = { ...createLocalStore({ baseDir: dir }), ownerOf };
    contextStore = { saveSessionContext: jest.fn() };
    global.fetch = jest.fn().mockResolvedValue({ ok: true, status: 200, json: async () => ({ observations: [{ id: "o1", type: "feature", title: "New route", projectId: "shop", files: ["a.js"], createdAt: "2026-07-17T12:00:00Z" }] }) });
});
afterEach(() => {
    jest.restoreAllMocks();
    delete global.fetch;
    fs.rmSync(dir, { recursive: true, force: true });
});

const leaveWork = () =>
    saveWork(AUTH, "shop", {
        title: "Backlog", titleBy: "ai", prompt: "go", steps: [{ text: "A", status: "pending" }], recap: "", ask: "", prs: [],
        sessionId: "old", root: "/repo", transcriptPath: "/t/old.jsonl", offset: 1, git: null, background: [], end: "limit", at: Date.now() - 60000,
    }, { store });

async function start(env = {}, event = {}) {
    const write = jest.fn();
    const input = JSON.stringify({ source: "startup", session_id: "new", transcript_path: "/t/new.jsonl", cwd: "/repo", ...event });
    await hook.run({ ...ENV, ...env }, { write }, { input, store, contextStore, refreshSettings: async () => null, refreshAlertSettings: async () => null, stat: () => ({ mtimeMs: 0 }) });
    return write.mock.calls.length ? JSON.parse(write.mock.calls[0][0]) : null;
}

describe("session start — the work to pick up", () => {
    it("comes before the memory, for the person and for the model", async () => {
        leaveWork();
        const { systemMessage, hookSpecificOutput } = await start();
        expect(systemMessage.startsWith(PERSON)).toBe(true);
        expect(hookSpecificOutput.additionalContext.indexOf(MODEL)).toBeGreaterThanOrEqual(0);
        expect(hookSpecificOutput.additionalContext.indexOf(MODEL)).toBeLessThan(hookSpecificOutput.additionalContext.indexOf("New route"));
    });

    it("is not given to the subagents", async () => {
        leaveWork();
        await start();
        expect(contextStore.saveSessionContext).toHaveBeenCalled();
        expect(contextStore.saveSessionContext.mock.calls[0][1]).not.toContain(MODEL);
    });

    it("comes with Khala down and no copy", async () => {
        leaveWork();
        global.fetch = jest.fn().mockRejectedValue(new Error("ECONNREFUSED"));
        const output = await start();
        expect(output.systemMessage).toContain(PERSON);
        expect(output.hookSpecificOutput.additionalContext).toContain(MODEL);
    });

    it("comes in the memory control group too: it is not memory", async () => {
        leaveWork();
        jest.spyOn(memoryArm, "isControl").mockReturnValue(true);
        const output = await start();
        expect(output.systemMessage).toContain(PERSON);
        expect(output.hookSpecificOutput.additionalContext).toContain(MODEL);
        expect(output.hookSpecificOutput.additionalContext).not.toContain("New route");
    });

    it("an alert of the last session comes first", async () => {
        leaveWork();
        saveNotices(AUTH, "shop", [{ category: "security_risk", title: "Open route", file: "a.js" }], { store });
        const { systemMessage, hookSpecificOutput } = await start();
        expect(systemMessage.indexOf("Open route")).toBeGreaterThanOrEqual(0);
        expect(systemMessage.indexOf(PERSON)).toBeGreaterThan(systemMessage.indexOf("Open route"));
        expect(hookSpecificOutput.additionalContext.indexOf(MODEL)).toBeGreaterThan(0);
    });

    it("a restricted project offers nothing", async () => {
        leaveWork();
        global.fetch = jest.fn().mockResolvedValue({ ok: true, status: 200, json: async () => ({ observations: [], projectAccess: "none" }) });
        expect(JSON.stringify(await start())).not.toContain("Backlog");
    });

    it.each(["none", " None "])("with KHALA_SESSION_CONTEXT=%j it is not shown to anybody", async (KHALA_SESSION_CONTEXT) => {
        leaveWork();
        expect(JSON.stringify(await start({ KHALA_SESSION_CONTEXT }))).not.toContain("Backlog");
    });

    it("with nothing to offer, the output is the one of always", async () => {
        const started = await start();
        const off = await start({ KHALA_WORK_RESUME: "0" });
        expect(started).toEqual(off);
        expect(JSON.stringify(started)).not.toContain(MODEL);
    });
});
