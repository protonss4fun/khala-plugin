"use strict";

// Tests for Khala's local copy (hooks/local-store.js). What is locked down here:
//   · the stored digest comes back with its date, and disappears past the maximum age;
//   · the retry queue is FIFO, the drain stops at the first error and removes only what was accepted;
//   · a corrupt file brings nothing down (and a bad queue is set aside, not deleted);
//   · 0600/0700 permissions and no secret on disk.
//
// Everything in a temporary directory (injected `baseDir`) — nothing touches the real `~/.khala`.

const fs = require("fs");
const os = require("os");
const path = require("path");

const { createLocalStore, safeProjectDir } = require("../hooks/local-store");

const DAY_MS = 24 * 60 * 60 * 1000;
const T0 = Date.parse("2026-10-20T12:00:00.000Z");

function makeStore(clock = { t: T0 }) {
    const baseDir = fs.mkdtempSync(path.join(os.tmpdir(), "khala-local-store-"));
    const store = createLocalStore({ baseDir, now: () => clock.t });
    return { store, baseDir, clock };
}

const modeOf = (p) => fs.statSync(p).mode & 0o777;

describe("digest — the latest copy, with its date", () => {
    it("saves and loads the digest with its date", () => {
        // Arrange
        const { store } = makeStore();
        const observations = [{ title: "Decision A" }, { title: "Bug B" }];

        // Act
        expect(store.saveDigest("khala", observations)).toBe(true);
        const loaded = store.loadDigest("khala");

        // Assert
        expect(loaded).toEqual({ savedAt: "2026-10-20T12:00:00.000Z", ageMs: 0, observations });
    });

    it("returns the copy while it is within maxAgeDays and null after", () => {
        const { store, clock } = makeStore();
        store.saveDigest("khala", [{ title: "A" }]);

        clock.t = T0 + 6 * DAY_MS;
        expect(store.loadDigest("khala").ageMs).toBe(6 * DAY_MS);

        clock.t = T0 + 8 * DAY_MS;
        expect(store.loadDigest("khala")).toBeNull();
        expect(store.loadDigest("khala", { maxAgeDays: 10 }).observations).toEqual([{ title: "A" }]);
    });

    it("returns null with no copy, for another project, or for a corrupted file", () => {
        const { store, baseDir } = makeStore();
        expect(store.loadDigest("khala")).toBeNull();

        store.saveDigest("khala", [{ title: "A" }]);
        expect(store.loadDigest("outro")).toBeNull();

        fs.writeFileSync(path.join(baseDir, "khala", "digest.json"), "{quebrado");
        expect(store.loadDigest("khala")).toBeNull();
        fs.writeFileSync(path.join(baseDir, "khala", "digest.json"), JSON.stringify({ savedAt: "lixo", observations: [] }));
        expect(store.loadDigest("khala")).toBeNull();
    });

    it("overwrites the previous copy (keeps only the last one)", () => {
        const { store, clock } = makeStore();
        store.saveDigest("khala", [{ title: "velho" }]);
        clock.t = T0 + 1000;
        store.saveDigest("khala", [{ title: "novo" }]);
        expect(store.loadDigest("khala").observations).toEqual([{ title: "novo" }]);
    });
});

