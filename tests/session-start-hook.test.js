"use strict";

// Tests for the run side of hooks/session-start.js (rule 05, AAA): failing SILENTLY (no key,
// service down: the hook must never break the start of a session), the digest contract,
// NO_COLOR, the local copy when the API is down and the session bar.

// The local copy of the digest lives in `~/.khala`: the test must never write there. In-memory fake.
jest.mock("../hooks/local-store", () => ({
    saveDigest: jest.fn(() => true),
    loadDigest: jest.fn(() => null),
    // A copy of today: the start asks for no alert settings, and these tests count the requests.
    loadAlerts: jest.fn(() => ({ settings: { enabled: false, report: true, options: [] }, settingsAt: Date.now() })),
    clearDigest: jest.fn(() => true),
    ownerOf: jest.requireActual("../hooks/local-store").ownerOf,
}));

// The org's memory settings are fetched alongside the digest; these tests count the digest
// requests, so the refresh is a mock here and has its own tests below and in memory-settings.test.js.
jest.mock("../hooks/memory-settings", () => ({
    ...jest.requireActual("../hooks/memory-settings"),
    refreshSettings: jest.fn(async () => null),
}));

const fs = require("fs");
const os = require("os");
const path = require("path");
const localStore = require("../hooks/local-store");
const memorySettings = require("../hooks/memory-settings");
const hook = require("../hooks/session-start");
const { docOffer } = require("../hooks/doc-offer");
const { projectHint } = require("../hooks/project-hint");
const { synapseHint } = require("../hooks/synapse-hint");
const { DEFAULT_URL } = require("../hooks/default-url");

// No local copy by default in every test: a test that sets one up does not leak into another.
// Tests that build the environment from `process.env` must not inherit the surface of whoever runs
// them (in the desktop app the process carries `CLAUDE_CODE_ENTRYPOINT=claude-desktop`): the
// default here is the terminal; the cases outside it ask for the surface explicitly.
const ENTRYPOINT = process.env.CLAUDE_CODE_ENTRYPOINT;
beforeEach(() => {
    localStore.loadDigest.mockReturnValue(null);
    delete process.env.CLAUDE_CODE_ENTRYPOINT;
});
afterAll(() => {
    if (ENTRYPOINT !== undefined) process.env.CLAUDE_CODE_ENTRYPOINT = ENTRYPOINT;
});

// ANSI color codes (ESC + "[…m"); built from a string because `no-control-regex` rejects \x1b in a regex literal.
const ANSI_CODES = new RegExp(`${String.fromCharCode(27)}\\[[0-9;]*m`, "g");

// A fake `stat` where every file predates any observation — everything cites a fresh file.
const FRESH_STAT = () => ({ mtimeMs: 0 });

// What ends the model's context in the project of these tests; the subagents do not get it.
const OFFER = docOffer({}, "khala");
const HINT = `${projectHint("khala")}\n\n${synapseHint("khala")}`;

// The client header names the agent from the environment: a shell that exported one must not change it.
beforeEach(() => {
    delete process.env.KHALA_CLIENT_AGENT;
});

