"use strict";

// Tests for the per-session bar state (rule 05, AAA). The promise: the command hooks leave for the
// bar the project, what the memory delivered on the last request and what the read gate saved —
// without leaking between sessions, storing a secret or ever breaking a hook.

const fs = require("fs");
const os = require("os");
const path = require("path");
const bar = require("../hooks/bar-state");

let dir;

beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "khala-bar-test-"));
});

afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
});

describe("bar-state — write and read", () => {
    it("starts empty for a session nobody wrote", () => {
        // Arrange / Act
        const state = bar.load("s1", { dir });

        // Assert
        expect(state).toEqual({ projectId: null, memory: null, saved: { tokens: 0, reads: 0 } });
    });

    it("records what memory delivered on the last prompt, with the project", () => {
        // Act
        bar.recordMemory("s1", { projectId: "khala", kind: "fact" }, { dir, now: () => 1000 });

        // Assert
        expect(bar.load("s1", { dir })).toEqual({ projectId: "khala", memory: { kind: "fact", at: 1000 }, saved: { tokens: 0, reads: 0 } });
    });

    it("the last prompt wins: a fact followed by nothing shows nothing", () => {
        bar.recordMemory("s1", { projectId: "khala", kind: "fact" }, { dir, now: () => 1 });
        bar.recordMemory("s1", { projectId: "khala", kind: "none" }, { dir, now: () => 2 });

        expect(bar.load("s1", { dir }).memory).toEqual({ kind: "none", at: 2 });
    });

    it("adds up what the read gate saved across the session", () => {
        bar.recordSaved("s1", { projectId: "khala", tokens: 5000 }, { dir });
        bar.recordSaved("s1", { projectId: "khala", tokens: 1200 }, { dir });

        expect(bar.load("s1", { dir }).saved).toEqual({ tokens: 6200, reads: 2 });
    });

    it("keeps the memory when the saving is recorded, and vice versa", () => {
        bar.recordMemory("s1", { projectId: "khala", kind: "hint" }, { dir, now: () => 7 });
        bar.recordSaved("s1", { projectId: "khala", tokens: 100 }, { dir });

        expect(bar.load("s1", { dir })).toEqual({ projectId: "khala", memory: { kind: "hint", at: 7 }, saved: { tokens: 100, reads: 1 } });
    });

    it("records the project alone (session start)", () => {
        bar.recordProject("s1", "khala", { dir });

        expect(bar.load("s1", { dir }).projectId).toBe("khala");
    });

    it("isolates sessions", () => {
        bar.recordSaved("s1", { projectId: "khala", tokens: 100 }, { dir });

        expect(bar.load("s2", { dir }).saved).toEqual({ tokens: 0, reads: 0 });
    });
});

describe("bar-state — bad input breaks nothing", () => {
    it("ignores an unknown memory kind and a negative or non-numeric saving", () => {
        bar.recordMemory("s1", { projectId: "khala", kind: "segredo" }, { dir });
        bar.recordSaved("s1", { projectId: "khala", tokens: -5 }, { dir });
        bar.recordSaved("s1", { projectId: "khala", tokens: "muito" }, { dir });

        expect(bar.load("s1", { dir })).toEqual({ projectId: null, memory: null, saved: { tokens: 0, reads: 0 } });
    });

    it("treats a corrupted file as empty and recovers on the next write", () => {
        // Arrange
        fs.writeFileSync(bar.statePath("s1", dir), "{not json");

        // Act
        const before = bar.load("s1", { dir });
        bar.recordSaved("s1", { projectId: "khala", tokens: 10 }, { dir });

        // Assert
        expect(before.saved.tokens).toBe(0);
        expect(bar.load("s1", { dir }).saved).toEqual({ tokens: 10, reads: 1 });
    });

    it("never throws when the write fails", () => {
        const writeFile = () => {
            throw new Error("EACCES");
        };

        expect(bar.recordMemory("s1", { projectId: "khala", kind: "fact" }, { dir, writeFile })).toBe(false);
        expect(bar.recordSaved("s1", { projectId: "khala", tokens: 1 }, { dir, writeFile })).toBe(false);
        expect(bar.recordProject("s1", "khala", { dir, writeFile })).toBe(false);
    });

    it("keeps a hostile session id inside the directory", () => {
        expect(path.dirname(bar.statePath("../../etc/passwd", dir))).toBe(dir);
    });

    it("writes the file readable only by its owner", () => {
        bar.recordProject("s1", "khala", { dir });

        expect(fs.statSync(bar.statePath("s1", dir)).mode & 0o777).toBe(0o600);
    });
});

