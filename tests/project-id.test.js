"use strict";

// Tests of hooks/project-id.js (rule 05, AAA). Project = repository, not the folder.
// Git is injected (`exec`) in the format/cache/error cases; a final case uses a REAL git repo
// in a temp directory to prove the real call works.

const fs = require("fs");
const os = require("os");
const path = require("path");
const { execFileSync } = require("child_process");

const projectId = require("../hooks/project-id");

/**
 * Fake `git`: answers rev-parse with `root` and config with `remote`. `null` simulates a
 * failure (git exits with a non-zero code, which execFileSync turns into an exception).
 */
function fakeGit({ root = null, remote = null } = {}) {
    return jest.fn((file, args) => {
        if (args.includes("rev-parse")) {
            if (root === null) throw new Error("fatal: not a git repository");
            return `${root}\n`;
        }
        if (args.includes("remote.origin.url")) {
            if (remote === null) throw new Error("exit 1");
            return `${remote}\n`;
        }
        throw new Error(`unexpected git call: ${args.join(" ")}`);
    });
}

const NO_ENV = {};

describe("project-id — remote origin slug", () => {
    beforeEach(() => projectId.clearProjectIdCache());

    it.each([
        ["git@github.com:acme/khala.git", "khala"],
        ["https://github.com/protonss4fun/khala", "khala"],
        ["https://github.com/acme/khala.git", "khala"],
        ["https://github.com/protonss4fun/khala/", "khala"],
        ["ssh://git@gitlab.com:22/acme/core.git", "core"],
        ["git@gitlab.com:acme/nodejs/edge-api-gateway.git", "edge-api-gateway"],
        ["/srv/git/my-app.git", "my-app"],
    ])("turns remote %s into %s", (remote, expected) => {
        // Arrange
        const exec = fakeGit({ root: "/work/some-folder", remote });

        // Act
        const id = projectId.projectIdForPath("/work/some-folder/src", { env: NO_ENV, exec });

        // Assert
        expect(id).toBe(expected);
    });

    it("uses the repo name even when the session is opened from another folder name", () => {
        // Arrange — the bug case: folder "my-app", repo khala.
        const exec = fakeGit({ root: "/Users/me/my-app", remote: "git@github.com:acme/khala.git" });

        // Act
        const id = projectId.projectIdForPath("/Users/me/my-app", { env: NO_ENV, exec });

        // Assert
        expect(id).toBe("khala");
    });
});

describe("project-id — fallbacks", () => {
    beforeEach(() => projectId.clearProjectIdCache());

    it("falls back to the git root basename when there is no origin remote", () => {
        // Arrange
        const exec = fakeGit({ root: "/work/my-repo", remote: null });

        // Act
        const id = projectId.projectIdForPath("/work/my-repo/deep/dir", { env: NO_ENV, exec });

        // Assert
        expect(id).toBe("my-repo");
    });

    it("falls back to the directory basename outside git (same as the old behavior)", () => {
        // Arrange
        const exec = fakeGit({ root: null });
        const cwd = "/work/plain-folder";

        // Act
        const id = projectId.projectIdForPath(cwd, { env: NO_ENV, exec });

        // Assert
        expect(id).toBe(path.basename(cwd));
        expect(projectId.repoRootForPath(cwd, { exec })).toBeNull();
    });

    it("returns an empty string for empty or non-string input", () => {
        // Arrange
        const exec = fakeGit({ root: "/x" });

        // Act / Assert
        expect(projectId.projectIdForPath("", { env: NO_ENV, exec })).toBe("");
        expect(projectId.projectIdForPath(undefined, { env: NO_ENV, exec })).toBe("");
        expect(projectId.repoRootForPath("", { exec })).toBeNull();
        expect(exec).not.toHaveBeenCalled();
    });

    it("lets KHALA_PROJECT win without calling git", () => {
        // Arrange
        const exec = fakeGit({ root: "/work/khala", remote: "git@github.com:o/khala.git" });

        // Act
        const id = projectId.projectIdForPath("/work/khala", { env: { KHALA_PROJECT: "forced" }, exec });

        // Assert
        expect(id).toBe("forced");
        expect(exec).not.toHaveBeenCalled();
    });

    it("never throws when git fails in any way (missing binary, timeout, odd output)", () => {
        // Arrange
        const missing = jest.fn(() => {
            const err = new Error("spawnSync git ENOENT");
            err.code = "ENOENT";
            throw err;
        });
        const blank = jest.fn(() => "   \n");
        const buffer = jest.fn((file, args) =>
            args.includes("rev-parse") ? Buffer.from("/work/buf-repo\n") : Buffer.from("")
        );

        // Act / Assert
        expect(() => projectId.projectIdForPath("/work/a", { env: NO_ENV, exec: missing })).not.toThrow();
        expect(projectId.projectIdForPath("/work/a", { env: NO_ENV, exec: missing })).toBe("a");
        projectId.clearProjectIdCache();
        expect(projectId.projectIdForPath("/work/b", { env: NO_ENV, exec: blank })).toBe("b");
        projectId.clearProjectIdCache();
        expect(projectId.projectIdForPath("/work/c", { env: NO_ENV, exec: buffer })).toBe("buf-repo");
    });

    it("passes a short timeout to git", () => {
        // Arrange
        const exec = fakeGit({ root: "/work/r", remote: null });

        // Act
        projectId.projectIdForPath("/work/r", { env: NO_ENV, exec });

        // Assert
        const opts = exec.mock.calls[0][2];
        expect(opts.timeout).toBe(projectId.GIT_TIMEOUT_MS);
        expect(opts.timeout).toBeLessThanOrEqual(2000);
    });
});

