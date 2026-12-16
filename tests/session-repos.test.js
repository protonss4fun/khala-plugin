"use strict";

// Tests of the repository a session works in (hooks/session-repos.js, rule 05, AAA), against the
// layout that exposed the defect: a plain folder (no git) holding several repositories, with the
// session opened in the folder. Real git repositories, so the project names come from the remotes.

const fs = require("fs");
const path = require("path");

const { git, tempDir, createRepository } = require("./git-kit");
const { clearProjectIdCache } = require("../hooks/project-id");
const repos = require("../hooks/session-repos");

const EMPTY_ENV = {};
let folder;
let core;
let payment;

beforeAll(() => {
    folder = tempDir("khala-folder-");
    core = createRepository(folder, "core-checkout");
    payment = createRepository(folder, "payment");
    // The checkout folder has another name: the project is the remote's, not the folder's.
    git(core, "remote", "add", "origin", "git@gitlab.example.test:acme/core.git");
    git(payment, "remote", "add", "origin", "https://gitlab.example.test/acme/payment.git");
    fs.mkdirSync(path.join(core, "src"));
    fs.mkdirSync(path.join(folder, "with space"));
    createRepository(path.join(folder, "with space"), "inner");
    // A repository inside another one, as a submodule is.
    createRepository(core, "vendored");
});
beforeEach(() => clearProjectIdCache());
afterAll(() => fs.rmSync(folder, { recursive: true, force: true }));

const call = (name, input, cwd) => JSON.stringify({ type: "assistant", cwd, message: { content: [{ type: "tool_use", id: "t", name, input }] } });

describe("reposOfCall", () => {
    it.each([
        ["the folder the command ran in", () => ["mvn test", core], () => [core]],
        ["a subfolder of the repository", () => ["ls", path.join(core, "src")], () => [core]],
        ["a relative cd", () => ["cd core-checkout && mvn test", folder], () => [core]],
        ["git -C", () => ["git -C payment status", folder], () => [payment]],
        ["an absolute path", () => [`cat ${core}/src/A.java`, folder], () => [core]],
        ["a quoted path", () => [`cat "${core}/src/A.java"`, folder], () => [core]],
        ["a quoted folder with a space", () => ['cd "with space/inner" && ls', folder], () => [path.join(folder, "with space", "inner")]],
        ["a relative path", () => ["sed -n 1,5p payment/pom.xml", folder], () => [payment]],
        ["two repositories, the one entered first", () => [`cd payment && diff pom.xml ${core}/pom.xml`, folder], () => [payment, core]],
    ])("finds the repository by %s", (_label, args, expected) => {
        const [command, cwd] = args();
        expect(repos.reposOfCall({ name: "Bash", input: { command } }, cwd, { folder })).toEqual(expected());
    });

    it.each([
        ["no repository around", "ls -la /usr/bin"],
        ["a glob over every repository", "cat */pom.xml"],
        ["a URL", "curl https://example.test/core-checkout/x"],
        ["no command", undefined],
        ["a message that mentions cd", 'git commit -m "fix: cd core/src before the build"'],
    ])("finds none with %s", (_label, command) => {
        expect(repos.reposOfCall({ name: "Bash", input: { command } }, folder, { folder })).toEqual([]);
    });

    it("a path only NAMED counts inside the session's folder: a tool installed from a clone is not work in it", () => {
        // Arrange — payment stands for /opt/homebrew, outside the folder
        const command = `${payment}/bin/jq . x.json`;

        // Act / Assert
        expect(repos.reposOfCall({ name: "Bash", input: { command } }, core, { folder: core })).toEqual([core]);
        expect(repos.reposOfCall({ name: "Bash", input: { command } }, core)).toEqual([core]);
        expect(repos.reposOfCall({ name: "Bash", input: { command: `cd ${payment} && ls` } }, core)).toEqual([payment, core]);
    });

    it("takes the file of a file tool, and nothing from other tools", () => {
        expect(repos.reposOfCall({ name: "Edit", input: { file_path: `${core}/src/A.java` } }, folder)).toEqual([core]);
        expect(repos.reposOfCall({ name: "WebSearch", input: { query: `${core}/src` } }, folder)).toEqual([]);
    });

    it("ignores the clones Claude Code keeps of its plugins", () => {
        const rootOf = () => "/Users/x/.claude/plugins/marketplaces/kit";
        expect(repos.reposOfCall({ name: "Read", input: { file_path: "/Users/x/.claude/plugins/marketplaces/kit/a.md" } }, folder, { rootOf })).toEqual([]);
    });
});