describe("bar-state — cleanup", () => {
    it("removes session files older than a week, and keeps the recent ones", () => {
        // Arrange
        const now = Date.parse("2026-11-12T12:00:00Z");
        bar.recordProject("velha", "khala", { dir });
        bar.recordProject("nova", "khala", { dir });
        const old = (now - 8 * 24 * 60 * 60 * 1000) / 1000;
        fs.utimesSync(bar.statePath("velha", dir), old, old);

        // Act
        const removed = bar.prune({ dir, now: () => now });

        // Assert
        expect(removed).toBe(1);
        expect(fs.existsSync(bar.statePath("velha", dir))).toBe(false);
        expect(fs.existsSync(bar.statePath("nova", dir))).toBe(true);
    });

    it("also removes a week-old .tmp left by an interrupted write", () => {
        const now = Date.parse("2026-11-12T12:00:00Z");
        const tmp = path.join(dir, "s1.json.123.tmp");
        fs.writeFileSync(tmp, "{");
        const old = (now - 8 * 24 * 60 * 60 * 1000) / 1000;
        fs.utimesSync(tmp, old, old);

        expect(bar.prune({ dir, now: () => now })).toBe(1);
        expect(fs.existsSync(tmp)).toBe(false);
    });

    it("prune of a missing directory removes nothing and does not throw", () => {
        expect(bar.prune({ dir: path.join(dir, "nao-existe") })).toBe(0);
    });
});

describe("bar-state — project access", () => {
    it("records the restricted access for the bar, and a later open access clears it", () => {
        // Act
        bar.recordAccess("s1", "none", { dir });

        // Assert
        expect(bar.load("s1", { dir }).access).toBe("none");

        // Act
        bar.recordAccess("s1", "open", { dir });

        // Assert
        expect(bar.load("s1", { dir }).access).toBeUndefined();
    });

    it.each([[null], [undefined], ["admin"]])("an unknown access (%s) clears the warning a previous start left", (access) => {
        // Arrange
        bar.recordAccess("s1", "none", { dir });

        // Act
        bar.recordAccess("s1", access, { dir });

        // Assert
        expect(bar.load("s1", { dir }).access).toBeUndefined();
    });
});