describe("project-id — file vs directory", () => {
    let tmp;

    beforeEach(() => {
        projectId.clearProjectIdCache();
        tmp = fs.mkdtempSync(path.join(os.tmpdir(), "khala-pid-"));
    });

    afterEach(() => fs.rmSync(tmp, { recursive: true, force: true }));

    it("asks git about the file's directory, not the file", () => {
        // Arrange
        const dir = path.join(tmp, "folder-a");
        fs.mkdirSync(dir);
        const file = path.join(dir, "index.js");
        fs.writeFileSync(file, "");
        const exec = fakeGit({ root: null });

        // Act
        const id = projectId.projectIdForPath(file, { env: NO_ENV, exec });

        // Assert
        expect(id).toBe("folder-a");
        expect(exec.mock.calls[0][1]).toEqual(["-C", dir, "rev-parse", "--show-toplevel"]);
    });

    it("uses a directory as given", () => {
        // Arrange
        const dir = path.join(tmp, "folder-b");
        fs.mkdirSync(dir);
        const exec = fakeGit({ root: null });

        // Act
        const id = projectId.projectIdForPath(dir, { env: NO_ENV, exec });

        // Assert
        expect(id).toBe("folder-b");
        expect(exec.mock.calls[0][1]).toEqual(["-C", dir, "rev-parse", "--show-toplevel"]);
    });
});

describe("project-id — cache", () => {
    beforeEach(() => projectId.clearProjectIdCache());

    it("calls git only once per question for the same path", () => {
        // Arrange
        const exec = fakeGit({ root: "/work/khala", remote: "git@github.com:o/khala.git" });

        // Act
        const first = projectId.projectIdForPath("/work/khala", { env: NO_ENV, exec });
        const callsAfterFirst = exec.mock.calls.length;
        const second = projectId.projectIdForPath("/work/khala", { env: NO_ENV, exec });
        projectId.repoRootForPath("/work/khala", { exec });

        // Assert
        expect(first).toBe("khala");
        expect(second).toBe("khala");
        expect(callsAfterFirst).toBe(2); // rev-parse + remote
        expect(exec).toHaveBeenCalledTimes(2);
        const revParses = exec.mock.calls.filter(([, args]) => args.includes("rev-parse"));
        expect(revParses).toHaveLength(1);
    });

    it("looks up the remote once per root, even from different subdirectories", () => {
        // Arrange
        const exec = fakeGit({ root: "/work/khala", remote: "git@github.com:o/khala.git" });

        // Act
        projectId.projectIdForPath("/work/khala/api", { env: NO_ENV, exec });
        projectId.projectIdForPath("/work/khala/hooks", { env: NO_ENV, exec });

        // Assert
        const remoteCalls = exec.mock.calls.filter(([, args]) => args.includes("remote.origin.url"));
        expect(remoteCalls).toHaveLength(1);
    });

    it("caches the 'no git' answer too", () => {
        // Arrange
        const exec = fakeGit({ root: null });

        // Act
        projectId.projectIdForPath("/work/plain", { env: NO_ENV, exec });
        projectId.projectIdForPath("/work/plain", { env: NO_ENV, exec });

        // Assert
        expect(exec).toHaveBeenCalledTimes(1);
    });
});

describe("project-id — real git repository", () => {
    let tmp;

    beforeEach(() => {
        projectId.clearProjectIdCache();
        tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "khala-pid-git-")));
    });

    afterEach(() => fs.rmSync(tmp, { recursive: true, force: true }));

    function git(cwd, ...args) {
        execFileSync("git", ["-C", cwd, ...args], { stdio: "ignore" });
    }

    it("resolves the origin slug of a real repo opened from a differently named folder", () => {
        // Arrange — a folder "my-app" that is the khala repo, and a subdirectory with a file.
        const repo = path.join(tmp, "my-app");
        const sub = path.join(repo, "api", "tests");
        fs.mkdirSync(sub, { recursive: true });
        const file = path.join(sub, "x.test.js");
        fs.writeFileSync(file, "");
        git(repo, "init", "-q");
        git(repo, "remote", "add", "origin", "git@github.com:acme/khala.git");

        // Act
        const fromRoot = projectId.projectIdForPath(repo, { env: NO_ENV });
        const fromFile = projectId.projectIdForPath(file, { env: NO_ENV });
        const root = projectId.repoRootForPath(sub);

        // Assert
        expect(fromRoot).toBe("khala");
        expect(fromFile).toBe("khala");
        expect(fs.realpathSync(root)).toBe(repo);
    });

    it("uses the root basename for a real repo without remote, and the dir basename outside git", () => {
        // Arrange
        const repo = path.join(tmp, "local-only");
        const sub = path.join(repo, "src");
        fs.mkdirSync(sub, { recursive: true });
        git(repo, "init", "-q");
        const outside = path.join(tmp, "not-a-repo");
        fs.mkdirSync(outside);

        // Act
        const inRepo = projectId.projectIdForPath(sub, { env: NO_ENV });
        const outsideId = projectId.projectIdForPath(outside, { env: NO_ENV });

        // Assert
        expect(inRepo).toBe("local-only");
        // tmpdir may sit inside a repo on some machine; then git answers that repo's root.
        // The basename is only asserted when there really is no git above.
        if (projectId.repoRootForPath(outside) === null) expect(outsideId).toBe("not-a-repo");
    });
});

describe("project-id — slugFromRemoteUrl", () => {
    it("returns an empty string for missing or empty urls", () => {
        // Act / Assert
        expect(projectId.slugFromRemoteUrl(null)).toBe("");
        expect(projectId.slugFromRemoteUrl("")).toBe("");
        expect(projectId.slugFromRemoteUrl(".git")).toBe("");
    });
});
