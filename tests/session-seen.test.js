"use strict";

// Tests for the per-session state shared by the hooks (rule 05, AAA). The promise: remember what
// the session has already seen, by kind, without leaking between sessions — and never break a hook because of it.

const fs = require("fs");
const os = require("os");
const path = require("path");
const seen = require("../hooks/session-seen");

let dir;

beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "khala-seen-test-"));
});

afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
});

describe("session-seen — mark and query", () => {
    it("records several keys in one write, once each, and says no when it cannot write", () => {
        // Arrange
        seen.markSeen("s1", "k", "a", { dir });
        const writes = [];
        const writeFile = (file, text) => writes.push(text);
        const failing = () => {
            throw new Error("disk full");
        };

        // Act
        const wrote = seen.markAllSeen("s1", "k", ["b", "a", "b", 3], { dir, writeFile });
        const nothingNew = seen.markAllSeen("s1", "k", ["a"], { dir, writeFile });
        const failed = seen.markAllSeen("s1", "k", ["z"], { dir, writeFile: failing });

        // Assert
        expect(wrote).toBe(true);
        expect(nothingNew).toBe(true);
        expect(writes).toEqual([JSON.stringify(["a", "b", "3"])]);
        expect(failed).toBe(false);
    });

    it("remembers a key after markSeen, in the same session and kind", () => {
        // Arrange
        const opts = { dir };

        // Act
        const before = seen.hasSeen("s1", "memory-answer", "o1", opts);
        const wrote = seen.markSeen("s1", "memory-answer", "o1", opts);

        // Assert
        expect(before).toBe(false);
        expect(wrote).toBe(true);
        expect(seen.hasSeen("s1", "memory-answer", "o1", opts)).toBe(true);
    });

    it("isolates sessions and kinds", () => {
        seen.markSeen("s1", "memory-answer", "o1", { dir });
        expect(seen.hasSeen("s2", "memory-answer", "o1", { dir })).toBe(false);
        expect(seen.hasSeen("s1", "read-gate", "o1", { dir })).toBe(false);
    });

    it("is idempotent — marking twice keeps one entry", () => {
        seen.markSeen("s1", "k", "a", { dir });
        seen.markSeen("s1", "k", "a", { dir });
        seen.markSeen("s1", "k", "b", { dir });
        expect(seen.loadSeen("s1", "k", { dir })).toEqual(["a", "b"]);
    });

    it("writes the state file readable only by the owner (0600)", () => {
        seen.markSeen("s1", "k", "a", { dir });
        const mode = fs.statSync(seen.seenPath("s1", "k", dir)).mode & 0o777;
        expect(mode).toBe(0o600);
    });

    it("tightens an existing, more open file to 0600", () => {
        const file = seen.seenPath("s1", "k", dir);
        fs.writeFileSync(file, "[]", { mode: 0o644 });
        fs.chmodSync(file, 0o644);
        seen.markSeen("s1", "k", "a", { dir });
        expect(fs.statSync(file).mode & 0o777).toBe(0o600);
    });
});

describe("session-seen — tolerance", () => {
    it.each([
        ["missing", null],
        ["corrupted", "{not json"],
        ["not a list", JSON.stringify({ a: 1 })],
    ])("treats a %s file as nothing seen, and recovers on the next mark", (_label, content) => {
        // Arrange
        const file = seen.seenPath("s1", "k", dir);
        if (content !== null) fs.writeFileSync(file, content);

        // Act
        const before = seen.hasSeen("s1", "k", "a", { dir });
        seen.markSeen("s1", "k", "a", { dir });

        // Assert
        expect(before).toBe(false);
        expect(JSON.parse(fs.readFileSync(file, "utf8"))).toEqual(["a"]);
    });

    it("ignores non-string entries a foreign writer left behind", () => {
        fs.writeFileSync(seen.seenPath("s1", "k", dir), JSON.stringify(["a", 1, null, { x: 1 }]));
        expect(seen.loadSeen("s1", "k", { dir })).toEqual(["a"]);
    });

    it("never throws when the state cannot be written, and reports it", () => {
        const opts = { dir, writeFile: () => { throw new Error("EACCES"); } };
        expect(seen.markSeen("s1", "k", "a", opts)).toBe(false);
        expect(seen.hasSeen("s1", "k", "a", opts)).toBe(false);
    });

    it("never throws when the directory does not exist", () => {
        const opts = { dir: path.join(dir, "nope", "deeper") };
        expect(seen.markSeen("s1", "k", "a", opts)).toBe(false);
        expect(seen.hasSeen("s1", "k", "a", opts)).toBe(false);
    });
});

