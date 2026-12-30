"use strict";

// A new project that differs from a restricted one only in letter case (rule 05, AAA): the person is
// told at session start, nothing is distilled or sent, and the restricted project's data stays.

const fs = require("fs");
const os = require("os");
const path = require("path");

const start = require("../hooks/session-start");
const distiller = require("../hooks/session-distill");
const capture = require("../hooks/session-capture");
const agentCapture = require("../hooks/agent-capture");
const usage = require("../hooks/session-usage");
const { reportAlerts, sendAlerts } = require("../hooks/session-alerts");
const { createLocalStore, ownerOf } = require("../hooks/local-store");
const { sessionConflicts, isNameConflictResponse, nameConflictNotice } = require("../hooks/project-name-conflict");

// Out of the memory control group: one session in ten asks for no memory at start, so it gets no notice.
const ENV = { KHALA_API_KEY: "p4f_live_SECRET", KHALA_URL: "http://localhost:5001", KHALA_PROJECT: "Shop", KHALA_LANG: "en", NO_COLOR: "1", KHALA_MEMORY_CONTROL: "0" };
const AUTH = { url: ENV.KHALA_URL, apiKey: ENV.KHALA_API_KEY };
const OWNER = ownerOf(AUTH);
const REFUSAL = { cause: { errors: [{ error: "PROJECT_NAME_TAKEN", message: "x" }] } };
const JSONL = [
    JSON.stringify({ type: "user", message: { content: "fixed the rate limit" } }),
    JSON.stringify({ type: "assistant", message: { content: [{ type: "tool_use", name: "Edit", input: { file_path: "/repos/Shop/a.js" } }] } }),
].join("\n");

const SUITE_FETCH = global.fetch;
let sessionId;
let count = 0;
beforeEach(() => {
    sessionId = `conflict-${process.pid}-${(count += 1)}`;
});
afterEach(() => {
    global.fetch = SUITE_FETCH;
});

const freshStore = () => ({ ...createLocalStore({ baseDir: fs.mkdtempSync(path.join(os.tmpdir(), "khala-conflict-")) }), ownerOf });
const event = () => JSON.stringify({ transcript_path: "/tmp/t.jsonl", cwd: "/repos/Shop", session_id: sessionId });
const respond = (status, body) => (global.fetch = jest.fn(async () => ({ ok: status < 300, status, json: async () => body })));
const conflicts = () => sessionConflicts(sessionId, AUTH);

describe("session start", () => {
    const run = async (store, env = ENV) => {
        const written = [];
        const deps = {
            input: event(),
            store,
            barState: { prune: jest.fn(), recordProject: jest.fn(), recordAccess: jest.fn() },
            contextStore: { saveSessionContext: jest.fn() },
            privateTmp: { pruneOld: jest.fn() },
            buildProjectMap: () => "",
            refreshSettings: async () => null,
            refreshAlertSettings: async () => null,
        };
        await start.run(env, { write: (text) => written.push(JSON.parse(text)) }, deps);
        return { output: written[0], deps };
    };
    const answer = (projectId) => ({ projectAccess: "open", projectNameConflict: { projectId }, observations: [] });

    it("tells who may open the restricted project which name to use, and gives the model nothing", async () => {
        // Arrange
        respond(200, answer("shop"));

        // Act
        const { output, deps } = await run(freshStore());

        // Assert
        expect(output.systemMessage).toContain('differs from "shop" only in letter case');
        expect(output.systemMessage).toContain("KHALA_PROJECT=shop");
        expect(output).not.toHaveProperty("hookSpecificOutput");
        expect(deps.contextStore.saveSessionContext).toHaveBeenCalledWith(sessionId, "");
        expect(conflicts().has("Shop")).toBe(true);
    });

    it.each(["en", "pt-BR", "es"])("never tells anyone else that another project exists (%s)", async (lang) => {
        // Arrange
        respond(200, answer(null));

        // Act
        const { output } = await run(freshStore(), { ...ENV, KHALA_LANG: lang });

        // Assert
        expect(output.systemMessage).toContain('"Shop"');
        expect(output.systemMessage).not.toMatch(/shop\b(?<!Shop)|restri|letter case|maiúsculas|mayúsculas/);
    });

    it("leaves the restricted project's copy and queue alone, also where both names are one folder", async () => {
        // Arrange
        const store = freshStore();
        store.saveAccess("shop", "member", { owner: OWNER });
        store.saveDigest("shop", [{ title: "A" }], { owner: OWNER });
        store.enqueueIngest("shop", { projectId: "shop", observations: [] }, { owner: OWNER });
        respond(200, answer("shop"));

        // Act
        await run(store);

        // Assert
        expect(store.loadAccess("shop", { owner: OWNER })).toBe("member");
        expect(store.loadDigest("shop", { owner: OWNER }).observations).toHaveLength(1);
        expect(store.queueSize("shop")).toBe(1);
        expect(conflicts().has("shop")).toBe(false);
    });

    it("the next start without the conflict lets the session write again", async () => {
        // Arrange
        conflicts().add("Shop");
        respond(200, { projectAccess: "open", observations: [] });

        // Act
        await run(freshStore());

        // Assert
        expect(conflicts().has("Shop")).toBe(false);
    });
});