describe("session-start hook — fails silently", () => {
    const OLD_ENV = process.env;
    let sink;

    beforeEach(() => {
        sink = { write: jest.fn() };
        process.env = { ...OLD_ENV };
    });

    afterEach(() => {
        process.env = OLD_ENV;
        delete global.fetch;
    });

    it("prints nothing when no api-key is configured (hook disabled)", async () => {
        // Arrange
        delete process.env.KHALA_API_KEY;
        global.fetch = jest.fn();

        // Act
        await hook.run(process.env, sink);

        // Assert
        expect(sink.write).not.toHaveBeenCalled();
        expect(global.fetch).not.toHaveBeenCalled();
    });

    it("asks for the session's project — the same one the distiller writes to", async () => {
        // Arrange — the event cwd is the repo folder; KHALA_PROJECT, when set, wins.
        process.env.KHALA_API_KEY = "p4f_live_abc";
        delete process.env.KHALA_PROJECT;
        delete process.env.CLAUDE_PROJECT_DIR;
        const items = [{ id: "o1", type: "feature", title: "New route", projectId: "my-app", createdAt: "2026-07-17T12:00:00Z" }];
        global.fetch = jest.fn().mockResolvedValue({ ok: true, status: 200, json: async () => ({ economia: {}, observations: items }) });

        // Act
        await hook.run(process.env, sink, { input: JSON.stringify({ cwd: "/Users/x/apps/my-app" }) });

        // Assert
        expect(global.fetch.mock.calls[0][0]).toBe("https://console.khala.p4f.app/api/context/session-start?projectId=my-app");
        expect(JSON.parse(sink.write.mock.calls[0][0]).systemMessage).toContain("[my-app] Khala memory");
    });

    it("KHALA_PROJECT wins over the folder name", async () => {
        process.env.KHALA_API_KEY = "p4f_live_abc";
        process.env.KHALA_PROJECT = "my app";
        global.fetch = jest.fn().mockResolvedValue({ ok: false, status: 500, json: async () => ({}) });
        await hook.run(process.env, sink, { input: JSON.stringify({ cwd: "/Users/x/apps/my-app" }) });
        expect(global.fetch.mock.calls[0][0]).toContain("?projectId=my%20app");
    });

    it("prints nothing (no throw) when the service is down", async () => {
        // Arrange
        process.env.KHALA_API_KEY = "p4f_live_abc";
        global.fetch = jest.fn().mockRejectedValue(new Error("ECONNREFUSED"));

        // Act + Assert (does not throw)
        await expect(hook.run(process.env, sink)).resolves.toBeUndefined();
        expect(sink.write).not.toHaveBeenCalled();
    });

    it("prints nothing on a non-2xx response", async () => {
        // Arrange
        process.env.KHALA_API_KEY = "p4f_live_abc";
        global.fetch = jest.fn().mockResolvedValue({ ok: false, status: 403, json: async () => ({}) });

        // Act
        await hook.run(process.env, sink);

        // Assert
        expect(sink.write).not.toHaveBeenCalled();
    });

    it("writes the formatted digest on success, sending only the x-api-key header", async () => {
        // Arrange
        process.env.KHALA_API_KEY = "p4f_live_abc";
        const digest = {
            economia: { observations: 1, tokensParaLer: 100, investimento: 8000, economia: 2000, reducaoPct: 20 },
            observations: [
                { id: "o1", type: "feature", title: "New route", projectId: "core", createdAt: "2026-07-17T12:00:00Z" },
            ],
        };
        global.fetch = jest.fn().mockResolvedValue({ ok: true, status: 200, json: async () => digest });

        // Act
        await hook.run(process.env, sink, { input: "{}" });

        // Assert — headless auth is only the api-key; no trace of a dev-token.
        expect(global.fetch).toHaveBeenCalledTimes(1);
        const [url, options] = global.fetch.mock.calls[0];
        expect(url).toMatch(/^https:\/\/console\.khala\.p4f\.app\/api\/context\/session-start/);
        expect(options.headers["x-api-key"]).toBe("p4f_live_abc");
        expect(options.headers["x-hook-token"]).toBeUndefined();
        expect(options.headers["x-hook-tenant"]).toBeUndefined();
        expect(sink.write).toHaveBeenCalledTimes(1);
        expect(sink.write.mock.calls[0][0]).toContain("Khala");
    });

    it("buildAuthHeaders marks the hook as the source and fetchDigest carries sessionId in the query", async () => {
        // Arrange
        global.fetch = jest.fn().mockResolvedValue({ ok: true, status: 200, json: async () => ({}) });

        // Act
        await hook.fetchDigest({ url: "http://k:5001/", apiKey: "p4f_live_abc", projectId: "core x", sessionId: "sess 1" });

        // Assert
        const [url, options] = global.fetch.mock.calls[0];
        expect(url).toBe("http://k:5001/context/session-start?projectId=core%20x&sessionId=sess%201");
        expect(options.headers).toMatchObject({
            "x-api-key": "p4f_live_abc",
            "x-khala-source": "hook",
            "x-khala-client": `khala-plugin/${require("../.claude-plugin/plugin.json").version} (claude-code)`,
        });
    });

    it("run reads session_id from the event and sends it in the digest query", async () => {
        // Arrange
        process.env.KHALA_API_KEY = "p4f_live_abc";
        global.fetch = jest.fn().mockResolvedValue({ ok: true, status: 200, json: async () => ({}) });

        // Act
        await hook.run(process.env, sink, { input: JSON.stringify({ session_id: "sess-9", cwd: "/repos/khala" }) });

        // Assert
        expect(global.fetch.mock.calls[0][0]).toContain("sessionId=sess-9");
    });

    it("an event without session_id does not send the field", async () => {
        // Arrange
        process.env.KHALA_API_KEY = "p4f_live_abc";
        global.fetch = jest.fn().mockResolvedValue({ ok: true, status: 200, json: async () => ({}) });

        // Act
        await hook.run(process.env, sink, { input: JSON.stringify({ cwd: "/repos/khala" }) });
        await hook.fetchDigest({ url: "http://k", apiKey: "p4f_live_abc" });

        // Assert
        expect(global.fetch.mock.calls[0][0]).not.toContain("sessionId");
        expect(global.fetch.mock.calls[1][0]).toBe("http://k/context/session-start");
    });

    it("the MODEL gets only the timeline — the person's summary never enters the prompt", async () => {
        // Arrange
        process.env.KHALA_API_KEY = "p4f_live_abc";
        process.env.KHALA_SESSION_CONTEXT = "full";
        const digest = {
            economia: { observations: 1, tokensParaLer: 100, investimento: 48159, economia: 89400, reducaoPct: 65 },
            observations: [
                { id: "o1", type: "feature", title: "New route", projectId: "core", createdAt: "2026-07-17T12:00:00Z", files: ["src/a.js"] },
            ],
        };
        global.fetch = jest.fn().mockResolvedValue({ ok: true, status: 200, json: async () => digest });

        // Act
        await hook.run(process.env, sink, { input: JSON.stringify({ cwd: "/repo/core" }), stat: FRESH_STAT });
        const out = JSON.parse(sink.write.mock.calls[0][0]);

        // Assert
        expect(out.systemMessage.replace(ANSI_CODES, "")).toContain("1 observation ·");
        expect(out.systemMessage).toContain("\x1b["); // the person sees it colored
        expect(out.hookSpecificOutput.additionalContext).not.toContain("\x1b["); // the model does not
        expect(out.hookSpecificOutput.hookEventName).toBe("SessionStart");
        expect(out.hookSpecificOutput.additionalContext).toContain("New route");
        expect(out.hookSpecificOutput.additionalContext).toMatch(/EVIDENCE, not fact/);
        expect(out.hookSpecificOutput.additionalContext).not.toMatch(/team memory|Loaded|tokens in context/);
    });
});