describe("session-seen — file name", () => {
    it("keeps the session id from escaping the directory", () => {
        const file = seen.seenPath("../../etc/passwd", "k", dir);
        expect(path.dirname(file)).toBe(dir);
        expect(path.basename(file)).toBe("khala-k-______etc_passwd.json");
    });

    it("uses a fallback when the session id is missing, and the private scratch directory by default", () => {
        expect(path.basename(seen.seenPath(undefined, "read-gate", dir))).toBe("khala-read-gate-nosession.json");
        expect(path.dirname(seen.seenPath("s1", "k"))).toBe(path.join(path.dirname(process.env.KHALA_CREDENTIALS_FILE), "tmp"));
    });

    it("creates the private scratch directory as 0700 on the first write", () => {
        // Arrange
        const privateDir = path.dirname(seen.seenPath("s-private", "k"));
        fs.rmSync(privateDir, { recursive: true, force: true });

        // Act
        const saved = seen.markSeen("s-private", "k", "a");

        // Assert
        expect(saved).toBe(true);
        expect(fs.statSync(privateDir).mode & 0o777).toBe(0o700);
        expect(seen.hasSeen("s-private", "k", "a")).toBe(true);
    });
});

describe("session-seen — count per key (repeated error)", () => {
    const memory = () => {
        const store = {};
        return {
            store,
            opts: {
                dir: "/tmp/state",
                readFile: (p) => {
                    if (!(p in store)) throw new Error("ENOENT");
                    return store[p];
                },
                writeFile: (p, text) => { store[p] = text; },
            },
        };
    };

    it("counts each key and keeps the latest data with it", () => {
        // Arrange
        const { opts } = memory();

        // Act
        const first = seen.bumpCount("s1", "error-recall", "abc", { sample: "erro A" }, opts);
        const second = seen.bumpCount("s1", "error-recall", "abc", { sample: "erro A" }, opts);
        const other = seen.bumpCount("s1", "error-recall", "def", { sample: "erro B" }, opts);

        // Assert
        expect([first, second, other]).toEqual([1, 2, 1]);
        expect(seen.loadCounts("s1", "error-recall", opts)).toEqual({
            abc: { count: 2, sample: "erro A" },
            def: { count: 1, sample: "erro B" },
        });
    });

    it("returns 0 and never throws when it cannot write", () => {
        const { opts } = memory();
        const broken = { ...opts, writeFile: () => { throw new Error("EACCES"); } };
        expect(seen.bumpCount("s1", "error-recall", "abc", {}, broken)).toBe(0);
    });

    it("treats a missing, corrupted or non-object file as no counts", () => {
        const { store, opts } = memory();
        expect(seen.loadCounts("s1", "error-recall", opts)).toEqual({});
        store[seen.seenPath("s1", "error-recall", "/tmp/state")] = "[1,2]";
        expect(seen.loadCounts("s1", "error-recall", opts)).toEqual({});
        store[seen.seenPath("s1", "error-recall", "/tmp/state")] = "{nope";
        expect(seen.loadCounts("s1", "error-recall", opts)).toEqual({});
        expect(seen.bumpCount("s1", "error-recall", "abc", {}, opts)).toBe(1);
    });
});
