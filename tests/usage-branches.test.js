"use strict";

// Tests for the cost by branch on the plugin side (rule 05, AAA). What is pinned: the branch of a
// request is the one its transcript line records, a commit or a pull request counts only when the
// session clearly made it on that branch, only names, counts and one address leave the machine,
// and nothing is sent unless the org (or the machine) asks for it.

const fs = require("fs");
const os = require("os");
const path = require("path");

const transcript = require("../hooks/usage-transcript");
const deliveries = require("../hooks/usage-deliveries");
const usage = require("../hooks/session-usage");
const settings = require("../hooks/memory-settings");

const NOW = Date.parse("2026-12-03T15:00:00Z");
const PR = "https://github.com/acme/khala/pull/168";
let seq = 0;

/** One assistant line with a usage, as Claude Code writes it. */
function request({ branch, id, model = "claude-opus-5-5", ts = "2026-12-03T10:00:00.000Z", output = 100, sessionId = "s1", cwd = "/repo" } = {}) {
    seq += 1;
    return JSON.stringify({
        type: "assistant",
        sessionId,
        cwd,
        ...(branch === undefined ? {} : { gitBranch: branch }),
        timestamp: ts,
        message: { id: id || `msg_${seq}`, model, content: [{ type: "text", text: "SECRET ANSWER" }], usage: { input_tokens: 0, output_tokens: output } },
    });
}

/** An assistant line that runs a Bash command, and the user line with its result. */
// The folder the session was opened in, and where a command runs unless a test says otherwise.
const AT_HOME = Object.freeze({ cwd: "/repo", home: "/repo" });

function bash(command, { branch = "feat/cost", output = "", failed = false, sessionId = "s1", cwd = "/repo" } = {}) {
    seq += 1;
    const toolId = `toolu_${seq}`;
    return [
        JSON.stringify({ type: "assistant", sessionId, cwd, gitBranch: branch, message: { id: `run_${seq}`, content: [{ type: "tool_use", id: toolId, name: "Bash", input: { command } }] } }),
        JSON.stringify({ type: "user", sessionId, cwd, gitBranch: branch, message: { content: [{ type: "tool_result", tool_use_id: toolId, is_error: failed, content: output }] } }),
    ];
}

function branchesOf(lines, sessionId = "s1") {
    const collector = transcript.createCollector(sessionId, { now: NOW });
    lines.forEach((line) => collector.add(line));
    return collector.branches();
}

function deliveredBy(lines, sessionId = "s1") {
    const collector = deliveries.createDeliveryCollector(sessionId);
    lines.flat().forEach((line) => collector.add(line));
    return Object.fromEntries(collector.deliveries());
}

describe("usage-transcript — the branch of a request", () => {
    it("takes the branch its line records, and none for a detached checkout or a name the server would refuse", () => {
        // Act / Assert
        expect(transcript.branchOf({ gitBranch: "feat/cost" })).toBe("feat/cost");
        expect(transcript.branchOf({ gitBranch: "Fix/JIRA-12_x.y" })).toBe("Fix/JIRA-12_x.y");
        for (const gitBranch of ["HEAD", "", "has space", "a~b", "a:b", "x\u0007", "a​b", "a".repeat(256), 42, null, undefined]) {
            expect(transcript.branchOf({ gitBranch })).toBe("");
        }
        expect(transcript.branchOf(null)).toBe("");
    });

    it("adds the same requests up per branch, with the requests that had no branch apart", () => {
        // Act
        const split = branchesOf([
            request({ branch: "feat/cost", output: 100 }),
            request({ branch: "feat/cost", output: 50, model: "claude-haiku-5-5" }),
            request({ branch: "main", output: 10 }),
            request({ branch: "HEAD", output: 7 }),
            request({ output: 3 }),
        ]);

        // Assert: the branch that used the most first
        expect(split.map((entry) => [entry.scope, entry.branch, entry.buckets.map((b) => [b.model, b.outputTokens, b.requests])])).toEqual([
            ["branch", "feat/cost", [["claude-haiku-5-5", 50, 1], ["claude-opus-5-5", 100, 1]]],
            ["none", undefined, [["claude-opus-5-5", 10, 2]]],
            ["branch", "main", [["claude-opus-5-5", 10, 1]]],
        ]);
        // Only numbers, model ids, days and branch names: no text of the session.
        expect(JSON.stringify(split)).not.toContain("SECRET");
    });

    it("keeps a request with the branch of its first line, and counts it once", () => {
        // Arrange: the same message id on two lines, the second after the folder changed
        const split = branchesOf([request({ id: "m1", branch: "feat/cost", output: 10 }), request({ id: "m1", branch: "main", output: 80 })]);

        // Assert
        expect(split).toHaveLength(1);
        expect(split[0]).toMatchObject({ scope: "branch", branch: "feat/cost" });
        expect(split[0].buckets[0]).toMatchObject({ outputTokens: 80, requests: 1 });
    });

    it("adds up to the session's totals: every request is in exactly one entry", () => {
        // Arrange
        const lines = [request({ branch: "a", output: 5 }), request({ branch: "b", output: 7 }), request({ output: 11 }), request({ branch: "a", output: 13 })];
        const collector = transcript.createCollector("s1", { now: NOW });
        lines.forEach((line) => collector.add(line));

        // Act
        const total = collector.buckets().reduce((sum, b) => sum + b.outputTokens, 0);
        const split = collector.branches().flatMap((entry) => entry.buckets).reduce((sum, b) => sum + b.outputTokens, 0);

        // Assert
        expect([total, split]).toEqual([36, 36]);
    });

    it("leaves a day outside the server's window, and a line of another session, out of the split", () => {
        // Act / Assert
        expect(branchesOf([request({ branch: "old", ts: "2020-01-01T10:00:00.000Z" }), request({ branch: "theirs", sessionId: "other" })])).toEqual([]);
    });

    it("stops at the rows one report takes in all, keeping the heaviest branches", () => {
        // Arrange: five branches of 100 rows each; a report takes 400 rows
        const lines = Array.from({ length: 5 }, (_, b) =>
            Array.from({ length: 100 }, (_, i) => request({ branch: `b-${b}`, model: `claude-opus-5-5-${i}`, output: 1000 - b }))
        ).flat();

        // Act
        const split = branchesOf(lines);

        // Assert
        expect(split.map((entry) => entry.branch)).toEqual(["b-0", "b-1", "b-2", "b-3"]);
    });

    it("counts the length of a branch name the way the server does", () => {
        // Act / Assert: 200 emoji are 200 code points but 400 UTF-16 units
        expect(transcript.branchOf({ gitBranch: "😀".repeat(200) })).toBe("");
        expect(transcript.branchOf({ gitBranch: "a".repeat(255) })).toBe("a".repeat(255));
    });

    it("sends at most what the server takes in one report, the heaviest branches first", () => {
        // Arrange: more branches than fit; one of them alone has more rows than a report takes
        const many = Array.from({ length: transcript.MAX_BRANCHES + 20 }, (_, i) => request({ branch: `b-${i}`, output: 1000 - i }));
        const wide = Array.from({ length: transcript.MAX_BUCKETS + 1 }, (_, i) => request({ branch: "wide", model: `claude-opus-5-5-${i}`, output: 5000 }));

        // Act
        const split = branchesOf([...many, ...wide]);

        // Assert
        expect(split).toHaveLength(transcript.MAX_BRANCHES);
        expect(split[0].branch).toBe("b-0");
        expect(split.some((entry) => entry.branch === "wide")).toBe(false);
        expect(split.reduce((sum, entry) => sum + entry.buckets.length, 0)).toBeLessThanOrEqual(transcript.MAX_BRANCH_BUCKETS);
    });
});

