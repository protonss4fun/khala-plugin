"use strict";

// Tests of session-distill `run` (rule 05, AAA): one distillation per session, ingested PER
// REPOSITORY, and the sessions with no file that are still worth distilling (a decision made
// only in the conversation).
//
// `execFileSync`, git and the network are injected; nothing is really executed or sent.

const fs = require("fs");
const os = require("os");
const path = require("path");

// The default local store points to a temp directory: no test in this file reads or writes the
// real `~/.khala` queue (`run` without an injected `store` uses the default).
const mockStoreDir = fs.mkdtempSync(path.join(os.tmpdir(), "khala-distill-default-"));
jest.mock("../hooks/local-store", () => {
    const actual = jest.requireActual("../hooks/local-store");
    return { ...actual, ...actual.createLocalStore({ baseDir: mockStoreDir }) };
});

const hook = require("../hooks/session-distill");
const { clearProjectIdCache } = require("../hooks/project-id");

// Each hook process starts with this cache empty. Here one process runs every test: a fake git that
// answers the same repository for any folder would name the project of the tests after it.
afterEach(clearProjectIdCache);

describe("run — distills once, ingests per repository", () => {
    // Made-up roots: the injected `rootOf` says which repo each path belongs to, without touching the disk.
    const ROOTS = ["/repos/my-app", "/repos/plugins/khala", "/repos/heimdall"];
    const rootOf = (abs) => ROOTS.find((root) => abs.startsWith(`${root}/`)) || null;
    const SLUGS = { "/repos/plugins/khala": "khala", "/repos/heimdall": "heimdall-api-platform" };
    const event = JSON.stringify({ transcript_path: "/tmp/t.jsonl", cwd: "/repos/my-app", session_id: "s9" });
    // No KHALA_PROJECT: the home project comes from the cwd (basename), as in production.
    const env = { KHALA_API_KEY: "p4f_live_x", KHALA_URL: "http://localhost:5001" };
    // Every line carries the user's request: a transcript with no text at all is not distilled.
    const ask = JSON.stringify({ type: "user", message: { content: "adjust the hook" } });
    const toolLine = (name, file) => `${ask}\n${JSON.stringify({ type: "assistant", message: { content: [{ type: "tool_use", name, input: { file_path: file } }] } })}`;

    beforeEach(() => require("../hooks/project-id").clearProjectIdCache());

    it("a my-app session editing plugins/khala/api/x.js ingests into khala with api/x.js", async () => {
        // Arrange — git (injected) answers khala's root and remote
        const gitExec = jest.fn((_bin, args) => {
            if (args.includes("rev-parse")) return "/repos/plugins/khala\n";
            if (args.includes("config")) return "git@github.com:acme/khala.git\n";
            return "";
        });
        const jsonl = toolLine("Edit", "/repos/plugins/khala/api/x.js");
        const distill = jest.fn(() => [{ type: "bugfix", title: "X", files: ["/repos/plugins/khala/api/x.js"] }]);
        const postIngest = jest.fn(async () => true);

        // Act
        await hook.run(env, { input: event, readFile: () => jsonl, rootOf, gitExec, distill, postIngest, fallback: jest.fn() });

        // Assert — the model sees the absolute path; the backend gets the one relative to khala's root
        expect(distill.mock.calls[0][0].filesBlock).toContain("- /repos/plugins/khala/api/x.js");
        expect(postIngest).toHaveBeenCalledTimes(1);
        expect(postIngest.mock.calls[0][0]).toMatchObject({
            projectId: "khala",
            sessionId: "s9",
            observations: [{ type: "bugfix", title: "X", filesModified: ["api/x.js"] }],
        });
    });

    it("a session touching two repos distills ONCE and ingests twice, each with its own files", async () => {
        // Arrange
        const jsonl = [toolLine("Read", "/repos/my-app/apps/a.js"), toolLine("Edit", "/repos/plugins/khala/hooks/b.js")].join("\n");
        const distill = jest.fn(() => [
            { type: "change", title: "At home", files: ["apps/a.js"] },
            { type: "feature", title: "In khala", files: ["/repos/plugins/khala/hooks/b.js"] },
            { type: "decision", title: "No file" },
        ]);
        const postIngest = jest.fn(async () => true);
        const fallback = jest.fn();

        // Act
        await hook.run(env, { input: event, readFile: () => jsonl, rootOf, projectIdOf: (root) => SLUGS[root], distill, postIngest, fallback });

        // Assert — one `claude -p` call, two sends; the file-less one stays home
        expect(distill).toHaveBeenCalledTimes(1);
        expect(postIngest).toHaveBeenCalledTimes(2);
        const [home, khala] = postIngest.mock.calls.map(([body]) => body);
        expect(home.projectId).toBe("my-app");
        expect(home.observations).toEqual([
            { type: "change", title: "At home", filesRead: ["apps/a.js"] },
            { type: "decision", title: "No file" },
        ]);
        expect(khala.projectId).toBe("khala");
        expect(khala.observations).toEqual([{ type: "feature", title: "In khala", filesModified: ["hooks/b.js"] }]);
        expect(fallback).not.toHaveBeenCalled();
    });

    it("an observation citing files of two repos goes to both", async () => {
        // Arrange
        const jsonl = [toolLine("Edit", "/repos/my-app/apps/a.js"), toolLine("Edit", "/repos/heimdall/lib/c.js")].join("\n");
        const distill = () => [{ type: "change", title: "End to end", files: ["apps/a.js", "/repos/heimdall/lib/c.js"] }];
        const postIngest = jest.fn(async () => true);

        // Act
        await hook.run(env, { input: event, readFile: () => jsonl, rootOf, projectIdOf: (root) => SLUGS[root], distill, postIngest, fallback: jest.fn() });

        // Assert
        expect(postIngest.mock.calls.map(([b]) => [b.projectId, b.observations[0].filesModified])).toEqual([
            ["my-app", ["apps/a.js"]],
            ["heimdall-api-platform", ["lib/c.js"]],
        ]);
    });

    it("KHALA_PROJECT names the session's project, not the other repo's", async () => {
        // Arrange
        const jsonl = toolLine("Edit", "/repos/plugins/khala/api/x.js");
        const distill = () => [{ type: "bugfix", title: "X", files: ["/repos/plugins/khala/api/x.js"] }];
        const postIngest = jest.fn(async () => true);
        const gitExec = (_bin, args) => (args.includes("rev-parse") ? "/repos/plugins/khala" : "git@github.com:o/khala.git");

        // Act
        await hook.run({ ...env, KHALA_PROJECT: "my-app-override" }, { input: event, readFile: () => jsonl, rootOf, gitExec, distill, postIngest, fallback: jest.fn() });

        // Assert
        expect(postIngest.mock.calls[0][0].projectId).toBe("khala");
    });

    it("regression: a single-repo session sends exactly what it sent before (one ingest, cwd-relative paths)", async () => {
        // Arrange — everything inside the cwd, which is the repo root
        const jsonl = [toolLine("Read", "/repos/my-app/apps/a.js"), toolLine("Edit", "/repos/my-app/apps/a.js")].join("\n");
        const distill = jest.fn(() => [{ type: "decision", title: "D", files: ["apps/a.js", "invented.js"] }, { type: "change", title: "E" }]);
        const postIngest = jest.fn(async () => true);
        const projectIdOf = jest.fn();

        // Act
        await hook.run(env, { input: event, readFile: () => jsonl, rootOf, projectIdOf, distill, postIngest, fallback: jest.fn() });

        // Assert
        expect(projectIdOf).not.toHaveBeenCalled();
        expect(distill.mock.calls[0][0].filesBlock).toBe(["", 'Files touched in this session (in "files", use ONLY paths from this list):', "- apps/a.js"].join("\n"));
        expect(postIngest).toHaveBeenCalledTimes(1);
        expect(postIngest.mock.calls[0][0]).toEqual({
            apiKey: "p4f_live_x",
            url: "http://localhost:5001",
            projectId: "my-app",
            sessionId: "s9",
            observations: [
                { type: "decision", title: "D", filesRead: ["apps/a.js"], filesModified: ["apps/a.js"] },
                { type: "change", title: "E" },
            ],
            // Callback for the audit trail (HTTP status): not part of what goes over the wire.
            onResult: expect.any(Function),
        });
    });

    it("NO_REPO files are never ingested into an invented project nor shown to the model", async () => {
        // Arrange — one file outside any repo and outside the cwd
        const jsonl = [toolLine("Edit", "/repos/my-app/apps/a.js"), toolLine("Edit", "/Users/x/.claude/CLAUDE.md")].join("\n");
        const distill = jest.fn(() => [{ type: "change", title: "Global rule", files: ["/Users/x/.claude/CLAUDE.md"] }]);
        const postIngest = jest.fn(async () => true);
        const projectIdOf = jest.fn();

        // Act
        await hook.run(env, { input: event, readFile: () => jsonl, rootOf, projectIdOf, distill, postIngest, fallback: jest.fn() });

        // Assert — the observation falls home, with no file; no new project
        expect(distill.mock.calls[0][0].filesBlock).not.toContain("CLAUDE.md");
        expect(projectIdOf).not.toHaveBeenCalled();
        expect(postIngest).toHaveBeenCalledTimes(1);
        expect(postIngest.mock.calls[0][0]).toMatchObject({ projectId: "my-app", observations: [{ type: "change", title: "Global rule" }] });
        expect(postIngest.mock.calls[0][0].observations[0]).not.toHaveProperty("filesModified");
    });

    it("a session touching only NO_REPO files is not distilled", async () => {
        // Arrange
        const distill = jest.fn();

        // Act
        await hook.run(env, { input: event, readFile: () => toolLine("Edit", "/Users/x/.claude/CLAUDE.md"), rootOf, distill, postIngest: jest.fn(), fallback: jest.fn() });

        // Assert
        expect(distill).not.toHaveBeenCalled();
    });

    it("falls back only when NO ingest was accepted (avoids duplicating what one repo already took)", async () => {
        // Arrange
        const jsonl = [toolLine("Edit", "/repos/my-app/apps/a.js"), toolLine("Edit", "/repos/plugins/khala/hooks/b.js")].join("\n");
        const distill = () => [
            { type: "change", title: "A", files: ["apps/a.js"] },
            { type: "change", title: "B", files: ["/repos/plugins/khala/hooks/b.js"] },
        ];
        const deps = { input: event, readFile: () => jsonl, rootOf, projectIdOf: (root) => SLUGS[root], distill };
        const partial = jest.fn();
        const none = jest.fn();

        // Act
        await hook.run(env, { ...deps, postIngest: async ({ projectId }) => projectId === "khala", fallback: partial });
        await hook.run(env, { ...deps, postIngest: async () => false, fallback: none });

        // Assert
        expect(partial).not.toHaveBeenCalled();
        expect(none).toHaveBeenCalledTimes(1);
    });

    it("two worktrees of the same repo become ONE ingest (no duplicated observation)", async () => {
        // Arrange
        const worktreeRoots = (abs) => (abs.startsWith("/wt/a/") ? "/wt/a" : abs.startsWith("/wt/b/") ? "/wt/b" : rootOf(abs));
        const jsonl = [toolLine("Edit", "/wt/a/x.js"), toolLine("Edit", "/wt/b/x.js")].join("\n");
        const distill = () => [{ type: "change", title: "Same repo", files: ["/wt/a/x.js", "/wt/b/x.js"] }];
        const postIngest = jest.fn(async () => true);

        // Act
        await hook.run(env, { input: event, readFile: () => jsonl, rootOf: worktreeRoots, projectIdOf: () => "khala", distill, postIngest, fallback: jest.fn() });

        // Assert
        expect(postIngest).toHaveBeenCalledTimes(1);
        expect(postIngest.mock.calls[0][0]).toMatchObject({ projectId: "khala", observations: [{ title: "Same repo", filesModified: ["x.js"] }] });
    });
});