it("a resumed session with the API down keeps the conflict", async () => {
    // Arrange
    conflicts().add("Shop");
    global.fetch = jest.fn(async () => {
        throw new Error("down");
    });

    // Act
    await start.run(ENV, { write: () => undefined }, { input: event(), store: freshStore(), refreshSettings: async () => null, refreshAlertSettings: async () => null, buildProjectMap: () => "" });

    // Assert
    expect(conflicts().has("Shop")).toBe(true);
});

describe("distillation", () => {
    const run = (extra) =>
        distiller.run(ENV, { input: event(), readFile: () => JSONL, distill: () => [{ type: "bugfix", title: "Rate limit" }], fallback: jest.fn(), audit: jest.fn(), ...extra });

    it("with the conflict known, distills and sends nothing", async () => {
        // Arrange
        conflicts().add("Shop");
        const deps = { store: freshStore(), postIngest: jest.fn(), fallback: jest.fn(), distill: jest.fn(), audit: jest.fn() };

        // Act
        await run(deps);

        // Assert
        for (const name of ["postIngest", "fallback", "distill"]) expect(deps[name]).not.toHaveBeenCalled();
        expect(deps.audit).toHaveBeenCalledWith(expect.objectContaining({ step: "skip", outcome: "name-taken", project: "Shop" }));
    });

    it("a 409 halfway: no queue, no server fallback, and the next part of the session does not distill", async () => {
        // Arrange
        respond(409, REFUSAL);
        const store = freshStore();
        const fallback = jest.fn();
        const distill = jest.fn(() => [{ type: "bugfix", title: "Rate limit" }]);

        // Act
        await run({ store, fallback, distill });
        await run({ store, fallback, distill });

        // Assert
        expect(distill).toHaveBeenCalledTimes(1);
        expect(global.fetch).toHaveBeenCalledTimes(1);
        expect(fallback).not.toHaveBeenCalled();
        expect(store.queueSize("Shop")).toBe(0);
        expect(store.loadAccess("Shop", { owner: OWNER })).toBeNull();
    });

    it("a conflict in another session, or of another account, blocks nothing", async () => {
        // Arrange
        sessionConflicts("another-session", AUTH).add("Shop");
        sessionConflicts(sessionId, { ...AUTH, apiKey: "p4f_live_OTHER" }).add("Shop");
        const postIngest = jest.fn(async () => distiller.INGEST.ACCEPTED);

        // Act
        await run({ store: freshStore(), postIngest });

        // Assert
        expect(postIngest).toHaveBeenCalledTimes(1);
    });
});