describe("permissions and secrets", () => {
    it("creates the project dir with 0700 and the files with 0600", () => {
        const { store, baseDir } = makeStore();
        store.saveDigest("khala", []);
        store.enqueueIngest("khala", { projectId: "khala", observations: [] });

        expect(modeOf(path.join(baseDir, "khala"))).toBe(0o700);
        expect(modeOf(path.join(baseDir, "khala", "digest.json"))).toBe(0o600);
        expect(modeOf(path.join(baseDir, "khala", "queue.json"))).toBe(0o600);
    });

    it("tightens a project dir that already existed with loose permissions", () => {
        const { store, baseDir } = makeStore();
        fs.mkdirSync(path.join(baseDir, "khala"), { mode: 0o755 });
        store.saveDigest("khala", []);
        expect(modeOf(path.join(baseDir, "khala"))).toBe(0o700);
    });

    it("never writes the API key or the URL to the queue", () => {
        const { store, baseDir } = makeStore();
        store.enqueueIngest("khala", { apiKey: "p4f_live_SEGREDO", url: "http://localhost:5001", projectId: "khala", observations: [{ title: "A" }], sessionId: "s1" });

        const text = fs.readFileSync(path.join(baseDir, "khala", "queue.json"), "utf8");
        expect(text).not.toContain("p4f_live_SEGREDO");
        expect(text).not.toContain("localhost:5001");
        expect(JSON.parse(text)[0].payload).toEqual({ projectId: "khala", observations: [{ title: "A" }], sessionId: "s1" });
    });

    it("refuses a projectId that would escape the base dir", () => {
        const { store, baseDir } = makeStore();
        expect(safeProjectDir("..")).toBe("");
        expect(safeProjectDir("core@beta")).not.toBe(safeProjectDir("core_beta"));
        expect(safeProjectDir("../../etc")).toBe(".._.._etc");
        expect(store.saveDigest("..", [])).toBe(false);
        expect(store.saveDigest("", [])).toBe(false);
        store.saveDigest("../fora", []);
        expect(fs.readdirSync(baseDir)).toEqual([".._fora"]);
    });
});

describe("retry queue", () => {
    const payload = (n) => ({ projectId: "khala", observations: [{ title: `obs ${n}` }], sessionId: `s${n}` });

    it("drains in FIFO order and empties the queue when everything is accepted", async () => {
        // Arrange
        const { store, baseDir } = makeStore();
        [1, 2, 3].forEach((n) => store.enqueueIngest("khala", payload(n)));
        const seen = [];

        // Act
        const result = await store.drainQueue("khala", async (p) => {
            seen.push(p.sessionId);
            return true;
        });

        // Assert
        expect(seen).toEqual(["s1", "s2", "s3"]);
        expect(result).toEqual({ sent: 3, remaining: 0 });
        expect(store.queueSize("khala")).toBe(0);
        expect(fs.existsSync(path.join(baseDir, "khala", "queue.json"))).toBe(false);
    });

    it("stops at the first error and keeps the rest in the same order (partial drain)", async () => {
        const { store } = makeStore();
        [1, 2, 3, 4].forEach((n) => store.enqueueIngest("khala", payload(n)));
        const seen = [];

        const result = await store.drainQueue("khala", async (p) => {
            seen.push(p.sessionId);
            if (p.sessionId === "s3") throw new Error("ECONNREFUSED");
            return true;
        });

        // s4 is not even tried: the order of the sessions is kept
        expect(seen).toEqual(["s1", "s2", "s3"]);
        expect(result).toEqual({ sent: 2, remaining: 2 });

        const rest = [];
        await store.drainQueue("khala", async (p) => rest.push(p.sessionId) > 0);
        expect(rest).toEqual(["s3", "s4"]);
    });

    it("a false answer also stops the drain and removes nothing", async () => {
        const { store } = makeStore();
        [1, 2].forEach((n) => store.enqueueIngest("khala", payload(n)));
        const send = jest.fn(async () => false);

        expect(await store.drainQueue("khala", send)).toEqual({ sent: 0, remaining: 2 });
        expect(send).toHaveBeenCalledTimes(1);
        expect(store.queueSize("khala")).toBe(2);
    });

    it("keeps what was enqueued while the drain was sending", async () => {
        const { store } = makeStore();
        store.enqueueIngest("khala", payload(1));
        await store.drainQueue("khala", async () => {
            store.enqueueIngest("khala", payload(2));
            return true;
        });
        const left = [];
        await store.drainQueue("khala", async (p) => left.push(p.sessionId) > 0);
        expect(left).toEqual(["s2"]);
    });

    it("an empty or missing queue drains to nothing without calling send", async () => {
        const { store } = makeStore();
        const send = jest.fn();
        expect(await store.drainQueue("khala", send)).toEqual({ sent: 0, remaining: 0 });
        expect(send).not.toHaveBeenCalled();
    });

    it("a corrupted queue is set aside (not deleted) and the queue starts over", async () => {
        // Arrange
        const { store, baseDir } = makeStore();
        const dir = path.join(baseDir, "khala");
        fs.mkdirSync(dir, { recursive: true });
        fs.writeFileSync(path.join(dir, "queue.json"), "[{quebrado");

        // Act
        expect(store.queueSize("khala")).toBe(0);
        expect(store.enqueueIngest("khala", payload(1))).toBe(true);

        // Assert — the bad copy is set aside for whoever wants to salvage something from it
        expect(fs.readdirSync(dir).some((f) => f.startsWith("queue.json.corrupt-"))).toBe(true);
        expect(store.queueSize("khala")).toBe(1);
    });

    it("caps the queue, dropping the oldest entries", () => {
        const { store } = makeStore();
        const { MAX_QUEUE_ENTRIES } = require("../hooks/local-store");
        for (let n = 0; n < MAX_QUEUE_ENTRIES + 5; n += 1) store.enqueueIngest("khala", payload(n));
        expect(store.queueSize("khala")).toBe(MAX_QUEUE_ENTRIES);
    });

    it("never throws when the base dir cannot be written", async () => {
        const blocker = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "khala-ro-")), "blocker-file");
        fs.writeFileSync(blocker, "not a directory");
        const store = createLocalStore({ baseDir: blocker });

        expect(store.enqueueIngest("khala", payload(1))).toBe(false);
        expect(store.saveDigest("khala", [])).toBe(false);
        expect(store.loadDigest("khala")).toBeNull();
        await expect(store.drainQueue("khala", async () => true)).resolves.toEqual({ sent: 0, remaining: 0 });
    });
});