describe("unwrapDigest — English keys and the old Portuguese ones", () => {
    const observations = [{ id: "o1", type: "feature", title: "New route", projectId: "core", createdAt: "2026-07-17T12:00:00Z" }];

    it("accepts the current payload, with or without the data envelope", () => {
        expect(hook.unwrapDigest({ observations })).toEqual({ observations });
        expect(hook.unwrapDigest({ data: { observations } })).toEqual({ observations });
    });

    it("prefers the English keys when the API sends both forms", () => {
        // Arrange — the API in transition sends both `observations` and `observacoes`
        const body = { observations, observacoes: [{ id: "velho", tipo: "bugfix", titulo: "Do not use" }] };

        // Act + Assert
        expect(hook.unwrapDigest(body)).toEqual({ observations });
    });

    it("turns the legacy Portuguese payload (API not yet deployed) into the English shape", () => {
        // Arrange
        const legacy = {
            observacoes: [
                {
                    id: "o1",
                    tipo: "bugfix",
                    titulo: "Fix trace",
                    projeto: "checkout",
                    createdAt: "2026-07-17T12:00:00Z",
                    tokens: 100,
                    arquivos: ["b.js"],
                    sessao: "s1",
                    pedido: "Fix the trace",
                },
            ],
        };

        // Act
        const digest = hook.unwrapDigest({ data: legacy });

        // Assert
        expect(digest).toEqual({
            observations: [
                {
                    id: "o1",
                    type: "bugfix",
                    title: "Fix trace",
                    projectId: "checkout",
                    createdAt: "2026-07-17T12:00:00Z",
                    tokens: 100,
                    files: ["b.js"],
                    sessionId: "s1",
                    request: "Fix the trace",
                },
            ],
        });
    });

    it("an empty timeline is still a digest", () => {
        expect(hook.unwrapDigest({ observations: [] })).toEqual({ observations: [] });
    });

    it("rejects bodies that are not a digest", () => {
        expect(hook.unwrapDigest(null)).toBeNull();
        expect(hook.unwrapDigest("oops")).toBeNull();
        expect(hook.unwrapDigest({})).toBeNull();
        expect(hook.unwrapDigest({ error: "forbidden" })).toBeNull();
        expect(hook.unwrapDigest({ data: { observations: "x" } })).toBeNull();
        expect(hook.unwrapDigest({ economia: { investimento: 8000 } })).toBeNull();
    });
});

describe("run — payload without `economia`", () => {
    const saved = { ...process.env };
    afterEach(() => {
        process.env = { ...saved };
        delete global.fetch;
    });

    it("prints the summary when the backend no longer sends economia", async () => {
        // Arrange — the new contract: only the timeline
        process.env.KHALA_API_KEY = "p4f_live_abc";
        const digest = { observations: [{ id: "o1", type: "feature", title: "New route", projectId: "core", createdAt: "2026-07-17T12:00:00Z" }] };
        global.fetch = jest.fn().mockResolvedValue({ ok: true, status: 200, json: async () => digest });
        const sink = { write: jest.fn() };

        // Act
        await hook.run(process.env, sink, { input: "{}" });

        // Assert
        expect(sink.write).toHaveBeenCalledTimes(1);
        const out = JSON.parse(sink.write.mock.calls[0][0]);
        expect(out.systemMessage.replace(ANSI_CODES, "")).toContain("1 observation ·");
    });
});

describe("run — NO_COLOR", () => {
    it("NO_COLOR turns the console summary plain", async () => {
        const digest = { economia: {}, observations: [{ id: "o1", type: "feature", title: "New route", projectId: "core", createdAt: "2026-07-17T12:00:00Z" }] };
        global.fetch = jest.fn().mockResolvedValue({ ok: true, status: 200, json: async () => digest });
        const sink = { write: jest.fn() };

        await hook.run({ KHALA_API_KEY: "p4f_live_abc", NO_COLOR: "1" }, sink, { input: "{}" });

        expect(JSON.parse(sink.write.mock.calls[0][0]).systemMessage).not.toContain("\x1b[");
    });
});

