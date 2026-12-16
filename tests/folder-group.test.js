"use strict";

// A session opened in a FOLDER of repositories (rule 05, AAA): the lookups cover the folder's group,
// and two repositories of the same name inside it never share their memory. Real git repositories.

const fs = require("fs");
const path = require("path");
const { git, tempDir, createRepository } = require("./git-kit");
const { clearProjectIdCache, learnProjects } = require("../hooks/project-id");
const sessionRepos = require("../hooks/session-repos");
const distillHook = require("../hooks/session-distill");
const memoryAnswer = require("../hooks/memory-answer");
const promptContext = require("../hooks/prompt-context");
const errorRecall = require("../hooks/error-recall");
const usage = require("../hooks/session-usage");

const LATER = "2099-01-01T00:00:00Z";
const PROMPT = "how many times does the order retry?";
const ANSWERS = { "github.com/acme/core": "core", "github.com/beta/core": "core@beta", "github.com/acme/payment": "payment" };

let folder;
let folderName;
let stateDir;
let repos;
let env;
let sessions = 0;
const originalFetch = global.fetch;

beforeAll(() => {
    folder = tempDir("khala-group-");
    folderName = path.basename(folder);
    repos = {};
    for (const [name, at, owner, slug] of [["core", "core", "acme", "core"], ["betaCore", "beta/core", "beta", "core"], ["payment", "pay-service", "acme", "payment"]]) {
        fs.mkdirSync(path.dirname(path.join(folder, at)), { recursive: true });
        const repo = createRepository(path.dirname(path.join(folder, at)), path.basename(at));
        git(repo, "remote", "add", "origin", `git@github.com:${owner}/${slug}.git`);
        fs.writeFileSync(path.join(repo, "Order.java"), "class Order {}\n");
        repos[name] = repo;
    }
});
beforeEach(() => {
    clearProjectIdCache();
    stateDir = tempDir("khala-group-state-");
    env = { KHALA_API_KEY: "key-one", KHALA_URL: "http://localhost:5001", KHALA_MEMORY_CONTROL: "0", KHALA_CREDENTIALS_FILE: path.join(stateDir, "home", "credentials") };
    global.fetch = jest.fn(async (_url, { body }) => ({
        ok: true,
        status: 200,
        json: async () => ({ data: JSON.parse(body).repositories.map((repository) => ({ repository, projectId: ANSWERS[repository] })) }),
    }));
});
afterEach(() => {
    global.fetch = originalFetch;
    fs.rmSync(stateDir, { recursive: true, force: true });
});
afterAll(() => fs.rmSync(folder, { recursive: true, force: true }));

const line = (name, input, cwd = folder) => JSON.stringify({ type: "assistant", cwd, message: { content: [{ type: "tool_use", id: "t", name, input }] } });
const edit = (file) => line("Edit", { file_path: file });
const bash = (command, cwd) => line("Bash", { command }, cwd);

function sessionOf(...lines) {
    sessions += 1;
    const id = `group-${process.pid}-${sessions}`;
    const transcript = path.join(stateDir, `${id}.jsonl`);
    fs.writeFileSync(transcript, `${[JSON.stringify({ type: "user", cwd: folder, message: { role: "user", content: "Registre esta decisão: a retentativa passa a ser de três vezes, por pedido do time." } }), ...lines].join("\n")}\n`);
    return { session_id: id, transcript_path: transcript, cwd: folder };
}