describe("copy owner — an account never reads or resends what belongs to another", () => {
    const { ownerOf } = require("../hooks/local-store");
    const A = ownerOf({ url: "http://localhost:5001", apiKey: "p4f_live_a" });
    const B = ownerOf({ url: "http://localhost:5001", apiKey: "p4f_live_b" });

    it("ownerOf is a sha256 of url + key: stable, per account, and never the key itself", () => {
        expect(A).toMatch(/^[0-9a-f]{64}$/);
        expect(ownerOf({ url: "http://localhost:5001/", apiKey: "p4f_live_a" })).toBe(A);
        expect(B).not.toBe(A);
        expect(A).not.toContain("p4f_live_a");
    });

    it("loadDigest returns the copy only to the account that saved it", () => {
        // Arrange
        const { store } = makeStore();
        store.saveDigest("khala", [{ title: "of tenant A" }], { owner: A });

        // Act + Assert
        expect(store.loadDigest("khala", { owner: A }).observations).toEqual([{ title: "of tenant A" }]);
        expect(store.loadDigest("khala", { owner: B })).toBeNull();
    });

    it("never writes the key to the digest file, only the fingerprint", () => {
        const { store, baseDir } = makeStore();
        store.saveDigest("khala", [{ title: "X" }], { owner: A });
        const raw = fs.readFileSync(path.join(baseDir, "khala", "digest.json"), "utf8");
        expect(raw).toContain(A);
        expect(raw).not.toContain("p4f_live_a");
    });

    it("clearDigest removes the copy (revoked key)", () => {
        const { store } = makeStore();
        store.saveDigest("khala", [{ title: "X" }], { owner: A });
        expect(store.clearDigest("khala")).toBe(true);
        expect(store.loadDigest("khala", { owner: A })).toBeNull();
    });

    it("clearDigest with an owner removes that account's copy", () => {
        // Arrange
        const { store } = makeStore();
        store.saveDigest("khala", [{ title: "X" }], { owner: A });

        // Act
        const cleared = store.clearDigest("khala", { owner: A });

        // Assert
        expect(cleared).toBe(true);
        expect(store.loadDigest("khala", { owner: A })).toBeNull();
    });

    it("clearDigest with an owner and no copy reports nothing left", () => {
        // Arrange
        const { store } = makeStore();

        // Act + Assert
        expect(store.clearDigest("khala", { owner: A })).toBe(true);
    });

    it("clearDigest with an owner removes a corrupt copy", () => {
        // Arrange
        const { store, baseDir } = makeStore();
        store.saveDigest("khala", [{ title: "X" }], { owner: A });
        const file = path.join(baseDir, "khala", "digest.json");
        fs.writeFileSync(file, "{not json");

        // Act
        const cleared = store.clearDigest("khala", { owner: B });

        // Assert
        expect(cleared).toBe(true);
        expect(fs.existsSync(file)).toBe(false);
    });

    it("clearDigest with an owner keeps another account's copy (a key refused elsewhere)", () => {
        // Arrange
        const { store } = makeStore();
        store.saveDigest("khala", [{ title: "X" }], { owner: A });

        // Act
        const cleared = store.clearDigest("khala", { owner: B });

        // Assert
        expect(cleared).toBe(true);
        expect(store.loadDigest("khala", { owner: A })).not.toBeNull();
    });

    it("drains only the entries of the current account and keeps the others in order", async () => {
        // Arrange
        const { store } = makeStore();
        store.enqueueIngest("khala", { sessionId: "a1" }, { owner: A });
        store.enqueueIngest("khala", { sessionId: "b1" }, { owner: B });
        store.enqueueIngest("khala", { sessionId: "a2" }, { owner: A });
        const sent = [];

        // Act
        const result = await store.drainQueue("khala", async (p) => sent.push(p.sessionId) > 0, { owner: A });

        // Assert
        expect(sent).toEqual(["a1", "a2"]);
        expect(result).toEqual({ sent: 2, remaining: 1 });
        const left = [];
        await store.drainQueue("khala", async (p) => left.push(p.sessionId) > 0, { owner: B });
        expect(left).toEqual(["b1"]);
    });

    it("an entry with no owner (written before this change) is never sent under an owner", async () => {
        const { store } = makeStore();
        store.enqueueIngest("khala", { sessionId: "legado" });
        const sent = [];
        await store.drainQueue("khala", async (p) => sent.push(p.sessionId) > 0, { owner: A });
        expect(sent).toEqual([]);
        expect(store.queueSize("khala")).toBe(1);
    });
});