describe("session-start hook — local copy when the API is down", () => {
    const OLD_ENV = process.env;
    const items = [{ id: "o1", type: "decision", title: "Queue with NATS", projectId: "khala", createdAt: "2026-11-01T12:00:00Z" }];
    let sink;

    beforeEach(() => {
        sink = { write: jest.fn() };
        process.env = { ...OLD_ENV, KHALA_API_KEY: "p4f_live_abc", KHALA_PROJECT: "khala", KHALA_SESSION_CONTEXT: "none" };
        localStore.loadDigest.mockReturnValue(null);
    });

    afterEach(() => {
        process.env = OLD_ENV;
        delete global.fetch;
    });

    it("saves the digest locally after a successful fetch", async () => {
        // Arrange
        global.fetch = jest.fn().mockResolvedValue({ ok: true, status: 200, json: async () => ({ observations: items }) });

        // Act
        await hook.run(process.env, sink, { stat: FRESH_STAT });

        // Assert — with the account fingerprint, never the key
        const owner = localStore.ownerOf({ url: "https://console.khala.p4f.app/api", apiKey: "p4f_live_abc" });
        expect(localStore.saveDigest).toHaveBeenCalledWith("khala", items, { owner });
    });

    it("shows the local copy, labelled as such, when the API is unreachable", async () => {
        // Arrange
        global.fetch = jest.fn().mockRejectedValue(new Error("ECONNREFUSED"));
        localStore.loadDigest.mockReturnValue({ savedAt: "2026-11-02T15:00:00.000Z", ageMs: 1, observations: items });

        // Act
        await hook.run(process.env, sink, { stat: FRESH_STAT });

        // Assert — asks for the copy of the SAME account
        const owner = localStore.ownerOf({ url: "https://console.khala.p4f.app/api", apiKey: "p4f_live_abc" });
        expect(localStore.loadDigest).toHaveBeenCalledWith("khala", { owner });
        const out = JSON.parse(sink.write.mock.calls[0][0]);
        expect(out.systemMessage).toContain("Queue with NATS");
        expect(out.systemMessage).toMatch(/Khala is offline · local copy from November 2, 2026, 12:00/);
    });

    it("reads a local copy saved by an older hook, with the Portuguese keys", async () => {
        // Arrange — ~/.khala written by plugin ≤ 0.4.7
        global.fetch = jest.fn().mockRejectedValue(new Error("ECONNREFUSED"));
        const legacy = [{ id: "o1", tipo: "decision", titulo: "Queue with NATS", projeto: "khala", createdAt: "2026-11-01T12:00:00Z" }];
        localStore.loadDigest.mockReturnValue({ savedAt: "2026-11-02T15:00:00.000Z", ageMs: 1, observations: legacy });

        // Act
        await hook.run(process.env, sink, { stat: FRESH_STAT });

        // Assert
        const out = JSON.parse(sink.write.mock.calls[0][0]);
        expect(out.systemMessage).toContain("Queue with NATS");
        expect(out.systemMessage).not.toContain("(untitled)");
    });

    it("uses the local copy on a 5xx too", async () => {
        global.fetch = jest.fn().mockResolvedValue({ ok: false, status: 503, json: async () => ({}) });
        localStore.loadDigest.mockReturnValue({ savedAt: "2026-11-02T15:00:00.000Z", ageMs: 1, observations: items });
        await hook.run(process.env, sink, { stat: FRESH_STAT });
        expect(JSON.parse(sink.write.mock.calls[0][0]).systemMessage).toContain("local copy");
    });

    it("never shows the copy on a 4xx — a revoked key must not keep reading memory", async () => {
        // Arrange
        global.fetch = jest.fn().mockResolvedValue({ ok: false, status: 401, json: async () => ({}) });
        localStore.loadDigest.mockReturnValue({ savedAt: "2026-11-02T15:00:00.000Z", ageMs: 1, observations: items });

        // Act
        await hook.run(process.env, sink, { stat: FRESH_STAT });

        // Assert — and deletes the copy: if the network drops later, the revoked key reads nothing
        expect(sink.write).not.toHaveBeenCalled();
        expect(localStore.loadDigest).not.toHaveBeenCalled();
        const owner = localStore.ownerOf({ url: process.env.KHALA_URL || DEFAULT_URL, apiKey: process.env.KHALA_API_KEY });
        expect(localStore.clearDigest).toHaveBeenCalledWith("khala", { owner });
    });

    it("keeps the copy on a 404 — only 401/403 mean the key lost access", async () => {
        global.fetch = jest.fn().mockResolvedValue({ ok: false, status: 404, json: async () => ({}) });
        await hook.run(process.env, sink, { stat: FRESH_STAT });
        expect(sink.write).not.toHaveBeenCalled();
        expect(localStore.clearDigest).not.toHaveBeenCalled();
    });

    it("with the default (compact), the copy also reaches the model as evidence", async () => {
        // Arrange
        delete process.env.KHALA_SESSION_CONTEXT;
        global.fetch = jest.fn().mockRejectedValue(new Error("ECONNREFUSED"));
        // `compact` only sends a fact whose file was checked (freshness) — the item cites one.
        const withFile = [{ ...items[0], files: ["hooks/fila.js"] }];
        localStore.loadDigest.mockReturnValue({ savedAt: "2026-11-02T15:00:00.000Z", ageMs: 1, observations: withFile });

        // Act
        await hook.run(process.env, sink, { stat: FRESH_STAT });

        // Assert
        const out = JSON.parse(sink.write.mock.calls[0][0]);
        expect(out.systemMessage).toContain("local copy");
        expect(out.hookSpecificOutput.additionalContext).toContain("Queue with NATS");
        expect(out.hookSpecificOutput.additionalContext).toContain("EVIDENCE");
    });

    it("stays silent when the API is down and there is no usable copy", async () => {
        global.fetch = jest.fn().mockRejectedValue(new Error("ECONNREFUSED"));
        await expect(hook.run(process.env, sink, { stat: FRESH_STAT })).resolves.toBeUndefined();
        expect(sink.write).not.toHaveBeenCalled();
    });
});