describe("workedRepos", () => {
    it("lists the repositories, the most recent first, and survives broken lines", () => {
        // Arrange
        const jsonl = [
            call("Bash", { command: "ls" }, core),
            "{broken \"tool_use\"",
            call("Bash", { command: "ls" }, payment),
            call("Read", { file_path: `${core}/pom.xml` }, folder),
        ].join("\n");

        // Act / Assert
        expect(repos.workedRepos(jsonl, folder)).toEqual([core, payment]);
        expect(repos.workedRepos(undefined, folder)).toEqual([]);
    });
});

describe("recentRepos", () => {
    const transcript = (name, ...lines) => {
        const file = path.join(folder, `${name}.jsonl`);
        fs.writeFileSync(file, `${lines.join("\n")}\n`);
        return file;
    };

    it("names the repositories worked on in a session opened in the folder above them", () => {
        const file = transcript("two", call("Bash", { command: "ls" }, payment), call("Bash", { command: "ls" }, core));
        expect(repos.recentRepos({ transcript_path: file, cwd: folder }, EMPTY_ENV)).toEqual([
            { root: core, projectId: "core" },
            { root: payment, projectId: "payment" },
        ]);
    });

    it("names none when the session has a project of its own: opened in a repository, or KHALA_PROJECT", () => {
        const file = transcript("home", call("Bash", { command: "ls" }, payment));
        expect(repos.recentRepos({ transcript_path: file, cwd: payment }, { CLAUDE_PROJECT_DIR: core })).toEqual([]);
        expect(repos.recentRepos({ transcript_path: file, cwd: payment }, { CLAUDE_PROJECT_DIR: folder, KHALA_PROJECT: "named" })).toEqual([]);
    });

    it("names none outside the folder: a file read elsewhere does not change what a plain folder asks", () => {
        const notes = path.join(folder, "notes");
        fs.mkdirSync(notes, { recursive: true });
        const file = transcript("notes", call("Read", { file_path: `${core}/pom.xml` }, notes));
        expect(repos.recentRepos({ transcript_path: file, cwd: notes }, EMPTY_ENV)).toEqual([]);
    });

    it("counts the folder the session is in now, and needs no transcript", () => {
        const env = { CLAUDE_PROJECT_DIR: folder };
        expect(repos.recentRepos({ cwd: core }, env)).toEqual([{ root: core, projectId: "core" }]);
        expect(repos.recentRepos({ transcript_path: "/missing.jsonl", cwd: folder }, env)).toEqual([]);
    });
});

describe("projectOfFile", () => {
    it("a file of a repository inside the folder belongs to that repository, with its own path", () => {
        expect(repos.projectOfFile(`${core}/src/A.java`, folder, EMPTY_ENV)).toEqual({ projectId: "core", rel: "src/A.java" });
    });

    it("a file of the session's own repository, or of no repository, stays with the session's project", () => {
        expect(repos.projectOfFile(`${core}/src/A.java`, path.join(core, "src"), EMPTY_ENV)).toEqual({ projectId: "core", rel: "A.java" });
        expect(repos.projectOfFile(`${folder}/notes.md`, folder, EMPTY_ENV)).toEqual({ projectId: path.basename(folder), rel: "notes.md" });
    });

    it("a submodule of the session's repository, or a folder named by KHALA_PROJECT, keeps the session's project", () => {
        expect(repos.projectOfFile(`${core}/vendored/a.js`, core, EMPTY_ENV)).toEqual({ projectId: "core", rel: "vendored/a.js" });
        expect(repos.projectOfFile(`${core}/src/A.java`, folder, { KHALA_PROJECT: "named" })).toEqual({ projectId: "named", rel: "core-checkout/src/A.java" });
    });
});

describe("shownPath", () => {
    it("is relative to the session's folder inside it, and absolute outside", () => {
        expect(repos.shownPath("/w/acme", "/w/acme/java/core", "src/A.java")).toBe("java/core/src/A.java");
        expect(repos.shownPath("/w/acme", "/w/khala", "api/x.js")).toBe("/w/khala/api/x.js");
    });
});
