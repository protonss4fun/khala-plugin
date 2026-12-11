"use strict";

// Restricted project without access (rule 05, AAA): with access "none" saved, capture and
// distillation neither call the API nor write under ~/.khala/projects/<p>/; a 404
// PROJECT_RESTRICTED becomes INGEST.RESTRICTED, queues nothing and deletes what the machine kept
// for the account.

const fs = require("fs");
const os = require("os");
const path = require("path");

const hook = require("../hooks/session-distill");
const capture = require("../hooks/session-capture");
const { createLocalStore, ownerOf } = require("../hooks/local-store");

const ENV = { KHALA_API_KEY: "p4f_live_SECRET", KHALA_URL: "http://localhost:5001", KHALA_PROJECT: "khala" };
const OWNER = ownerOf({ url: ENV.KHALA_URL, apiKey: ENV.KHALA_API_KEY });
const OTHER_OWNER = ownerOf({ url: ENV.KHALA_URL, apiKey: "p4f_live_OTHER" });
const EVENT = JSON.stringify({ transcript_path: "/tmp/t.jsonl", cwd: "/repos/khala", session_id: "s1" });
const JSONL = [
    JSON.stringify({ type: "user", message: { content: "fixed the rate limit" } }),
    JSON.stringify({ type: "assistant", message: { content: [{ type: "tool_use", name: "Edit", input: { file_path: "/repos/khala/api/utils/client-ip.js" } }] } }),
].join("\n");

const freshStore = () => createLocalStore({ baseDir: fs.mkdtempSync(path.join(os.tmpdir(), "khala-restricted-")) });
const payload = (n) => ({ projectId: "khala", observations: [{ type: "bugfix", title: `T${n}` }], sessionId: `q${n}` });
const deps = (store, extra) => ({ input: EVENT, readFile: () => JSONL, distill: () => [{ type: "bugfix", title: "Rate limit" }], store, ...extra });
const response = (status, body) => ({ ok: status >= 200 && status < 300, status, json: async () => body });

describe("session-distill — blocked project", () => {
    it("makes no call and writes nothing under the project folder", async () => {
        // Arrange
        const store = freshStore();
        store.saveAccess("khala", "none", { owner: OWNER });
        const before = fs.readdirSync(path.join(store.baseDir, "khala")).sort();
        const postIngest = jest.fn();
        const fallback = jest.fn();
        const distill = jest.fn();

        // Act
        await hook.run(ENV, deps(store, { postIngest, fallback, distill }));

        // Assert
        expect(postIngest).not.toHaveBeenCalled();
        expect(fallback).not.toHaveBeenCalled();
        expect(distill).not.toHaveBeenCalled();
        expect(fs.readdirSync(path.join(store.baseDir, "khala")).sort()).toEqual(before);
    });

    it("still sends when only ANOTHER account is blocked on the project", async () => {
        // Arrange
        const store = freshStore();
        store.saveAccess("khala", "none", { owner: OTHER_OWNER });
        const postIngest = jest.fn(async () => hook.INGEST.ACCEPTED);

        // Act
        await hook.run(ENV, deps(store, { postIngest, fallback: jest.fn() }));

        // Assert
        expect(postIngest).toHaveBeenCalledTimes(1);
    });
});

describe("session-distill — 404 PROJECT_RESTRICTED on an ingest", () => {
    it("ends as RESTRICTED: nothing queued, access none, digest forgotten, other project intact, no fallback", async () => {
        // Arrange
        const store = freshStore();
        store.saveDigest("khala", [{ title: "A" }], { owner: OWNER });
        store.enqueueIngest("other", { projectId: "other", observations: [] }, { owner: OWNER });
        const fallback = jest.fn();
        const audit = jest.fn();

        // Act
        await hook.run(ENV, deps(store, { postIngest: async () => hook.INGEST.RESTRICTED, fallback, audit }));

        // Assert
        expect(store.queueSize("khala")).toBe(0);
        expect(store.loadAccess("khala", { owner: OWNER })).toBe("none");
        expect(store.loadDigest("khala", { owner: OWNER })).toBeNull();
        expect(store.queueSize("other")).toBe(1);
        expect(fallback).not.toHaveBeenCalled();
        expect(audit).toHaveBeenCalledWith(expect.objectContaining({ step: "ingest", outcome: "restricted", project: "khala" }));
    });

    it("empties the account's 3 queued items on the first 404 and sends nothing more", async () => {
        // Arrange
        const store = freshStore();
        [1, 2, 3].forEach((n) => store.enqueueIngest("khala", payload(n), { owner: OWNER }));
        store.enqueueIngest("khala", payload(9), { owner: OTHER_OWNER });
        // the other account is live (it has an access entry), so its entries are not stale
        store.saveAccess("khala", "open", { owner: OTHER_OWNER });
        const postIngest = jest.fn(async () => hook.INGEST.RESTRICTED);

        // Act
        await hook.run(ENV, deps(store, { postIngest, fallback: jest.fn() }));

        // Assert — one call (the first queued item); the rest of the queue and the new session never go out
        expect(postIngest).toHaveBeenCalledTimes(1);
        expect(store.loadAccess("khala", { owner: OWNER })).toBe("none");
        const left = JSON.parse(fs.readFileSync(path.join(store.baseDir, "khala", "queue.json"), "utf8"));
        expect(left.map((entry) => entry.owner)).toEqual([OTHER_OWNER]);
    });
});