describe("session-start hook — the project for the session bar", () => {
    const OLD_ENV = process.env;
    let sink;

    beforeEach(() => {
        sink = { write: jest.fn() };
        process.env = { ...OLD_ENV, KHALA_API_KEY: "p4f_live_abc", KHALA_PROJECT: "khala" };
    });

    afterEach(() => {
        process.env = OLD_ENV;
        delete global.fetch;
    });

    it("records the project and prunes old sessions even when Khala is down", async () => {
        // Arrange
        global.fetch = jest.fn().mockRejectedValue(new Error("ECONNREFUSED"));
        const barState = { prune: jest.fn(), recordProject: jest.fn() };
        const store = { loadDigest: () => null, saveDigest: jest.fn(), drainQueue: jest.fn(async () => 0) };
        const privateTmp = { pruneOld: jest.fn() };

        // Act
        await hook.run(process.env, sink, { input: JSON.stringify({ session_id: "s9", cwd: "/repos/khala" }), barState, store, privateTmp });

        // Assert
        expect(barState.prune).toHaveBeenCalled();
        expect(privateTmp.pruneOld).toHaveBeenCalledWith("khala-");
        expect(privateTmp.pruneOld).toHaveBeenCalledWith("fork-");
        expect(privateTmp.pruneOld).toHaveBeenCalledWith("login-");
        // What a Devin session already sent outlives the week of its copy, so a resumed one sends only what is new.
        expect(privateTmp.pruneOld).toHaveBeenCalledWith("devin-sent-", { maxAgeMs: 90 * 24 * 60 * 60 * 1000 });
        expect(barState.recordProject).toHaveBeenCalledWith("s9", "khala");
    });

    it("leaves what waits for the admin for the bar, never for the model; the local copy of an API that is down changes nothing", async () => {
        // Arrange
        const alerts = { pending: 3, url: "https://khala.p4f.example/alerts" };
        const answer = { observations: [], projectAccess: "open", alerts, skillSuggestions: { pending: 0, url: "https://khala.p4f.example/drusa" } };
        global.fetch = jest.fn().mockResolvedValue({ ok: true, status: 200, json: async () => answer });
        const barState = { prune: jest.fn(), recordProject: jest.fn(), recordAccess: jest.fn(), recordReviews: jest.fn() };
        const store = { ownerOf: () => "o", loadDigest: () => ({ observations: [], savedAt: 1 }), saveDigest: jest.fn(), loadAccess: () => null, saveAccess: jest.fn(), drainQueue: jest.fn(async () => 0) };
        const deps = { input: JSON.stringify({ session_id: "s9", cwd: "/repos/khala" }), barState, store, privateTmp: { pruneOld: jest.fn() } };

        // Act
        await hook.run(process.env, sink, deps);

        // Assert
        expect(barState.recordReviews).toHaveBeenCalledTimes(1);
        const [session, reviews] = barState.recordReviews.mock.calls[0];
        expect(session).toBe("s9");
        expect(reviews.alerts).toEqual(alerts);
        expect(reviews.skillSuggestions).toBeUndefined();
        expect(JSON.stringify(sink.write.mock.calls)).not.toContain("khala.p4f.example/alerts");
        expect(JSON.stringify(store.saveDigest.mock.calls)).not.toContain("khala.p4f.example/alerts");

        // Act: the next start finds the API down
        global.fetch = jest.fn().mockRejectedValue(new Error("ECONNREFUSED"));
        await hook.run(process.env, sink, deps);

        // Assert
        expect(barState.recordReviews).toHaveBeenCalledTimes(1);
    });

    it.each([
        ["a restricted project", { projectAccess: "none" }],
        ["a new project whose name is taken", { projectAccess: "open", projectNameConflict: { projectId: "Khala" } }],
    ])("leaves it for the bar in %s too: it is about the org, not the project", async (_name, extra) => {
        // Arrange
        const alerts = { pending: 3, url: "https://khala.p4f.example/alerts" };
        global.fetch = jest.fn().mockResolvedValue({ ok: true, status: 200, json: async () => ({ observations: [], alerts, ...extra }) });
        const barState = { prune: jest.fn(), recordProject: jest.fn(), recordAccess: jest.fn(), recordReviews: jest.fn() };
        const store = { ownerOf: () => "o", saveDigest: jest.fn(), loadAccess: () => null, saveAccess: jest.fn(), forgetProject: jest.fn(), drainQueue: jest.fn(async () => 0) };

        // Act
        await hook.run(process.env, sink, { input: JSON.stringify({ session_id: "s9", cwd: "/repos/khala" }), barState, store, privateTmp: { pruneOld: jest.fn() } });

        // Assert
        expect(barState.recordReviews).toHaveBeenCalledWith("s9", { alerts });
    });

    it("skips the project without a session id, and never breaks when the bar write throws", async () => {
        global.fetch = jest.fn().mockResolvedValue({ ok: true, status: 200, json: async () => ({}) });
        const quiet = { prune: jest.fn(), recordProject: jest.fn() };
        const broken = { prune: () => { throw new Error("EACCES"); }, recordProject: jest.fn() };

        await hook.run(process.env, sink, { input: JSON.stringify({ cwd: "/repos/khala" }), barState: quiet });
        await expect(hook.run(process.env, sink, { input: JSON.stringify({ session_id: "s9", cwd: "/repos/khala" }), barState: broken })).resolves.toBeUndefined();

        expect(quiet.recordProject).not.toHaveBeenCalled();
    });
});

describe("session-start hook — after /clear", () => {
    const OLD_ENV = process.env;

    afterEach(() => {
        process.env = OLD_ENV;
        delete global.fetch;
    });

    it("hooks.json fires on /clear too, but not on a fork, which already carries the parent's context", () => {
        // Arrange
        const hooks = JSON.parse(require("fs").readFileSync(require("path").join(__dirname, "..", "hooks", "hooks.json"), "utf8")).hooks;

        // Act
        const sources = hooks.SessionStart.map((entry) => entry.matcher.split("|"));

        // Assert
        expect(sources).toEqual([["startup", "resume", "clear", "compact"]]);
    });

});

describe("session-start hook — the record for this session's subagents", () => {
    const OLD_ENV = process.env;
    const observation = { id: "o1", type: "decision", title: "Fact for the subagents", files: ["a.js"], createdAt: "2026-12-01T10:00:00Z" };

    beforeEach(() => {
        process.env = { ...OLD_ENV, KHALA_API_KEY: "p4f_live_abc", KHALA_PROJECT: "khala" };
    });

    afterEach(() => {
        process.env = OLD_ENV;
        delete global.fetch;
    });

    /** Runs the hook with the API answering `observations` and returns what it recorded. */
    async function recorded(observations, env = process.env) {
        global.fetch = jest.fn().mockResolvedValue({ ok: true, status: 200, json: async () => ({ observations }) });
        const contextStore = { saveSessionContext: jest.fn() };
        const sink = { write: jest.fn() };
        await hook.run(env, sink, { input: JSON.stringify({ session_id: "s10", cwd: "/repos/khala" }), stat: FRESH_STAT, contextStore });
        return { calls: contextStore.saveSessionContext.mock.calls, printed: sink.write.mock.calls };
    }

    it("records the text it gave the model, without the reminder to offer a document, under the session id", async () => {
        // Arrange / Act
        const { calls, printed } = await recorded([observation]);

        // Assert
        const given = JSON.parse(printed[0][0]).hookSpecificOutput.additionalContext;
        expect(given).toContain("Fact for the subagents");
        expect(given.endsWith(`\n\n${OFFER}`)).toBe(true);
        expect(calls).toEqual([["s10", given.slice(0, -OFFER.length).trimEnd()]]);
    });

    it("records nothing to hand over when the model got nothing (mode none)", async () => {
        // Arrange / Act
        const { calls } = await recorded([observation], { ...process.env, KHALA_SESSION_CONTEXT: "none" });

        // Assert
        expect(calls).toEqual([["s10", ""]]);
    });

    it("drops the record when the API refuses and no copy answers (a 4xx never reaches subagents)", async () => {
        // Arrange
        global.fetch = jest.fn().mockResolvedValue({ ok: false, status: 404, json: async () => ({}) });
        const contextStore = { saveSessionContext: jest.fn() };

        // Act
        await hook.run(process.env, { write: jest.fn() }, { input: JSON.stringify({ session_id: "s10" }), contextStore });

        // Assert
        expect(contextStore.saveSessionContext).toHaveBeenCalledWith("s10", "");
    });
});

