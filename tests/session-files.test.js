"use strict";

// Testes de hooks/session-files (rule 05, AAA) — o agrupamento POR REPOSITÓRIO.
// O defeito: `touchedFiles` descarta arquivo fora do cwd, e o trabalho no repo B feito com
// a sessão aberta no repo A virava observação sem arquivo nenhum. `touchedFilesByRepo`
// agrupa cada arquivo pela raiz do repositório dele. `rootOf` é injetado: nada de disco
// nos casos de agrupamento; `findRepoRoot` é testado à parte com um `fs` falso.

const path = require("path");
const files = require("../hooks/session-files");

const APP = "/home/dev/apps/meu-app";
const KHALA = "/home/dev/apps/khala";

const line = (name, input) => JSON.stringify({ type: "assistant", message: { role: "assistant", content: [{ type: "tool_use", name, input }] } });

// rootOf falso: as duas raízes conhecidas; o resto não está em repositório.
const fakeRootOf = (abs) => [APP, KHALA].find((root) => abs.startsWith(`${root}/`)) || null;

describe("touchedFilesByRepo — arquivos agrupados pelo repositório de cada um", () => {
    it("splits a session that touched two repositories into two groups, dropping nothing", () => {
        // Arrange — sessão aberta no meu-app, trabalho também feito no khala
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
        const jsonl = [
            line("Read", { file_path: `${KHALA}/a.js` }),
            line("Edit", { file_path: `${KHALA}/a.js` }),
            line("Write", { file_path: `${KHALA}/b.md` }),
            line("MultiEdit", { file_path: `${KHALA}/a.js` }),
            line("NotebookEdit", { notebook_path: `${KHALA}/n.ipynb` }),
            line("Read", { file_path: `${KHALA}/a.js` }),
        ].join("\n");

        const groups = files.touchedFilesByRepo(jsonl, APP, { rootOf: fakeRootOf });

        expect(groups[KHALA]).toEqual({ read: ["a.js"], modified: ["a.js", "b.md", "n.ipynb"] });
    });

    it("makes each path relative to ITS root, resolving relative inputs against the cwd", () => {
        const jsonl = [line("Read", { file_path: "docs/x.md" }), line("Read", { file_path: `${KHALA}/hooks/../api/y.js` })].join("\n");

        const groups = files.touchedFilesByRepo(jsonl, APP, { rootOf: fakeRootOf });

        expect(groups[APP].read).toEqual(["docs/x.md"]);
        expect(groups[KHALA].read).toEqual(["api/y.js"]);
    });

    it("groups files outside any repository under the cwd when inside it, else under NO_REPO with the absolute path", () => {
        const cwd = "/home/dev/scratch";
        const jsonl = [line("Read", { file_path: `${cwd}/notes.txt` }), line("Read", { file_path: "/etc/hosts" })].join("\n");

        const groups = files.touchedFilesByRepo(jsonl, cwd, { rootOf: () => null });

        expect(groups).toEqual({
            [cwd]: { read: ["notes.txt"], modified: [] },
            [files.NO_REPO]: { read: ["/etc/hosts"], modified: [] },
        });
    });

    it("ignores non-file tools and broken lines, and never throws on bad input", () => {
        const jsonl = [line("Bash", { command: "ls" }), line("Grep", { pattern: "x", path: KHALA }), "{corrompida", "", line("Read", {})].join("\n");

        expect(files.touchedFilesByRepo(jsonl, APP, { rootOf: fakeRootOf })).toEqual({});
        expect(files.touchedFilesByRepo(undefined, APP)).toEqual({});
        expect(files.touchedFilesByRepo("", "")).toEqual({});
    });

    it("asks rootOf once per directory, not once per file", () => {
        const rootOf = jest.fn(fakeRootOf);
        const jsonl = [
            line("Read", { file_path: `${KHALA}/hooks/a.js` }),
            line("Read", { file_path: `${KHALA}/hooks/b.js` }),
            line("Edit", { file_path: `${KHALA}/hooks/a.js` }),
        ].join("\n");

        files.touchedFilesByRepo(jsonl, APP, { rootOf });

        expect(rootOf).toHaveBeenCalledTimes(1);
    });
});

describe("findRepoRoot — sobe diretórios até achar .git", () => {
    const fsWith = (...gitDirs) => ({ existsSync: (p) => gitDirs.map((d) => path.join(d, ".git")).includes(p) });

    it("returns the nearest ancestor holding .git (dir or worktree file alike)", () => {
        const fsImpl = fsWith(KHALA, `${KHALA}/vendor/sub`);
        expect(files.findRepoRoot(`${KHALA}/hooks/a.js`, fsImpl)).toBe(KHALA);
        expect(files.findRepoRoot(`${KHALA}/vendor/sub/lib/x.js`, fsImpl)).toBe(`${KHALA}/vendor/sub`);
    });

    it("returns null outside any repository and for non-absolute input", () => {
        expect(files.findRepoRoot("/etc/hosts", fsWith(KHALA))).toBeNull();
        expect(files.findRepoRoot("relative/x.js", fsWith(KHALA))).toBeNull();
    });

    it("finds this very repository on the real disk", () => {
        // this test file lives in a checkout (or worktree) of the plugin repository
        const root = files.findRepoRoot(__filename);
        expect(root).not.toBeNull();
        expect(path.relative(root, __filename).split(path.sep).join("/")).toBe("tests/session-files.test.js");
    });
});

describe("touchedFiles — contrato antigo inalterado (regressão)", () => {
    it("still drops paths outside the cwd and returns the flat shape", () => {
        const jsonl = [
            line("Read", { file_path: `${APP}/a.js` }),
            line("Edit", { file_path: `${KHALA}/hooks/session-files.js` }),
            line("Write", { file_path: `${APP}/b.md` }),
        ].join("\n");

        expect(files.touchedFiles(jsonl, APP)).toEqual({ read: ["a.js"], modified: ["b.md"] });
    });

    it("keeps toRelative returning null outside the project", () => {
        expect(files.toRelative(`${KHALA}/x.js`, APP)).toBeNull();
        expect(files.toRelative(`${APP}/x.js`, APP)).toBe("x.js");
    });
});