describe("session-distill — postIngest reads the status and the error code", () => {
    const SUITE_FETCH = global.fetch;
    afterEach(() => {
        global.fetch = SUITE_FETCH;
    });
    const send = () => hook.postIngest({ url: ENV.KHALA_URL, apiKey: ENV.KHALA_API_KEY, projectId: "khala", observations: [], sessionId: "s1" });

    it.each([
        ["404 PROJECT_RESTRICTED", response(404, { name: "NotFoundError", cause: { errors: [{ error: "PROJECT_RESTRICTED", message: "x" }] }, requestId: "r1" }), "restricted"],
        ["404 with the exact production envelope", response(404, { name: "NotFoundError", cause: { errors: [{ error: "PROJECT_RESTRICTED", message: "Project not found." }] }, requestId: "abc-123" }), "restricted"],
        ["404 with the code in a later item of errors", response(404, { cause: { errors: [{ error: "OTHER" }, { error: "PROJECT_RESTRICTED" }] } }), "restricted"],
        ["404 with a top-level code only", response(404, { code: "PROJECT_RESTRICTED" }), "rejected"],
        ["404 without the code", response(404, { name: "NotFoundError", cause: { errors: [{ error: "NOT_FOUND", message: "x" }] }, requestId: "r1" }), "rejected"],
        ["404 with an unreadable body", { ok: false, status: 404, json: async () => { throw new Error("no body"); } }, "rejected"],
        ["403 stays retryable", response(403, { name: "NotFoundError", cause: { errors: [{ error: "PROJECT_RESTRICTED", message: "x" }] }, requestId: "r1" }), "retry"],
        ["500", response(500, {}), "retry"],
    ])("%s", async (_label, res, expected) => {
        // Arrange
        global.fetch = jest.fn().mockResolvedValue(res);

        // Act / Assert
        await expect(send()).resolves.toBe(expected);
    });
});

