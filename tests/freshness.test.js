"use strict";

// Testes de hooks/freshness.js (rule 05, AAA): o frescor por arquivo que decide o que pode
// ir ao modelo. `stat` é injetado — nenhum arquivo real é lido, exceto no caso do `fs` real.

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { checkFreshness, classifyFreshness, citedFiles } = require("../hooks/freshness");

const ROOT = "/repo";
const CREATED = "2026-10-19T12:00:00.000Z";
const CREATED_MS = Date.parse(CREATED);

/** `stat` falso a partir de um mapa caminho absoluto → mtime; ausente lança ENOENT. */
function fakeStat(mtimes) {
    return (abs) => {
        if (!Object.prototype.hasOwnProperty.call(mtimes, abs)) {
            const error = new Error(`ENOENT: ${abs}`);
            error.code = "ENOENT";
            throw error;
        }
        return { mtimeMs: mtimes[abs] };
    };
}

describe("checkFreshness — fresh / stale / unverifiable", () => {
    it("fresh: every cited file exists and changed before (or at) the observation", () => {
        const stat = fakeStat({ "/repo/src/a.js": CREATED_MS - 1000, "/repo/src/b.js": CREATED_MS });
        const obs = { createdAt: CREATED, files: ["src/a.js", "src/b.js"] };
        expect(checkFreshness(obs, { root: ROOT, stat })).toBe("fresh");
    });

    it("stale: one cited file changed after the observation", () => {
        const stat = fakeStat({ "/repo/src/a.js": CREATED_MS - 1000, "/repo/src/b.js": CREATED_MS + 1 });
        const obs = { createdAt: CREATED, files: ["src/a.js", "src/b.js"] };
        expect(checkFreshness(obs, { root: ROOT, stat })).toBe("stale");
    });

    it("stale: a cited file no longer exists", () => {
        const stat = fakeStat({ "/repo/src/a.js": CREATED_MS - 1000 });
        const obs = { createdAt: CREATED, files: ["src/a.js", "src/gone.js"] };
        expect(checkFreshness(obs, { root: ROOT, stat })).toBe("stale");
    });

    it("stale: a cited path escapes the project root — it is never trusted", () => {
        const stat = fakeStat({ "/etc/passwd": 0 });
        expect(checkFreshness({ createdAt: CREATED, files: ["../etc/passwd"] }, { root: ROOT, stat })).toBe("stale");
    });

    it("unverifiable: the observation cites no file", () => {
        const stat = jest.fn();
        for (const files of [undefined, [], ["", "  "]]) {
            expect(checkFreshness({ createdAt: CREATED, files }, { root: ROOT, stat })).toBe("unverifiable");
        }
        expect(stat).not.toHaveBeenCalled();
    });

    it("unverifiable: no root or no valid createdAt to compare against", () => {
        const stat = fakeStat({ "/repo/src/a.js": 0 });
        expect(checkFreshness({ createdAt: CREATED, files: ["src/a.js"] }, { stat })).toBe("unverifiable");
        expect(checkFreshness({ createdAt: "ontem", files: ["src/a.js"] }, { root: ROOT, stat })).toBe("unverifiable");
        expect(checkFreshness(null, { root: ROOT, stat })).toBe("unverifiable");
    });

    it("reads files, filesRead and filesModified too, without repeating", () => {
        expect(citedFiles({ files: ["a", "b"], filesRead: ["a", "c"], filesModified: ["c", "d"] })).toEqual(["a", "b", "c", "d"]);
        const stat = fakeStat({ "/repo/a": 0, "/repo/b": CREATED_MS + 5 });
        expect(checkFreshness({ createdAt: CREATED, filesRead: ["a"], filesModified: ["b"] }, { root: ROOT, stat })).toBe("stale");
    });

    it("uses the real fs.statSync by default", () => {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), "khala-fresh-"));
        try {
            fs.writeFileSync(path.join(dir, "x.js"), "1");
            const future = new Date(Date.now() + 60_000).toISOString();
            const past = "2000-01-01T00:00:00.000Z";
            expect(checkFreshness({ createdAt: future, files: ["x.js"] }, { root: dir })).toBe("fresh");
            expect(checkFreshness({ createdAt: past, files: ["x.js"] }, { root: dir })).toBe("stale");
            expect(checkFreshness({ createdAt: future, files: ["nope.js"] }, { root: dir })).toBe("stale");
        } finally {
            fs.rmSync(dir, { recursive: true, force: true });
        }
    });
});

describe("classifyFreshness — as contagens medidas", () => {
    it("counts each state and keeps the status of every observation", () => {
        const stat = fakeStat({ "/repo/new.js": CREATED_MS + 1, "/repo/old.js": 0 });
        const fresh = { createdAt: CREATED, files: ["old.js"] };
        const stale = { createdAt: CREATED, files: ["new.js"] };
        const gone = { createdAt: CREATED, files: ["gone.js"] };
        const none = { createdAt: CREATED };
        const { statuses, counts } = classifyFreshness([fresh, stale, gone, none], { root: ROOT, stat });
        expect(counts).toEqual({ fresh: 1, stale: 2, unverifiable: 1 });
        expect(statuses.get(fresh)).toBe("fresh");
        expect(statuses.get(gone)).toBe("stale");
        expect(statuses.get(none)).toBe("unverifiable");
    });

    it("a non-list yields zero counts", () => {
        expect(classifyFreshness(null).counts).toEqual({ fresh: 0, stale: 0, unverifiable: 0 });
    });
});
