"use strict";

// What the capture tells the API about the project's folder (`git`), and what is sent again when a
// write fails (rule 05, AAA). Real folders and git repositories; only the network is a fake.
//
// The API lets whoever created a project WITHOUT git delete it, so "none" may only go out when no
// repository holds the folder and nobody named the project by hand.

const fs = require("fs");
const path = require("path");
const { git, tempDir, createRepository } = require("./git-kit");
const { gitSignal } = require("../hooks/session-files");
const { clearProjectIdCache } = require("../hooks/project-id");
const { createLocalStore, ownerOf } = require("../hooks/local-store");
const { distilledOffset } = require("../hooks/distill-transcript");
const distillHook = require("../hooks/session-distill");
const captureHook = require("../hooks/session-capture");
const agentCapture = require("../hooks/agent-capture");

// Long enough for a part: the capture of other agents leaves a short text for later.
const ADAPTER = { name: "fake", transcriptText: (raw) => raw.trim() && raw.trim().padEnd(30000, "x") };
const originalFetch = global.fetch;
let root;
let notes;
let repo;
let state;
let env;
let requests;

/** Answers every write with `status` and keeps the body of each one, by route. */
function answerWith(status, body = {}) {
    requests = [];
    global.fetch = jest.fn(async (url, options = {}) => {
        const route = String(url).replace("http://localhost:5001", "");
        if (route.startsWith("/observations/")) requests.push({ route, body: JSON.parse(options.body) });
        return { ok: status < 400, status, json: async () => body, clone: () => ({ json: async () => body }) };
    });
}

beforeAll(() => {
    root = tempDir("khala-git-signal-");
    notes = path.join(root, "notes");
    fs.mkdirSync(path.join(notes, "deep"), { recursive: true });
    fs.mkdirSync(path.join(root, "same"));
    createRepository(path.join(root, "same"), "same");
    repo = createRepository(root, "repo");
    fs.mkdirSync(path.join(repo, "src"));
    git(repo, "worktree", "add", "-q", path.join(root, "tree"), "-b", "side");
    fs.symlinkSync(path.join(repo, "src"), path.join(root, "link"));
});
beforeEach(() => {
    clearProjectIdCache();
    state = tempDir("khala-git-signal-state-");
    env = { KHALA_API_KEY: "key-one", KHALA_URL: "http://localhost:5001", KHALA_MEMORY_CONTROL: "0", KHALA_CREDENTIALS_FILE: path.join(state, "credentials") };
    answerWith(200, { inferred: 1 });
});
afterEach(() => {
    global.fetch = originalFetch;
    fs.rmSync(state, { recursive: true, force: true });
});
afterAll(() => fs.rmSync(root, { recursive: true, force: true }));

const edit = (file) =>
    [
        JSON.stringify({ type: "user", message: { content: "write the plan" } }),
        JSON.stringify({ type: "assistant", message: { content: [{ type: "tool_use", name: "Edit", input: { file_path: file } }] } }),
    ].join("\n");

/** Writes the transcript of a session and returns the hook's event for it. */
function sessionOf(cwd, file, id = "s1") {
    const transcript = path.join(state, `${id}.jsonl`);
    fs.writeFileSync(transcript, `${edit(file)}\n`);
    return { hook_event_name: "SessionEnd", transcript_path: transcript, cwd, session_id: id };
}

const deps = (extra = {}) => ({ tmpDir: state, seenOpts: { dir: state }, audit: () => undefined, lockWaitMs: 0, store: createLocalStore({ baseDir: path.join(state, "store") }), ...extra });
const oneObservation = (files) => () => [{ type: "decision", title: "Plan", files }];
const signals = () => requests.map(({ route, body }) => [route, body.projectId, body.git]);

describe("gitSignal", () => {
    it.each([
        ["a folder no repository holds", () => notes, "none"],
        ["a folder inside it", () => path.join(notes, "deep"), "none"],
        ["a repository without a remote", () => repo, "repo"],
        ["a folder of the repository", () => path.join(repo, "src"), "repo"],
        ["a worktree, whose .git is a file", () => path.join(root, "tree"), "repo"],
        ["a link into the repository", () => path.join(root, "link"), "repo"],
    ])("%s", (_name, dir, expected) => {
        expect(gitSignal(dir(), {})).toBe(expected);
    });

    it("says nothing when it cannot know: folder gone, no folder, or the project named by hand", () => {
        expect(gitSignal(path.join(root, "gone"), {})).toBeUndefined();
        expect(gitSignal("", {})).toBeUndefined();
        expect(gitSignal(notes, { KHALA_PROJECT: "named" })).toBeUndefined();
    });
});

