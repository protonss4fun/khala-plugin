"use strict";

// Hooks run as separate processes, often at the same time (two sessions ending together, a
// PreCompact next to a SessionEnd). These tests run real child processes against one store.

const { spawn } = require("child_process");
const fs = require("fs");
const os = require("os");
const path = require("path");

const { createLocalStore } = require("../hooks/local-store");

const STORE_MODULE = path.join(__dirname, "..", "hooks", "local-store.js");
const PROCESSES = 6;

/** Runs `script` in a fresh Node process with `baseDir` as argv[2]; resolves with its stdout. */
function runChild(script, baseDir) {
    return new Promise((resolve, reject) => {
        const child = spawn(process.execPath, ["-e", script, baseDir], { stdio: ["ignore", "pipe", "inherit"], env: process.env });
        let out = "";
        child.stdout.on("data", (chunk) => {
            out += chunk;
        });
        child.on("error", reject);
        child.on("exit", (code) => (code === 0 ? resolve(out) : reject(new Error(`child exited with ${code}`))));
    });
}

describe("local-store — concurrent processes", () => {
    let baseDir;

    beforeEach(() => {
        baseDir = fs.mkdtempSync(path.join(os.tmpdir(), "khala-store-concurrency-"));
    });

    afterEach(() => {
        fs.rmSync(baseDir, { recursive: true, force: true });
    });

    it("keeps every entry when several processes enqueue at the same time", async () => {
        // Arrange
        const script = `
            const { createLocalStore } = require(${JSON.stringify(STORE_MODULE)});
            const store = createLocalStore({ baseDir: process.argv[1] });
            for (let i = 0; i < 5; i += 1) store.enqueueIngest("khala", { sessionId: process.pid + "-" + i });
        `;

        // Act
        await Promise.all(Array.from({ length: PROCESSES }, () => runChild(script, baseDir)));

        // Assert
        const store = createLocalStore({ baseDir });
        expect(store.queueSize("khala")).toBe(PROCESSES * 5);
    });

    it("sends each entry once when several processes drain at the same time", async () => {
        // Arrange
        const store = createLocalStore({ baseDir });
        for (let i = 0; i < 4; i += 1) store.enqueueIngest("khala", { sessionId: `s${i}` });
        const script = `
            const { createLocalStore } = require(${JSON.stringify(STORE_MODULE)});
            const store = createLocalStore({ baseDir: process.argv[1] });
            const sent = [];
            store.drainQueue("khala", async (payload) => {
                sent.push(payload.sessionId);
                await new Promise((r) => setTimeout(r, 50));
                return true;
            }).then(() => process.stdout.write(JSON.stringify(sent)));
        `;

        // Act
        const outputs = await Promise.all(Array.from({ length: PROCESSES }, () => runChild(script, baseDir)));

        // Assert
        const sent = outputs.flatMap((out) => JSON.parse(out || "[]"));
        expect(sent.sort()).toEqual(["s0", "s1", "s2", "s3"]);
        expect(store.queueSize("khala")).toBe(0);
    });
});

describe("local-store — locks and ids", () => {
    let baseDir;

    beforeEach(() => {
        baseDir = fs.mkdtempSync(path.join(os.tmpdir(), "khala-store-locks-"));
    });

    afterEach(() => {
        fs.rmSync(baseDir, { recursive: true, force: true });
    });

    it("skips the drain while another process holds the drain lock", async () => {
        // Arrange
        const store = createLocalStore({ baseDir });
        store.enqueueIngest("khala", { sessionId: "s1" });
        fs.mkdirSync(path.join(baseDir, "khala", "drain.lock"));
        const send = jest.fn(async () => true);

        // Act
        const result = await store.drainQueue("khala", send);

        // Assert
        expect(send).not.toHaveBeenCalled();
        expect(result).toEqual({ sent: 0, remaining: 1 });
    });

    it("takes over a drain lock left behind by a dead process", async () => {
        // Arrange
        const store = createLocalStore({ baseDir });
        store.enqueueIngest("khala", { sessionId: "s1" });
        const lock = path.join(baseDir, "khala", "drain.lock");
        fs.mkdirSync(lock);
        const longAgo = (Date.now() - 11 * 60 * 1000) / 1000;
        fs.utimesSync(lock, longAgo, longAgo);

        // Act
        const result = await store.drainQueue("khala", async () => true);

        // Assert
        expect(result).toEqual({ sent: 1, remaining: 0 });
        expect(fs.existsSync(lock)).toBe(false);
    });

    it("does not enqueue while the write lock is held by a live process", () => {
        // Arrange
        const store = createLocalStore({ baseDir });
        store.enqueueIngest("khala", { sessionId: "s1" });
        fs.mkdirSync(path.join(baseDir, "khala", "queue.lock"));

        // Act
        const saved = store.enqueueIngest("khala", { sessionId: "s2" });

        // Assert
        expect(saved).toBe(false);
        expect(store.queueSize("khala")).toBe(1);
    });

    it("removes a sent entry from a queue written before ids existed", async () => {
        // Arrange
        const dir = path.join(baseDir, "khala");
        fs.mkdirSync(dir, { recursive: true });
        const legacy = [{ enqueuedAt: "2026-11-01T00:00:00.000Z", payload: { sessionId: "old" } }];
        fs.writeFileSync(path.join(dir, "queue.json"), JSON.stringify(legacy));
        const store = createLocalStore({ baseDir });

        // Act
        const result = await store.drainQueue("khala", async () => true);

        // Assert
        expect(result).toEqual({ sent: 1, remaining: 0 });
    });
});

describe("local-store — folders written before 0.6.0", () => {
    let home;

    beforeEach(() => {
        home = fs.mkdtempSync(path.join(os.tmpdir(), "khala-store-legacy-"));
    });

    afterEach(() => {
        fs.rmSync(home, { recursive: true, force: true });
    });

    it("moves a legacy project folder into projects/ on first use", () => {
        // Arrange
        fs.mkdirSync(path.join(home, "khala"));
        fs.writeFileSync(path.join(home, "khala", "queue.json"), JSON.stringify([{ id: "a", payload: { sessionId: "s1" } }]));
        const store = createLocalStore({ baseDir: path.join(home, "projects"), legacyDir: home });

        // Act
        const size = store.queueSize("khala");

        // Assert
        expect(size).toBe(1);
        expect(fs.existsSync(path.join(home, "projects", "khala", "queue.json"))).toBe(true);
        expect(fs.existsSync(path.join(home, "khala"))).toBe(false);
    });

    it.each(["bar", "tmp", "credentials"])("never treats the plugin's own %s folder as a project", (name) => {
        // Arrange
        fs.mkdirSync(path.join(home, name));
        fs.writeFileSync(path.join(home, name, "queue.json"), "[]");
        const store = createLocalStore({ baseDir: path.join(home, "projects"), legacyDir: home });

        // Act
        store.enqueueIngest(name, { sessionId: "s1" });

        // Assert
        expect(fs.existsSync(path.join(home, name, "queue.json"))).toBe(true);
        expect(store.queueSize(name)).toBe(1);
        expect(fs.existsSync(path.join(home, "projects", name, "queue.json"))).toBe(true);
    });
});