describe("two repositories of the same name in the folder", () => {
    it("each observation goes to its own project", async () => {
        // Arrange
        const event = sessionOf(edit(path.join(repos.core, "Order.java")), edit(path.join(repos.betaCore, "Order.java")));
        const postIngest = jest.fn(async () => true);
        const distill = () => [
            { type: "change", title: "Acme order", files: [path.join(repos.core, "Order.java")] },
            { type: "change", title: "Beta order", files: [path.join(repos.betaCore, "Order.java")] },
        ];

        // Act
        await distillHook.run(env, { input: JSON.stringify(event), distill, postIngest, fallback: jest.fn(), audit: jest.fn(), tmpDir: stateDir, seenOpts: { dir: stateDir } });

        // Assert
        const sent = Object.fromEntries(postIngest.mock.calls.map(([body]) => [body.projectId, body.observations.map((o) => o.title)]));
        expect(sent).toEqual({ core: ["Acme order"], "core@beta": ["Beta order"] });
    });

    it("the distillation asks even right after the session start got no answer", async () => {
        // Arrange
        const working = global.fetch;
        global.fetch = jest.fn(async () => ({ ok: false, status: 429 }));
        await learnProjects({ home: repos.betaCore }, env);
        global.fetch = working;
        const event = sessionOf(edit(path.join(repos.betaCore, "Order.java")));
        const postIngest = jest.fn(async () => true);
        const distill = () => [{ type: "change", title: "Beta order", files: [path.join(repos.betaCore, "Order.java")] }];

        // Act
        await distillHook.run(env, { input: JSON.stringify(event), distill, postIngest, fallback: jest.fn(), audit: jest.fn(), tmpDir: stateDir, seenOpts: { dir: stateDir } });

        // Assert
        expect(postIngest.mock.calls.map(([body]) => body.projectId)).toEqual(["core@beta"]);
    });

    it("the usage report at the end of a turn learns them, for the lookups of the next turns", async () => {
        // Arrange
        const event = sessionOf(bash("ls", repos.core), bash("ls", repos.betaCore));
        expect(sessionRepos.recentRepos(event, env).map((repo) => repo.projectId)).toEqual(["core"]);

        // Act
        await usage.report(JSON.stringify(event), env, { readUsage: async () => ({ buckets: [], branches: null }), deniedFiles: () => [], audit: jest.fn() });

        // Assert
        expect(sessionRepos.recentRepos(event, env).map((repo) => repo.projectId)).toEqual(["core@beta", "core"]);
    });
});

describe("memory-answer covers the folder's group", () => {
    const fact = (more) => ({ id: "f1", score: 0.95, title: "Retry three times", text: "t", filesRead: ["Order.java"], createdAt: LATER, ...more });
    async function answer(event, hitsOf) {
        const search = jest.fn(async (query) => hitsOf(query));
        const chunks = [];
        await memoryAnswer.run({ ...env, KHALA_MEMORY_ANSWER: "1" }, { write: (text) => chunks.push(text) }, { input: JSON.stringify({ ...event, prompt: PROMPT }), search, stateDir, barState: { recordMemory: jest.fn() } });
        return { search, text: chunks.length ? JSON.parse(chunks.join("")).hookSpecificOutput.additionalContext : "" };
    }

    it("a fact of a repository the session has not touched is checked and shown by its path in the folder", async () => {
        const { search, text } = await answer(sessionOf(), () => [fact({ projectId: "payment" })]);
        expect(search.mock.calls.map(([query]) => [query.projectId, query.includeGroup])).toEqual([[folderName, true]]);
        expect(text).toContain("Files: pay-service/Order.java");
    });

    it.each([
        ["no clone in the folder", { projectId: "billing" }],
        ["a file that changed after it", { projectId: "payment", createdAt: "2020-01-01T00:00:00Z" }],
        ["a file that is gone", { projectId: "payment", filesRead: ["Gone.java"] }],
    ])("a fact with %s is not given", async (_name, more) => {
        const { text } = await answer(sessionOf(), () => [fact(more)]);
        expect(text).toBe("");
    });

    it("only the folder's search asks for the group, and a fact both searches bring counts once", async () => {
        const { search, text } = await answer(sessionOf(bash("ls", repos.core)), () => [fact({ projectId: "core" })]);
        expect(search.mock.calls.map(([query]) => [query.projectId, query.includeGroup])).toEqual([[folderName, true], ["core", undefined]]);
        expect(text.match(/Order\.java/g)).toHaveLength(1);
    });

    it("a session opened in a repository asks for that project alone", async () => {
        const { search } = await answer({ ...sessionOf(), cwd: repos.core }, () => []);
        expect(search.mock.calls.map(([query]) => [query.projectId, query.includeGroup])).toEqual([["core", undefined]]);
    });

    it("the request carries includeGroup only when asked", async () => {
        const bodies = [];
        global.fetch = jest.fn(async (_url, { body }) => {
            bodies.push(JSON.parse(body));
            return { ok: true, json: async () => ({ data: [] }) };
        });
        await memoryAnswer.search({ url: env.KHALA_URL, apiKey: "k", query: "q", projectId: "p", includeGroup: true, minScore: 0.7 });
        await memoryAnswer.search({ url: env.KHALA_URL, apiKey: "k", query: "q", projectId: "p", minScore: 0.7 });
        await errorRecall.searchFixes({ url: env.KHALA_URL, apiKey: "k", query: "q", projectId: "p", includeGroup: true });
        await promptContext.fetchContext({ url: env.KHALA_URL, apiKey: "k", prompt: "q", projectId: "p", includeGroup: true });
        expect(bodies.map((body) => body.includeGroup)).toEqual([true, undefined, true, true]);
        expect("includeGroup" in bodies[1]).toBe(false);
    });
});

