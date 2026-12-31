"use strict";

// Project access at session start (rule 05, AAA): the hook learns "open" | "member" | "none" from
// the API, persists it, and for a project RESTRICTED to this person (`none`) forgets the local
// data, injects no context and warns on the bar.

jest.mock("../hooks/memory-settings", () => ({
    ...jest.requireActual("../hooks/memory-settings"),
    refreshSettings: jest.fn(async () => null),
}));

const fs = require("fs");
const os = require("os");
const path = require("path");

const hook = require("../hooks/session-start");
const { isProjectBlocked } = require("../hooks/project-access");
const { createLocalStore, ownerOf } = require("../hooks/local-store");

const OWNER = "owner-fp";
const OBSERVATIONS = [{ id: "o1", type: "feature", title: "New route", projectId: "my-app", createdAt: "2026-07-17T12:00:00Z" }];

function makeDeps(overrides = {}) {
    return {
        input: JSON.stringify({ cwd: "/Users/x/apps/my-app", session_id: "s1" }),
        store: {
            ownerOf: jest.fn(() => OWNER),
            saveDigest: jest.fn(() => true),
            loadDigest: jest.fn(() => null),
            loadAlerts: jest.fn(() => null),
            clearDigest: jest.fn(() => true),
            saveAccess: jest.fn(() => true),
            loadAccess: jest.fn(() => null),
            clearAccess: jest.fn(() => true),
            forgetProject: jest.fn(() => true),
        },
        barState: { prune: jest.fn(), recordProject: jest.fn(), recordAccess: jest.fn() },
        contextStore: { saveSessionContext: jest.fn() },
        privateTmp: { pruneOld: jest.fn() },
        buildProjectMap: jest.fn(() => ""),
        ...overrides,
    };
}