describe("run — a decision made only in the conversation (no file) becomes memory", () => {
    // Benchmark of 20/10: this session touched no file and the decision was lost. The session is
    // in Portuguese on purpose: the Portuguese markers are what it exercises.
    const DECISION =
        "Registre esta decisão do time: a retenção das observações destiladas passa a ser de 180 dias, por exigência de auditoria do cliente Quartzo. Não altere nenhum arquivo.";
    const event = JSON.stringify({ transcript_path: "/tmp/t.jsonl", cwd: "/repos/my-app", session_id: "s20" });
    const env = { KHALA_API_KEY: "p4f_live_x", KHALA_URL: "http://localhost:5001" };
    const say = (role, content) => JSON.stringify({ type: role, message: { role, content } });
    const decisionSession = [say("user", DECISION), say("assistant", [{ type: "text", text: "Registrado: retenção de 180 dias." }])].join("\n");
    const rootOf = (abs) => (abs.startsWith("/repos/my-app/") ? "/repos/my-app" : null);

    it("distills the benchmark session and ingests the decision into the cwd project with no files", async () => {
        // Arrange — the model returns the decision with an empty "files", as the prompt asks
        const distill = jest.fn(() => [{ type: "decision", title: "Retenção de 180 dias", files: [] }]);
        const postIngest = jest.fn(async () => true);
        const fallback = jest.fn();

        // Act
        await hook.run(env, { input: event, readFile: () => decisionSession, rootOf, distill, postIngest, fallback });

        // Assert — the observation keeps the language of the conversation (here, Portuguese)
        expect(distill).toHaveBeenCalledTimes(1);
        expect(distill.mock.calls[0][0].transcript).toContain("180 dias");
        expect(distill.mock.calls[0][0].filesBlock).toBe("");
        expect(postIngest).toHaveBeenCalledTimes(1);
        const body = postIngest.mock.calls[0][0];
        expect(body).toMatchObject({ projectId: "my-app", sessionId: "s20", observations: [{ type: "decision", title: "Retenção de 180 dias" }] });
        expect(body.observations[0]).not.toHaveProperty("filesRead");
        expect(body.observations[0]).not.toHaveProperty("filesModified");
        expect(fallback).not.toHaveBeenCalled();
    });

    it.each([
        ["hi / ok", [say("user", "hi"), say("assistant", [{ type: "text", text: "Hi! How can I help?" }]), say("user", "ok")]],
        ["a short Portuguese 'combinado' with no substance", [say("user", "ok, combinado")]],
        ["a long Portuguese question with no marker", [say("user", "Quantas rotas o app tem hoje e qual delas é a mais lenta no relatório de ontem?")]],
        ["a long English question with no marker", [say("user", "How many routes does the app have today and which one was the slowest yesterday?")]],
        ["only the ASSISTANT says the marker", [say("user", "me explica como funciona o cache das respostas"), say("assistant", [{ type: "text", text: "A partir de agora o cache passa a ser por usuário; foi decidido em 30/08." }])]],
    ])("a trivial no-file session (%s) costs nothing: no distill, no fallback", async (_label, lines) => {
        // Arrange
        const distill = jest.fn();
        const fallback = jest.fn();
        const postIngest = jest.fn();

        // Act
        await hook.run(env, { input: event, readFile: () => lines.join("\n"), rootOf, distill, postIngest, fallback });

        // Assert
        expect(distill).not.toHaveBeenCalled();
        expect(fallback).not.toHaveBeenCalled();
        expect(postIngest).not.toHaveBeenCalled();
    });

    it("regression: a session with files is distilled even without any marker", async () => {
        // Arrange
        const jsonl = [say("user", "adjust the hook"), JSON.stringify({ type: "assistant", message: { content: [{ type: "tool_use", name: "Edit", input: { file_path: "/repos/my-app/apps/a.js" } }] } })].join("\n");
        const distill = jest.fn(() => [{ type: "change", title: "A", files: ["apps/a.js"] }]);
        const postIngest = jest.fn(async () => true);

        // Act
        await hook.run(env, { input: event, readFile: () => jsonl, rootOf, distill, postIngest, fallback: jest.fn() });

        // Assert
        expect(distill).toHaveBeenCalledTimes(1);
        expect(postIngest.mock.calls[0][0]).toMatchObject({ projectId: "my-app", observations: [{ title: "A", filesModified: ["apps/a.js"] }] });
    });

    it("inside the distiller's own claude -p session it never recurses, even on a decision", async () => {
        // Arrange
        const distill = jest.fn();
        const fallback = jest.fn();
        const postIngest = jest.fn();

        // Act
        await hook.run({ ...env, KHALA_DISTILLING: "1" }, { input: event, readFile: () => decisionSession, rootOf, distill, postIngest, fallback });

        // Assert
        expect(distill).not.toHaveBeenCalled();
        expect(fallback).not.toHaveBeenCalled();
        expect(postIngest).not.toHaveBeenCalled();
    });

    describe("conversationWorthDistilling", () => {
        it.each([
            ["Registre esta decisão: o deploy passa a ser só às terças, por pedido do time de infra."],
            ["Ficou combinado com o cliente que o limite de upload sobe para 50 MB em todos os planos."],
            ["Daqui pra frente toda migração roda primeiro no staging antes de ir para produção, ok?"],
            ["From now on every new endpoint must ship with a rate limit and an OpenAPI entry, please."],
            ["We decided to keep the old queue until the end of the quarter because of the audit."],
        ])("accepts a marked, substantive user message: %s", (text) => {
            // Act / Assert
            expect(hook.conversationWorthDistilling(say("user", text))).toBe(true);
        });

        it("ignores tool_result blocks and broken lines (only what the person typed counts)", () => {
            // Arrange
            const jsonl = [
                "{broken",
                JSON.stringify({ type: "user", message: { content: [{ type: "tool_result", content: "decided: from now on it becomes 180 days, record this decision" }] } }),
            ].join("\n");

            // Act / Assert
            expect(hook.conversationWorthDistilling(jsonl)).toBe(false);
        });

        it("requires the minimum amount of user text", () => {
            // Act / Assert
            expect(hook.MIN_CONVERSATION_CHARS).toBeGreaterThan("ok, combinado".length);
            expect(hook.conversationWorthDistilling(say("user", "decided"))).toBe(false);
        });
    });
});
