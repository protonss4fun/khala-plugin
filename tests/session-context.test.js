"use strict";

// Tests for hooks/session-context.js (rule 05, AAA): the per-session record of what the model got
// at session start, read back by the subagent hook. Tolerant on every failure.

const fs = require("fs");
const os = require("os");
const path = require("path");
const { saveSessionContext, loadSessionContext, contextPath } = require("../hooks/session-context");

let dir;

beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "khala-context-test-"));
});

afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
});

describe("session-context — record and read back", () => {
    it("reads back exactly the text recorded for the session", () => {
        // Arrange
        const text = "Khala memory — header\n- fact [a.js]";

        // Act
        const saved = saveSessionContext("s-1", text, { dir });

        // Assert
        expect(saved).toBe(true);
        expect(loadSessionContext("s-1", { dir })).toBe(text);
    });

    it("keeps sessions apart", () => {
        // Arrange
        saveSessionContext("s-1", "first", { dir });

        // Act
        const other = loadSessionContext("s-2", { dir });

        // Assert
        expect(other).toBe("");
    });

    it("writes the file readable only by its owner", () => {
        // Arrange / Act
        saveSessionContext("s-1", "fact", { dir });

        // Assert
        expect(fs.statSync(contextPath("s-1", dir)).mode & 0o777).toBe(0o600);
    });

    it("removes the record when session start gave the model nothing", () => {
        // Arrange
        saveSessionContext("s-1", "old fact", { dir });

        // Act
        const saved = saveSessionContext("s-1", "", { dir });

        // Assert
        expect(saved).toBe(true);
        expect(fs.existsSync(contextPath("s-1", dir))).toBe(false);
        expect(loadSessionContext("s-1", { dir })).toBe("");
    });

    it("keeps a session id from outside inside the directory", () => {
        // Arrange / Act
        const file = contextPath("../../etc/passwd", dir);

        // Assert
        expect(path.dirname(file)).toBe(dir);
        expect(path.basename(file)).toBe("khala-context-______etc_passwd.txt");
    });
});

describe("session-context — fails quietly", () => {
    it("records nothing and reads nothing without a session id", () => {
        // Arrange / Act / Assert
        expect(contextPath("", dir)).toBeNull();
        expect(saveSessionContext(undefined, "fact", { dir })).toBe(false);
        expect(loadSessionContext(undefined, { dir })).toBe("");
    });

    it("returns false instead of throwing when the directory is gone", () => {
        // Arrange
        const gone = path.join(dir, "missing");

        // Act
        const saved = saveSessionContext("s-1", "fact", { dir: gone });

        // Assert
        expect(saved).toBe(false);
        expect(loadSessionContext("s-1", { dir: gone })).toBe("");
    });
});
