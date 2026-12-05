"use strict";

// What a session delivered, noted around its Bash calls: the commits git recorded while a command
// ran, and the pull request it opened. Real repositories (tests/git-kit.js), a temp state folder.

const fs = require("fs");
const path = require("path");
const { spawnSync } = require("child_process");

const deliveries = require("../hooks/usage-deliveries");
const { git, tempDir, createRepository, commit } = require("./git-kit");

const PR = "https://github.com/acme/khala/pull/168";
const MR = "https://gitlab.com/group/sub/repo/-/merge_requests/12";
const ENV = Object.freeze({ KHALA_API_KEY: "p4f_live_x", KHALA_URL: "http://localhost:5001", KHALA_COST_BY_BRANCH: "1" });

describe("usage-deliveries", () => {
    let dir;
    let repo;
    let state;
    let calls = 0;
    beforeEach(() => {
        dir = tempDir("khala-deliveries-");
        repo = createRepository(dir);
        git(repo, "remote", "add", "origin", "git@github.com:acme/khala.git");
        git(repo, "checkout", "-q", "-b", "feat/cost");
        state = path.join(dir, "state");
        fs.mkdirSync(state);
    });
    afterEach(() => {
        fs.rmSync(dir, { recursive: true, force: true });
    });

    const event = (name, command, more = {}) => ({ hook_event_name: name, tool_name: "Bash", session_id: "s1", cwd: repo, tool_input: { command }, ...more });

    /**
     * One Bash call as the hooks see it: the event before, the work the command does, the event after.
     * @returns {number} how many notes the call left
     */
    function call(command, work = () => {}, { output = "", failed = false, sessionId = "s1", cwd = repo } = {}) {
        calls += 1;
        const shared = { tool_use_id: `toolu_${calls}`, session_id: sessionId, cwd };
        deliveries.mark(event("PreToolUse", command, shared), { dir: state });
        work();
        const after = failed ? event("PostToolUseFailure", command, { ...shared, error: output }) : event("PostToolUse", command, { ...shared, tool_response: { stdout: output, stderr: "" } });
        return deliveries.settle(after, { dir: state });
    }

    const delivered = (sessionId = "s1", folder = repo) => Object.fromEntries(deliveries.deliveriesOf(sessionId, folder, { dir: state }));

    describe("commits", () => {
        it("counts a quiet commit made deep inside a long command, on its branch", () => {
            // Arrange / Act
            const notes = call('npm test 2>&1 | tail -5 && git add -A && git commit -q -m "one" && git push -q', () => commit(repo, "one"));

            // Assert
            expect(notes).toBe(1);
            expect(delivered()).toEqual({ "feat/cost": { commits: 1, prUrl: "" } });
        });

        it("counts every commit of a command, each on the branch it went to", () => {
            // Arrange / Act
            call("./release.sh --commit", () => {
                commit(repo, "one");
                commit(repo, "two");
                git(repo, "checkout", "-q", "-b", "feat/next");
                commit(repo, "three");
            });

            // Assert
            expect(delivered()).toEqual({ "feat/cost": { commits: 2, prUrl: "" }, "feat/next": { commits: 1, prUrl: "" } });
        });

        it("counts a commit of a command that failed afterwards", () => {
            // Arrange / Act
            call('git commit -q -m "one" && git push', () => commit(repo, "one"), { failed: true, output: "Exit code 1" });

            // Assert
            expect(delivered()).toEqual({ "feat/cost": { commits: 1, prUrl: "" } });
        });

        it("counts nothing for a command that committed nothing, or only amended", () => {
            // Arrange / Act
            call('git commit -q -m "nothing staged"');
            call("git commit -q --amend --no-edit", () => git(repo, "commit", "-q", "--amend", "-m", "again"));

            // Assert
            expect(delivered()).toEqual({});
        });

        it("counts a commit once when two calls running at the same time both saw it", () => {
            // Arrange: two calls of one message are marked before either runs
            const first = { tool_use_id: "toolu_a", session_id: "s1", cwd: repo };
            const second = { tool_use_id: "toolu_b", session_id: "s1", cwd: repo };
            deliveries.mark(event("PreToolUse", "git commit -q -m one", first), { dir: state });
            deliveries.mark(event("PreToolUse", "git commit --dry-run", second), { dir: state });
            commit(repo, "one");

            // Act
            deliveries.settle(event("PostToolUse", "git commit -q -m one", first), { dir: state });
            deliveries.settle(event("PostToolUse", "git commit --dry-run", second), { dir: state });

            // Assert
            expect(delivered()).toEqual({ "feat/cost": { commits: 1, prUrl: "" } });
        });

        it("does not mark a command that could not deliver, so its commits are not looked for", () => {
            // Arrange / Act
            const notes = call("./deploy.sh", () => commit(repo, "made by a script"));

            // Assert
            expect(notes).toBe(0);
            expect(fs.readdirSync(state)).toEqual([]);
        });

        it("does not count a commit made on no branch, or on a branch the server would not take", () => {
            // Arrange / Act
            call("git commit -q -m odd", () => {
                git(repo, "checkout", "-q", "-b", `${"x".repeat(200)}/${"y".repeat(100)}`);
                commit(repo, "odd");
            });
            call("git commit -q -m detached", () => {
                git(repo, "checkout", "-q", "--detach");
                commit(repo, "detached");
            });

            // Assert
            expect(delivered()).toEqual({});
        });

        it("keeps apart the sessions, and the repositories", () => {
            // Arrange
            const other = createRepository(dir, "other");
            git(other, "checkout", "-q", "-b", "feat/cost");

            // Act
            call("git commit -q -m here", () => commit(repo, "here"));
            call("git commit -q -m there", () => commit(other, "there"), { cwd: other });
            call("git commit -q -m theirs", () => commit(repo, "theirs"), { sessionId: "s2" });

            // Assert: s1 made one commit in each repository, and only this repository's shows here
            expect(delivered("s1", repo)).toEqual({ "feat/cost": { commits: 1, prUrl: "" } });
            expect(delivered("s1", other)).toEqual({ "feat/cost": { commits: 1, prUrl: "" } });
            expect(delivered("s2", repo)).toEqual({ "feat/cost": { commits: 1, prUrl: "" } });
            expect(delivered("s1", dir)).toEqual({});
        });

        it("counts a commit made in a worktree the session's shell is in, for the same repository", () => {
            // Arrange
            const tree = path.join(dir, "tree");
            git(repo, "worktree", "add", "-q", "-b", "feat/tree", tree);

            // Act
            call("git commit -q -m tree", () => commit(tree, "tree"), { cwd: tree });

            // Assert
            expect(delivered("s1", repo)).toEqual({ "feat/tree": { commits: 1, prUrl: "" } });
        });

        it("does not count a commit made in another folder than the one the command started in", () => {
            // Arrange
            const tree = path.join(dir, "tree");
            git(repo, "worktree", "add", "-q", "-b", "feat/tree", tree);

            // Act: the shell is in the repository, the command goes to the worktree
            call(`cd ${tree} && git commit -q -m tree`, () => commit(tree, "tree"));

            // Assert
            expect(delivered()).toEqual({});
        });

        it("takes no mark outside a repository, without a call id, or for another tool", () => {
            // Arrange / Act / Assert
            expect(deliveries.mark(event("PreToolUse", "git commit -m x", { tool_use_id: "t1", cwd: dir }), { dir: state })).toBe(false);
            expect(deliveries.mark(event("PreToolUse", "git commit -m x"), { dir: state })).toBe(false);
            expect(deliveries.mark({ ...event("PreToolUse", "git commit -m x", { tool_use_id: "t1" }), tool_name: "Read" }, { dir: state })).toBe(false);
            expect(deliveries.settle(event("PostToolUse", "git commit -m x", { tool_use_id: "never-marked" }), { dir: state })).toBe(0);
            expect(deliveries.settle(event("PostToolUse", "git commit -m x"), { dir: state })).toBe(0);
        });

        it("ignores a mark that is not one, and notes that are not notes", () => {
            // Arrange
            const shared = { tool_use_id: "toolu_x" };
            deliveries.mark(event("PreToolUse", "git commit -m x", shared), { dir: state });
            const [file] = fs.readdirSync(state);
            fs.writeFileSync(path.join(state, file), JSON.stringify({ gitDir: "relative/.git", offset: "0" }));
            fs.writeFileSync(path.join(state, "khala-deliveries-s1.json"), JSON.stringify(["not json", "{}", JSON.stringify(["commit", 1, 2, 3])]));

            // Act / Assert
            expect(deliveries.settle(event("PostToolUse", "git commit -m x", shared), { dir: state })).toBe(0);
            expect(delivered()).toEqual({});
        });
    });

    describe("pull requests", () => {
        const opened = (command, output = `${PR}\n`, work, opts) => {
            call(command, work, { output, ...opts });
            return delivered();
        };

        it("counts the one address a call printed, on the branch the folder is on", () => {
            expect(opened('git push -q -u origin HEAD && gh pr create --title "t" --body "b" 2>&1 | tail -3')).toEqual({ "feat/cost": { commits: 0, prUrl: PR } });
        });

        it("counts it with the commit of the same command, and on the branch the command created", () => {
            // Arrange / Act
            let sha;
            const got = opened('git checkout -q -b feat/new && git commit -q -m "one" && gh pr create --fill', undefined, () => {
                git(repo, "checkout", "-q", "-b", "feat/new");
                sha = commit(repo, "one");
            });

            // Assert
            expect(sha).toMatch(/^[0-9a-f]{40}$/);
            expect(got).toEqual({ "feat/new": { commits: 1, prUrl: PR } });
        });

        it("takes the branch the command names over the one the folder is on", () => {
            expect(opened("gh pr create --head feat/named --fill")).toEqual({ "feat/named": { commits: 0, prUrl: PR } });
            expect(opened('gh pr create -H "feat/quoted" --fill')["feat/quoted"]).toEqual({ commits: 0, prUrl: PR });
        });

        it("reads a body written as a quoted here-document, and variables set for the command", () => {
            // Arrange
            const command = ["GH_PROMPT_DISABLED=1 gh pr create --title \"t\" --body \"$(cat <<'EOF'", "## Summary", "gh pr create --head other; glab mr create", "EOF", ')"'].join("\n");

            // Act / Assert
            expect(opened(command)).toEqual({ "feat/cost": { commits: 0, prUrl: PR } });
        });

        it("counts a gitlab merge request of a remote, by its source branch", () => {
            // Arrange
            git(repo, "remote", "add", "lab", "https://gitlab.com/group/sub/repo.git");

            // Act / Assert
            expect(opened("glab mr create --fill --source-branch feat/lab", `${MR}\n`)).toEqual({ "feat/lab": { commits: 0, prUrl: MR } });
        });

        it("keeps the last pull request noted for a branch", () => {
            // Arrange / Act
            opened("gh pr create --fill");
            const got = opened("gh pr create --fill --base next", "https://github.com/acme/khala/pull/169\n");

            // Assert
            expect(got["feat/cost"].prUrl).toBe("https://github.com/acme/khala/pull/169");
        });

        it.each([
            ["a pull request of another repository", "gh pr create --fill", "https://github.com/acme/other/pull/3\n"],
            ["a call that printed no address", "gh pr create --fill", "pull request create failed\n"],
            ["two addresses in the output", "gh pr create --fill", `${PR}\nhttps://github.com/acme/khala/pull/9\n`],
            ["an address inside a sentence", "gh pr create --fill", `see ${PR} for details\n`],
            ["a pull request that already existed", "gh pr create --fill", `a pull request for branch "feat/cost" already exists:\n${PR}\n`],
            ["one opened in the browser", "gh pr create --web", `${PR}\n`],
            ["a dry run", "gh pr create --fill --dry-run", `${PR}\n`],
            ["another repository named in the command", "gh pr create --fill --repo acme/khala", `${PR}\n`],
            ["two openers in one command", "gh pr create --fill; gh pr create --fill --base next", `${PR}\n`],
            ["a branch named twice", "gh pr create --head a --head b", `${PR}\n`],
            ["a branch that cannot be read", 'gh pr create --head "$BRANCH"', `${PR}\n`],
            ["a fork's branch that is not the folder's", "gh pr create --head fork:feat/else", `${PR}\n`],
            ["no branch named in a command that moves to another folder", "cd ../tree && gh pr create --fill", `${PR}\n`],
            ["no branch named with the forge pointed elsewhere", "GH_REPO=acme/khala gh pr create --fill", `${PR}\n`],
            ["a command that only mentions the opener in a quoted text", 'git commit -q -m "then gh pr create"', `${PR}\n`],
            ["a glab merge request whose branch an issue names", "glab mr create --related-issue 4", `${PR}\n`],
            ["one followed by a step that may change branch", "gh pr create --fill; git checkout main", `${PR}\n`],
            ["one followed by a step that prints", "gh pr create --fill 2>/dev/null; echo done", `${PR}\n`],
            ["one followed by a file printed, not piped", "gh pr create --fill; cat notes.txt", `${PR}\n`],
            ["one whose failure prints a file", "gh pr create --fill || cat last-pr.txt", `${PR}\n`],
            ["one piped to a filter that reads a file", "gh pr create --fill | grep -f patterns.txt x", `${PR}\n`],
            ["one piped to something that is not a filter", "gh pr create --fill | xargs open", `${PR}\n`],
            ["one piped to a grep that reads the folder", "gh pr create --fill | grep -rh pull", `${PR}\n`],
            ["one that follows another call to the forge", "gh pr view 12 --json url -q .url && gh pr create --fill 2>&1 | tail -1", `${PR}\n`],
            ["one that follows the forge called by its path", "/opt/homebrew/bin/gh pr view 9; gh pr create --fill | tail -1", `${PR}\n`],
            ["one that follows the forge called through another command", "time gh pr view 9; gh pr create --fill | tail -1", `${PR}\n`],
            ["one that follows the forge called inside a substitution", "echo $(gh pr view --json url -q .url); gh pr create --fill | tail -1", `${PR}\n`],
            ["one piped to a filter that cuts a line short", "gh pr create --fill | head -c 54", `${PR}\n`],
            ["one piped to a grep that prints only the match", "gh pr create --fill | grep -o https:..github.com.acme.khala.pull.1", `${PR}\n`],
            ["one piped to a grep whose pattern is a flag", "gh pr create --fill | grep -rhepull", `${PR}\n`],
            ["one that runs only when the step before it failed", "cat .pr-url || gh pr create --fill", `${PR}\n`],
            ["a branch the shell still expands", "gh pr create --head $BRANCH", `${PR}\n`],
            ["a branch that is a command", "gh pr create --head $(git branch --show-current)", `${PR}\n`],
            ["another repository named with a glued short flag", "gh pr create -fR acme/khala", `${PR}\n`],
            ["no branch named with git pointed at another folder", "git -C ../tree push -q && gh pr create --fill", `${PR}\n`],
            ["no branch named with another git directory", "git --git-dir=../tree/.git push && gh pr create --fill", `${PR}\n`],
            ["no branch named in a subshell that moves", "(cd ../tree && gh pr create --fill)", `${PR}\n`],
            ["an address longer than the server stores", "gh pr create --fill", `https://github.com/acme/${"k".repeat(600)}/pull/1\n`],
        ])("does not count %s", (_name, command, output) => {
            expect(opened(command, output)).toEqual({});
        });

        it("does not take a submodule's address for one of the repository's remotes", () => {
            // Arrange
            git(repo, "config", "submodule.lib.url", "https://github.com/other/lib.git");

            // Act / Assert
            expect(opened("gh pr create --head feat/cost", "https://github.com/other/lib/pull/3\n")).toEqual({});
        });

        it("counts one whose output goes through a filter, and a remote that signs in with a token", () => {
            // Arrange
            git(repo, "remote", "set-url", "origin", "https://x-access-token:secret@github.com/acme/khala.git");

            // Act / Assert
            expect(opened("gh pr create --fill 2>&1 | grep -v Warning | tail -3")).toEqual({ "feat/cost": { commits: 0, prUrl: PR } });
            expect(opened("gh pr create --fill | head -n 2 | tail -1")).toEqual({ "feat/cost": { commits: 0, prUrl: PR } });
        });

        it("reads no flag from a comment, and takes a command that ends in a separator", () => {
            expect(opened("gh pr create --fill # --head feat/old")).toEqual({ "feat/cost": { commits: 0, prUrl: PR } });
            expect(opened("gh pr create --fill;\n")).toEqual({ "feat/cost": { commits: 0, prUrl: PR } });
        });

        it("counts one opened after a plain move to a folder of the same working tree", () => {
            // Arrange
            fs.mkdirSync(path.join(repo, "api"));

            // Act / Assert
            expect(opened(`cd ${repo} && git push -q -u origin HEAD && gh pr create --fill`)).toEqual({ "feat/cost": { commits: 0, prUrl: PR } });
            expect(opened("cd ./api && gh pr create --fill | tail -1")).toEqual({ "feat/cost": { commits: 0, prUrl: PR } });
            expect(opened('cd "./api" && gh pr create --fill')).toEqual({ "feat/cost": { commits: 0, prUrl: PR } });
        });

        it("reads the move from the folder the command started in, not the one the shell ended in", () => {
            // Arrange — the command starts in `api` and moves up; afterwards the shell is in the repository
            const api = path.join(repo, "api");
            fs.mkdirSync(api);
            const shared = { tool_use_id: "toolu_moved" };
            const command = "cd .. && gh pr create --fill";

            // Act: read from the folder after the call, `cd ..` would leave the repository
            deliveries.mark(event("PreToolUse", command, { ...shared, cwd: api }), { dir: state });
            deliveries.settle(event("PostToolUse", command, { ...shared, cwd: repo, tool_response: `${PR}\n` }), { dir: state });

            // Assert
            expect(delivered()).toEqual({ "feat/cost": { commits: 0, prUrl: PR } });
            expect(deliveries.pullRequestOf(command, `${PR}\n`, path.join(repo, ".git"), repo)).toBeNull();
        });

        it("follows a move written in full, but not one from where the shell is, on a mark with no folder", () => {
            // Arrange — a mark as the version before wrote it
            const settleOld = (command, id) => {
                const shared = { tool_use_id: id };
                deliveries.mark(event("PreToolUse", command, shared), { dir: state });
                const file = path.join(state, fs.readdirSync(state).find((name) => name.includes(id)));
                const { cwd: _cwd, ...old } = JSON.parse(fs.readFileSync(file, "utf8"));
                fs.writeFileSync(file, JSON.stringify(old));
                return deliveries.settle(event("PostToolUse", command, { ...shared, tool_response: `${PR}\n` }), { dir: state });
            };

            // Act / Assert
            expect(settleOld("cd ./. && gh pr create --fill", "toolu_old1")).toBe(0);
            expect(settleOld(`cd ${repo} && gh pr create --fill`, "toolu_old2")).toBe(1);
        });

        it("counts one that follows a check of who is signed in to the forge", () => {
            expect(opened("gh auth status && gh pr create --fill")).toEqual({ "feat/cost": { commits: 0, prUrl: PR } });
            expect(opened("GH_PAGER= gh auth status -h github.com >/dev/null 2>&1 && gh pr create --fill | tail -1")).toEqual({ "feat/cost": { commits: 0, prUrl: PR } });
            git(repo, "remote", "add", "lab", "https://gitlab.com/group/sub/repo.git");
            expect(opened("glab auth status && glab mr create --fill", `${MR}\n`)["feat/cost"].prUrl).toBe(MR);
        });

        it.each([
            ["a move to a folder the shell still expands", "cd $REPO && gh pr create --fill"],
            ["a move back to the folder before", "cd - && gh pr create --fill"],
            ["a move by a bare name, which the shell may look up elsewhere", "cd api && gh pr create --fill"],
            ["a move out of the repository", "cd ../.. && gh pr create --fill"],
            ["a move with something else on its line", "cd ./api 2>/dev/null && gh pr create --fill"],
            ["a move the shell keeps a stack of", "pushd ./api && gh pr create --fill"],
            ["a move with a variable set for it", "FOO=1 cd ./api && gh pr create --fill"],
            ["a move with its output sent away, glued to it", "cd>/dev/null ../tree && gh pr create --fill"],
            ["a move with its input taken from a file, glued to it", "cd</dev/null ../tree && gh pr create --fill"],
            ["a move with all its output sent away, glued to it", "cd&>/dev/null ../tree && gh pr create --fill"],
            ["a move by the name zsh also gives it", "chdir ../tree && gh pr create --fill"],
            ["a move called as a builtin", "builtin cd ../tree && gh pr create --fill"],
            ["a move called through command", "command -p cd ../tree && gh pr create --fill"],
            ["a move that is timed", "time cd ../tree && gh pr create --fill"],
            ["a move that is negated", "! cd ../tree; gh pr create --fill"],
            ["a move inside a condition", "if true; then cd ../tree; fi; gh pr create --fill"],
            ["a move off the shell's stack", "popd && gh pr create --fill"],
            ["a second move that stays where the first went", "cd ../tree && cd . && gh pr create --fill"],
            ["a move through a link into a folder of another working tree", "cd ./deep && gh pr create --fill"],
            ["two moves, of which the first may have failed", "cd ./gone; cd .. && gh pr create --fill"],
            ["a second move that runs only when the first failed", "cd ./api || cd ..; gh pr create --fill"],
            ["a move through a link into another working tree", "cd ./link && gh pr create --fill"],
            ["a move to a sibling working tree of the repository", "cd ../tree && gh pr create --fill"],
            ["a move to a folder that is not there", "cd ./gone; gh pr create --fill"],
            ["a move the shell would follow through a link when the written path is not there", "cd ./link/../tree && gh pr create --fill"],
            ["a move into the git directory, where another working tree's HEAD is read", "cd ./.git/worktrees/tree && gh pr create --fill"],
            ["a move with a backslash before it", "\\cd ../tree && gh pr create --fill"],
            ["a sign-in check that prints the token", "gh auth status --show-token && gh pr create --fill"],
            ["another question to the forge about who is signed in", "gh auth token && gh pr create --fill"],
            ["a sign-in check followed by another call to the forge", "gh auth status; gh pr view 9; gh pr create --fill | tail -1"],
        ])("does not count one after %s", (_name, command) => {
            // Arrange
            fs.mkdirSync(path.join(repo, "api"));
            const tree = path.join(dir, "tree");
            git(repo, "worktree", "add", "-q", "-b", "feat/tree", tree);
            fs.symlinkSync(tree, path.join(repo, "link"));
            // A link to a folder inside the other tree: only its real path tells whose it is.
            fs.mkdirSync(path.join(tree, "sub"));
            fs.symlinkSync(path.join(tree, "sub"), path.join(repo, "deep"));

            // Act / Assert
            expect(opened(command)).toEqual({});
        });

        it("does not follow a move from the home folder, even when a folder is named like it", () => {
            // Arrange — read as a path from where the shell is, `~/x` would be a folder of the working tree
            fs.mkdirSync(path.join(repo, "~", "x"), { recursive: true });

            // Act / Assert
            expect(opened("cd ~/x && gh pr create --fill")).toEqual({});
        });

        it("does not read a move without the folder the command started in", () => {
            expect(deliveries.pullRequestOf("cd ./api && gh pr create --fill", `${PR}\n`, path.join(repo, ".git"))).toBeNull();
            expect(deliveries.pullRequestOf(`cd ${repo} && gh pr create --fill`, `${PR}\n`, path.join(repo, ".git"))).toEqual({ branch: "feat/cost", url: PR });
        });

        it("counts a fork's branch when it is the branch the folder is on", () => {
            expect(opened("gh pr create --head fork:feat/cost")).toEqual({ "feat/cost": { commits: 0, prUrl: PR } });
        });

        it("does not count a pull request of a call that failed, nor one on no branch", () => {
            // Arrange / Act
            call("gh pr create --fill", undefined, { failed: true, output: PR });
            git(repo, "checkout", "-q", "--detach");
            call("gh pr create --fill", undefined, { output: `${PR}\n` });

            // Assert
            expect(delivered()).toEqual({});
        });

        it("reads only the start of a very long output, and a response that is plain text", () => {
            // Arrange
            const long = `${"x".repeat(80)}\n`.repeat(1000);

            // Act / Assert
            expect(opened("gh pr create --fill", `${long}${PR}\n`)).toEqual({});
            expect(deliveries.pullRequestOf(`gh pr create --fill # ${"x".repeat(deliveries.MAX_COMMAND_CHARS)}`, `${PR}\n`, path.join(repo, ".git"))).toBeNull();
            const shared = { tool_use_id: "toolu_text" };
            deliveries.mark(event("PreToolUse", "gh pr create --fill", shared), { dir: state });
            deliveries.settle(event("PostToolUse", "gh pr create --fill", { ...shared, tool_response: `${PR}\n` }), { dir: state });
            expect(delivered()).toEqual({ "feat/cost": { commits: 0, prUrl: PR } });
        });
    });

    describe("the door of the hooks", () => {
        const raw = (name, command, more = {}) => JSON.stringify(event(name, command, { tool_use_id: "toolu_note", ...more }));
        const around = (env, deps = {}) => {
            deliveries.note(raw("PreToolUse", "git commit -q -m one"), env, { dir: state, ...deps });
            commit(repo, "one");
            deliveries.note(raw("PostToolUse", "git commit -q -m one", { tool_response: { stdout: "", stderr: "" } }), env, { dir: state, ...deps });
            return delivered();
        };

        it("marks before and settles after when the cost by branch is asked for", () => {
            expect(around(ENV)).toEqual({ "feat/cost": { commits: 1, prUrl: "" } });
        });

        it.each([
            ["the org does not ask", { ...ENV, KHALA_COST_BY_BRANCH: "0" }],
            ["there is no credential", { KHALA_COST_BY_BRANCH: "1" }],
            ["the call is the distiller's own", { ...ENV, KHALA_DISTILLING: "1" }],
        ])("notes nothing when %s", (_name, env) => {
            expect(around(env)).toEqual({});
            expect(fs.readdirSync(state)).toEqual([]);
        });

        it("never throws: an event that is not one, another tool, a setting that cannot be read", () => {
            // Arrange
            const failing = () => {
                throw new Error("unreadable");
            };

            // Act / Assert
            expect(() => deliveries.note("", ENV, { dir: state })).not.toThrow();
            expect(() => deliveries.note("not json", ENV, { dir: state })).not.toThrow();
            expect(() => deliveries.note("[]", ENV, { dir: state })).not.toThrow();
            expect(() => deliveries.note(JSON.stringify({ tool_name: "Read", session_id: "s1" }), ENV, { dir: state })).not.toThrow();
            expect(() => deliveries.note(raw("PreToolUse", "git commit -m x", { session_id: "" }), ENV, { dir: state })).not.toThrow();
            expect(() => deliveries.note(raw("Stop", "git commit -m x"), ENV, { dir: state })).not.toThrow();
            expect(around(ENV, { isOn: failing })).toEqual({});
        });

        it.each(["read-gate.js", "error-recall.js"])("is reached through %s, which still does its own work", (hook) => {
            // Arrange: the hook as Claude Code runs it, with a state folder of its own
            const home = path.join(dir, "home");
            fs.mkdirSync(home);
            const env = { ...ENV, PATH: process.env.PATH, HOME: home, KHALA_CREDENTIALS_FILE: path.join(home, "credentials"), KHALA_MEMORY_SETTINGS_FILE: path.join(home, "settings.json"), KHALA_READ_GATE: "0" };
            const run = (name, more) => spawnSync(process.execPath, [path.join(__dirname, "..", "hooks", hook)], { input: raw(name, "git commit -q -m one", more), env, encoding: "utf8" });

            // Act
            const before = run(hook === "read-gate.js" ? "PreToolUse" : "PostToolUse");
            const marks = fs.existsSync(path.join(home, "tmp")) ? fs.readdirSync(path.join(home, "tmp")) : [];

            // Assert: the gate marks the call; the recall, with nothing marked, leaves nothing
            expect(before.status).toBe(0);
            expect(before.stdout).toBe("");
            expect(marks.filter((name) => name.includes("delivery-mark"))).toHaveLength(hook === "read-gate.js" ? 1 : 0);
        });

        it("settles through error-recall.js what read-gate.js marked", () => {
            // Arrange
            const home = path.join(dir, "home");
            fs.mkdirSync(home);
            const env = { ...ENV, PATH: process.env.PATH, HOME: home, KHALA_CREDENTIALS_FILE: path.join(home, "credentials"), KHALA_MEMORY_SETTINGS_FILE: path.join(home, "settings.json"), KHALA_READ_GATE: "0" };
            const run = (hook, name, more) => spawnSync(process.execPath, [path.join(__dirname, "..", "hooks", hook)], { input: raw(name, "git commit -q -m one", more), env, encoding: "utf8" });

            // Act
            run("read-gate.js", "PreToolUse");
            commit(repo, "one");
            const after = run("error-recall.js", "PostToolUseFailure", { error: "Exit code 1" });

            // Assert
            expect(after.status).toBe(0);
            expect(Object.fromEntries(deliveries.deliveriesOf("s1", repo, { dir: path.join(home, "tmp") }))).toEqual({ "feat/cost": { commits: 1, prUrl: "" } });
        });
    });

    describe("the folder the session was opened in", () => {
        it("is the one the session's first line records", () => {
            // Arrange
            const finder = deliveries.createHomeFinder("s1");

            // Act
            ["", "not json", JSON.stringify({ sessionId: "s0", cwd: "/elsewhere" }), JSON.stringify({ sessionId: "s1", cwd: "relative" }), JSON.stringify({ sessionId: "s1", cwd: "/repo/" }), JSON.stringify({ sessionId: "s1", cwd: "/later" })].forEach((line) => finder.add(line));

            // Assert
            expect(finder.home()).toBe("/repo");
            expect(deliveries.createHomeFinder().home()).toBe("");
        });
    });
});