describe("resend, alerts and usage", () => {
    it("a 409 on the queue stops the session before the claude -p, and the refused item leaves", async () => {
        // Arrange
        respond(409, REFUSAL);
        const store = freshStore();
        store.enqueueIngest("Shop", { projectId: "Shop", observations: [{ title: "A" }] }, { owner: OWNER });
        const distill = jest.fn();
        const fallback = jest.fn();

        // Act
        await distiller.run(ENV, { input: event(), readFile: () => JSONL, store, distill, fallback, audit: jest.fn() });

        // Assert
        expect(global.fetch).toHaveBeenCalledTimes(1);
        expect(distill).not.toHaveBeenCalled();
        expect(fallback).not.toHaveBeenCalled();
        expect(store.queueSize("Shop")).toBe(0);
    });

    it("an alert refused with 409 is not queued, and the next one is not sent", async () => {
        // Arrange
        const fetchImpl = jest.fn(async () => ({ ok: false, status: 409, json: async () => REFUSAL }));
        const store = freshStore();
        const finding = { origin: "rule", category: "secret", option: "password", severity: "high" };
        const params = { auth: AUTH, projectId: "Shop", sessionId, findings: [finding], settings: { enabled: true, report: true, options: [] } };
        const send = (one) => sendAlerts({ ...one, fetchImpl });

        // Act
        const told = [await reportAlerts(params, { send, store }), await reportAlerts(params, { send, store })];

        // Assert
        expect(told).toEqual([false, false]);
        expect(fetchImpl).toHaveBeenCalledTimes(1);
        expect(store.queueSize("Shop")).toBe(0);
    });

    it("usage is not sent", async () => {
        // Arrange
        conflicts().add("Shop");
        const postUsage = jest.fn();
        const audit = jest.fn();

        // Act
        await usage.report(event(), ENV, { postUsage, audit, store: freshStore(), readUsage: async () => ({ buckets: [] }) });

        // Assert
        expect(postUsage).not.toHaveBeenCalled();
        expect(audit).toHaveBeenCalledWith(expect.objectContaining({ step: "report", reason: "name-taken" }));
    });
});

describe("server inference", () => {
    it("a 409 is remembered, and the session does not send the transcript again", async () => {
        // Arrange
        respond(409, REFUSAL);
        const deps = { input: event(), readFile: () => JSONL, store: freshStore() };

        // Act
        const first = await capture.run(ENV, deps);
        const second = await capture.run(ENV, deps);

        // Assert
        expect([first, second]).toEqual([false, false]);
        expect(global.fetch).toHaveBeenCalledTimes(1);
    });

    it("another agent's capture skips the text written during the conflict", async () => {
        // Arrange
        const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "khala-conflict-")), "t.jsonl");
        fs.writeFileSync(file, `${"x".repeat(5000)}\n`);
        conflicts().add("Shop");
        const postInference = jest.fn();
        const audit = jest.fn();
        const input = { hook_event_name: "SessionEnd", session_id: sessionId, cwd: "/repos/Shop", transcript_path: file };

        // Act
        await agentCapture.run(input, { transcriptText: (text) => text }, ENV, { postInference, audit, store: freshStore() });

        // Assert
        expect(postInference).not.toHaveBeenCalled();
        expect(audit).toHaveBeenCalledWith(expect.objectContaining({ outcome: "skipped", reason: "name-taken" }));
    });
});

describe("isNameConflictResponse", () => {
    const response = (status, body) => ({ status, json: async () => body });
    it.each([
        ["409 with the code", response(409, REFUSAL), true],
        ["409 with another code", response(409, { cause: { errors: [{ error: "DOCUMENT_EXISTS" }] } }), false],
        ["the code with another status", response(404, REFUSAL), false],
        ["an unreadable body", { status: 409, json: async () => { throw new Error("x"); } }, false],
        ["no response", undefined, false],
    ])("%s", async (_name, value, expected) => {
        expect(await isNameConflictResponse(value)).toBe(expected);
    });
});

it("a session without an id keeps nothing: it would block every other one without an id", () => {
    sessionConflicts(undefined, AUTH).add("Shop");
    expect(sessionConflicts(undefined, AUTH).has("Shop")).toBe(false);
});

it("the notice carries no control character from the name", () => {
    expect(nameConflictNotice({ projectId: "Sh\u001b[31mop\n", use: "" }, ENV)).not.toMatch(/[\u0000-\u001f]/); // eslint-disable-line no-control-regex
});
