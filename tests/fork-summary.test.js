"use strict";

// Tests of the fork summary writer (rule 05, AAA). The promise: the summary that opens a forked
// session carries the conversation, so it lands only in the private scratch directory, as a 0600
// file created fresh, and the process never echoes it.

const fs = require("fs");
const os = require("os");
const path = require("path");
const { spawnSync } = require("child_process");
const { saveForkSummary, main, MAX_BYTES, FILE_MODE } = require("../hooks/fork-summary");

const SCRIPT = path.join(__dirname, "..", "hooks", "fork-summary.js");

let home;
let env;

beforeEach(() => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), "khala-fork-"));
    env = { KHALA_CREDENTIALS_FILE: path.join(home, ".khala", "credentials") };
});

afterEach(() => {
    fs.rmSync(home, { recursive: true, force: true });
});

function sink() {
    let text = "";
    return { write: (chunk) => (text += chunk), text: () => text };
}

describe("fork-summary — where and how the summary is saved", () => {
    it("writes the summary to a new 0600 file in the private scratch directory", () => {
        // Act
        const file = saveForkSummary("  Handoff from the previous chat:\n\n- Goal: the bar  ", env);

        // Assert
        expect(path.dirname(file)).toBe(path.join(home, ".khala", "tmp"));
        expect(path.basename(file)).toMatch(/^fork-[0-9a-f]{16}\.md$/);
        expect(fs.readFileSync(file, "utf8")).toBe("Handoff from the previous chat:\n\n- Goal: the bar\n");
        expect(fs.statSync(file).mode & 0o777).toBe(FILE_MODE);
        expect(fs.statSync(path.dirname(file)).mode & 0o777).toBe(0o700);
    });

    it("gives every summary its own file", () => {
        // Act
        const first = saveForkSummary("one", env);
        const second = saveForkSummary("two", env);

        // Assert
        expect(first).not.toBe(second);
        expect(fs.readFileSync(first, "utf8")).toBe("one\n");
    });

    it.each([
        ["an empty summary", ""],
        ["only whitespace", "  \n "],
        ["a non-string", null],
    ])("refuses %s and leaves no file", (_label, text) => {
        // Act + Assert
        expect(() => saveForkSummary(text, env)).toThrow("empty summary");
        expect(fs.existsSync(path.join(home, ".khala", "tmp"))).toBe(false);
    });

    it("refuses a summary over the size cap", () => {
        // Act + Assert
        expect(() => saveForkSummary("x".repeat(MAX_BYTES + 1), env)).toThrow("summary too big");
    });

    it("never reuses a file that already sits at the chosen name: it fails and leaves it intact", () => {
        // Arrange: the random name is fixed, and a file is already there
        const crypto = require("crypto");
        const spy = jest.spyOn(crypto, "randomBytes").mockReturnValue(Buffer.from("0011223344556677", "hex"));
        const dir = path.join(home, ".khala", "tmp");
        fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
        const planted = path.join(dir, "fork-0011223344556677.md");
        fs.writeFileSync(planted, "planted");

        try {
            // Act + Assert
            expect(() => saveForkSummary("the conversation", env)).toThrow(/EEXIST/);
            expect(fs.readFileSync(planted, "utf8")).toBe("planted");
        } finally {
            spy.mockRestore();
        }
    });
});

describe("fork-summary — the process the bar runs", () => {
    it("prints the path, exit 0", () => {
        // Arrange
        const out = sink();
        const err = sink();

        // Act
        const code = main("- Goal: the bar", out, err, env);

        // Assert
        expect(code).toBe(0);
        expect(fs.readFileSync(out.text().trim(), "utf8")).toBe("- Goal: the bar\n");
        expect(err.text()).toBe("");
    });

    it("says why on stderr, exit 1, and never echoes the summary", () => {
        // Arrange
        const out = sink();
        const err = sink();
        const secret = "x".repeat(MAX_BYTES + 1);

        // Act
        const code = main(secret, out, err, env);

        // Assert
        expect(code).toBe(1);
        expect(out.text()).toBe("");
        expect(err.text()).toBe("fork summary not saved: summary too big\n");
    });

    it("runs as a script: summary on stdin, path on stdout", () => {
        // Act
        const run = spawnSync(process.execPath, [SCRIPT], {
            input: "- Goal: the bar",
            env: { PATH: process.env.PATH, HOME: home, ...env },
            encoding: "utf8",
        });

        // Assert
        expect(run.status).toBe(0);
        expect(run.stderr).toBe("");
        expect(fs.readFileSync(run.stdout.trim(), "utf8")).toBe("- Goal: the bar\n");
    });
});