describe("session-start — project access", () => {
    const OLD_ENV = process.env;
    let sink;

    beforeEach(() => {
        sink = { write: jest.fn() };
        process.env = { ...OLD_ENV, KHALA_API_KEY: "p4f_live_abc", NO_COLOR: "1" };
        delete process.env.KHALA_PROJECT;
        delete process.env.CLAUDE_PROJECT_DIR;
        delete process.env.CLAUDE_CODE_ENTRYPOINT;
    });

    afterEach(() => {
        process.env = OLD_ENV;
        delete global.fetch;
    });

    const respond = (body) => {
        global.fetch = jest.fn().mockResolvedValue({ ok: true, status: 200, json: async () => body });
    };

    it("none: saves the access, forgets the project, injects nothing and warns on the bar", async () => {
        // Arrange
        respond({ projectAccess: "none", observations: [] });
        const deps = makeDeps();

        // Act
        await hook.run(process.env, sink, deps);

        // Assert
        expect(deps.store.saveAccess).toHaveBeenCalledWith("my-app", "none", { owner: OWNER });
        expect(deps.store.forgetProject).toHaveBeenCalledWith("my-app", { owner: OWNER });
        expect(deps.store.saveDigest).not.toHaveBeenCalled();
        expect(sink.write).not.toHaveBeenCalled();
        expect(deps.contextStore.saveSessionContext).toHaveBeenCalledWith("s1", "");
        expect(deps.barState.recordAccess).toHaveBeenCalledWith("s1", "none");
    });

    it.each(["open", "member"])("%s: saves the access and behaves as before", async (access) => {
        // Arrange
        respond({ projectAccess: access, observations: OBSERVATIONS });
        const deps = makeDeps();

        // Act
        await hook.run(process.env, sink, deps);

        // Assert
        expect(deps.store.saveAccess).toHaveBeenCalledWith("my-app", access, { owner: OWNER });
        expect(deps.store.forgetProject).not.toHaveBeenCalled();
        expect(deps.store.saveDigest).toHaveBeenCalled();
        expect(JSON.parse(sink.write.mock.calls[0][0]).systemMessage).toContain("[my-app]");
        expect(deps.barState.recordAccess).toHaveBeenCalledWith("s1", access);
    });

    it("none wins even when the response still carries observations", async () => {
        // Arrange
        respond({ projectAccess: "none", observations: OBSERVATIONS });
        const deps = makeDeps();

        // Act
        await hook.run(process.env, sink, deps);

        // Assert
        expect(sink.write).not.toHaveBeenCalled();
        expect(deps.store.saveDigest).not.toHaveBeenCalled();
    });

    it("a response without the field (old API) behaves as before and saves no access", async () => {
        // Arrange
        respond({ observations: OBSERVATIONS });
        const deps = makeDeps();

        // Act
        await hook.run(process.env, sink, deps);

        // Assert
        expect(deps.store.saveAccess).not.toHaveBeenCalled();
        expect(deps.store.forgetProject).not.toHaveBeenCalled();
        expect(deps.store.saveDigest).toHaveBeenCalled();
        expect(sink.write).toHaveBeenCalledTimes(1);
    });

    it("an invalid value is ignored like a missing field", async () => {
        // Arrange
        respond({ projectAccess: "admin", observations: OBSERVATIONS });
        const deps = makeDeps();

        // Act
        await hook.run(process.env, sink, deps);

        // Assert
        expect(deps.store.saveAccess).not.toHaveBeenCalled();
        expect(sink.write).toHaveBeenCalledTimes(1);
    });

    it.each([
        ["without the field", { observations: OBSERVATIONS }],
        ["with a value outside the three", { projectAccess: "admin", observations: OBSERVATIONS }],
    ])("a digest %s clears a stored none: the account's entry goes and the bar warning clears", async (_label, body) => {
        // Arrange
        process.env.KHALA_URL = "http://localhost:5001";
        // The hook asks its store for `ownerOf`, like the module's default store.
        const store = { ...createLocalStore({ baseDir: fs.mkdtempSync(path.join(os.tmpdir(), "khala-start-clear-")) }), ownerOf };
        const mine = ownerOf({ url: "http://localhost:5001", apiKey: "p4f_live_abc" });
        store.saveAccess("my-app", "none", { owner: mine });
        store.saveAccess("my-app", "none", { owner: "another-account" });
        respond(body);
        const deps = makeDeps({ store });

        // Act
        await hook.run(process.env, sink, deps);

        // Assert
        expect(store.loadAccess("my-app", { owner: mine })).toBeNull();
        expect(isProjectBlocked("my-app", { store, owner: mine })).toBe(false);
        expect(store.loadAccess("my-app", { owner: "another-account" })).toBe("none");
        expect(deps.barState.recordAccess).toHaveBeenCalledWith("s1", null);
        expect(sink.write).toHaveBeenCalledTimes(1);
    });

    it("an offline start with no known access leaves the bar alone", async () => {
        // Arrange
        global.fetch = jest.fn().mockRejectedValue(new Error("ECONNREFUSED"));
        const deps = makeDeps();
        deps.store.loadDigest.mockReturnValue({ observations: OBSERVATIONS, savedAt: "2026-07-17T12:00:00Z" });

        // Act
        await hook.run(process.env, sink, deps);

        // Assert
        expect(deps.barState.recordAccess).not.toHaveBeenCalled();
    });

    it("session-start failed and the last known access is none: same as none", async () => {
        // Arrange
        global.fetch = jest.fn().mockRejectedValue(new Error("ECONNREFUSED"));
        const deps = makeDeps();
        deps.store.loadAccess.mockReturnValue("none");
        deps.store.loadDigest.mockReturnValue({ savedAt: "2026-07-17T12:00:00Z", observations: OBSERVATIONS });

        // Act
        await hook.run(process.env, sink, deps);

        // Assert
        expect(deps.store.loadAccess).toHaveBeenCalledWith("my-app", { owner: OWNER });
        expect(deps.store.forgetProject).toHaveBeenCalledWith("my-app", { owner: OWNER });
        expect(sink.write).not.toHaveBeenCalled();
        expect(deps.barState.recordAccess).toHaveBeenCalledWith("s1", "none");
    });

    it("session-start failed and no access is known: today's behavior (offline copy)", async () => {
        // Arrange
        global.fetch = jest.fn().mockRejectedValue(new Error("ECONNREFUSED"));
        const deps = makeDeps();
        deps.store.loadDigest.mockReturnValue({ savedAt: "2026-07-17T12:00:00Z", observations: OBSERVATIONS });

        // Act
        await hook.run(process.env, sink, deps);

        // Assert
        expect(deps.store.forgetProject).not.toHaveBeenCalled();
        expect(sink.write).toHaveBeenCalledTimes(1);
        expect(deps.barState.recordAccess).not.toHaveBeenCalled();
    });

    it("a store that throws never breaks the session start", async () => {
        // Arrange
        respond({ projectAccess: "none", observations: [] });
        const deps = makeDeps();
        deps.store.saveAccess.mockImplementation(() => {
            throw new Error("disk");
        });

        // Act + Assert
        await expect(hook.run(process.env, sink, deps)).resolves.toBeUndefined();
        expect(sink.write).not.toHaveBeenCalled();
    });
});

describe("isProjectBlocked", () => {
    const store = (access) => ({ ownerOf: jest.fn(() => OWNER), loadAccess: jest.fn(() => access) });

    it("is true when the last known access of this account is none", () => {
        // Arrange
        const s = store("none");

        // Act + Assert
        expect(isProjectBlocked("my-app", { store: s, url: "u", apiKey: "k" })).toBe(true);
        expect(s.loadAccess).toHaveBeenCalledWith("my-app", { owner: OWNER });
    });

    it.each(["open", "member", null])("is false for %s", (access) => {
        expect(isProjectBlocked("my-app", { store: store(access), url: "u", apiKey: "k" })).toBe(false);
    });

    it("is false without a project and never throws", () => {
        // Arrange
        const boom = { ownerOf: () => OWNER, loadAccess: () => { throw new Error("disk"); } };

        // Act + Assert
        expect(isProjectBlocked("", { store: store("none") })).toBe(false);
        expect(isProjectBlocked("my-app", { store: boom, owner: OWNER })).toBe(false);
    });
});