describe("session-capture — blocked project and 404 PROJECT_RESTRICTED", () => {
    const SUITE_FETCH = global.fetch;
    afterEach(() => {
        global.fetch = SUITE_FETCH;
    });
    const jsonl = JSON.stringify({ type: "user", message: { role: "user", content: "fix the trace" } });
    const event = (project) => JSON.stringify({ transcript_path: "/t.jsonl", cwd: `/a/${project}`, session_id: "s1" });
    const env = (project) => ({ ...ENV, KHALA_PROJECT: project });

    it("does not call the API when the project is blocked for this account", async () => {
        // Arrange
        const { saveAccess } = require("../hooks/local-store");
        saveAccess("capture-blocked", "none", { owner: OWNER });
        global.fetch = jest.fn();
        const audit = jest.fn();

        // Act
        const delivered = await capture.run(env("capture-blocked"), { input: event("capture-blocked"), readFile: () => jsonl, audit });

        // Assert
        expect(delivered).toBe(false);
        expect(global.fetch).not.toHaveBeenCalled();
        expect(audit).toHaveBeenCalledWith(expect.objectContaining({ outcome: "skipped", reason: "restricted" }));
    });

    it("reads the access from the injected store (deps.store)", async () => {
        // Arrange
        global.fetch = jest.fn();
        const store = { ownerOf: jest.fn(() => "o1"), loadAccess: jest.fn(() => "none") };

        // Act
        const delivered = await capture.run(env("capture-injected"), { input: event("capture-injected"), readFile: () => jsonl, audit: jest.fn(), store });

        // Assert
        expect(delivered).toBe(false);
        expect(global.fetch).not.toHaveBeenCalled();
        expect(store.loadAccess).toHaveBeenCalledWith("capture-injected", { owner: "o1" });
    });

    it("on a 404 PROJECT_RESTRICTED records access none and blocks the next run", async () => {
        // Arrange
        const { loadAccess } = require("../hooks/local-store");
        global.fetch = jest.fn().mockResolvedValue(response(404, { name: "NotFoundError", cause: { errors: [{ error: "PROJECT_RESTRICTED", message: "x" }] }, requestId: "r1" }));

        // Act
        const first = await capture.run(env("capture-learns"), { input: event("capture-learns"), readFile: () => jsonl, audit: jest.fn() });
        const second = await capture.run(env("capture-learns"), { input: event("capture-learns"), readFile: () => jsonl, audit: jest.fn() });

        // Assert
        expect([first, second]).toEqual([false, false]);
        expect(loadAccess("capture-learns", { owner: OWNER })).toBe("none");
        expect(global.fetch).toHaveBeenCalledTimes(1);
    });

    it("a 404 without the code leaves the access alone", async () => {
        // Arrange
        const { loadAccess } = require("../hooks/local-store");
        global.fetch = jest.fn().mockResolvedValue(response(404, { name: "NotFoundError", cause: { errors: [{ error: "NOT_FOUND", message: "x" }] }, requestId: "r1" }));

        // Act
        await capture.run(env("capture-plain404"), { input: event("capture-plain404"), readFile: () => jsonl, audit: jest.fn() });

        // Assert
        expect(loadAccess("capture-plain404", { owner: OWNER })).toBeNull();
    });
});