describe("bar-state — the session's usage, for the cost", () => {
    it("keeps the tokens per model and replaces them on the next call (the transcript's totals)", () => {
        // Act
        bar.recordUsage("s1", { "claude-opus-5-5": { input: 1, write5m: 2, write1h: 3, read: 4, output: 5 } }, { dir });
        bar.recordUsage("s1", { "claude-opus-5-5": { input: 10, write5m: 20, write1h: 30, read: 40, output: 50 } }, { dir });

        // Assert
        expect(bar.load("s1", { dir }).usage).toEqual({ "claude-opus-5-5": { input: 10, write5m: 20, write1h: 30, read: 40, output: 50 } });
    });

    it("never goes back: a worker that read earlier and finishes later keeps the higher totals", () => {
        // Act
        bar.recordUsage("s1", { "claude-opus-5-5": { input: 10, write5m: 20, write1h: 30, read: 40, output: 50 } }, { dir });
        bar.recordUsage("s1", { "claude-opus-5-5": { input: 1, write5m: 2, write1h: 3, read: 4, output: 5 }, "claude-haiku-5-5": { input: 7 } }, { dir });

        // Assert
        expect(bar.load("s1", { dir }).usage).toEqual({
            "claude-opus-5-5": { input: 10, write5m: 20, write1h: 30, read: 40, output: 50 },
            "claude-haiku-5-5": { input: 7, write5m: 0, write1h: 0, read: 0, output: 0 },
        });
    });

    it("keeps a model that only the reading kept has, when an older one finishes later", () => {
        // Act
        bar.recordUsage("s1", { "claude-opus-5-5": { input: 10 }, "claude-haiku-5-5": { input: 7 } }, { dir });
        bar.recordUsage("s1", { "claude-opus-5-5": { input: 5 } }, { dir });

        // Assert
        expect(bar.load("s1", { dir }).usage).toEqual({
            "claude-opus-5-5": { input: 10, write5m: 0, write1h: 0, read: 0, output: 0 },
            "claude-haiku-5-5": { input: 7, write5m: 0, write1h: 0, read: 0, output: 0 },
        });
    });

    it("drops what is not a token count or a model id, and keeps the rest of the state", () => {
        // Arrange
        bar.recordSaved("s1", { projectId: "khala", tokens: 900 }, { dir });

        // Act
        bar.recordUsage("s1", { "claude-opus-5-5": { input: -3, read: "9", output: 2.7, prompt: "SECRET" }, "bad model!": { input: 1 } }, { dir });

        // Assert
        const state = bar.load("s1", { dir });
        expect(state.usage).toEqual({ "claude-opus-5-5": { input: 0, write5m: 0, write1h: 0, read: 9, output: 2 } });
        expect(state.saved).toEqual({ tokens: 900, reads: 1 });
        expect(JSON.stringify(state)).not.toContain("SECRET");
    });

    it("writes nothing for an empty or odd usage", () => {
        // Act / Assert
        expect(bar.recordUsage("s1", {}, { dir })).toBe(false);
        expect(bar.recordUsage("s1", null, { dir })).toBe(false);
        expect(bar.load("s1", { dir }).usage).toBeUndefined();
    });

    it("a usage on disk with too many models keeps only the first 20", () => {
        // Arrange
        const many = Object.fromEntries(Array.from({ length: 30 }, (_, i) => [`claude-m-${i}`, { input: 1 }]));
        fs.writeFileSync(bar.statePath("s1", dir), JSON.stringify({ usage: many }));

        // Act / Assert
        expect(Object.keys(bar.load("s1", { dir }).usage)).toHaveLength(20);
    });
});

describe("bar-state — what waits for the admin on the console", () => {
    const ALERTS = { pending: 3, url: "https://khala.p4f.example/alerts" };
    const SKILLS = { pending: 5, url: "https://khala.p4f.example/drusa" };

    it("records both, keeps the rest of the state, and clears the one that did not come again", () => {
        // Arrange
        bar.recordProject("s1", "khala", { dir });

        // Act / Assert
        bar.recordReviews("s1", { alerts: ALERTS, skillSuggestions: SKILLS }, { dir });
        expect(bar.load("s1", { dir })).toMatchObject({ projectId: "khala", alerts: ALERTS, skillSuggestions: SKILLS });
        bar.recordReviews("s1", { skillSuggestions: { ...SKILLS, pending: 1 } }, { dir });
        const later = bar.load("s1", { dir });
        expect(later.alerts).toBeUndefined();
        expect(later.skillSuggestions.pending).toBe(1);
        // Another hook's write does not lose them.
        bar.recordSaved("s1", { tokens: 10 }, { dir });
        expect(bar.load("s1", { dir }).skillSuggestions.pending).toBe(1);
    });

    it("writes nothing when there is nothing waiting and nothing to clear", () => {
        expect(bar.recordReviews("s1", {}, { dir })).toBe(false);
        expect(fs.existsSync(bar.statePath("s1", dir))).toBe(false);
    });

    it.each([
        ["no number", { url: ALERTS.url }],
        ["zero", { ...ALERTS, pending: 0 }],
        ["a number as text", { ...ALERTS, pending: "3" }],
        ["a fraction", { ...ALERTS, pending: 1.5 }],
        ["no address", { pending: 3 }],
        ["a file address", { ...ALERTS, url: "file:///etc/hosts" }],
        ["an address with a space", { ...ALERTS, url: "https://a.example/ x" }],
        ["an address with an escape sequence", { ...ALERTS, url: "https://a.example/\u001b]0;x" }],
        ["an endless address", { ...ALERTS, url: `https://a.example/${"x".repeat(3_000)}` }],
        ["not an object", 3],
    ])("leaves out %s", (_name, alerts) => {
        // Act
        bar.recordReviews("s1", { alerts, skillSuggestions: { ...SKILLS, title: "never stored" } }, { dir });

        // Assert
        const state = bar.load("s1", { dir });
        expect(state.alerts).toBeUndefined();
        expect(state.skillSuggestions).toEqual(SKILLS);
    });
});