describe("the other lookups", () => {
    it("prompt-context asks the group in the folder, and not in a repository", async () => {
        const fetchContext = jest.fn(async () => null);
        const run = (event) => promptContext.run({ ...env, KHALA_CONTEXT_ON_PROMPT: "1" }, { write: jest.fn() }, { input: JSON.stringify({ ...event, prompt: PROMPT }), fetchContext, stateDir });
        await run(sessionOf(bash("ls", repos.core)));
        await run({ ...sessionOf(), cwd: repos.core });
        expect(fetchContext.mock.calls.map(([query]) => [query.projectId, query.includeGroup])).toEqual([["core", true], ["core", undefined]]);
    });

    it("error-recall asks the group when no repository is known, and names the project of the fix", async () => {
        // Arrange
        const search = jest.fn(async () => [{ id: "b1", type: "bugfix", score: 0.95, title: "Fix", text: "t", filesModified: ["Order.java"], projectId: "payment" }]);
        const chunks = [];
        const failed = (event, command) => JSON.stringify({ ...event, hook_event_name: "PostToolUseFailure", tool_name: "Bash", tool_input: { command }, error: "Exit code 1\nError: Cannot find module 'z'" });
        const run = (input) => errorRecall.run({ ...env, KHALA_ERROR_RECALL: "1" }, { write: (text) => chunks.push(text) }, { input, search, stateDir });

        // Act
        await run(failed(sessionOf(), "mvn test"));
        await run(failed(sessionOf(), "cd core && mvn test"));

        // Assert
        expect(search.mock.calls.map(([query]) => [query.projectId, query.includeGroup])).toEqual([[folderName, true], ["core", undefined]]);
        expect(chunks[0]).toContain("Fix files: payment/Order.java");
        expect(chunks[1]).toContain("Fix files: core/Order.java");
    });
});

describe("rootsOfProjects", () => {
    it("finds a repository in the folder or one folder below, whatever its folder is called", () => {
        expect(sessionRepos.rootsOfProjects(folder, ["payment", "nowhere"], env)).toEqual(new Map([["payment", repos.payment]]));
    });

    it("two repositories of the same name are nobody's until the API tells them apart", async () => {
        expect(sessionRepos.rootsOfProjects(folder, ["payment", "core"], env)).toEqual(new Map([["payment", repos.payment]]));
        await learnProjects({ others: [repos.core, repos.betaCore] }, env);
        expect(sessionRepos.rootsOfProjects(folder, ["core", "core@beta"], env)).toEqual(new Map([["core", repos.core], ["core@beta", repos.betaCore]]));
    });

    it("two clones of one repository are the same project", () => {
        const copy = path.join(folder, "copy", "payment");
        fs.mkdirSync(path.dirname(copy));
        createRepository(path.dirname(copy), "payment");
        git(copy, "remote", "add", "origin", "https://github.com/acme/payment.git");
        try {
            expect(sessionRepos.rootsOfProjects(folder, ["payment"], env)).toEqual(new Map([["payment", copy]]));
        } finally {
            fs.rmSync(path.dirname(copy), { recursive: true, force: true });
        }
    });

    it("a folder that cannot be read has none", () => {
        expect(sessionRepos.rootsOfProjects(path.join(folder, "missing"), ["core"], env).size).toBe(0);
    });
});