describe("session-start hook — the reminder to record a link", () => {
    const OLD_ENV = process.env;
    const LINKS = synapseHint("khala");
    const observation = { id: "o1", type: "decision", title: "A fact", files: ["a.js"], createdAt: "2026-12-01T10:00:00Z" };

    beforeEach(() => {
        process.env = { ...OLD_ENV, KHALA_API_KEY: "p4f_live_abc", KHALA_PROJECT: "khala" };
    });

    afterEach(() => {
        process.env = OLD_ENV;
        delete global.fetch;
    });

    /** What the model and the subagents get when the API answers `body`. */
    async function given(body, { env = process.env, cwd = "/repos/khala" } = {}) {
        global.fetch = jest.fn().mockResolvedValue({ ok: true, status: 200, json: async () => body });
        const contextStore = { saveSessionContext: jest.fn() };
        const sink = { write: jest.fn() };
        await hook.run(env, sink, { input: JSON.stringify({ session_id: "s12", cwd }), stat: FRESH_STAT, contextStore });
        return {
            model: JSON.parse(sink.write.mock.calls[0][0]).hookSpecificOutput.additionalContext,
            subagents: contextStore.saveSessionContext.mock.calls[0][1],
        };
    }

    it.each([[[observation]], [[]]])("goes to nobody when the project has no indexed file", async (observations) => {
        const { model, subagents } = await given({ observations, projectAccess: "open", hasIndexedFiles: false });

        expect(model).not.toContain("record_synapse");
        expect(subagents).not.toContain("record_synapse");
        expect(model).toContain(projectHint("khala"));
    });

    it.each([
        ["the project has indexed files", { hasIndexedFiles: true }],
        ["an older API does not say", {}],
        ["the field is not a boolean", { hasIndexedFiles: "no" }],
    ])("goes to the model and the subagents when %s", async (_case, field) => {
        const { model, subagents } = await given({ observations: [observation], projectAccess: "open", ...field });

        expect(model).toContain(LINKS);
        expect(subagents).toContain(LINKS);
    });

    it("stays in a folder that holds repositories: the links are between their projects, not the folder's", async () => {
        const folder = fs.mkdtempSync(path.join(os.tmpdir(), "khala-folder-"));
        const { KHALA_PROJECT, ...env } = process.env;
        try {
            const { model } = await given({ observations: [observation], projectAccess: "open", hasIndexedFiles: false }, { env, cwd: folder });

            expect(KHALA_PROJECT).toBe("khala");
            expect(model).toContain("record_synapse");
        } finally {
            fs.rmSync(folder, { recursive: true, force: true });
        }
    });
});

describe("session-start hook — the project map (off by default)", () => {
    const OLD_ENV = process.env;
    const MAP = "Project map — what this repository already exports, per folder.\nlib/: charge";
    const observation = { id: "o1", type: "decision", title: "Fact with a map", files: ["a.js"], createdAt: "2026-12-01T10:00:00Z" };

    beforeEach(() => {
        process.env = { ...OLD_ENV, KHALA_API_KEY: "p4f_live_abc", KHALA_PROJECT: "khala" };
    });

    afterEach(() => {
        process.env = OLD_ENV;
        delete global.fetch;
    });

    /** Runs the hook with the API answering `observations` and a map builder answering MAP. */
    async function runWithMap(observations, env = process.env) {
        global.fetch = jest.fn().mockResolvedValue({ ok: true, status: 200, json: async () => ({ observations }) });
        const buildProjectMap = jest.fn(() => MAP);
        const contextStore = { saveSessionContext: jest.fn() };
        const sink = { write: jest.fn() };
        const input = JSON.stringify({ session_id: "s11", cwd: "/repos/khala" });
        await hook.run(env, sink, { input, stat: FRESH_STAT, buildProjectMap, contextStore });
        return { output: JSON.parse(sink.write.mock.calls[0][0]), buildProjectMap, contextStore };
    }

    it("appends the map after the memory and records both for the subagents", async () => {
        // Arrange / Act
        const { output, buildProjectMap, contextStore } = await runWithMap([observation]);

        // Assert
        const given = output.hookSpecificOutput.additionalContext;
        expect(given.indexOf("Fact with a map")).toBeLessThan(given.indexOf(MAP));
        expect(given.endsWith(`${MAP}\n\n${HINT}\n\n${OFFER}`)).toBe(true);
        // With the session's account, so the map follows the org's setting saved for it.
        expect(buildProjectMap).toHaveBeenCalledWith("/repos/khala", { env: process.env, auth: { url: expect.any(String), apiKey: "p4f_live_abc" } });
        expect(contextStore.saveSessionContext).toHaveBeenCalledWith("s11", given.slice(0, -OFFER.length).trimEnd());
    });

    it("gives the map alone when memory has nothing fresh", async () => {
        // Arrange / Act
        const { output } = await runWithMap([]);

        // Assert
        expect(output.hookSpecificOutput.additionalContext).toBe(`${MAP}\n\n${HINT}\n\n${OFFER}`);
    });

    it("builds the map only after the org's settings were refreshed, so a switch turned on counts in this session", async () => {
        // Arrange: the refresh answers late; the map builder notes whether it already ran
        global.fetch = jest.fn().mockResolvedValue({ ok: true, status: 200, json: async () => ({ observations: [observation] }) });
        let refreshed = false;
        const refreshSettings = jest.fn(() => new Promise((resolve) => setTimeout(() => {
            refreshed = true;
            resolve({ projectMap: true });
        }, 20)));
        const buildProjectMap = jest.fn(() => (refreshed ? MAP : ""));
        const sink = { write: jest.fn() };
        const input = JSON.stringify({ session_id: "s12", cwd: "/repos/khala" });

        // Act
        await hook.run(process.env, sink, { input, stat: FRESH_STAT, buildProjectMap, refreshSettings, contextStore: { saveSessionContext: jest.fn() } });

        // Assert
        expect(refreshSettings).toHaveBeenCalledTimes(1);
        expect(JSON.parse(sink.write.mock.calls[0][0]).hookSpecificOutput.additionalContext).toContain(MAP);
    });

    it("keeps the map out of the prompt in mode none", async () => {
        // Arrange / Act
        const { output, buildProjectMap } = await runWithMap([observation], { ...process.env, KHALA_SESSION_CONTEXT: "none" });

        // Assert — and the repository is not read for a map nobody gets
        expect(output).not.toHaveProperty("hookSpecificOutput");
        expect(buildProjectMap).not.toHaveBeenCalled();
    });

    it("hookOutput without a map gives exactly the memory text, as before", () => {
        // Arrange
        const digest = { observations: [observation] };

        // Act
        const plain = hook.hookOutput(digest, "khala", { root: "/repos/khala", stat: FRESH_STAT });
        const blank = hook.hookOutput(digest, "khala", { root: "/repos/khala", stat: FRESH_STAT, projectMap: "" });

        // Assert
        expect(blank).toEqual(plain);
        expect(plain.hookSpecificOutput.additionalContext).not.toContain("Project map");
    });
});

