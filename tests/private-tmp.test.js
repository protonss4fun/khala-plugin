"use strict";

const fs = require("fs");
const os = require("os");
const path = require("path");
const { privateTmpDir, ensurePrivateTmpDir, pruneOld, WEEK_MS } = require("../hooks/private-tmp");

describe("private-tmp", () => {
    let home;
    let env;

    beforeEach(() => {
        home = fs.mkdtempSync(path.join(os.tmpdir(), "khala-private-tmp-"));
        env = { KHALA_CREDENTIALS_FILE: path.join(home, ".khala", "credentials") };
    });

    afterEach(() => {
        fs.rmSync(home, { recursive: true, force: true });
    });

    it("a partial environment lives next to the process's credential, never in the real home", () => {
        // Act
        const dir = privateTmpDir({ KHALA_API_KEY: "p4f_live_x" });

        // Assert
        expect(dir).toBe(path.join(path.dirname(process.env.KHALA_CREDENTIALS_FILE), "tmp"));
    });

    it("lives next to the machine credentials", () => {
        // Arrange / Act
        const dir = privateTmpDir(env);

        // Assert
        expect(dir).toBe(path.join(home, ".khala", "tmp"));
    });

    describe("when the credentials directory is read-only", () => {
        let systemTmp;

        beforeEach(() => {
            systemTmp = path.join(home, "system-tmp");
            fs.mkdirSync(systemTmp);
            env.TMPDIR = systemTmp;
            fs.mkdirSync(path.join(home, ".khala"));
            fs.chmodSync(path.join(home, ".khala"), 0o500);
        });

        afterEach(() => {
            fs.chmodSync(path.join(home, ".khala"), 0o700);
        });

        it("falls back to a per-user directory in the system tmp, created 0700", () => {
            // Arrange
            const expected = path.join(systemTmp, `khala-${process.getuid()}`);

            // Act
            const dir = ensurePrivateTmpDir(env);

            // Assert
            expect(dir).toBe(expected);
            expect(privateTmpDir(env)).toBe(expected);
            expect(fs.statSync(dir).mode & 0o777).toBe(0o700);
        });

        it("refuses a fallback that is a symlink planted by someone else", () => {
            // Arrange
            const elsewhere = path.join(home, "elsewhere");
            fs.mkdirSync(elsewhere);
            fs.symlinkSync(elsewhere, path.join(systemTmp, `khala-${process.getuid()}`));

            // Act / Assert
            expect(() => ensurePrivateTmpDir(env)).toThrow(/unsafe scratch directory/);
        });
    });

    it("creates the directory as 0700 and tightens a looser one", () => {
        // Arrange
        const dir = privateTmpDir(env);
        fs.mkdirSync(dir, { recursive: true, mode: 0o755 });
        fs.chmodSync(dir, 0o755);

        // Act
        ensurePrivateTmpDir(env);

        // Assert
        expect(fs.statSync(dir).mode & 0o777).toBe(0o700);
    });

    it("prunes only old files with the given prefix", () => {
        // Arrange
        const dir = ensurePrivateTmpDir(env);
        const old = path.join(dir, "khala-read-gate-s1.json");
        const fresh = path.join(dir, "khala-read-gate-s2.json");
        const other = path.join(dir, "login-abc");
        for (const file of [old, fresh, other]) fs.writeFileSync(file, "[]");
        const longAgo = (Date.now() - WEEK_MS - 60_000) / 1000;
        fs.utimesSync(old, longAgo, longAgo);
        fs.utimesSync(other, longAgo, longAgo);

        // Act
        const removed = pruneOld("khala-", { env });

        // Assert
        expect(removed).toBe(1);
        expect(fs.existsSync(old)).toBe(false);
        expect(fs.existsSync(fresh)).toBe(true);
        expect(fs.existsSync(other)).toBe(true);
    });

    it("returns 0 when the directory does not exist", () => {
        // Arrange / Act / Assert
        expect(pruneOld("khala-", { env })).toBe(0);
    });
});
