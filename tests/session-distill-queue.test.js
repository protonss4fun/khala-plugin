"use strict";

// Tests of session-distill `run` with the local queue (rule 05, AAA): when the API is down the
// distillation is kept on disk and resent, in order, by the next session.
//
// The network is injected; every store lives in a temp directory.

const fs = require("fs");
const os = require("os");
const path = require("path");

// The default local store points to a temp directory: no test in this file reads or writes the
// real `~/.khala` queue (`run` without an injected `store` uses the default).
const mockStoreDir = fs.mkdtempSync(path.join(os.tmpdir(), "khala-distill-default-"));
jest.mock("../hooks/local-store", () => {
    const actual = jest.requireActual("../hooks/local-store");
    return { ...actual, ...actual.createLocalStore({ baseDir: mockStoreDir }) };
});

const hook = require("../hooks/session-distill");
const { createLocalStore, ownerOf } = require("../hooks/local-store");

describe("run — local queue when the API is down", () => {
    const event = JSON.stringify({ transcript_path: "/tmp/t.jsonl", cwd: "/repos/khala", session_id: "s1" });
    const jsonl = [
        JSON.stringify({ type: "user", message: { content: "fixed the rate limit" } }),
        JSON.stringify({ type: "assistant", message: { content: [{ type: "tool_use", name: "Edit", input: { file_path: "/repos/khala/api/utils/client-ip.js" } }] } }),
    ].join("\n");
    const env = { KHALA_API_KEY: "p4f_live_SECRET", KHALA_URL: "http://localhost:5001", KHALA_PROJECT: "khala" };
    const owner = ownerOf({ url: env.KHALA_URL, apiKey: env.KHALA_API_KEY });
    const freshStore = () => createLocalStore({ baseDir: fs.mkdtempSync(path.join(os.tmpdir(), "khala-distill-")) });
    const deps = (store, extra) => ({ input: event, readFile: () => jsonl, distill: () => [{ type: "bugfix", title: "Rate limit" }], store, ...extra });
    const nextSession = JSON.stringify({ transcript_path: "/t", cwd: "/repos/khala", session_id: "s2" });

    it("enqueues the distillation instead of losing it when the API is down (network/5xx)", async () => {
        // Arrange
        const store = freshStore();
        const fallback = jest.fn();

        // Act
        await hook.run(env, deps(store, { postIngest: async () => hook.INGEST.RETRY, fallback }));

        // Assert — kept, and without the fallback (which would fail too, and duplicate later)
        expect(store.queueSize("khala")).toBe(1);
        expect(fallback).not.toHaveBeenCalled();
        const queued = fs.readFileSync(path.join(store.baseDir, "khala", "queue.json"), "utf8");
        expect(queued).not.toContain("p4f_live_SECRET");
    });

    it("drains the queue first on the next distillation, then sends the new one (order kept)", async () => {
        // Arrange — first session with the API down
        const store = freshStore();
        await hook.run(env, deps(store, { postIngest: async () => hook.INGEST.RETRY, fallback: jest.fn() }));
        const sent = [];
        const postIngest = jest.fn(async (body) => {
            sent.push(body);
            return hook.INGEST.ACCEPTED;
        });

        // Act — second session, the API is back
        await hook.run(env, { ...deps(store, { postIngest, fallback: jest.fn() }), input: nextSession });

        // Assert — the queued one goes first, with the CURRENT key (the file did not have it)
        expect(sent.map((b) => b.sessionId)).toEqual(["s1", "s2"]);
        expect(sent[0]).toMatchObject({ apiKey: "p4f_live_SECRET", url: "http://localhost:5001", projectId: "khala", observations: [{ type: "bugfix", title: "Rate limit" }] });
        expect(store.queueSize("khala")).toBe(0);
    });

    it("sends each queued item to its own route: alerts and observations", async () => {
        // Arrange
        const store = freshStore();
        const findings = [{ origin: "rule", category: "secret", option: "api_key", ruleId: "jwt" }];
        store.enqueueIngest("khala", { type: "alerts", projectId: "khala", sessionId: "s0", findings }, { owner });
        store.enqueueIngest("khala", { projectId: "khala", sessionId: "s1", observations: [{ type: "bugfix", title: "x" }] }, { owner });
        const urls = [];
        const fetchSpy = jest.spyOn(global, "fetch").mockImplementation(async (url, request) => {
            urls.push([url.replace("http://localhost:5001", ""), JSON.parse(request.body).sessionId]);
            return { status: 201, ok: true, json: async () => ({ data: { created: 1 } }) };
        });

        // Act
        await hook.run(env, { ...deps(store, { fallback: jest.fn() }), input: nextSession });
        fetchSpy.mockRestore();

        // Assert
        expect(urls).toEqual([["/alerts/session", "s0"], ["/observations/ingest", "s1"], ["/observations/ingest", "s2"]]);
        expect(store.queueSize("khala")).toBe(0);
    });

    it("keeps the queue when the API is still down, and the new session joins it at the end", async () => {
        // Arrange
        const store = freshStore();
        await hook.run(env, deps(store, { postIngest: async () => hook.INGEST.RETRY, fallback: jest.fn() }));
        await hook.run(env, { ...deps(store, { postIngest: async () => hook.INGEST.RETRY, fallback: jest.fn() }), input: nextSession });
        const order = [];

        // Act
        await store.drainQueue("khala", async (p) => order.push(p.sessionId) > 0, { owner });

        // Assert
        expect(order).toEqual(["s1", "s2"]);
    });

    it("drops a queued item the server definitively rejects (4xx), so it does not block the queue", async () => {
        // Arrange — queued by THIS account (the queue only resends what the account itself kept)
        const store = freshStore();
        store.enqueueIngest("khala", { projectId: "khala", observations: [{ title: "bad" }], sessionId: "s0" }, { owner });
        store.enqueueIngest("khala", { projectId: "khala", observations: [{ title: "good" }], sessionId: "s1" }, { owner });
        const postIngest = jest.fn(async (body) => (body.sessionId === "s0" ? hook.INGEST.REJECTED : hook.INGEST.ACCEPTED));

        // Act
        await hook.run(env, { ...deps(store, { postIngest, fallback: jest.fn() }), input: nextSession });

        // Assert
        expect(postIngest.mock.calls.map(([b]) => b.sessionId)).toEqual(["s0", "s1", "s2"]);
        expect(store.queueSize("khala")).toBe(0);
    });

    it("regression: with the server up nothing is queued and the ingest is the same single call", async () => {
        // Arrange
        const store = freshStore();
        const postIngest = jest.fn(async () => hook.INGEST.ACCEPTED);
        const fallback = jest.fn();

        // Act
        await hook.run(env, deps(store, { postIngest, fallback }));

        // Assert
        expect(postIngest).toHaveBeenCalledTimes(1);
        expect(store.queueSize("khala")).toBe(0);
        expect(fallback).not.toHaveBeenCalled();
    });

    it("a definitive rejection is not queued and still falls back (as before)", async () => {
        // Arrange
        const store = freshStore();
        const fallback = jest.fn();

        // Act
        await hook.run(env, deps(store, { postIngest: async () => hook.INGEST.REJECTED, fallback }));

        // Assert
        expect(store.queueSize("khala")).toBe(0);
        expect(fallback).toHaveBeenCalledTimes(1);
    });

    it("falls back when the queue cannot be written either (nothing was kept)", async () => {
        // Arrange
        const store = { drainQueue: async () => ({ sent: 0, remaining: 0 }), enqueueIngest: () => false, loadAlerts: () => null };
        const fallback = jest.fn();

        // Act
        await hook.run(env, deps(store, { postIngest: async () => hook.INGEST.RETRY, fallback }));

        // Assert
        expect(fallback).toHaveBeenCalledTimes(1);
    });
});