describe("session-start hook — org memory settings", () => {
    const OLD_ENV = process.env;
    const OLD_FETCH = global.fetch;

    beforeEach(() => {
        process.env = { ...OLD_ENV };
        memorySettings.refreshSettings.mockClear();
    });
    afterEach(() => {
        process.env = OLD_ENV;
        global.fetch = OLD_FETCH; // back to the suite's network guard
    });

    it("refreshes the org's settings with the session's account, alongside the digest", async () => {
        // Arrange
        process.env.KHALA_API_KEY = "p4f_live_abc";
        process.env.KHALA_URL = "http://k";
        global.fetch = jest.fn().mockResolvedValue({ ok: true, status: 200, json: async () => ({}) });

        // Act
        await hook.run(process.env, { write: jest.fn() }, { input: JSON.stringify({ cwd: "/repos/khala" }) });

        // Assert
        expect(memorySettings.refreshSettings).toHaveBeenCalledWith({ url: "http://k", apiKey: "p4f_live_abc" }, process.env);
    });

    it("renews the project's alert settings, and a failure there does not cost the digest", async () => {
        // Arrange
        process.env.KHALA_API_KEY = "p4f_live_abc";
        process.env.KHALA_URL = "http://k";
        const sink = { write: jest.fn() };
        const refreshAlertSettings = jest.fn().mockRejectedValue(new Error("boom"));
        global.fetch = jest.fn().mockResolvedValue({
            ok: true,
            status: 200,
            json: async () => ({ observations: [{ id: "o1", title: "A decision", type: "decision", createdAt: "2026-12-01T10:00:00Z" }] }),
        });

        // Act
        await hook.run(process.env, sink, { input: JSON.stringify({ cwd: "/repos/khala" }), refreshAlertSettings });

        // Assert
        expect(refreshAlertSettings).toHaveBeenCalledWith({ url: "http://k", apiKey: "p4f_live_abc" }, "khala", process.env, expect.any(Object));
        expect(sink.write).toHaveBeenCalledTimes(1);
    });

    it("still writes the digest when the settings refresh fails", async () => {
        // Arrange
        process.env.KHALA_API_KEY = "p4f_live_abc";
        const sink = { write: jest.fn() };
        const refreshSettings = jest.fn().mockRejectedValue(new Error("boom"));
        global.fetch = jest.fn().mockResolvedValue({
            ok: true,
            status: 200,
            json: async () => ({ observations: [{ id: "o1", title: "A decision", type: "decision", createdAt: "2026-12-01T10:00:00Z" }] }),
        });

        // Act
        await hook.run(process.env, sink, { input: JSON.stringify({ cwd: "/repos/khala" }), refreshSettings, stat: () => ({ mtimeMs: 0 }) });

        // Assert
        expect(refreshSettings).toHaveBeenCalled();
        expect(sink.write).toHaveBeenCalledTimes(1);
    });

    it("needs no settings request without a key", async () => {
        // Arrange
        delete process.env.KHALA_API_KEY;

        // Act
        await hook.run(process.env, { write: jest.fn() }, { input: "{}" });

        // Assert
        expect(memorySettings.refreshSettings).not.toHaveBeenCalled();
    });
});

