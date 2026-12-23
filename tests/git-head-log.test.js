"use strict";

// What git recorded in the HEAD log of a folder: which lines are a commit, and on which branch.
// The repositories are real ones (tests/git-kit.js): the log is git's own, not a copy of it.

const fs = require("fs");
const path = require("path");
const { execFileSync } = require("child_process");

const headLog = require("../hooks/git-head-log");
const { git, tempDir, createRepository, commit } = require("./git-kit");

describe("git-head-log", () => {
    let dir;
    let repo;
    let gitDir;
    beforeEach(() => {
        dir = tempDir("khala-head-log-");
        repo = createRepository(dir);
        gitDir = path.join(repo, ".git");
    });
    afterEach(() => {
        fs.rmSync(dir, { recursive: true, force: true });
    });

    /** What the log gained while `work` ran, as `[branch, sha]` pairs. */
    const during = (work, at = gitDir) => {
        const offset = headLog.logSizeOf(at);
        work();
        return headLog.commitsSince(at, offset).map(({ branch, sha }) => [branch, sha]);
    };

    describe("the git directory of a folder", () => {
        it("finds the repository from its root and from a folder inside it", () => {
            // Arrange
            const inside = path.join(repo, "src", "deep");
            fs.mkdirSync(inside, { recursive: true });

            // Act / Assert
            expect(headLog.gitDirOf(repo)).toBe(gitDir);
            expect(headLog.gitDirOf(inside)).toBe(gitDir);
        });

        it("follows a worktree to its own git directory, which shares the repository's", () => {
            // Arrange
            const tree = path.join(dir, "tree");
            git(repo, "worktree", "add", "-q", "-b", "feat/tree", tree);

            // Act
            const treeGitDir = headLog.gitDirOf(tree);

            // Assert
            expect(treeGitDir).toBe(path.join(gitDir, "worktrees", "tree"));
            expect(headLog.commonDirOf(treeGitDir)).toBe(headLog.commonDirOf(gitDir));
            expect(headLog.branchAt(treeGitDir)).toBe("feat/tree");
        });

        it("gives nothing for a folder in no repository, a relative path or a broken pointer", () => {
            // Arrange
            const broken = path.join(dir, "broken");
            fs.mkdirSync(broken);
            fs.writeFileSync(path.join(broken, ".git"), "not a pointer\n");

            // Act / Assert
            expect(headLog.gitDirOf(dir)).toBeNull();
            expect(headLog.gitDirOf("repo")).toBeNull();
            expect(headLog.gitDirOf(undefined)).toBeNull();
            expect(headLog.gitDirOf(broken)).toBeNull();
        });

        it("says which branch HEAD is on, and none when it is on no branch", () => {
            // Arrange / Act
            const onMain = headLog.branchAt(gitDir);
            git(repo, "checkout", "-q", "--detach");

            // Assert
            expect(onMain).toBe("main");
            expect(headLog.branchAt(gitDir)).toBe("");
            expect(headLog.branchAt(path.join(dir, "nowhere"))).toBe("");
        });
    });

    describe("the commits made since a mark", () => {
        it("counts a quiet commit on the branch it went to, and nothing before the mark", () => {
            // Arrange
            git(repo, "checkout", "-q", "-b", "feat/cost");
            commit(repo, "before the mark");

            // Act
            let sha;
            const made = during(() => {
                sha = commit(repo, "one");
            });

            // Assert
            expect(made).toEqual([["feat/cost", sha]]);
        });

        it("counts the first commit of a repository, whose log did not exist at the mark", () => {
            // Arrange
            const fresh = path.join(dir, "fresh");
            fs.mkdirSync(fresh);
            git(fresh, "init", "-q", "-b", "main");
            const freshGitDir = path.join(fresh, ".git");

            // Act
            const offset = headLog.logSizeOf(freshGitDir);
            const sha = commit(fresh, "root");

            // Assert
            expect(offset).toBe(0);
            expect(headLog.commitsSince(freshGitDir, offset)).toEqual([{ branch: "main", sha }]);
        });

        it("gives each commit the branch it was made on when the command changes branch", () => {
            // Arrange / Act
            const shas = [];
            const made = during(() => {
                shas.push(commit(repo, "on main"));
                git(repo, "checkout", "-q", "-b", "feat/a");
                shas.push(commit(repo, "on a"));
                git(repo, "switch", "-q", "-c", "feat/b");
                shas.push(commit(repo, "on b"));
                git(repo, "checkout", "-q", "main");
            });

            // Assert
            expect(made).toEqual([
                ["main", shas[0]],
                ["feat/a", shas[1]],
                ["feat/b", shas[2]],
            ]);
        });

        it("does not count an amend, a cherry-pick, a revert or a merge", () => {
            // Arrange
            git(repo, "checkout", "-q", "-b", "feat/other");
            const picked = commit(repo, "to pick");
            git(repo, "checkout", "-q", "main");
            const reverted = commit(repo, "to revert");

            // Act
            const made = during(() => {
                git(repo, "commit", "-q", "--amend", "-m", "amended");
                git(repo, "cherry-pick", picked);
                git(repo, "revert", "--no-edit", reverted);
                git(repo, "checkout", "-q", "-b", "feat/side", "HEAD~3");
                commit(repo, "side");
                git(repo, "checkout", "-q", "main");
                git(repo, "merge", "-q", "--no-ff", "-m", "merge side", "feat/side");
            });

            // Assert: only the plain commit on the side branch
            expect(made.map(([branch]) => branch)).toEqual(["feat/side"]);
        });

        it("does not count a commit made on no branch", () => {
            // Arrange / Act
            const made = during(() => {
                git(repo, "checkout", "-q", "--detach");
                commit(repo, "detached");
                git(repo, "checkout", "-q", "main");
            });

            // Assert
            expect(made).toEqual([]);
        });

        it("does not count the commits a rebase replays, nor one made before it in the same stretch", () => {
            // Arrange
            git(repo, "checkout", "-q", "-b", "feat/topic");
            commit(repo, "topic");
            git(repo, "checkout", "-q", "main");
            commit(repo, "main moves");
            git(repo, "checkout", "-q", "feat/topic");

            // Act
            let after;
            const made = during(() => {
                commit(repo, "before the rebase");
                git(repo, "rebase", "-q", "main");
                after = commit(repo, "after the rebase");
            });

            // Assert
            expect(made).toEqual([["feat/topic", after]]);
        });

        it("keeps a commit on the name the branch had when it was made", () => {
            // Arrange
            git(repo, "checkout", "-q", "-b", "feat/old");

            // Act
            let first;
            let second;
            const made = during(() => {
                first = commit(repo, "as old");
                git(repo, "branch", "-m", "feat/new");
                second = commit(repo, "as new");
            });

            // Assert
            expect(made).toEqual([
                ["feat/old", first],
                ["feat/new", second],
            ]);
        });

        it("does not give a branch without history the commits made before it was created", () => {
            // Arrange / Act: `checkout --orphan` writes no line in the log
            let root;
            const made = during(() => {
                commit(repo, "on main");
                git(repo, "checkout", "-q", "--orphan", "feat/orphan");
                root = commit(repo, "root of the orphan");
            });
            const unborn = during(() => {
                commit(repo, "on the orphan");
                git(repo, "checkout", "-q", "--orphan", "feat/unborn");
            });

            // Left without a commit: the checkout that leaves it must not name it either.
            const left = during(() => {
                commit(repo, "still on the orphan");
                git(repo, "checkout", "-q", "--orphan", "feat/never");
                git(repo, "checkout", "-q", "-f", "main");
            });

            // Assert
            expect(made).toEqual([["feat/orphan", root]]);
            expect(unborn).toEqual([]);
            expect(left).toEqual([]);
        });

        it.each([["-r"], ["--rebase"]])("does not count a commit made before a pull that rebases (%s)", (flag) => {
            // Arrange: a remote that moved, and a local commit to replay on top of it
            const remote = createRepository(dir, "remote");
            git(repo, "remote", "add", "origin", remote);
            git(repo, "fetch", "-q", "origin");
            git(repo, "branch", "-q", "--set-upstream-to=origin/main", "main");
            git(repo, "reset", "-q", "--hard", "origin/main");
            commit(remote, "the remote moves");

            // Act
            let after;
            const made = during(() => {
                commit(repo, "before the pull");
                git(repo, "pull", "-q", flag);
                after = commit(repo, "after the pull");
            });

            // Assert
            expect(made).toEqual([["main", after]]);
        });

        it("does not guess the branch of a commit made before a line that tells nothing", () => {
            // Arrange: a line without a message, between two commits
            const offset = headLog.logSizeOf(gitDir);
            commit(repo, "before");
            const sha = git(repo, "rev-parse", "HEAD").trim();
            fs.appendFileSync(path.join(gitDir, "logs", "HEAD"), `${sha} ${sha} Ada <ada@example.test> 1764770000 +0000\n`);
            const after = commit(repo, "after");

            // Act / Assert
            expect(headLog.commitsSince(gitDir, offset)).toEqual([{ branch: "main", sha: after }]);
        });

        it("reads the branch of a ref that is only packed", () => {
            // Arrange / Act
            git(repo, "checkout", "-q", "-b", "feat/packed");
            let sha;
            const made = during(() => {
                sha = commit(repo, "one");
                git(repo, "pack-refs", "--all");
            });

            // Assert
            expect(fs.existsSync(path.join(gitDir, "refs", "heads", "feat", "packed"))).toBe(false);
            expect(made).toEqual([["feat/packed", sha]]);
        });

        it("drops the commits of a stretch whose checkout went to another branch than the one read", () => {
            // Arrange: a log that says HEAD went to `feat/else`, while HEAD is on `main`
            const offset = headLog.logSizeOf(gitDir);
            const kept = commit(repo, "before the move");
            const sha = git(repo, "rev-parse", "HEAD").trim();
            const who = "Ada <ada@example.test> 1764770000 +0000";
            fs.appendFileSync(path.join(gitDir, "logs", "HEAD"), `${sha} ${sha} ${who}\tcheckout: moving from main to feat/else\n`);
            commit(repo, "after the move");

            // Act / Assert: the commit after the move has no branch that can be told
            expect(headLog.commitsSince(gitDir, offset)).toEqual([{ branch: "main", sha: kept }]);
        });

        it("is not held by a pipe planted where a file is expected", () => {
            // Arrange
            if (process.platform === "win32") return;
            const offset = headLog.logSizeOf(gitDir);
            commit(repo, "one");
            // Planted after the commit: git itself would wait on it.
            execFileSync("mkfifo", [path.join(gitDir, "commondir")]);

            // Act
            const started = Date.now();
            const made = headLog.commitsSince(gitDir, offset);

            // Assert: read as a repository without that file, at once
            expect(Date.now() - started).toBeLessThan(1000);
            expect(made).toHaveLength(1);
        });

        it("reads the log of a worktree, not the one of the folder it was added from", () => {
            // Arrange
            const tree = path.join(dir, "tree");
            git(repo, "worktree", "add", "-q", "-b", "feat/tree", tree);
            const treeGitDir = headLog.gitDirOf(tree);
            const mainOffset = headLog.logSizeOf(gitDir);

            // Act
            let sha;
            const made = during(() => {
                sha = commit(tree, "in the tree");
            }, treeGitDir);

            // Assert
            expect(made).toEqual([["feat/tree", sha]]);
            expect(headLog.commitsSince(gitDir, mainOffset)).toEqual([]);
        });

        it("counts nothing when the mark is not where a line of this log ends", () => {
            // Arrange
            const offset = headLog.logSizeOf(gitDir);
            commit(repo, "one");

            // Act / Assert: inside a line, past the end, negative, not a number
            expect(headLog.commitsSince(gitDir, offset - 3)).toEqual([]);
            expect(headLog.commitsSince(gitDir, offset + 100000)).toEqual([]);
            expect(headLog.commitsSince(gitDir, -1)).toEqual([]);
            expect(headLog.commitsSince(gitDir, 1.5)).toEqual([]);
            expect(headLog.commitsSince(path.join(dir, "nowhere"), 0)).toEqual([]);
        });

        it("counts nothing when more was appended than one command plausibly writes", () => {
            // Arrange
            const offset = headLog.logSizeOf(gitDir);
            commit(repo, "one");
            fs.appendFileSync(path.join(gitDir, "logs", "HEAD"), `${"x".repeat(headLog.MAX_LOG_BYTES)}\n`);

            // Act / Assert
            expect(headLog.commitsSince(gitDir, offset)).toEqual([]);
        });
    });

    describe("the repositories of the remotes", () => {
        it("reads the path of an address however the remote writes it", () => {
            expect(headLog.remotePathOf("https://github.com/Acme/Khala.git")).toBe("acme/khala");
            expect(headLog.remotePathOf("https://user@github.com/acme/khala/")).toBe("acme/khala");
            expect(headLog.remotePathOf("https://x-access-token:secret@github.com/acme/khala.git")).toBe("acme/khala");
            expect(headLog.remotePathOf("git@github.com:acme/khala.git")).toBe("acme/khala");
            expect(headLog.remotePathOf("work-alias:acme/khala")).toBe("acme/khala");
            expect(headLog.remotePathOf("ssh://git@gitlab.com:22/group/sub/repo.git")).toBe("group/sub/repo");
            expect(headLog.remotePathOf("git@github.com:123/khala.git")).toBe("123/khala");
            expect(headLog.remotePathOf("../sibling/repo")).toBe("");
            expect(headLog.remotePathOf("/Users/ada/repo")).toBe("");
            expect(headLog.remotePathOf("")).toBe("");
            expect(headLog.remotePathOf(undefined)).toBe("");
        });

        it("lists every remote of the repository, and none for a folder without a configuration", () => {
            // Arrange
            git(repo, "remote", "add", "origin", "git@github.com:acme/khala.git");
            git(repo, "remote", "add", "upstream", "https://gitlab.com/group/sub/repo.git");

            // Act / Assert
            // A submodule has a `url` too, and it is another repository.
            git(repo, "config", "submodule.lib.url", "https://github.com/other/lib.git");
            git(repo, "config", "branch.main.remote", "origin");
            expect([...headLog.remotePathsOf(headLog.commonDirOf(gitDir))].sort()).toEqual(["acme/khala", "group/sub/repo"]);
            expect(headLog.remotePathsOf(path.join(dir, "nowhere")).size).toBe(0);
        });
    });

    describe("where the log reaches a moment", () => {
        const sha = (n) => String(n).padStart(40, "0").replace(/^0/, "a");
        const line = (n, seconds) => `${sha(n)} ${sha(n + 1)} Ada <ada@example.test> ${seconds} -0300\tcommit: c${n}\n`;
        const writeLog = (text) => {
            const fake = path.join(dir, "fake-git");
            fs.mkdirSync(path.join(fake, "logs"), { recursive: true });
            fs.writeFileSync(path.join(fake, "logs", "HEAD"), text);
            return fake;
        };

        it("is the offset of the first line written at or after the moment", () => {
            // Arrange
            const first = line(1, 1000);
            const fake = writeLog(first + line(2, 2000) + line(3, 3000));

            // Act / Assert
            expect(headLog.offsetSince(fake, 2000 * 1000)).toBe(Buffer.byteLength(first));
            expect(headLog.offsetSince(fake, 1500 * 1000)).toBe(Buffer.byteLength(first));
            expect(headLog.offsetSince(fake, 0)).toBe(0);
        });

        it("is the size of the log when nothing moved since, and -1 when it cannot be read", () => {
            // Arrange
            const text = line(1, 1000);
            const fake = writeLog(text);

            // Act / Assert
            expect(headLog.offsetSince(fake, 5000 * 1000)).toBe(Buffer.byteLength(text));
            expect(headLog.offsetSince(path.join(dir, "nowhere"), 0)).toBe(-1);
            expect(headLog.offsetSince(fake, NaN)).toBe(-1);
        });

        it("reads only the end of a long log, from its first whole line", () => {
            // Arrange — a log longer than what is read, every line after the moment
            const one = line(1, 9000);
            const count = Math.ceil(headLog.MAX_LOG_BYTES / one.length) + 2;
            const fake = writeLog(one.repeat(count));
            const size = one.length * count;

            // Act
            const offset = headLog.offsetSince(fake, 0);

            // Assert — at the start of a line, within the part that is read
            expect(offset % one.length).toBe(0);
            expect(size - offset).toBeLessThanOrEqual(headLog.MAX_LOG_BYTES);
            expect(offset).toBeGreaterThan(0);
        });

        it("hands commitsSince the commits made after the moment in a real repository", () => {
            // Arrange
            const before = Date.now() - 60 * 60 * 1000;
            const made = commit(repo, "after");

            // Act
            const seen = headLog.commitsSince(gitDir, headLog.offsetSince(gitDir, before)).map(({ sha: id }) => id);

            // Assert
            expect(seen).toContain(made);
            expect(headLog.commitsSince(gitDir, headLog.offsetSince(gitDir, Date.now() + 60 * 60 * 1000))).toEqual([]);
        });
    });
});