describe("session-distill — a FOREIGN repo blocked for the account", () => {
    const OPEN_ENV = { ...ENV, KHALA_PROJECT: "open-a" };
    const FOREIGN_EVENT = JSON.stringify({ transcript_path: "/tmp/t.jsonl", cwd: "/repos/open-a", session_id: "s1" });
    const FOREIGN_JSONL = [
        JSON.stringify({ type: "user", message: { content: "fix the secret thing" } }),
        JSON.stringify({ type: "assistant", message: { content: [{ type: "tool_use", name: "Edit", input: { file_path: "/repos/secret-b/src/pricing.js" } }] } }),
        JSON.stringify({ type: "assistant", message: { content: [{ type: "tool_use", name: "Edit", input: { file_path: "/repos/open-a/x.js" } }] } }),
    ].join("\n");
    const run = (store, extra) =>
        hook.run(OPEN_ENV, {
            input: FOREIGN_EVENT,
            readFile: () => FOREIGN_JSONL,
            store,
            fallback: jest.fn(),
            rootOf: (p) => (p.startsWith("/repos/secret-b") ? "/repos/secret-b" : "/repos/open-a"),
            projectIdOf: () => "secret-b",
            ...extra,
        });
    const blockedStore = () => {
        const store = freshStore();
        store.saveAccess("secret-b", "none", { owner: OWNER });
        return store;
    };

    it.each([
        ["cites the blocked file (files)", { type: "decision", title: "secret-b pricing rule", files: ["/repos/secret-b/src/pricing.js"] }],
        ["carries the absolute path through (filesModified)", { type: "decision", title: "secret-b pricing rule", filesModified: ["/repos/secret-b/src/pricing.js"] }],
        ["cites the blocked file AND an open one", { type: "decision", title: "secret-b pricing rule", files: ["/repos/secret-b/src/pricing.js", "x.js"] }],
    ])("an observation that %s is discarded, never reassigned to the session's project", async (_label, observation) => {
        // Arrange
        const store = blockedStore();
        const sent = [];
        const postIngest = jest.fn(async (p) => (sent.push(p), hook.INGEST.ACCEPTED));
        const fallback = jest.fn();

        // Act
        await run(store, { distill: () => [observation, { type: "bugfix", title: "open-a fix", files: ["x.js"] }], postIngest, fallback });

        // Assert — only the open observation goes out, to the open project
        expect(sent.map((p) => p.projectId)).toEqual(["open-a"]);
        expect(sent[0].observations.map((o) => o.title)).toEqual(["open-a fix"]);
        expect(JSON.stringify(sent)).not.toContain("secret-b");
        expect(fallback).not.toHaveBeenCalled();
        expect(fs.existsSync(path.join(store.baseDir, "secret-b", "queue.json"))).toBe(false);
    });

    it("when every observation belonged to the blocked repo: nothing sent and no server fallback", async () => {
        // Arrange
        const store = blockedStore();
        const postIngest = jest.fn();
        const fallback = jest.fn();
        const audit = jest.fn();

        // Act
        await run(store, { distill: () => [{ type: "decision", title: "secret-b pricing rule", files: ["/repos/secret-b/src/pricing.js"] }], postIngest, fallback, audit });

        // Assert
        expect(postIngest).not.toHaveBeenCalled();
        expect(fallback).not.toHaveBeenCalled();
        expect(audit).toHaveBeenCalledWith(expect.objectContaining({ step: "skip", outcome: "restricted" }));
    });

    it("a failed distillation does not hand the transcript (with the blocked repo in it) to the server", async () => {
        // Arrange
        const store = blockedStore();
        const fallback = jest.fn();

        // Act
        await run(store, { distill: () => null, postIngest: jest.fn(), fallback });

        // Assert
        expect(fallback).not.toHaveBeenCalled();
    });

    it.each([
        ["every open batch is REJECTED", async () => hook.INGEST.REJECTED, () => undefined],
        ["the RETRY cannot be queued", async () => hook.INGEST.RETRY, (store) => (store.enqueueIngest = () => false)],
    ])("when %s, the transcript (with the blocked repo in it) is not handed to the server", async (_label, postIngest, breakStore) => {
        // Arrange
        const store = blockedStore();
        breakStore(store);
        const fallback = jest.fn();
        const audit = jest.fn();
        const observations = [
            { type: "decision", title: "secret-b pricing", files: ["/repos/secret-b/src/pricing.js"] },
            { type: "bugfix", title: "open-a fix", files: ["x.js"] },
        ];

        // Act
        await run(store, { distill: () => observations, postIngest, fallback, audit });

        // Assert
        expect(fallback).not.toHaveBeenCalled();
        expect(audit).toHaveBeenCalledWith(expect.objectContaining({ step: "skip", outcome: "restricted", project: "secret-b" }));
    });

    it("does not drain the blocked repo's queue", async () => {
        // Arrange
        const store = blockedStore();
        store.enqueueIngest("secret-b", { projectId: "secret-b", observations: [{ title: "old" }], sessionId: "q1" }, { owner: OWNER });
        const postIngest = jest.fn(async () => hook.INGEST.ACCEPTED);

        // Act
        await run(store, { distill: () => [{ type: "bugfix", title: "open-a fix", files: ["x.js"] }], postIngest });

        // Assert
        expect(postIngest.mock.calls.map(([p]) => p.projectId)).toEqual(["open-a"]);
    });
});

describe("session-distill — the project turns restricted while the distillation runs", () => {
    it("a batch of a project blocked mid-flight is neither sent nor enqueued", async () => {
        // Arrange
        const store = freshStore();
        const postIngest = jest.fn();
        const fallback = jest.fn();
        const distill = () => {
            // another hook learned the restriction while `claude -p` was running
            store.saveAccess("khala", "none", { owner: OWNER });
            return [{ type: "bugfix", title: "Rate limit" }];
        };

        // Act
        await hook.run(ENV, deps(store, { postIngest, fallback, distill }));

        // Assert
        expect(postIngest).not.toHaveBeenCalled();
        expect(fallback).not.toHaveBeenCalled();
        expect(store.queueSize("khala")).toBe(0);
    });

    it("a RETRY answered after the project was blocked does not write a queue file", async () => {
        // Arrange
        const store = freshStore();
        const postIngest = jest.fn(async () => {
            store.saveAccess("khala", "none", { owner: OWNER });
            return hook.INGEST.RETRY;
        });
        const fallback = jest.fn();
        const audit = jest.fn();

        // Act
        await hook.run(ENV, deps(store, { postIngest, fallback, audit }));

        // Assert
        expect(postIngest).toHaveBeenCalledTimes(1);
        expect(fs.existsSync(path.join(store.baseDir, "khala", "queue.json"))).toBe(false);
        expect(fallback).not.toHaveBeenCalled();
        expect(audit).toHaveBeenCalledWith(expect.objectContaining({ step: "ingest", outcome: "restricted", project: "khala" }));
    });
});