describe("session-start hook — a session of the memory control group", () => {
    const memoryArm = require("../hooks/memory-arm");
    const barState = require("../hooks/bar-state");
    const OLD_ENV = process.env;
    const MAP = "Project map — what this repository already exports, per folder.\nlib/: charge";
    const observation = { id: "o1", type: "decision", title: "Fact for the treatment", files: ["a.js"], createdAt: "2026-12-01T10:00:00Z" };
    let serial = 0;

    /** A fresh session id that the memory draw puts in the group asked (its decision is kept on disk). */
    function sessionIn(group) {
        for (;;) {
            serial += 1;
            const id = `start-${process.pid}-${serial}`;
            if ((memoryArm.memoryDrawOf(id) < memoryArm.CONTROL_SHARE_PERCENT) === (group === "control")) return id;
        }
    }

    beforeEach(() => {
        process.env = { ...OLD_ENV, KHALA_API_KEY: "p4f_live_abc", KHALA_PROJECT: "khala" };
        global.fetch = jest.fn().mockResolvedValue({ ok: true, status: 200, json: async () => ({ observations: [observation] }) });
    });

    afterEach(() => {
        process.env = OLD_ENV;
        delete global.fetch;
    });

    /** Runs the hook for `sessionId` and returns what it printed and recorded. */
    async function start(sessionId, { env = process.env, ...deps } = {}) {
        const contextStore = { saveSessionContext: jest.fn() };
        const sink = { write: jest.fn() };
        await hook.run(env, sink, { input: JSON.stringify({ session_id: sessionId, cwd: "/repos/khala" }), stat: FRESH_STAT, contextStore, ...deps });
        return { printed: sink.write.mock.calls.map(([text]) => JSON.parse(text)), saved: contextStore.saveSessionContext.mock.calls };
    }

    it("asks the API for no memory and gives the model none; the subagents get nothing either", async () => {
        // Arrange
        const session = sessionIn("control");
        const refreshSettings = jest.fn(async () => null);

        // Act
        const { printed, saved } = await start(session, { refreshSettings });

        // Assert
        expect(global.fetch).not.toHaveBeenCalled();
        expect(printed).toEqual([]);
        expect(saved).toEqual([[session, ""]]);
        // The org's settings are still refreshed: the other hooks of the session read them.
        expect(refreshSettings).toHaveBeenCalledTimes(1);
    });

    it("still gives the project map, which is not memory, and records it for the subagents", async () => {
        // Arrange
        const session = sessionIn("control");
        const buildProjectMap = jest.fn(() => MAP);

        // Act
        const { printed, saved } = await start(session, { buildProjectMap });

        // Assert
        expect(global.fetch).not.toHaveBeenCalled();
        expect(printed).toEqual([{ hookSpecificOutput: { hookEventName: "SessionStart", additionalContext: MAP } }]);
        expect(saved).toEqual([[session, MAP]]);
    });

    it("gives nothing, map included, in a project the machine knows is restricted, and the bar warns", async () => {
        // Arrange
        const session = sessionIn("control");
        const store = { ownerOf: localStore.ownerOf, loadAccess: jest.fn(() => "none"), saveAccess: jest.fn(), forgetProject: jest.fn() };
        const bar = { prune: jest.fn(), recordProject: jest.fn(), recordAccess: jest.fn() };

        // Act
        const { printed, saved } = await start(session, { store, barState: bar, buildProjectMap: jest.fn(() => MAP) });

        // Assert
        expect(global.fetch).not.toHaveBeenCalled();
        expect(printed).toEqual([]);
        expect(saved).toEqual([[session, ""]]);
        expect(bar.recordAccess).toHaveBeenCalledWith(session, "none");
    });

    it("leaves the same session bar as a treatment session: nothing says the session is a control", async () => {
        // Arrange
        const control = sessionIn("control");
        const treatment = sessionIn("treatment");

        // Act
        await start(control);
        await start(treatment);

        // Assert
        expect(barState.load(control)).toEqual(barState.load(treatment));
        expect(barState.load(control)).toMatchObject({ projectId: "khala" });
        expect(JSON.stringify(barState.load(control))).not.toMatch(/control|arm/i);
    });

    it("gives memory as before to a treatment session, and to every session while the control group is off", async () => {
        // Arrange
        const treatment = sessionIn("treatment");
        const off = sessionIn("control");

        // Act
        const given = await start(treatment);
        const offGiven = await start(off, { env: { ...process.env, KHALA_MEMORY_CONTROL: "0" } });

        // Assert
        expect(global.fetch).toHaveBeenCalledTimes(2);
        expect(given.printed[0].hookSpecificOutput.additionalContext).toContain("Fact for the treatment");
        expect(offGiven.printed[0].hookSpecificOutput.additionalContext).toContain("Fact for the treatment");
    });

    it("keeps the group of a session resumed after the org turned the control group off", async () => {
        // Arrange
        const session = sessionIn("control");
        await start(session);

        // Act: the same session starts again (resume, compaction) with the control group off
        const again = await start(session, { env: { ...process.env, KHALA_MEMORY_CONTROL: "0" } });

        // Assert
        expect(global.fetch).not.toHaveBeenCalled();
        expect(again.printed).toEqual([]);
    });
});

describe("session-start hook — a session drawn into the memory control group waits for the org's settings", () => {
    const memoryArm = require("../hooks/memory-arm");
    const OLD_ENV = process.env;
    let serial = 0;
    function sessionIn(group) {
        for (;;) {
            serial += 1;
            const id = `fresh-${process.pid}-${serial}`;
            if ((memoryArm.memoryDrawOf(id) < memoryArm.CONTROL_SHARE_PERCENT) === (group === "control")) return id;
        }
    }

    beforeEach(() => {
        process.env = { ...OLD_ENV, KHALA_API_KEY: "p4f_live_abc", KHALA_PROJECT: "khala" };
        global.fetch = jest.fn().mockResolvedValue({ ok: true, status: 200, json: async () => ({ observations: [{ id: "o1", type: "decision", title: "Fact", files: ["a.js"], createdAt: "2026-12-01T10:00:00Z" }] }) });
    });

    afterEach(() => {
        require("fs").rmSync(memorySettings.settingsPath({ url: DEFAULT_URL, apiKey: "p4f_live_abc" }, process.env), { force: true });
        process.env = OLD_ENV;
        delete global.fetch;
    });

    it("gives memory when the refresh says the org turned the control group off, though the saved copy had it on", async () => {
        // Arrange: the copy saved before has it on; the refresh of this start brings it off
        const auth = { url: DEFAULT_URL, apiKey: "p4f_live_abc" };
        memorySettings.saveSettings({ memoryControl: true }, auth, process.env);
        const refreshSettings = jest.fn(() => new Promise((resolve) => setTimeout(() => {
            memorySettings.saveSettings({ memoryControl: false }, auth, process.env);
            resolve({ memoryControl: false });
        }, 10)));
        const sink = { write: jest.fn() };

        // Act
        await hook.run(process.env, sink, { input: JSON.stringify({ session_id: sessionIn("control"), cwd: "/repos/khala" }), stat: FRESH_STAT, refreshSettings, contextStore: { saveSessionContext: jest.fn() } });

        // Assert
        expect(global.fetch).toHaveBeenCalledTimes(1);
        expect(JSON.parse(sink.write.mock.calls[0][0]).hookSpecificOutput.additionalContext).toContain("Fact");
    });
});