describe("usage-deliveries — what a command may do that counts", () => {
    // The folders of these tests are not on disk: every one "exists", and none holds a `.git`.
    let exists;
    beforeEach(() => {
        exists = jest.spyOn(fs, "existsSync").mockImplementation((file) => !String(file).endsWith(".git"));
    });
    afterEach(() => exists.mockRestore());

    it.each([
        ["a commit", 'git commit -m "x"', 1, ""],
        ["a commit after staging", 'git add -A && git commit -q -m "x"', 1, ""],
        ["two commits in one command", 'git commit -m a; git commit -m "b"', 2, ""],
        ["a commit on a second line", 'git add -A\ngit commit -m "x"', 1, ""],
        ["a commit before a pipe", 'git commit -m "x" 2>&1 | tail -3', 1, ""],
        ["a message that mentions another command", 'git commit -m "fix; git commit later"', 1, ""],
        ["a commit between a checkout and a push", 'git checkout -b feat/x && git add -A && git commit -m "x" && git push -u origin feat/x', 1, ""],
        ["a commit after staging everything here", 'git add . && git commit -m "x"', 1, ""],
        ["a commit after restoring a file here", 'git restore . ; git commit -m "x"', 1, ""],
        ["a pull request after moving a file", 'git mv a b && git commit -m "x" && git push && gh pr create --fill', 1, "feat/cost"],
        ["a commit whose output goes through a filter", 'git commit -m "x" 2>&1 | tail -n 3', 1, ""],
        ["a commit after going into a folder of the session's", 'cd api && git commit -m "x"', 1, ""],
        ["a commit after going to the session's folder by its full name", 'cd "/repo" && git add -A && git commit -m "x"', 1, ""],
        ["a pull request after going into a folder of the session's and back", "cd web && cd .. && gh pr create --fill", 0, "feat/cost"],
        ["a commit after changing branch", 'git checkout -b feat/x && git commit -m "x"', 1, ""],
        ["opening a pull request", 'gh pr create --title "x" --body "y"', 0, "feat/cost"],
        ["a push and a pull request", "git push -u origin feat/cost && gh pr create --fill", 0, "feat/cost"],
        ["a pull request from the branch named", "gh pr create --head other --base main", 0, "other"],
        ["a pull request with the head in quotes", 'gh pr create --head="feat/quoted"', 0, "feat/quoted"],
        ["a pull request from a fork's branch of the recorded name", "gh pr create -H me:feat/cost", 0, "feat/cost"],
        ["a pull request that sends its errors along", "gh pr create --fill 2>&1", 0, "feat/cost"],
        ["a commit followed by a short log", 'git commit -m "x" && git log --oneline -1', 1, ""],
        ["a commit followed by a short log of a branch", 'git commit -m "x" && git log -n 3 --oneline origin/main..HEAD', 1, ""],
        ["a commit whose subcommand is quoted", "git 'commit' -m x", 1, ""],
        [
            "a pull request whose here-document goes on past an end with a space after it, as it does for the shell",
            'gh pr create --title x --body "$(cat <<\'EOF\'\ntext\nEOF \n)" --head other --body "$(cat <<\'EOF\'\nEOF\n)"',
            0,
            "feat/cost",
        ],
        ["a pull request whose branch is cut by a continued line", "gh pr create --fill --head feat/ot\\\nher", 0, "feat/other"],
        ["a commit that takes its message from another", "git commit -C HEAD~1", 1, ""],
        ["a pull request that names its branch, after creating it", "git checkout -b feat/new && git push -u origin feat/new && gh pr create --head feat/new --fill", 0, "feat/new"],
        ["a signed-off commit and a pull request (-s is not gh's)", 'git commit -s -m "x" && gh pr create --fill', 1, "feat/cost"],
        ["a pull request after a piped push", "git push -u origin feat/cost 2>&1 | tail -3 && gh pr create --fill", 0, "feat/cost"],
        ["a pull request whose body mentions a head flag", 'gh pr create --title t --body "merge with --head main please"', 0, "feat/cost"],
        ["a pull request whose body mentions a header flag", 'gh pr create --body "curl -H X-Api-Key x"', 0, "feat/cost"],
        ["a pull request whose body mentions moving", 'gh pr create --fill --body "cd api && npx jest"', 0, "feat/cost"],
        ["a merge request whose description mentions the short flag", 'glab mr create --description "use -s main to squash"', 0, "feat/cost"],
        ["a pull request whose command goes on in the next line", "gh pr create \\\n  --head feat/other --fill", 0, "feat/other"],
        ["a pull request whose body is a here-document with quotes in it", 'gh pr create --title "t" --body "$(cat <<\'EOF\'\nThe "flag --head main is read" here; cd x && git commit\nEOF\n)"', 0, "feat/cost"],
        [
            "a commit and a pull request, both with a here-document",
            'git commit -m "$(cat <<\'EOF\'\nmsg "q"\nEOF\n)" && git push -u origin feat/cost && gh pr create --title "t" --body "$(cat <<\'EOF\'\nbody\nEOF\n)"',
            1,
            "feat/cost",
        ],
        ["a pull request after a push that sends its errors along", "git push 2>&1 && gh pr create --fill", 0, "feat/cost"],
        ["a merge request", "glab mr create --fill", 0, "feat/cost"],
        ["a merge request from the branch named", "glab mr create --source-branch feat/mr", 0, "feat/mr"],
        ["a merge request with the short flag", "glab mr create -s feat/mr", 0, "feat/mr"],
    ])("plans %s", (_name, command, commits, prBranch) => {
        // Act / Assert
        expect(deliveries.planOf(command, "feat/cost", AT_HOME)).toEqual({ commits, prBranch });
    });

    it.each([
        ["an amend", "git commit --amend --no-edit"],
        ["a dry run", "git commit --dry-run"],
        ["the help", "git commit --help"],
        ["a pull request opened after moving, without naming its branch", "cd /tmp/wt && gh pr create --fill"],
        ["a commit made after leaving the session's folder", 'cd ../wt && git commit -m "x"'],
        ["a commit made after leaving and coming back by a way that cannot be followed", 'cd ../wt && cd - && git commit -m "x"'],
        ["a commit made after going home", 'cd && git commit -m "x"'],
        ["a commit made after going to a folder named by a variable", 'cd "$ROOT" && git commit -m "x"'],
        ["a commit made after going to two folders at once", 'cd a b && git commit -m "x"'],
        ["a commit made in a subshell that moved", '(cd ../wt && git commit -m "x")'],
        ["a commit made with pushd", 'pushd ../wt; git commit -m "x"; popd'],
        ["a commit made after popd alone", 'popd && git commit -m "x"'],
        ["a commit made with git pointed elsewhere", 'git -C ../other commit -m "x"'],
        ["a commit made with another work tree", 'git --work-tree=/o commit -m "x"'],
        ["a commit made with another work tree by variable", 'GIT_WORK_TREE=/o git commit -m "x"'],
        ["a commit made with another git folder by variable", 'export GIT_DIR=/o/.git; git commit -m "x"'],
        ["a pull request that names its branch, for another repository set before", "export GH_REPO=a/b; gh pr create --head feat/cost"],
        ["a pull request in another repository, by a short flag glued to its value", "gh pr create -Racme/other --fill"],
        ["a pull request whose branch is no branch name at all", "gh pr create --head a~b"],
        ["a cherry-pick with git pointed elsewhere beside a commit", 'git commit -m "x"; git -c k=v cherry-pick abc'],
        ["a pull request opened after creating a branch", "git checkout -b feat/x && git push -u origin feat/x && gh pr create --fill"],
        ["a pull request opened after switching", "git switch other; gh pr create --fill"],
        ["a pull request opened with git pointed elsewhere", "GIT_DIR=/o/.git gh pr create --fill"],
        ["a pull request that names its branch, after leaving the folder", "cd ../other-repo && gh pr create --head feat/cost --fill"],
        ["a pull request that names its branch, after leaving in a subshell", "(cd ../other-repo && gh pr create --head feat/cost)"],
        ["a pull request that names its branch, after a push from another folder", "git -C ../o push && gh pr create --head feat/cost"],
        ["a pull request that names its branch, with git pointed elsewhere", "git --git-dir=/o/.git push; gh pr create --head feat/cost"],
        ["a pull request that names its branch, for another repository by variable", "GH_REPO=acme/other gh pr create --head feat/cost"],
        ["a pull request opened after a push with git pointed elsewhere", "git --git-dir=/o/.git push && gh pr create --fill"],
        ["a pull request opened after a checkout with a config flag", "git -c k=v checkout other && gh pr create"],
        ["a pull request opened after renaming the branch", "git branch -m other && gh pr create --fill"],
        ["a pull request opened after checking another one out", "gh pr checkout 5 && gh pr create"],
        ["a pull request opened after a stash branch", "git stash branch other && gh pr create"],
        ["a pull request opened from another folder by env", "env -C ../wt gh pr create"],
        ["a pull request opened after a push from another folder", "git -C ../other push && gh pr create"],
        ["a pull request opened in another repository", "gh pr create -R acme/other --fill"],
        ["a pull request opened in another repository, even naming its branch", "gh pr create --repo=acme/other --head feat/x"],
        ["a pull request that is a dry run", "gh pr create --dry-run --fill"],
        ["a pull request whose output goes through a filter (it hides a failure)", "gh pr create --fill 2>&1 | tail -1"],
        ["a pull request followed by another git step", "gh pr create --fill ; git log -1"],
        ["a pull request that names its branch twice", "gh pr create --head feat/a --head feat/b"],
        ["a commit with a command between backticks", "git commit -m x `cd ../other`"],
        ["an amend by its short name", "git commit --am -m x"],
        ["a commit beside a rebase going on, by its short name", "git commit -m x; git rebase --cont"],
        ["a commit beside a file printed by git", "git commit -m a ; git show HEAD:CHANGELOG.md"],
        ["a commit beside a log with a format of its own", 'git commit -m a ; git log -1 --format="[%D %h] %s"'],
        ["a here-document mark inside a message, with commands after it", 'git commit -m "a <<EOF"\ncd ../other\ngit commit -m x\nEOF'],
        ["a message that runs a command", 'git commit -m "$(cd ../other && git commit -m x >&2)"'],
        ["a message between backticks in double quotes", 'git commit -m "`cd ../other`"'],
        ["a here-document whose delimiter is not quoted (the shell runs what it holds)", 'git commit -m "$(cat <<EOF\n$(cd ../other)\nEOF\n)"'],
        ["a here-document whose end is indented", 'git commit -m "$(cat <<\'EOF\'\nmsg\n  EOF\n)"'],
        ["a script read into the shell on a second line", 'git status\n. ./env.sh\ngit commit -m "x"'],
        ["a step with an escaped quote that hides where it ends", "git commit -m don\\'t; cd ../other; echo 'x'; gh pr create"],
        ["a step with a comment whose quotes hide a move", "git status # it's\ncd ../other # isn't\ngit commit -m x"],
        ["a pull request after a step that prints the repository's text", "git log -3; gh pr create --fill | tail -1"],
        ["a pull request that names its branch, after such a step", "git show HEAD && gh pr create --head feat/cost"],
        ["a merge request made for an issue", "glab mr create -i 12 --fill"],
        ["a merge request made for an issue, flags glued", "glab mr create -fi 12"],
        ["a merge request that makes its own branch", "glab mr create --create-source-branch --title 'Foo bar' --yes"],
        ["a here-document that hands git its options", "git $(cat <<'EOF'\n-C /other/repo\nEOF\n) commit -m x"],
        ["a here-document after other text in the same quotes", 'git commit -m "fix: $(cat <<\'EOF\'\nbody\nEOF\n)"'],
        ["a commit beside a log that prints patches", "git commit -m x; git log -1 -u --word-diff"],
        ["a commit beside a log with a flag that is not known", "git commit -m x; git log --all --source"],
        ["a commit beside a tag list with a format of its own", "git commit -m x; git tag -l --format='[other 1a2b3c4] y'"],
        ["a pull request after a tag list with a format of its own", "git tag -l --format='https://github.com/o/r/pull/9' v1 ; gh pr create --fill"],
        ["an amend whose flag is quoted", "git commit '--amend' --no-edit"],
        ["an amend whose flag is cut by a continued line", "git commit --\\\namend --no-edit"],
        ["a quote left open", 'git commit -m "x'],
        ["a single quote left open", "git commit -m 'x"],
        ["a here-document closed on the line of its end", 'git commit -m "$(cat <<\'EOF\'\nmsg\nEOF)"'],
        ["a here-document opened inside single quotes, hiding steps", "git commit -m 'm \"$(cat <<'EOF'\n' ; cd /tmp ; git commit -m 'x\nEOF\n)\"'"],
        ["a commit beside a filter fed from a file", "git commit -m x ; tail -1<spoof.txt"],
        ["a commit beside a tag list with a format, by its short name", "git tag -l --form='[main 9f8e7d6] x' ; git commit -m x"],
        ["a commit beside a log with a pretty format, by its short name", "git commit -m x; git log -1 --pret=oneline"],
        ["a pull request whose repository flag is quoted", 'gh pr create "--repo" acme/other --fill'],
        ["a merge request from another repository, flag glued to its value", "glab mr create -Hfork/repo"],
        ["a pull request whose here-document ends before a hidden step", 'gh pr create --fill --body "$(cat <<\'EOF\'\nbody\nEOF\ngit checkout other\nEOF\n)"'],
        ["a commit beside a branch list with a format of its own", "git commit -m x; git branch --list main --format='[%(refname:short) %(objectname:short)] %(subject)'"],
        ["a commit beside a filter that reads a file", 'git commit -m "x"; tail -3 notes.txt'],
        ["a commit beside a filter that reads a file after its flags", 'git commit -m "x"; head -n 3 notes.txt'],
        ["a commit beside an amend (it prints the same confirmation)", "git commit -m a && git commit --amend --no-edit"],
        ["a commit beside a rebase going on", 'git commit -m "x"; git rebase --continue'],
        ["a commit in a group that moved", '{ cd ../other && git commit -m "x"; }'],
        ["a commit after a move behind a builtin", 'builtin cd ../other && git commit -m "x"'],
        ["a commit after a move behind command", 'command cd ../other && git commit -m "x"'],
        ["a commit after a move in a condition", 'if true; then cd ../other; fi; git commit -m "x"'],
        ["a commit in a loop over folders", 'for r in ../a ../b; do git commit -am bump; done'],
        ["a commit after text run as commands", "eval 'cd ../other'; git commit -m x"],
        ["a commit after a script read into the shell", '. ./env.sh && git commit -m "x"'],
        ["a commit beside a script (it may print a confirmation of its own)", 'git commit -m "x"; ./scripts/release.sh'],
        ["a commit beside another tool", 'npm test && git commit -m "x"'],
        ["a commit beside a file printed", 'git commit -m "x"; cat notes.txt'],
        ["a commit after going to a folder by its home name", 'cd ~/other && git commit -m "x"'],
        ["a commit after going to a folder with quotes inside its name", 'cd ".."/.. && git commit -m "x"'],
        ["a pull request opened by another user", "sudo gh pr create --fill"],
        ["a pull request mentioned in a git step", "git log gh pr create --head main"],
        ["a pull request followed by a file printed", "gh pr create --fill; cat last-pr.txt"],
        ["a pull request followed by a filter that reads a file", "gh pr create --fill; tail last-pr.txt"],
        ["a pull request preceded by a look at another one", "gh pr view 12 --json url -q .url ; gh pr create --head feat/x --fill | tail -1"],
        ["a pull request followed by a command inside a command", "gh pr create --fill || echo $(gh pr view 7 --json url -q .url)"],
        ["a pull request from a fork's branch of another name", "gh pr create --head someone:main"],
        ["a pull request whose head flag is glued to its value", "gh pr create -Hfeat/x"],
        ["a pull request whose head flag is glued to another", "gh pr create -dH feat/x"],
        ["a merge request whose source flag is glued to its value", "glab mr create -sfeat/x"],
        ["a pull request after a pull (it may change the branch)", "git pull && gh pr create --fill"],
        ["a here-document handed to a shell", "cat <<EOF | sh\ngit commit -m x\nEOF"],
        ["a here-document whose delimiter has a dash, with a commit inside", "git commit --amend -F - <<'END-X'\ngit commit -m x\nEND-X"],
        ["a pull request in another repository, on a continued line", "gh pr create \\\n  --repo other/repo --fill"],
        ["a pull request in another repository, by glued short flags", "gh pr create -fR other/repo"],
        ["a merge request from another repository", "glab mr create --fill -H fork/repo"],
        ["an amend on a continued line", "git commit \\\n  --amend --no-edit"],
        ["two pull requests in one command", "gh pr create --head feat/a --fill; gh pr create --head feat/b --fill"],
        ["a merge request and a pull request in one command", "glab mr create --fill; gh pr create --fill"],
        ["a pull request followed by a look at another one", "gh pr create --fill || gh pr view --json url -q .url"],
        ["a pull request after a checkout run in the background", "git status & git checkout other && gh pr create --fill"],
        ["a pull request after a command inside a command", "git log $(git checkout other) && gh pr create"],
        ["a pull request whose branch is a variable", "gh pr create --head $BRANCH"],
        ["a pull request whose branch is a command", "gh pr create --head $(git branch --show-current)"],
        ["a pull request with a here-document left open", "gh pr create --body-file - <<EOF\n--head main"],
        ["a commit beside a cherry-pick (it prints the same confirmation)", 'git cherry-pick abc && git commit -m "x"'],
        ["a commit beside a revert", 'git revert abc --no-edit; git commit -m "x"'],
        ["a pull request opened in the browser", "gh pr create --web"],
        ["a merge request opened in the browser", "glab mr create -w --fill"],
        ["a pull request whose branch is no branch name", 'gh pr create --head "a b"'],
        ["a command that only reads", "git log --oneline && gh pr view 3 && gh pr list"],
        ["a commit named in text only", 'echo "then run git commit && gh pr create"'],
        ["the commit-tree plumbing command", "git commit-tree abc"],
        ["no command", ""],
        ["a command that is not text", { command: "git commit" }],
        ["a command too long to be one (a file being written)", `cat > x <<EOF\n${"git commit -m x\n".repeat(2000)}EOF`],
    ])("plans nothing for %s", (_name, command) => {
        // Act / Assert
        expect(deliveries.planOf(command, "feat/cost", AT_HOME)).toEqual({ commits: 0, prBranch: "" });
    });

    it("plans no pull request where the line records no branch and the command names none", () => {
        // Act / Assert
        expect(deliveries.planOf("gh pr create --fill", "", AT_HOME)).toEqual({ commits: 0, prBranch: "" });
        expect(deliveries.planOf("gh pr create --head feat/x", "", AT_HOME)).toEqual({ commits: 0, prBranch: "feat/x" });
    });

    it.each([
        ["the shell is in another folder", { cwd: "/other", home: "/repo" }],
        ["the shell is in a folder whose name only starts the same", { cwd: "/repo-plugin", home: "/repo" }],
        ["the line records no folder", { home: "/repo" }],
        ["the session's folder is not known", { cwd: "/repo" }],
        ["nothing is known about where", undefined],
    ])("plans nothing when %s", (_name, where) => {
        // Act / Assert
        expect(deliveries.planOf('git commit -m "x" && gh pr create --head feat/x', "feat/cost", where)).toEqual({ commits: 0, prBranch: "" });
    });

    it("plans from a folder inside the session's", () => {
        // Act / Assert
        expect(deliveries.planOf('git commit -m "x" && gh pr create --fill', "feat/cost", { cwd: "/repo/api", home: "/repo" })).toEqual({ commits: 1, prBranch: "feat/cost" });
    });

    it("reads the branch of each commit from git's own confirmation", () => {
        // Act / Assert
        expect(deliveries.confirmedCommitsIn("[feat/cost 1a2b3c4] add the thing\n 2 files changed")).toEqual(["feat/cost"]);
        expect(deliveries.confirmedCommitsIn("[main (root-commit) 0123456789abcdef0123456789abcdef01234567] first")).toEqual(["main"]);
        expect(deliveries.confirmedCommitsIn("[a 1111111] one\n[b 2222222] two\n")).toEqual(["a", "b"]);
        for (const text of [
            "nothing to commit, working tree clean",
            "[detached HEAD 1a2b3c4] on no branch",
            "  [feat/cost 1a2b3c4] indented: not git's line",
            "[feat/cost 1a2b] too short to be a commit",
            "[feat/cost zzzzzzz] not hex",
            "see [main 1a2b3c4]",
            "",
            null,
        ]) {
            expect(deliveries.confirmedCommitsIn(text)).toEqual([]);
        }
    });

    it("finds the pull request address a command printed, alone on its line, and only a real one", () => {
        // Act / Assert
        expect(deliveries.prAddressIn(`Creating pull request for feat/cost into main\n${PR}\n`)).toBe(PR);
        expect(deliveries.prAddressIn(`Warning: 2 uncommitted changes\n\n  ${PR}  \n${PR}\n`)).toBe(PR);
        expect(deliveries.prAddressIn("https://gitlab.com/pay2b/core/-/merge_requests/357")).toBe("https://gitlab.com/pay2b/core/-/merge_requests/357");
        for (const text of [
            // Two addresses: which one this call opened cannot be told.
            `${PR}\nhttps://github.com/acme/khala/pull/171`,
            // Mentioned in a sentence, not printed as the result.
            `Recovers ${PR} from the merged branch`,
            "https://github.com/acme/.github/pull/2.",
            // It was there before this call.
            `a pull request for branch "feat/cost" into branch "main" already exists:\n${PR}`,
            "https://github.com/acme/khala/pull/12/files",
            "http://github.com/acme/khala/pull/1",
            "https://ghe.acme.com/acme/khala/pull/5",
            "https://login.evil.io/x/y/-/merge_requests/1",
            "https://github.com/../../pull/1",
            "https://github.com/acme/khala/pull/0",
            "https://github.com/acme/khala/issues/3",
            // Longer than the server stores: it would cost the session its whole split.
            `https://github.com/${"a".repeat(600)}/khala/pull/1`,
            "",
            null,
        ]) {
            expect(deliveries.prAddressIn(text)).toBe("");
        }
    });

    it("reads the text of a tool result as a string or as a list of parts", () => {
        // Act / Assert
        expect(deliveries.textOf("plain")).toBe("plain");
        expect(deliveries.textOf([{ type: "text", text: "a" }, { type: "image" }, { type: "text", text: "b" }])).toBe("a\n\nb");
        expect(deliveries.textOf({ text: "x" })).toBe("");
    });
});

