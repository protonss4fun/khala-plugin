"use strict";

// Tests of hooks/session-files (rule 05, AAA): the grouping PER REPOSITORY.
// The defect: `touchedFiles` drops files outside the cwd, and work in repo B done with the
// session opened in repo A became an observation with no file at all. `touchedFilesByRepo`
// groups each file by the root of its repository. `rootOf` is injected: no disk in the grouping
// cases; `findRepoRoot` is tested on its own with a fake `fs`.

const path = require("path");
const files = require("../hooks/session-files");

const APP = "/home/dev/apps/my-app";
const KHALA = "/home/dev/apps/khala";

const line = (name, input) => JSON.stringify({ type: "assistant", message: { role: "assistant", content: [{ type: "tool_use", name, input }] } });

// Fake rootOf: the two known roots; the rest is in no repository.
const fakeRootOf = (abs) => [APP, KHALA].find((root) => abs.startsWith(`${root}/`)) || null;

describe("touchedFilesByRepo — files grouped by the repository of each one", () => {
    it("splits a session that touched two repositories into two groups, dropping nothing", () => {
        // Arrange — a session opened in my-app, with work also done in khala
        const jsonl = [
            line("Read", { file_path: `${APP}/apps/web/src/App.jsx` }),
            line("Edit", { file_path: `${KHALA}/hooks/session-files.js` }),
            line("Read", { file_path: `${KHALA}/api/tests/x.test.js` }),
        ].join("\n");

        // Act
        const groups = files.touchedFilesByRepo(jsonl, APP, { rootOf: fakeRootOf });

        // Assert
        expect(groups).toEqual({
            [APP]: { read: ["apps/web/src/App.jsx"], modified: [] },
            [KHALA]: { read: ["api/tests/x.test.js"], modified: ["hooks/session-files.js"] },
        });
    });

    it("keeps read and modified apart, deduplicated, in first-appearance order", () => {
        // Arrange
        const jsonl = [
            line("Read", { file_path: `${KHALA}/a.js` }),
            line("Edit", { file_path: `${KHALA}/a.js` }),
            line("Write", { file_path: `${KHALA}/b.md` }),
            line("MultiEdit", { file_path: `${KHALA}/a.js` }),
            line("NotebookEdit", { notebook_path: `${KHALA}/n.ipynb` }),
            line("Read", { file_path: `${KHALA}/a.js` }),
        ].join("\n");

        // Act
        const groups = files.touchedFilesByRepo(jsonl, APP, { rootOf: fakeRootOf });

        // Assert
        expect(groups[KHALA]).toEqual({ read: ["a.js"], modified: ["a.js", "b.md", "n.ipynb"] });
    });

    it("makes each path relative to ITS root, resolving relative inputs against the cwd", () => {
        // Arrange
        const jsonl = [line("Read", { file_path: "docs/x.md" }), line("Read", { file_path: `${KHALA}/hooks/../api/y.js` })].join("\n");

        // Act
        const groups = files.touchedFilesByRepo(jsonl, APP, { rootOf: fakeRootOf });

        // Assert
        expect(groups[APP].read).toEqual(["docs/x.md"]);
        expect(groups[KHALA].read).toEqual(["api/y.js"]);
    });

    it("groups files outside any repository under the cwd when inside it, else under NO_REPO with the absolute path", () => {
        // Arrange
        const cwd = "/home/dev/scratch";
        const jsonl = [line("Read", { file_path: `${cwd}/notes.txt` }), line("Read", { file_path: "/etc/hosts" })].join("\n");

        // Act
        const groups = files.touchedFilesByRepo(jsonl, cwd, { rootOf: () => null });

        // Assert
        expect(groups).toEqual({
            [cwd]: { read: ["notes.txt"], modified: [] },
            [files.NO_REPO]: { read: ["/etc/hosts"], modified: [] },
        });
    });

    it("ignores non-file tools and broken lines, and never throws on bad input", () => {
        // Arrange
        const jsonl = [line("Bash", { command: "ls" }), line("Grep", { pattern: "x", path: KHALA }), "{broken", "", line("Read", {})].join("\n");

        // Act / Assert
        expect(files.touchedFilesByRepo(jsonl, APP, { rootOf: fakeRootOf })).toEqual({});
        expect(files.touchedFilesByRepo(undefined, APP)).toEqual({});
        expect(files.touchedFilesByRepo("", "")).toEqual({});
    });

    it("asks rootOf once per directory, not once per file", () => {
        // Arrange
        const rootOf = jest.fn(fakeRootOf);
        const jsonl = [
            line("Read", { file_path: `${KHALA}/hooks/a.js` }),
            line("Read", { file_path: `${KHALA}/hooks/b.js` }),
            line("Edit", { file_path: `${KHALA}/hooks/a.js` }),
        ].join("\n");

        // Act
        files.touchedFilesByRepo(jsonl, APP, { rootOf });

        // Assert
        expect(rootOf).toHaveBeenCalledTimes(1);
    });
});

describe("findRepoRoot — walks up directories until it finds .git", () => {
    const fsWith = (...gitDirs) => ({ existsSync: (p) => gitDirs.map((d) => path.join(d, ".git")).includes(p) });

    it("returns the nearest ancestor holding .git (dir or worktree file alike)", () => {
        // Arrange
        const fsImpl = fsWith(KHALA, `${KHALA}/vendor/sub`);

        // Act / Assert
        expect(files.findRepoRoot(`${KHALA}/hooks/a.js`, fsImpl)).toBe(KHALA);
        expect(files.findRepoRoot(`${KHALA}/vendor/sub/lib/x.js`, fsImpl)).toBe(`${KHALA}/vendor/sub`);
    });

    it("returns null outside any repository and for non-absolute input", () => {
        // Act / Assert
        expect(files.findRepoRoot("/etc/hosts", fsWith(KHALA))).toBeNull();
        expect(files.findRepoRoot("relative/x.js", fsWith(KHALA))).toBeNull();
    });

    it("finds this very repository on the real disk", () => {
        // Arrange / Act — this test file lives in a checkout (or worktree) of the plugin repository
        const root = files.findRepoRoot(__filename);

        // Assert
        expect(root).not.toBeNull();
        expect(path.relative(root, __filename).split(path.sep).join("/")).toBe("tests/session-files.test.js");
    });
});

describe("touchedFiles — old contract unchanged (regression)", () => {
    it("still drops paths outside the cwd and returns the flat shape", () => {
        // Arrange
        const jsonl = [
            line("Read", { file_path: `${APP}/a.js` }),
            line("Edit", { file_path: `${KHALA}/hooks/session-files.js` }),
            line("Write", { file_path: `${APP}/b.md` }),
        ].join("\n");

        // Act / Assert
        expect(files.touchedFiles(jsonl, APP)).toEqual({ read: ["a.js"], modified: ["b.md"] });
    });

    it("keeps toRelative returning null outside the project", () => {
        // Act / Assert
        expect(files.toRelative(`${KHALA}/x.js`, APP)).toBeNull();
        expect(files.toRelative(`${APP}/x.js`, APP)).toBe("x.js");
    });
});