describe("the signal in what is sent", () => {
    it("distilled observations: none for a plain folder, repo for a repository", async () => {
        const plan = path.join(notes, "plan.md");
        await distillHook.run(env, deps({ input: JSON.stringify(sessionOf(notes, plan)), distill: oneObservation([plan]) }));
        const code = path.join(repo, "src", "a.js");
        await distillHook.run(env, deps({ input: JSON.stringify(sessionOf(repo, code, "s2")), distill: oneObservation([code]) }));

        expect(signals()).toEqual([["/observations/ingest", "notes", "none"], ["/observations/ingest", "repo", "repo"]]);
    });

    it("a folder session that worked in a repository under it: each project gets its own signal", async () => {
        const event = sessionOf(root, path.join(repo, "src", "a.js"));
        const distill = () => [{ type: "change", title: "Code", files: [path.join(repo, "src", "a.js")] }, { type: "decision", title: "Of the folder", repos: [] }];
        fs.appendFileSync(event.transcript_path, `${edit(path.join(root, "todo.md"))}\n${edit(path.join(root, "tree", "b.js"))}\n`);
        // Two worktrees with no remote are two names, so the folder keeps what names no repository.
        await distillHook.run(env, deps({ input: JSON.stringify(event), distill }));

        expect(signals()).toEqual(expect.arrayContaining([["/observations/ingest", path.basename(root), "none"], ["/observations/ingest", "repo", "repo"]]));
    });

    it("a folder and a repository of the same name are one project, and it has git", async () => {
        const event = sessionOf(path.join(root, "same"), path.join(root, "same", "same", "a.js"));
        await distillHook.run(env, deps({ input: JSON.stringify(event), distill: () => [{ type: "decision", title: "Of the folder", files: [] }] }));

        expect(signals()).toEqual([["/observations/ingest", "same", "repo"]]);
    });

    it("raw transcript, from the session's end and from another agent", async () => {
        const event = sessionOf(notes, path.join(notes, "plan.md"));
        await captureHook.run(env, deps({ input: JSON.stringify(event) }));
        await agentCapture.run({ ...event, cwd: repo }, ADAPTER, env, deps());

        expect(signals()).toEqual([["/observations/infer", "notes", "none"], ["/observations/infer", "repo", "repo"]]);
    });

    it("the server fallback of a folder session carries the signal of the repository it goes to", async () => {
        const event = sessionOf(root, path.join(repo, "src", "a.js"));
        await distillHook.run(env, deps({ input: JSON.stringify(event), distill: () => null }));

        expect(signals()).toEqual([["/observations/infer", "repo", "repo"]]);
    });

    it("KHALA_PROJECT: the body is the one of the previous plugin, without the field", async () => {
        const named = { ...env, KHALA_PROJECT: "named" };
        const plan = path.join(notes, "plan.md");
        await distillHook.run(named, deps({ input: JSON.stringify(sessionOf(notes, plan)), distill: oneObservation([plan]) }));
        await captureHook.run(named, deps({ input: JSON.stringify(sessionOf(notes, plan, "s2")) }));

        expect(requests.map(({ body }) => body.projectId)).toEqual(["named", "named"]);
        for (const { body } of requests) expect(body).not.toHaveProperty("git");
    });
});

describe("what is sent again when the write fails", () => {
    const plan = () => path.join(notes, "plan.md");

    it("distilled observations: a 5xx keeps them, signal included, and the next session resends them first", async () => {
        const store = createLocalStore({ baseDir: path.join(state, "store") });
        const owner = ownerOf({ url: env.KHALA_URL, apiKey: env.KHALA_API_KEY });
        answerWith(503);
        await distillHook.run(env, deps({ store, input: JSON.stringify(sessionOf(notes, plan())), distill: oneObservation([plan()]) }));
        expect(store.queueSize("notes", { owner })).toBe(1);

        answerWith(201);
        await distillHook.run(env, deps({ store, input: JSON.stringify(sessionOf(notes, plan(), "s2")), distill: oneObservation([plan()]) }));

        expect(requests.map(({ body }) => [body.sessionId, body.git])).toEqual([["s1", "none"], ["s2", "none"]]);
        expect(store.queueSize("notes", { owner })).toBe(0);
    });

    // The API stores the observations and answers 2xx even when it could not record who created the
    // project: nothing here sends them again, so the API must treat that creator as unknown.
    it("distilled observations: a 2xx is the end of it, whatever the API could not do besides storing them", async () => {
        const store = createLocalStore({ baseDir: path.join(state, "store") });
        answerWith(200, { data: { created: 0 } });
        const run = () => distillHook.run(env, deps({ store, input: JSON.stringify(sessionOf(notes, plan())), distill: oneObservation([plan()]) }));
        await run();
        await run();

        expect(requests).toHaveLength(1);
        expect(store.queueSize("notes")).toBe(0);
    });

    it("raw transcript of the session: no queue, and the same part goes again on the next run", async () => {
        const event = sessionOf(notes, plan());
        const run = () => distillHook.run(env, deps({ input: JSON.stringify(event), distill: () => null }));
        answerWith(503);
        await run();
        expect(distilledOffset("s1", deps())).toBeFalsy();

        answerWith(200, { inferred: 1 });
        await run();
        await run();

        expect(signals()).toEqual([["/observations/infer", "notes", "none"]]);
    });

    it("raw transcript of another agent: the same part goes again after a 5xx, and never after a 2xx", async () => {
        const event = sessionOf(notes, plan());
        const run = () => agentCapture.run(event, ADAPTER, env, deps());
        answerWith(503);
        expect(await run()).toBe(false);

        answerWith(200, { inferred: 0 });
        expect(await run()).toBe(true);
        await run();

        expect(signals()).toEqual([["/observations/infer", "notes", "none"]]);
    });
});