describe("usage-deliveries — what the session delivered", () => {
    // The folders of these tests are not on disk: every one "exists", and none holds a `.git`.
    let exists;
    beforeEach(() => {
        exists = jest.spyOn(fs, "existsSync").mockImplementation((file) => !String(file).endsWith(".git"));
    });
    afterEach(() => exists.mockRestore());

    const confirmed = (branch, n = 1) => Array.from({ length: n }, (_, i) => `[${branch} 1a2b3c${i}] SECRET COMMIT MESSAGE\n 1 file changed`).join("\n");

    it("counts the commits git confirmed, on the branch git names", () => {
        // Act
        const delivered = deliveredBy([
            bash('git add -A && git commit -m "one"', { output: confirmed("feat/cost") }),
            bash('git commit -m "two"; git commit -m "three"', { output: confirmed("feat/cost", 2) }),
            // In another folder (a worktree, another repository): a branch of that name may not be ours.
            bash('cd ../wt && git commit -m "in the worktree"', { branch: "main", output: confirmed("feat/wt") }),
            // The shell was left in another folder by an earlier command; the line still records `main`.
            bash('git commit -m "elsewhere"', { branch: "main", cwd: "/other-repo", output: confirmed("main") }),
            bash("gh pr create --fill", { branch: "main", cwd: "/other-repo", output: PR }),
            bash('git checkout -b feat/new && git commit -m "x"', { branch: "main", output: `Switched to a new branch 'feat/new'\n${confirmed("feat/new")}` }),
            // The command went on to fail after the commit: the commit still happened.
            bash('git commit -m "x" && git push', { output: `${confirmed("feat/cost")}\nfatal: no upstream`, failed: true }),
        ]);

        // Assert
        expect(delivered).toEqual({
            "feat/cost": { commits: 4, prUrl: "" },
            "feat/new": { commits: 1, prUrl: "" },
        });
    });

    it("counts no commit git did not confirm", () => {
        // Act
        const delivered = deliveredBy([
            bash('git commit -q -m "quiet"'),
            bash('git commit -m "x" | tail -3', { output: "nothing to commit, working tree clean" }),
            bash('git commit -m "x" || true', { output: "pre-commit hook failed" }),
            bash('git commit -m "x"; git status', { output: "On branch feat/cost" }),
            bash('git commit -m "x"', { output: "[detached HEAD 1a2b3c4] no branch" }),
            // Git status prints no confirmation, but another tool's output could look like one.
            bash("git log --format='[%D %h] %s'", { output: confirmed("feat/cost") }),
        ]);

        // Assert
        expect(delivered).toEqual({});
    });

    it("never counts more commits than the command tried to make", () => {
        // Act: a hook may print a confirmation too; an amend alone is no commit
        const delivered = deliveredBy([
            bash('git commit -m a', { output: confirmed("feat/cost", 2) }),
            bash("git commit --amend --no-edit", { output: confirmed("feat/cost") }),
            bash("git commit -m a && git commit --amend --no-edit", { output: confirmed("feat/cost", 2) }),
        ]);

        // Assert
        expect(delivered).toEqual({ "feat/cost": { commits: 1, prUrl: "" } });
    });

    it("counts a call once, however many times its lines show up", () => {
        // Arrange: a resumed transcript repeats the earlier lines
        const pair = bash('git commit -m "x"', { output: confirmed("feat/cost") });

        // Act / Assert
        expect(deliveredBy([pair, pair, pair[0], pair[1]])).toEqual({ "feat/cost": { commits: 1, prUrl: "" } });
    });

    it("takes the pull request a command opened, the last one for the branch", () => {
        // Act
        const delivered = deliveredBy([
            bash("gh pr create --fill", { output: `${PR}\n` }),
            bash("gh pr create --fill", { output: [{ type: "text", text: "https://github.com/acme/khala/pull/171" }] }),
            bash("gh pr create --fill", { output: `error: a pull request already exists\nhttps://github.com/acme/khala/pull/999`, failed: true }),
            bash("gh pr view", { output: "https://github.com/acme/khala/pull/998" }),
            bash("gh pr create --head feat/other --fill", { output: "https://github.com/acme/khala/pull/200" }),
        ]);

        // Assert
        expect(delivered).toEqual({
            "feat/cost": { commits: 0, prUrl: "https://github.com/acme/khala/pull/171" },
            "feat/other": { commits: 0, prUrl: "https://github.com/acme/khala/pull/200" },
        });
    });

    it("takes the session's folder from its first line, whatever that line is", () => {
        // Arrange: the session opens in /repo; a later command runs with the shell left in /elsewhere
        const first = request({ branch: "feat/cost", id: "m1" });
        const away = bash('git commit -m "x" && gh pr create --head feat/cost', { cwd: "/elsewhere", output: `${confirmed("feat/cost")}\n${PR}` });
        const back = bash('git commit -m "y"', { cwd: "/repo/api", output: confirmed("feat/cost") });

        // Act / Assert
        expect(deliveredBy([first, away, back])).toEqual({ "feat/cost": { commits: 1, prUrl: "" } });
    });

    it("counts each commit on its own branch when git confirmed as many as the command made", () => {
        // Act / Assert
        expect(
            deliveredBy([bash('git commit -m a && git checkout -b feat/b && git commit -m b', { output: `${confirmed("feat/cost")}\n${confirmed("feat/b")}` })])
        ).toEqual({ "feat/cost": { commits: 1, prUrl: "" }, "feat/b": { commits: 1, prUrl: "" } });
    });

    it("takes no address the cut of a long output fell on", () => {
        // Arrange: the address crosses the 64 KB that are searched, so only its start is seen
        const long = `${`${"x".repeat(99)}\n`.repeat(655)}${PR}\n`;

        // Act / Assert
        expect(long.slice(0, 64 * 1024).endsWith("/pull/1")).toBe(true);
        expect(deliveries.textOf(long).endsWith("x\n")).toBe(true);
        expect(deliveries.prAddressIn(deliveries.textOf(long))).toBe("");
        expect(deliveredBy([bash("gh pr create --fill", { output: long })])).toEqual({});
        expect(deliveries.textOf("short")).toBe("short");
    });

    it("searches the same 64 KB of a result given as a list of parts", () => {
        // Arrange
        const parts = [{ type: "text", text: `${"x".repeat(99)}\n`.repeat(655) }, { type: "text", text: PR }, { type: "image" }];

        // Act / Assert
        expect(deliveries.textOf(parts).length).toBeLessThanOrEqual(64 * 1024);
        expect(deliveries.prAddressIn(deliveries.textOf(parts))).toBe("");
        expect(deliveries.textOf([{ type: "text", text: "a" }, { type: "text", text: "b" }])).toBe("a\nb");
        expect(deliveries.textOf({ text: "a" })).toBe("");
    });

    it("looks at no command longer than a command is", () => {
        // Arrange: a real commit, padded past the limit with a long quoted message
        const long = `git commit -m "${"m".repeat(deliveries.MAX_COMMAND_CHARS)}"`;
        const short = `git commit -m "${"m".repeat(deliveries.MAX_COMMAND_CHARS - 20)}"`;

        // Act / Assert
        expect(deliveries.planOf(long, "feat/cost", AT_HOME)).toEqual({ commits: 0, prBranch: "" });
        expect(deliveries.planOf(short, "feat/cost", AT_HOME)).toEqual({ commits: 1, prBranch: "" });
    });

    it("drops the oldest calls still waiting when a session leaves too many without a result", () => {
        // Arrange: 501 commits asked for, none answered; then the first and the last are answered
        const calls = Array.from({ length: 501 }, () => bash('git commit -m "x"', { output: confirmed("feat/cost") }));

        // Act
        const delivered = deliveredBy([...calls.map(([call]) => call), calls[0][1], calls[500][1]]);

        // Assert
        expect(delivered).toEqual({ "feat/cost": { commits: 1, prUrl: "" } });
    });

    it("takes no pull request from a call that failed, however clean its output", () => {
        // Act / Assert
        expect(deliveredBy([bash("gh pr create --fill", { output: `${PR}\n`, failed: true })])).toEqual({});
    });

    it("counts no commit when git confirmed more than the command made, on more than one branch", () => {
        // Arrange: one commit asked for, two confirmed (a hook printed one for another branch)
        const mixed = bash('git commit -m "y"', { output: `${confirmed("release")}\n${confirmed("feat/cost")}` });

        // Act / Assert
        expect(deliveredBy([mixed])).toEqual({});
    });

    it("takes no pull request when git, in the same call, confirmed a commit on another branch", () => {
        // Arrange: the line records feat/cost, git says the commit went to feat/z
        const elsewhere = bash('git commit -m "x" && git push && gh pr create --fill', { output: `${confirmed("feat/z")}\n${PR}` });
        const here = bash('git commit -m "x" && git push && gh pr create --fill', { output: `${confirmed("feat/cost")}\n${PR}` });

        // Act / Assert
        expect(deliveredBy([elsewhere])).toEqual({ "feat/z": { commits: 1, prUrl: "" } });
        expect(deliveredBy([here])).toEqual({ "feat/cost": { commits: 1, prUrl: PR } });
    });

    it("counts nothing in a repository nested in the session's folder", () => {
        // Arrange: /repo/vendor/lib has a `.git` of its own (a submodule, a clone, a worktree)
        exists.mockImplementation((file) => !String(file).endsWith(".git") || String(file) === "/repo/vendor/lib/.git");

        // Act / Assert
        expect(deliveries.planOf('cd vendor/lib && git commit -m "x"', "feat/cost", AT_HOME)).toEqual({ commits: 0, prBranch: "" });
        expect(deliveries.planOf("cd vendor/lib/src && gh pr create --fill", "feat/cost", AT_HOME)).toEqual({ commits: 0, prBranch: "" });
        expect(deliveries.planOf('git commit -m "x"', "feat/cost", { cwd: "/repo/vendor/lib", home: "/repo" })).toEqual({ commits: 0, prBranch: "" });
        expect(deliveries.planOf('cd vendor && git commit -m "x"', "feat/cost", AT_HOME)).toEqual({ commits: 1, prBranch: "" });
    });

    it("never asks the disk about a folder that is plainly outside the session's", () => {
        // Arrange
        const real = jest.spyOn(fs, "realpathSync");
        try {
            // Act
            deliveries.planOf('cd /net/host/x && git commit -m "x"', "feat/cost", AT_HOME);
            deliveries.planOf('git commit -m "x"', "feat/cost", { cwd: "/Volumes/Share/x", home: "/repo" });

            // Assert
            const asked = [...real.mock.calls, ...exists.mock.calls].map(([file]) => String(file));
            expect(asked.filter((file) => !file.startsWith("/repo"))).toEqual([]);
        } finally {
            real.mockRestore();
        }
    });

    it("reads a long command with a quote left open in little time", () => {
        // Arrange: 16 KB of escaped quotes after a quote that never closes
        const hostile = `git commit -m "${'a\\"'.repeat(5400)}`.slice(0, deliveries.MAX_COMMAND_CHARS);
        const started = Date.now();

        // Act / Assert
        expect(deliveries.planOf(hostile, "feat/cost", AT_HOME)).toEqual({ commits: 0, prBranch: "" });
        expect(Date.now() - started).toBeLessThan(250);
    });

    it("counts nothing in a folder that is gone (it cannot be asked whose repository it was)", () => {
        // Arrange: a clone made inside the session's folder, and removed since
        exists.mockImplementation((file) => !String(file).startsWith("/repo/tmp-clone"));

        // Act / Assert
        expect(deliveries.planOf("gh pr create --fill", "feat/cost", { cwd: "/repo/tmp-clone", home: "/repo" })).toEqual({ commits: 0, prBranch: "" });
        expect(deliveries.planOf('cd tmp-clone && git commit -m "x"', "feat/cost", AT_HOME)).toEqual({ commits: 0, prBranch: "" });
        expect(deliveries.planOf('git commit -m "x"', "feat/cost", AT_HOME)).toEqual({ commits: 1, prBranch: "" });
    });

    it("counts nothing in a folder of the session's that is a link to somewhere else", () => {
        // Arrange: /repo/link points outside the session's folder
        const real = jest.spyOn(fs, "realpathSync").mockImplementation((file) => String(file).replace(/^\/repo\/link/, "/elsewhere/repo"));
        try {
            // Act / Assert
            expect(deliveries.planOf('cd link/sub && git commit -m "x"', "feat/cost", AT_HOME)).toEqual({ commits: 0, prBranch: "" });
            expect(deliveries.planOf('cd api && git commit -m "x"', "feat/cost", AT_HOME)).toEqual({ commits: 1, prBranch: "" });
        } finally {
            real.mockRestore();
        }
    });

    it("counts nothing of the calls that follow, in one message, a call that may change branch or run anything", () => {
        // Arrange: the calls of one message all record `main`, whatever the first did
        const call = (id, command, message = "msg_2") =>
            JSON.stringify({ type: "assistant", sessionId: "s1", cwd: "/repo", gitBranch: "main", message: { id: message, content: [{ type: "tool_use", id, name: "Bash", input: { command } }] } });
        const result = (id, output) => JSON.stringify({ type: "user", sessionId: "s1", cwd: "/repo", message: { content: [{ type: "tool_result", tool_use_id: id, content: output }] } });
        const after = (first) => [call("c1", first), call("c2", 'git commit -m "x"'), call("c3", "gh pr create --head main --fill"), result("c2", confirmed("main")), result("c3", PR)];

        // Act / Assert
        for (const first of ["git checkout -b feat/new", "./scripts/release.sh", "npm run release", "chdir vendor/lib", "\\cd vendor/lib", "'cd' vendor/lib", "git status $(x)"]) {
            expect(deliveredBy(after(first))).toEqual({});
        }
        // After calls that leave everything as it is, they count.
        expect(deliveredBy(after("git status | head -5"))).toEqual({ main: { commits: 1, prUrl: PR } });
        // The first call counts for itself; seen twice (a resumed transcript), with another message between, it still stirs its own.
        const both = call("c1", 'git checkout -b feat/new && git commit -m "x"');
        expect(deliveredBy([both, call("c9", "git checkout main", "msg_9"), both, call("c3", "gh pr create --fill"), result("c1", confirmed("feat/new")), result("c3", PR)])).toEqual({
            "feat/new": { commits: 1, prUrl: "" },
        });
    });

    it("counts nothing after a call, in the same message, that is just a move", () => {
        // Arrange
        const call = (id, command) =>
            JSON.stringify({ type: "assistant", sessionId: "s1", cwd: "/repo", gitBranch: "main", message: { id: "msg_3", content: [{ type: "tool_use", id, name: "Bash", input: { command } }] } });
        const result = (id, output) => JSON.stringify({ type: "user", sessionId: "s1", cwd: "/repo", message: { content: [{ type: "tool_result", tool_use_id: id, content: output }] } });

        // Act / Assert
        for (const move of ["cd", "cd\t../other", "popd", "eval 'cd ../other'", "source ./env.sh", ". ./env.sh", "true; . ./env.sh"]) {
            expect(deliveredBy([call("m1", move), call("m2", 'git commit -m "x"'), result("m2", confirmed("main"))])).toEqual({});
        }
        // Staging everything here is no move.
        expect(deliveredBy([call("m3", "git add ."), call("m4", 'git commit -m "x"'), result("m4", confirmed("main"))])).toEqual({ main: { commits: 1, prUrl: "" } });
    });

    it("counts nothing of the calls that follow, in one message, a call that may move the shell", () => {
        // Arrange: two calls of one message record the same folder, though the first moved
        const call = (id, command) =>
            JSON.stringify({ type: "assistant", sessionId: "s1", cwd: "/repo", gitBranch: "main", message: { id: "msg_1", content: [{ type: "tool_use", id, name: "Bash", input: { command } }] } });
        const result = (id, output) => JSON.stringify({ type: "user", sessionId: "s1", cwd: "/repo", message: { content: [{ type: "tool_result", tool_use_id: id, content: output }] } });

        // Act / Assert
        expect(deliveredBy([call("t1", "cd /other"), call("t2", 'git commit -m "x"'), result("t1", ""), result("t2", confirmed("main"))])).toEqual({});
    });

    it("takes no pull request from a command that moved without naming its branch, nor an address it does not know", () => {
        // Act / Assert
        expect(
            deliveredBy([
                bash("git checkout -b feat/x && git push -u origin feat/x && gh pr create --fill", { branch: "main", output: PR }),
                bash("cd ../wt && gh pr create --fill", { output: PR }),
                bash("gh pr create --fill", { output: "https://ghe.acme.com/acme/khala/pull/5" }),
                // The create failed and a later step printed another pull request.
                bash("gh pr create --fill; gh pr view 7 --json url", { output: `pull request create failed\n${PR}\nhttps://github.com/acme/khala/pull/7` }),
                // The pull request was already there, and the pipe hid the failure.
                bash("gh pr create --fill 2>&1 | tail -5", { output: `a pull request for branch "feat/cost" into branch "main" already exists:\n${PR}` }),
                bash('gh pr create --dry-run --body "Recovers the work"', { output: PR }),
                // A commit's output that happens to carry an address opens nothing.
                bash('git commit -q -m "x"', { output: PR }),
            ])
        ).toEqual({});
    });

    it("lets only the count, the branch and the address out", () => {
        // Act
        const delivered = deliveredBy([
            bash('git commit -m "SECRET COMMIT MESSAGE"', { output: confirmed("feat/cost") }),
            bash('gh pr create --title "SECRET TITLE" --body "SECRET BODY"', { output: `SECRET OUTPUT\n${PR}` }),
        ]);

        // Assert
        expect(delivered).toEqual({ "feat/cost": { commits: 1, prUrl: PR } });
        expect(JSON.stringify(delivered)).not.toContain("SECRET");
    });

    it("ignores another session's lines, a result nobody waits for, and a line that does not parse", () => {
        // Arrange
        const collector = deliveries.createDeliveryCollector("s1");
        const lines = [
            ...bash('git commit -m "theirs"', { sessionId: "other", output: confirmed("feat/cost") }),
            JSON.stringify({ type: "user", sessionId: "s1", message: { content: [{ type: "tool_result", tool_use_id: "toolu_unknown", content: confirmed("feat/cost") }] } }),
            '{"type":"assistant","message":{"content":[{"type":"tool_use","name":"Bash","input":{"command":"git commit',
            "",
        ];

        // Act
        lines.forEach((line) => collector.add(line));

        // Assert
        expect(collector.deliveries().size).toBe(0);
    });

    it("counts nothing for a command run by another tool", () => {
        // Arrange
        const write = JSON.stringify({ type: "assistant", sessionId: "s1", gitBranch: "feat/cost", message: { content: [{ type: "tool_use", id: "t9", name: "Write", input: { command: "git commit -m x" } }] } });
        const result = JSON.stringify({ type: "user", sessionId: "s1", message: { content: [{ type: "tool_result", tool_use_id: "t9", content: confirmed("feat/cost") }] } });

        // Act / Assert
        expect(deliveredBy([[write, result]])).toEqual({});
    });
});

