"use strict";

// The commits of a stretch of the session (hooks/session-commits.js) and how they go with the
// observations of each send (session-distill.js). The repositories are real ones (tests/git-kit.js);
// the distillation and the network are injected.

const fs = require("fs");
const os = require("os");
const path = require("path");

const mockStoreDir = fs.mkdtempSync(path.join(os.tmpdir(), "khala-commits-store-"));
jest.mock("../hooks/local-store", () => {
    const actual = jest.requireActual("../hooks/local-store");
    return { ...actual, ...actual.createLocalStore({ baseDir: mockStoreDir }) };
});

const sessionCommits = require("../hooks/session-commits");
const hook = require("../hooks/session-distill");
const { clearProjectIdCache } = require("../hooks/project-id");
const { git, tempDir, createRepository, commit } = require("./git-kit");

const HOUR_MS = 60 * 60 * 1000;

describe("session-commits", () => {
    let dir;
    let repo;
    beforeEach(() => {
        dir = tempDir("khala-commits-");
        repo = createRepository(dir);
    });
    afterEach(() => {
        fs.rmSync(dir, { recursive: true, force: true });
        clearProjectIdCache();
    });

    describe("the first moment of a stretch", () => {
        it("is the earliest timestamp of its lines, whatever their order", () => {
            // Arrange
            const jsonl = [
                JSON.stringify({ type: "user", timestamp: "2026-12-22T10:05:00.000Z" }),
                "not json, with a \"timestamp\" inside",
                JSON.stringify({ type: "assistant", timestamp: "2026-12-22T10:00:00.000Z" }),
                JSON.stringify({ type: "user", timestamp: "not a date" }),
            ].join("\n");

            // Act / Assert
            expect(sessionCommits.stretchStart(jsonl)).toBe(Date.parse("2026-12-22T10:00:00.000Z"));
        });

        it("is NaN when no line carries one", () => {
            expect(sessionCommits.stretchStart(JSON.stringify({ type: "user" }))).toBeNaN();
            expect(sessionCommits.stretchStart("")).toBeNaN();
            expect(sessionCommits.stretchStart(undefined)).toBeNaN();
        });
    });

    describe("the commits since a moment", () => {
        it("gives the commits made after the moment, oldest first, without the branch", () => {
            // Arrange
            const since = Date.now() - HOUR_MS;
            const first = commit(repo, "one");
            const second = commit(repo, "two");

            // Act
            const commits = sessionCommits.commitsOf(repo, since);

            // Assert — the repository's first commit is also within the hour
            expect(commits.slice(-2)).toEqual([{ sha: first }, { sha: second }]);
            expect(commits.every((entry) => !("branch" in entry))).toBe(true);
        });

        it("names the branch only when asked", () => {
            // Arrange
            const since = Date.now() - HOUR_MS;
            git(repo, "checkout", "-q", "-b", "feat/x");
            const made = commit(repo, "on feat");

            // Act
            const commits = sessionCommits.commitsOf(repo, since, { withBranch: true });

            // Assert
            expect(commits[commits.length - 1]).toEqual({ sha: made, branch: "feat/x" });
        });

        it("gives nothing for a moment after the last commit", () => {
            // Arrange
            commit(repo, "earlier");

            // Act / Assert
            expect(sessionCommits.commitsOf(repo, Date.now() + HOUR_MS)).toEqual([]);
        });

        it("keeps only the latest MAX_COMMITS", () => {
            // Arrange
            const since = Date.now() - HOUR_MS;
            const made = Array.from({ length: sessionCommits.MAX_COMMITS + 2 }, (_, i) => commit(repo, `c${i}`));

            // Act
            const commits = sessionCommits.commitsOf(repo, since);

            // Assert
            expect(commits).toHaveLength(sessionCommits.MAX_COMMITS);
            expect(commits[commits.length - 1]).toEqual({ sha: made[made.length - 1] });
        });

        it("gives nothing outside a repository, for an unknown moment or a relative path", () => {
            expect(sessionCommits.commitsOf(dir, Date.now() - HOUR_MS)).toEqual([]);
            expect(sessionCommits.commitsOf(repo, NaN)).toEqual([]);
            expect(sessionCommits.commitsOf("repo", Date.now() - HOUR_MS)).toEqual([]);
        });
    });

    describe("with the observations of a send", () => {
        const env = { KHALA_API_KEY: "p4f_live_x", KHALA_URL: "http://localhost:5001", KHALA_PROJECT: "repo" };
        const lineAt = (timestamp, file) =>
            [
                JSON.stringify({ type: "user", timestamp, message: { content: "adjust the hook" } }),
                JSON.stringify({ type: "assistant", timestamp, message: { content: [{ type: "tool_use", name: "Edit", input: { file_path: file } }] } }),
            ].join("\n");
        const runWith = async (jsonl, extra = {}) => {
            const postIngest = jest.fn(async () => true);
            const event = JSON.stringify({ transcript_path: path.join(dir, "t.jsonl"), cwd: repo, session_id: "s-commits" });
            const distill = () => [{ type: "change", title: "Hook", files: ["a.js"] }];
            await hook.run(env, { input: event, readFile: () => jsonl, distill, postIngest, fallback: jest.fn(), isOn: () => false, ...extra });
            return postIngest;
        };

        it("sends the commits of the stretch with the batch of its repository", async () => {
            // Arrange
            const started = new Date(Date.now() - HOUR_MS).toISOString();
            const made = commit(repo, "during the session");

            // Act
            const postIngest = await runWith(lineAt(started, path.join(repo, "a.js")));

            // Assert
            expect(postIngest).toHaveBeenCalledTimes(1);
            const body = postIngest.mock.calls[0][0];
            expect(body.projectId).toBe("repo");
            expect(body.commits[body.commits.length - 1]).toEqual({ sha: made });
        });

        it("adds the branch when the org asks for the cost by branch", async () => {
            // Arrange
            const started = new Date(Date.now() - HOUR_MS).toISOString();
            git(repo, "checkout", "-q", "-b", "feat/y");
            const made = commit(repo, "on y");
            const isOn = jest.fn((key) => key === "costByBranch");

            // Act
            const postIngest = await runWith(lineAt(started, path.join(repo, "a.js")), { isOn });

            // Assert
            const { commits } = postIngest.mock.calls[0][0];
            expect(commits[commits.length - 1]).toEqual({ sha: made, branch: "feat/y" });
            expect(isOn).toHaveBeenCalledWith("costByBranch", env, expect.objectContaining({ apiKey: "p4f_live_x" }));
        });

        it("sends no commits when the stretch started after them, or has no timestamp", async () => {
            // Arrange
            commit(repo, "before the session");
            const later = new Date(Date.now() + HOUR_MS).toISOString();
            const untimed = [JSON.stringify({ type: "user", message: { content: "adjust the hook" } }), JSON.stringify({ type: "assistant", message: { content: [{ type: "tool_use", name: "Edit", input: { file_path: path.join(repo, "a.js") } }] } })].join("\n");

            // Act
            const afterThem = await runWith(lineAt(later, path.join(repo, "a.js")));
            const noTime = await runWith(untimed);

            // Assert
            expect(afterThem.mock.calls[0][0]).not.toHaveProperty("commits");
            expect(noTime.mock.calls[0][0]).not.toHaveProperty("commits");
        });
    });

    describe("across the queue and the worktrees", () => {
        const env = { KHALA_API_KEY: "p4f_live_x", KHALA_URL: "http://localhost:5001", KHALA_PROJECT: "repo" };
        const timedEdit = (timestamp, file) =>
            [
                JSON.stringify({ type: "user", timestamp, message: { content: "adjust the hook" } }),
                JSON.stringify({ type: "assistant", timestamp, message: { content: [{ type: "tool_use", name: "Edit", input: { file_path: file } }] } }),
            ].join("\n");
        const eventIn = (cwd, sessionId) => JSON.stringify({ transcript_path: path.join(dir, `${sessionId}.jsonl`), cwd, session_id: sessionId });

        it("the commits stay with a batch kept in the queue and go when it is resent", async () => {
            // Arrange — the API is down for the first session
            const started = new Date(Date.now() - HOUR_MS).toISOString();
            const made = commit(repo, "queued");
            const distill = () => [{ type: "change", title: "Hook", files: ["a.js"] }];
            await hook.run(env, { input: eventIn(repo, "s-down"), readFile: () => timedEdit(started, path.join(repo, "a.js")), distill, postIngest: jest.fn(async () => "retry"), fallback: jest.fn(), isOn: () => false });
            const postIngest = jest.fn(async () => true);

            // Act — the next session drains the queue first
            await hook.run(env, { input: eventIn(repo, "s-up"), readFile: () => timedEdit(new Date(Date.now() + HOUR_MS).toISOString(), path.join(repo, "a.js")), distill, postIngest, fallback: jest.fn(), isOn: () => false });

            // Assert
            const resent = postIngest.mock.calls.map(([body]) => body).find((body) => body.sessionId === "s-down");
            expect(resent.commits[resent.commits.length - 1]).toEqual({ sha: made });
        });

        it("joins, without repeats, the commits of two working folders of the same project", async () => {
            // Arrange — a worktree of the repository, and a commit in each folder
            const started = new Date(Date.now() - HOUR_MS).toISOString();
            const tree = path.join(dir, "tree");
            git(repo, "worktree", "add", "-q", "-b", "feat/tree", tree);
            const inTree = commit(tree, "in the worktree");
            const inMain = commit(repo, "in the main folder");
            const jsonl = [timedEdit(started, path.join(tree, "a.js")), timedEdit(started, path.join(repo, "b.js"))].join("\n");
            const distill = () => [{ type: "change", title: "Both", files: ["a.js", path.join(repo, "b.js")] }];
            const postIngest = jest.fn(async () => true);

            // Act
            await hook.run(env, { input: eventIn(tree, "s-trees"), readFile: () => jsonl, distill, postIngest, fallback: jest.fn(), isOn: () => false, projectIdOf: () => "repo" });

            // Assert — one send for the project, with both commits once
            expect(postIngest).toHaveBeenCalledTimes(1);
            const shas = postIngest.mock.calls[0][0].commits.map((entry) => entry.sha);
            expect(shas).toEqual(expect.arrayContaining([inTree, inMain]));
            expect(new Set(shas).size).toBe(shas.length);
        });
    });

    describe("in the body sent to the API", () => {
        afterEach(() => {
            delete global.fetch;
        });

        it("goes when there are commits and stays out when there are none", async () => {
            // Arrange
            global.fetch = jest.fn(async () => ({ ok: true, status: 200 }));
            const base = { url: "http://localhost:5001", apiKey: "k", projectId: "p", observations: [], sessionId: "s1" };
            const sha = "a".repeat(40);

            // Act
            await hook.postIngest({ ...base, commits: [{ sha }] });
            await hook.postIngest({ ...base, commits: [] });
            await hook.postIngest(base);

            // Assert
            const bodies = global.fetch.mock.calls.map(([, init]) => JSON.parse(init.body));
            expect(bodies[0].commits).toEqual([{ sha }]);
            expect(bodies[1]).not.toHaveProperty("commits");
            expect(bodies[2]).not.toHaveProperty("commits");
        });
    });
});