describe("a missing owner never sees what belongs to an account (fail-closed)", () => {
    const { ownerOf } = require("../hooks/local-store");
    const A = ownerOf({ url: "http://localhost:5001", apiKey: "p4f_live_a" });

    it("loadDigest without owner does not return a copy saved by an account", () => {
        const { store } = makeStore();
        store.saveDigest("khala", [{ title: "X" }], { owner: A });
        expect(store.loadDigest("khala")).toBeNull();
    });

    it("drainQueue without owner does not send an account's entries", async () => {
        const { store } = makeStore();
        store.enqueueIngest("khala", { sessionId: "a1" }, { owner: A });
        const sent = [];
        await store.drainQueue("khala", async (p) => sent.push(p.sessionId) > 0);
        expect(sent).toEqual([]);
    });
});

describe("access — what the API said about the project for this account", () => {
    it("saves and loads the access of the account", () => {
        // Arrange
        const { store } = makeStore();

        // Act
        const saved = store.saveAccess("khala", "none", { owner: "o1" });

        // Assert
        expect(saved).toBe(true);
        expect(store.loadAccess("khala", { owner: "o1" })).toBe("none");
    });

    it("never shows another account's access (fail-closed)", () => {
        const { store } = makeStore();
        store.saveAccess("khala", "none", { owner: "o1" });

        expect(store.loadAccess("khala", { owner: "o2" })).toBeNull();
        expect(store.loadAccess("khala")).toBeNull();
    });

    it("rejects an unknown value and answers null for missing or corrupt files", () => {
        // Arrange
        const { store, baseDir } = makeStore();

        // Act + Assert
        expect(store.saveAccess("khala", "admin", { owner: "o1" })).toBe(false);
        expect(store.loadAccess("khala", { owner: "o1" })).toBeNull();
        fs.mkdirSync(path.join(baseDir, "khala"), { recursive: true });
        fs.writeFileSync(path.join(baseDir, "khala", "access.json"), "{not json");
        expect(store.loadAccess("khala", { owner: "o1" })).toBeNull();
    });

    it("clearAccess deletes only this account's entry, and the file once no entry is left", () => {
        // Arrange
        const { store, baseDir } = makeStore();
        store.saveAccess("khala", "none", { owner: "A" });
        store.saveAccess("khala", "none", { owner: "B" });

        // Act
        const first = store.clearAccess("khala", { owner: "A" });

        // Assert
        expect(first).toBe(true);
        expect(store.loadAccess("khala", { owner: "A" })).toBeNull();
        expect(store.loadAccess("khala", { owner: "B" })).toBe("none");

        // Act
        store.clearAccess("khala", { owner: "B" });

        // Assert
        expect(fs.existsSync(path.join(baseDir, "khala", "access.json"))).toBe(false);
    });

    it("clearAccess with nothing saved, or on an invalid project, is harmless", () => {
        const { store } = makeStore();

        expect(store.clearAccess("never-seen", { owner: "A" })).toBe(true);
        expect(store.clearAccess("", { owner: "A" })).toBe(false);
    });

    it("writes with 0600", () => {
        const { store, baseDir } = makeStore();
        store.saveAccess("khala", "member", { owner: "o1" });

        expect(modeOf(path.join(baseDir, "khala", "access.json"))).toBe(0o600);
    });

    it("forgetProject deletes the digest and the queue but keeps the access", () => {
        // Arrange
        const { store, baseDir } = makeStore();
        store.saveDigest("khala", [{ title: "A" }], { owner: "o1" });
        store.enqueueIngest("khala", { projectId: "khala", observations: [] }, { owner: "o1" });
        store.saveAccess("khala", "none", { owner: "o1" });

        // Act
        const done = store.forgetProject("khala", { owner: "o1" });

        // Assert
        expect(done).toBe(true);
        expect(store.loadDigest("khala", { owner: "o1" })).toBeNull();
        expect(store.queueSize("khala")).toBe(0);
        expect(fs.existsSync(path.join(baseDir, "khala", "queue.json"))).toBe(false);
        expect(store.loadAccess("khala", { owner: "o1" })).toBe("none");
    });

    it("forgetProject deletes this account's open work and keeps the other account's", () => {
        // Arrange
        const { store, baseDir } = makeStore();
        store.updateWork("khala", () => ({ sessions: { a: {} } }), { owner: "A" });
        store.updateWork("khala", () => ({ sessions: { b: {} } }), { owner: "B" });
        expect(modeOf(path.join(baseDir, "khala", "work.json"))).toBe(0o600);

        // Act
        store.forgetProject("khala", { owner: "A" });

        // Assert
        expect(store.loadWork("khala", { owner: "A" })).toBeNull();
        expect(store.loadWork("khala", { owner: "B" }).sessions).toEqual({ b: {} });
    });

    it("forgetProject deletes the corrupt queues that carry this account's owner and keeps the others", () => {
        // Arrange
        const { store, baseDir } = makeStore();
        store.saveAccess("khala", "none", { owner: "A" });
        const dir = path.join(baseDir, "khala");
        const mine = path.join(dir, "queue.json.corrupt-1");
        const theirs = path.join(dir, "queue.json.corrupt-2");
        fs.writeFileSync(mine, '[{"owner":"A","payload":{"observations":[SECRET]}, broken');
        fs.writeFileSync(theirs, '[{"owner":"B","payload":{}}, broken');

        // Act
        store.forgetProject("khala", { owner: "A" });

        // Assert
        expect(fs.existsSync(mine)).toBe(false);
        expect(fs.existsSync(theirs)).toBe(true);
    });

    it("forgetProject keeps a corrupt queue that also names an account with an access entry (mixed)", () => {
        // Arrange
        const { store, baseDir } = makeStore();
        store.saveAccess("khala", "none", { owner: "A" });
        store.saveAccess("khala", "open", { owner: "B" });
        const mixed = path.join(baseDir, "khala", "queue.json.corrupt-1");
        fs.writeFileSync(mixed, '[{"owner":"A","payload":{}},{"owner":"B","payload":{}}, broken');

        // Act
        store.forgetProject("khala", { owner: "A" });

        // Assert — a corrupt file cannot be split: B's entries are not deleted along with A's
        expect(fs.existsSync(mixed)).toBe(true);
    });

    it("two blocked accounts: the mixed corrupt queue goes once either forgets the project", () => {
        // Arrange — B's entry is "none": B keeps no data in the project, so B is no keeper
        const { store, baseDir } = makeStore();
        store.saveAccess("khala", "none", { owner: "A" });
        store.saveAccess("khala", "none", { owner: "B" });
        store.saveDigest("khala", [{ title: "B digest" }], { owner: "B" });
        const mixed = path.join(baseDir, "khala", "queue.json.corrupt-1");
        fs.writeFileSync(mixed, '[{"owner":"A","payload":{}},{"owner":"B","payload":{}}, broken');

        // Act
        store.forgetProject("khala", { owner: "A" });

        // Assert
        expect(fs.existsSync(mixed)).toBe(false);
        expect(fs.existsSync(path.join(baseDir, "khala", "digest.json"))).toBe(false);
        expect(store.loadAccess("khala", { owner: "B" })).toBe("none");
    });

    it("forgetProject sweeps only the corrupt-* files: a file that only mentions the owner stays", () => {
        // Arrange
        const { store, baseDir } = makeStore();
        store.saveAccess("khala", "none", { owner: "A" });
        const other = path.join(baseDir, "khala", "notes.json");
        fs.writeFileSync(other, '{"owner":"A"}');

        // Act
        store.forgetProject("khala", { owner: "A" });

        // Assert
        expect(fs.existsSync(other)).toBe(true);
    });

    it("forgetProject also deletes the digest and queue entries of a stale owner (no access entry)", () => {
        // Arrange — S is an old key of the same machine: it has data, but no entry in access.json
        const { store, baseDir } = makeStore();
        store.enqueueIngest("khala", { n: "s" }, { owner: "S" });
        store.enqueueIngest("khala", { n: "b" }, { owner: "B" });
        store.saveDigest("khala", [{ title: "S digest" }], { owner: "S" });
        const staleCorrupt = path.join(baseDir, "khala", "queue.json.corrupt-1");
        fs.writeFileSync(staleCorrupt, '[{"owner":"S","payload":{}}, broken');
        store.saveAccess("khala", "open", { owner: "B" });
        store.saveAccess("khala", "none", { owner: "A" });

        // Act
        store.forgetProject("khala", { owner: "A" });

        // Assert
        expect(fs.existsSync(path.join(baseDir, "khala", "digest.json"))).toBe(false);
        const left = JSON.parse(fs.readFileSync(path.join(baseDir, "khala", "queue.json"), "utf8"));
        expect(left.map((entry) => entry.owner)).toEqual(["B"]);
        expect(fs.existsSync(staleCorrupt)).toBe(true); // it does not name A: not this sweep's to delete
    });

    it("forgetProject keeps the digest of another owner that HAS an access entry", () => {
        // Arrange
        const { store } = makeStore();
        store.saveDigest("khala", [{ title: "B digest" }], { owner: "B" });
        store.saveAccess("khala", "member", { owner: "B" });
        store.saveAccess("khala", "none", { owner: "A" });

        // Act
        store.forgetProject("khala", { owner: "A" });

        // Assert
        expect(store.loadDigest("khala", { owner: "B" }).observations).toEqual([{ title: "B digest" }]);
    });

    it.each([
        ["corrupt", "{not json"],
        ["without an owner", JSON.stringify({ savedAt: "2026-10-20T12:00:00.000Z", observations: [{ title: "legacy" }] })],
    ])("forgetProject deletes a digest that is %s", (_label, text) => {
        // Arrange
        const { store, baseDir } = makeStore();
        store.saveAccess("khala", "none", { owner: "A" });
        const file = path.join(baseDir, "khala", "digest.json");
        fs.writeFileSync(file, text);

        // Act
        store.forgetProject("khala", { owner: "A" });

        // Assert
        expect(fs.existsSync(file)).toBe(false);
    });

    it("forgetProject with an unreadable access.json deletes only this account's data", () => {
        // Arrange
        const { store, baseDir } = makeStore();
        store.enqueueIngest("khala", { n: "s" }, { owner: "S" });
        store.saveDigest("khala", [{ title: "S digest" }], { owner: "S" });
        fs.writeFileSync(path.join(baseDir, "khala", "access.json"), "{not json");

        // Act
        store.forgetProject("khala", { owner: "A" });

        // Assert — no list of accounts to tell a stale owner from a live one: S stays
        expect(store.loadDigest("khala", { owner: "S" })).not.toBeNull();
        expect(store.queueSize("khala")).toBe(1);
    });

    it("forgetProject without an owner sweeps no corrupt queue", () => {
        // Arrange
        const { store, baseDir } = makeStore();
        store.saveAccess("khala", "none", { owner: "A" });
        const file = path.join(baseDir, "khala", "queue.json.corrupt-1");
        fs.writeFileSync(file, '[{"owner":"A"}, broken');

        // Act
        store.forgetProject("khala", {});

        // Assert
        expect(fs.existsSync(file)).toBe(true);
    });

    it("forgetProject on an unknown or invalid project is harmless", () => {
        const { store } = makeStore();

        expect(store.forgetProject("never-seen", { owner: "o1" })).toBe(true);
        expect(store.forgetProject("", { owner: "o1" })).toBe(false);
    });

    it("two accounts on the same project: A none and B open keep their own access", () => {
        // Arrange
        const { store } = makeStore();

        // Act
        store.saveAccess("khala", "none", { owner: "A" });
        store.saveAccess("khala", "open", { owner: "B" });

        // Assert
        expect(store.loadAccess("khala", { owner: "A" })).toBe("none");
        expect(store.loadAccess("khala", { owner: "B" })).toBe("open");
    });

    it("forgetProject for A keeps B's queue entries and B's digest", async () => {
        // Arrange
        const { store } = makeStore();
        store.enqueueIngest("khala", { n: "a" }, { owner: "A" });
        store.enqueueIngest("khala", { n: "b" }, { owner: "B" });
        store.saveDigest("khala", [{ title: "B digest" }], { owner: "B" });

        // Act
        store.forgetProject("khala", { owner: "A" });

        // Assert
        const sent = [];
        await store.drainQueue("khala", async (payload) => (sent.push(payload), true), { owner: "B" });
        expect(sent).toEqual([{ n: "b" }]);
        expect(store.queueSize("khala")).toBe(0);
        expect(store.loadDigest("khala", { owner: "B" }).observations).toEqual([{ title: "B digest" }]);
    });

    it("forgetProject for A removes A's queue entries and A's digest", () => {
        // Arrange
        const { store } = makeStore();
        store.enqueueIngest("khala", { n: "a" }, { owner: "A" });
        store.saveDigest("khala", [{ title: "A" }], { owner: "A" });

        // Act
        store.forgetProject("khala", { owner: "A" });

        // Assert
        expect(store.queueSize("khala")).toBe(0);
        expect(store.loadDigest("khala", { owner: "A" })).toBeNull();
    });
});