describe("session-usage — the report with the cost by branch", () => {
    let dir;
    beforeEach(() => {
        dir = fs.mkdtempSync(path.join(os.tmpdir(), "khala-branches-"));
    });
    afterEach(() => {
        fs.rmSync(dir, { recursive: true, force: true });
    });

    const today = new Date().toISOString();
    const write = (lines) => {
        const file = path.join(dir, "s1.jsonl");
        fs.writeFileSync(file, lines.flat().join("\n"));
        return file;
    };

    it("reads the totals and the split in one pass, with what was delivered on each branch", async () => {
        // Arrange
        const file = write([
            request({ branch: "feat/cost", output: 100, ts: today }),
            bash('git commit -m "one"', { output: "[feat/cost 1a2b3c4] one\n 1 file changed" }),
            bash("gh pr create --fill", { output: PR }),
            request({ branch: "main", output: 10, ts: today }),
            request({ output: 5, ts: today }),
        ]);

        // Act
        const { buckets, branches } = await usage.readUsage(file, "s1", { byBranch: true });

        // Assert
        expect(buckets.map((b) => [b.outputTokens, b.requests])).toEqual([[115, 3]]);
        // Nothing of the session's text, of a commit message or of a command leaves with it.
        expect(JSON.stringify({ buckets, branches })).not.toMatch(/SECRET|git commit|gh pr|1 file changed/);
        expect(branches.map(({ buckets: rows, ...entry }) => [entry, rows[0].outputTokens])).toEqual([
            [{ scope: "branch", branch: "feat/cost", commits: 1, prUrl: PR }, 100],
            [{ scope: "branch", branch: "main" }, 10],
            [{ scope: "none" }, 5],
        ]);
    });

    it("counts no commit copied from the session this one was resumed from", async () => {
        // Arrange: a resumed transcript starts with the earlier session's lines
        const file = write([
            bash('git commit -m "before"', { sessionId: "s0", output: "[feat/cost 0a0b0c0] before" }),
            request({ branch: "feat/cost", output: 100, ts: today }),
            bash('git commit -m "now"', { output: "[feat/cost 1a2b3c4] now" }),
        ]);

        // Act
        const { branches } = await usage.readUsage(file, "s1", { byBranch: true });

        // Assert
        expect(branches.map(({ branch, commits }) => [branch, commits])).toEqual([["feat/cost", 1]]);
    });

    it("reads no split, and looks at no command, unless it is asked for", async () => {
        // Arrange
        const file = write([request({ branch: "feat/cost", ts: today }), bash('git commit -m "one"')]);

        // Act / Assert
        expect((await usage.readUsage(file, "s1")).branches).toBeNull();
        expect((await usage.readUsage(file, "s1", { byBranch: false })).branches).toBeNull();
    });

    it("gives no split for a session without a request in the window", async () => {
        // Arrange
        const file = write([request({ branch: "feat/cost", ts: "2020-01-01T10:00:00.000Z" })]);

        // Act / Assert
        expect(await usage.readUsage(file, "s1", { byBranch: true })).toEqual({ buckets: [], branches: null });
    });

    const ENV = { KHALA_API_KEY: "p4f_live_x", KHALA_URL: "http://localhost:5001", KHALA_PROJECT: "khala" };
    const event = JSON.stringify({ session_id: "s1", transcript_path: "/t/s1.jsonl", hook_event_name: "Stop", cwd: "/repo" });
    const bucket = (i = 0) => ({ date: "2026-12-03", model: `claude-opus-5-5-${i}`, inputTokens: 1, cacheWrite5mTokens: 0, cacheWrite1hTokens: 0, cacheReadTokens: 0, outputTokens: 1, requests: 1 });
    const split = [{ scope: "branch", branch: "feat/cost", commits: 2, prUrl: PR, buckets: [bucket()] }];
    const recorded = { outcome: "recorded", status: 200, ms: 1 };
    const base = (over = {}) => ({
        readUsage: jest.fn(async () => ({ buckets: [bucket()], branches: split })),
        isOn: jest.fn(() => true),
        armOf: jest.fn(() => null),
        keepDecision: jest.fn(),
        postUsage: jest.fn(async () => recorded),
        deniedFiles: jest.fn(() => []),
        audit: jest.fn(),
        ...over,
    });

    it("asks the org's setting, reads by branch and sends the split with the report", async () => {
        // Arrange
        const deps = base();

        // Act
        await usage.report(event, ENV, deps);

        // Assert
        expect(deps.isOn).toHaveBeenCalledWith("costByBranch", ENV, expect.objectContaining({ apiKey: "p4f_live_x" }));
        expect(deps.readUsage).toHaveBeenCalledWith("/t/s1.jsonl", "s1", { byBranch: true });
        expect(deps.postUsage).toHaveBeenCalledTimes(1);
        expect(deps.postUsage.mock.calls[0][0]).toMatchObject({ projectId: "khala", sessionId: "s1", branches: split, buckets: [bucket()] });
        expect(deps.audit).toHaveBeenCalledWith(expect.objectContaining({ hook: "usage", outcome: "recorded", count: 1 }));
    });

    it("sends nothing about branches when the org does not ask, or the setting cannot be read", async () => {
        // Arrange
        const off = base({ isOn: jest.fn(() => false), readUsage: jest.fn(async () => ({ buckets: [bucket()], branches: null })) });
        const broken = base({ isOn: jest.fn(() => { throw new Error("EACCES"); }), readUsage: jest.fn(async () => ({ buckets: [bucket()], branches: null })) });

        // Act
        await usage.report(event, ENV, off);
        await usage.report(event, ENV, broken);

        // Assert
        for (const deps of [off, broken]) {
            expect(deps.readUsage).toHaveBeenCalledWith("/t/s1.jsonl", "s1", { byBranch: false });
            expect(deps.postUsage.mock.calls[0][0].branches).toBeUndefined();
        }
    });

    it("sends the split once, with the first report of a session that needs several", async () => {
        // Arrange
        const many = Array.from({ length: transcript.MAX_BUCKETS + 5 }, (_, i) => bucket(i));
        const deps = base({ readUsage: jest.fn(async () => ({ buckets: many, branches: split })) });

        // Act
        await usage.report(event, ENV, deps);

        // Assert
        expect(deps.postUsage).toHaveBeenCalledTimes(2);
        expect(deps.postUsage.mock.calls[0][0].branches).toBe(split);
        expect(deps.postUsage.mock.calls[1][0].branches).toBeUndefined();
    });

    const refused = { outcome: "rejected", status: 400, ms: 1 };

    it("sends the usage without the split to a server that refuses the shape, keeping the experiment, and says so", async () => {
        // Arrange: the session is in the read gate's experiment too
        const deps = base({ armOf: jest.fn(() => "treatment"), gateFiles: jest.fn(() => 3), postUsage: jest.fn().mockResolvedValueOnce(refused).mockResolvedValueOnce(recorded) });

        // Act
        await usage.report(event, ENV, deps);

        // Assert
        expect(deps.postUsage).toHaveBeenCalledTimes(2);
        expect(deps.postUsage.mock.calls[1][0]).toMatchObject({ arm: "treatment", gateFiles: 3, buckets: [bucket()] });
        expect(deps.postUsage.mock.calls[1][0].branches).toBeUndefined();
        expect(deps.audit).toHaveBeenCalledWith(expect.objectContaining({ outcome: "recorded", reason: "sent without the branches" }));
    });

    it("does not send again a report that failed for another reason than its shape", async () => {
        // Arrange
        const deps = base({ postUsage: jest.fn().mockResolvedValueOnce({ outcome: "rejected", status: 500, ms: 1 }) });

        // Act
        await usage.report(event, ENV, deps);

        // Assert
        expect(deps.postUsage).toHaveBeenCalledTimes(1);
        expect(deps.postUsage.mock.calls[0][0].branches).toBe(split);
        expect(deps.audit).toHaveBeenCalledWith(expect.objectContaining({ outcome: "rejected", status: 500 }));
    });

    it("does not blame the experiment either for a later report that was refused", async () => {
        // Arrange: in the experiment, no split; the first report is taken, the second refused
        const many = Array.from({ length: transcript.MAX_BUCKETS + 5 }, (_, i) => bucket(i));
        const deps = base({
            armOf: jest.fn(() => "control"),
            gateFiles: jest.fn(() => 1),
            readUsage: jest.fn(async () => ({ buckets: many, branches: null })),
            postUsage: jest.fn().mockResolvedValueOnce(recorded).mockResolvedValueOnce(refused),
        });

        // Act
        await usage.report(event, ENV, deps);

        // Assert
        expect(deps.postUsage).toHaveBeenCalledTimes(2);
        expect(deps.audit).not.toHaveBeenCalledWith(expect.objectContaining({ reason: expect.stringContaining("without") }));
    });

    it("does not say the split was left out when the server took it and refused a later report", async () => {
        // Arrange: the first report (with the split) is taken, the second is refused
        const many = Array.from({ length: transcript.MAX_BUCKETS + 5 }, (_, i) => bucket(i));
        const deps = base({ readUsage: jest.fn(async () => ({ buckets: many, branches: split })), postUsage: jest.fn().mockResolvedValueOnce(recorded).mockResolvedValueOnce(refused) });

        // Act
        await usage.report(event, ENV, deps);

        // Assert
        expect(deps.postUsage).toHaveBeenCalledTimes(2);
        expect(deps.audit).toHaveBeenCalledWith(expect.objectContaining({ outcome: "rejected", count: transcript.MAX_BUCKETS }));
        expect(deps.audit).not.toHaveBeenCalledWith(expect.objectContaining({ reason: expect.stringContaining("without") }));
    });

    it("drops the experiment too when the server still refuses, and names both", async () => {
        // Arrange
        const deps = base({
            armOf: jest.fn(() => "control"),
            gateFiles: jest.fn(() => 1),
            postUsage: jest.fn().mockResolvedValueOnce(refused).mockResolvedValueOnce(refused).mockResolvedValueOnce(recorded),
        });

        // Act
        await usage.report(event, ENV, deps);

        // Assert
        expect(deps.postUsage).toHaveBeenCalledTimes(3);
        expect(deps.postUsage.mock.calls[2][0].arm).toBeUndefined();
        expect(deps.postUsage.mock.calls[2][0].branches).toBeUndefined();
        expect(deps.audit).toHaveBeenCalledWith(expect.objectContaining({ outcome: "recorded", reason: "sent without the branches and the experiment" }));
    });

    it("says nothing was left out when the report is still refused in the end", async () => {
        // Arrange
        const deps = base({ postUsage: jest.fn(async () => refused) });

        // Act
        await usage.report(event, ENV, deps);

        // Assert
        expect(deps.postUsage).toHaveBeenCalledTimes(2);
        expect(deps.audit).toHaveBeenCalledWith(expect.objectContaining({ outcome: "rejected" }));
        expect(deps.audit.mock.calls[0][0].reason).toBeUndefined();
    });

    it("puts the split in the body only when there is one", async () => {
        // Arrange
        const fetchMock = jest.spyOn(global, "fetch").mockResolvedValue({ ok: true, status: 200 });

        // Act
        await usage.postUsage({ url: "http://localhost:5001", apiKey: "k", projectId: "khala", sessionId: "s1", buckets: [bucket()], branches: split });
        await usage.postUsage({ url: "http://localhost:5001", apiKey: "k", projectId: "khala", sessionId: "s1", buckets: [bucket()] });

        // Assert
        const bodies = fetchMock.mock.calls.map(([, options]) => JSON.parse(options.body));
        expect(bodies[0].branches).toEqual(split);
        expect("branches" in bodies[1]).toBe(false);
        fetchMock.mockRestore();
    });
});

describe("env-fallback — the machine's switch for the cost by branch", () => {
    it("can be set from the settings file like the other switches", () => {
        // Act / Assert
        const source = fs.readFileSync(path.join(__dirname, "..", "hooks", "env-fallback.js"), "utf8");
        expect(source).toContain('"KHALA_COST_BY_BRANCH"');
    });
});

describe("memory-settings — cost by branch", () => {
    it("is off by default, on when the machine says so, and never guessed", () => {
        // Act / Assert
        expect(settings.SETTINGS.costByBranch).toEqual({ variable: "KHALA_COST_BY_BRANCH", defaultOn: false });
        expect(settings.isOn("costByBranch", {})).toBe(false);
        expect(settings.isOn("costByBranch", { KHALA_COST_BY_BRANCH: "1" })).toBe(true);
        expect(settings.isOn("costByBranch", { KHALA_COST_BY_BRANCH: "0" })).toBe(false);
        expect(settings.cleanSettings({ costByBranch: true, readGate: true })).toEqual({ costByBranch: true, readGate: true });
        expect(settings.cleanSettings({ costByBranch: "yes" })).toBeNull();
    });
});
