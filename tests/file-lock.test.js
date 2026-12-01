"use strict";

const { spawn } = require("child_process");
const fs = require("fs");
const os = require("os");
const path = require("path");

const { tryLock, unlock, touch, withLock, STALE_MS } = require("../hooks/file-lock");
const barState = require("../hooks/bar-state");

describe("file-lock", () => {
    let dir;

    beforeEach(() => {
        dir = fs.mkdtempSync(path.join(os.tmpdir(), "khala-file-lock-"));
    });

    afterEach(() => {
        fs.rmSync(dir, { recursive: true, force: true });
    });

    it("lets only one holder take the lock until it is released", () => {
        // Arrange
        const lock = path.join(dir, "a.lock");

        // Act
        const first = tryLock(lock);
        const second = tryLock(lock);
        unlock(lock);
        const third = tryLock(lock);

        // Assert
        expect([first, second, third]).toEqual([true, false, true]);
    });

    it("takes over a stale lock", () => {
        // Arrange
        const lock = path.join(dir, "a.lock");
        fs.mkdirSync(lock);
        const longAgo = (Date.now() - STALE_MS - 1000) / 1000;
        fs.utimesSync(lock, longAgo, longAgo);

        // Act / Assert
        expect(tryLock(lock)).toBe(true);
    });

    it("never removes a lock that another process took over", () => {
        // Arrange
        const lock = path.join(dir, "a.lock");
        tryLock(lock);
        fs.writeFileSync(path.join(lock, "owner"), "someone-else");

        // Act
        unlock(lock);

        // Assert
        expect(fs.existsSync(lock)).toBe(true);
    });

    it("leaves no renamed leftovers after taking over a stale lock", () => {
        // Arrange
        const lock = path.join(dir, "a.lock");
        fs.mkdirSync(lock);
        const longAgo = (Date.now() - STALE_MS - 1000) / 1000;
        fs.utimesSync(lock, longAgo, longAgo);

        // Act
        tryLock(lock);
        unlock(lock);

        // Assert
        expect(fs.readdirSync(dir)).toEqual([]);
    });

    it("a renewed lock is not taken over", () => {
        // Arrange
        const lock = path.join(dir, "a.lock");
        fs.mkdirSync(lock);
        const longAgo = (Date.now() - STALE_MS - 1000) / 1000;
        fs.utimesSync(lock, longAgo, longAgo);

        // Act
        touch(lock);

        // Assert
        expect(tryLock(lock)).toBe(false);
    });

    it("releases the lock even when the work throws", () => {
        // Arrange
        const lock = path.join(dir, "a.lock");

        // Act
        expect(() => withLock(lock, () => { throw new Error("boom"); })).toThrow("boom");

        // Assert
        expect(fs.existsSync(lock)).toBe(false);
    });

    it("gives up after the wait time when the lock stays held", () => {
        // Arrange
        const lock = path.join(dir, "a.lock");
        fs.mkdirSync(lock);

        // Act / Assert
        expect(() => withLock(lock, () => 1, { waitMs: 50 })).toThrow("lock timeout");
    });

    it("rethrows errors other than an existing lock", () => {
        // Arrange
        const lock = path.join(dir, "missing", "a.lock");

        // Act / Assert
        expect(() => tryLock(lock)).toThrow();
    });
});

describe("bar-state — parallel hooks", () => {
    it("counts every saved read when several processes record at the same time", async () => {
        // Arrange
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), "khala-bar-parallel-"));
        const module = path.join(__dirname, "..", "hooks", "bar-state.js");
        const script = `require(${JSON.stringify(module)}).recordSaved("s1", { tokens: 10 }, { dir: process.argv[1] });`;
        const run = () =>
            new Promise((resolve, reject) => {
                const child = spawn(process.execPath, ["-e", script, dir], { stdio: "inherit", env: process.env });
                child.on("error", reject);
                child.on("exit", resolve);
            });

        // Act
        await Promise.all(Array.from({ length: 8 }, run));

        // Assert
        expect(barState.load("s1", { dir }).saved).toEqual({ tokens: 80, reads: 8 });
        fs.rmSync(dir, { recursive: true, force: true });
    });
});
