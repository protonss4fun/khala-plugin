"use strict";

// A session opened in a FOLDER of repositories (no git in the folder itself), seen from each hook
// (rule 05, AAA): what it stores and what it looks up belongs to the repository worked on, not to
// the folder. Real git repositories; the network and the distiller are injected.

const fs = require("fs");
const os = require("os");
const path = require("path");

const mockStoreDir = fs.mkdtempSync(path.join(os.tmpdir(), "khala-folder-store-"));
jest.mock("../hooks/local-store", () => {
    const actual = jest.requireActual("../hooks/local-store");
    return { ...actual, ...actual.createLocalStore({ baseDir: mockStoreDir }) };
});
jest.mock("../hooks/memory-settings", () => ({ ...jest.requireActual("../hooks/memory-settings"), refreshSettings: jest.fn(async () => null) }));
jest.mock("../hooks/alert-settings", () => ({ ...jest.requireActual("../hooks/alert-settings"), refreshAlertSettings: jest.fn(async () => null) }));

const { git, tempDir, createRepository } = require("./git-kit");
const { clearProjectIdCache } = require("../hooks/project-id");
const localStore = require("../hooks/local-store");
const distillHook = require("../hooks/session-distill");
const memoryAnswer = require("../hooks/memory-answer");
const promptContext = require("../hooks/prompt-context");
const errorRecall = require("../hooks/error-recall");
const readGate = require("../hooks/read-gate");
const sessionStart = require("../hooks/session-start");
const usage = require("../hooks/session-usage");

const URL = "http://localhost:5001";
const ENV = { KHALA_API_KEY: "p4f_live_x", KHALA_URL: URL, KHALA_MEMORY_CONTROL: "0" };
const LATER = "2099-01-01T00:00:00Z";
let folder;
let folderName;
let core;
let payment;
let stateDir;
let sessions = 0;

beforeAll(() => {
    folder = tempDir("khala-folder-");
    folderName = path.basename(folder);
    stateDir = tempDir("khala-state-");
    core = createRepository(folder, "core");
    payment = createRepository(folder, "payment");
    git(core, "remote", "add", "origin", "git@gitlab.example.test:acme/core.git");
    git(payment, "remote", "add", "origin", "git@gitlab.example.test:acme/payment.git");
    fs.writeFileSync(path.join(core, "Order.java"), "class Order {}\n");
    fs.writeFileSync(path.join(payment, "Charge.java"), "class Charge {}\n");
});
beforeEach(() => clearProjectIdCache());
afterAll(() => [folder, stateDir, mockStoreDir].forEach((dir) => fs.rmSync(dir, { recursive: true, force: true })));

const say = (text) => JSON.stringify({ type: "user", cwd: folder, message: { role: "user", content: text } });
const bash = (command, cwd) => JSON.stringify({ type: "assistant", cwd, message: { content: [{ type: "tool_use", id: "b", name: "Bash", input: { command } }] } });
const edit = (file) => JSON.stringify({ type: "assistant", cwd: folder, message: { content: [{ type: "tool_use", id: "e", name: "Edit", input: { file_path: file } }] } });
const DECISION = "Registre esta decisão: a retentativa do core passa a ser de três vezes, por pedido do time de cobrança.";

/** Writes a transcript and returns the event of a session opened in the folder. */
function sessionOf(...lines) {
    sessions += 1;
    const id = `folder-${process.pid}-${sessions}`;
    const transcript = path.join(stateDir, `${id}.jsonl`);
    fs.writeFileSync(transcript, `${lines.join("\n")}\n`);
    return { session_id: id, transcript_path: transcript, cwd: folder };
}
const collector = () => ({ data: "", write(text) { this.data += text; } });

describe("session-distill — where an observation is stored", () => {
    async function stored(event, observations, { env = ENV, store, fallback = jest.fn() } = {}) {
        const distill = jest.fn(() => observations);
        const postIngest = jest.fn(async () => true);
        const audit = jest.fn();
        await distillHook.run(env, { input: JSON.stringify(event), distill, postIngest, fallback, audit, tmpDir: stateDir, seenOpts: { dir: stateDir }, ...(store ? { store } : {}) });
        const sent = Object.fromEntries(postIngest.mock.calls.map(([body]) => [body.projectId, body.observations]));
        const [given = {}] = distill.mock.calls[0] || [];
        const skip = audit.mock.calls.map(([entry]) => entry).find((entry) => entry.step === "skip");
        return { sent, distilled: distill.mock.calls.length, prompt: given.filesBlock, closing: given.closingBlock, skip };
    }

    it("an observation with no file goes to the repository the model names", async () => {
        // Arrange — only commands, in two repositories
        const event = sessionOf(say(DECISION), bash("mvn test", core), bash("cd payment && mvn package", folder));

        // Act
        const { sent, closing } = await stored(event, [
            { type: "decision", title: "Retry three times", files: [], repos: ["core"] },
            { type: "discovery", title: "Contract between both", files: [], repos: ["core", "Payment"] },
            { type: "discovery", title: "Local ports", files: [], repos: [] },
            { type: "discovery", title: "Invented", files: [], repos: ["billing"] },
        ]);

        // Assert — named by the remotes; general or unknown stays with the folder; `repos` is never sent
        expect(closing.split("\n").filter((line) => line.startsWith("- ")).sort()).toEqual(["- core", "- payment"]);
        expect(sent.core.map((o) => o.title)).toEqual(["Retry three times", "Contract between both"]);
        expect(sent.payment.map((o) => o.title)).toEqual(["Contract between both"]);
        expect(sent[folderName].map((o) => o.title)).toEqual(["Local ports", "Invented"]);
        expect(Object.values(sent).flat().some((o) => "repos" in o)).toBe(false);
    });

    it("when the session worked in ONE repository, everything goes there", async () => {
        const event = sessionOf(say(DECISION), bash("mvn test", core));
        const { sent } = await stored(event, [{ type: "decision", title: "Retry three times", files: [] }]);
        expect(Object.keys(sent)).toEqual(["core"]);
    });

    it("a session of commands only becomes memory of the repository they ran in, from 10 commands on", async () => {
        // Arrange — nobody asked to record anything and no file tool was used
        const look = (count) => sessionOf(say("why does the retry fail?"), ...Array.from({ length: count }, (_, i) => bash(`cd core && grep -n retry${i} Order.java`, folder)));
        const found = [{ type: "discovery", title: "The retry gives up early", files: [] }];

        // Act
        const enough = await stored(look(10), found);
        const few = await stored(look(9), found);

        // Assert
        expect(enough.sent).toEqual({ core: [{ type: "discovery", title: "The retry gives up early" }] });
        expect(few.sent).toEqual({});
    });

    it("commands the person ran with `!` count, also in a session opened at the repository root", async () => {
        // Arrange — Claude Code records `!` as a user message; `findRepoRoot` starts from the parent of
        // the path it gets, so the root itself must be asked as a child
        const typed = (command) => JSON.stringify({ type: "user", cwd: core, message: { role: "user", content: `<bash-input>${command}</bash-input>` } });
        const look = (count) => ({ ...sessionOf(say("roda o plano"), ...Array.from({ length: count }, (_, i) => typed(`git log -${i}`))), cwd: core });
        const found = [{ type: "discovery", title: "Plan applied", files: [] }];

        // Act
        const enough = await stored(look(10), found);
        const few = await stored(look(9), found);

        // Assert
        expect(enough.sent).toEqual({ core: [{ type: "discovery", title: "Plan applied" }] });
        expect(few.sent).toEqual({});
    });

    it("a `!` command in a restricted repository blocks a long stretch with no file", async () => {
        // Arrange — the session is in `payment` (open); the person applied in `core`, which the account cannot see
        const store = localStore.createLocalStore({ baseDir: tempDir("khala-restricted-typed-") });
        store.saveAccess("core", "none", { owner: localStore.ownerOf({ url: URL, apiKey: ENV.KHALA_API_KEY }) });
        const output = "Apply complete! Resources: 107 imported. ".repeat(60);
        const typed = JSON.stringify({ type: "user", cwd: payment, message: { role: "user", content: `<bash-input>cd ${core} && terraform apply</bash-input><bash-stdout>${output}</bash-stdout>` } });
        const fallback = jest.fn();

        // Act
        const { sent, distilled } = await stored({ ...sessionOf(say("aplica"), typed), cwd: payment }, [{ type: "change", title: "X", files: [] }], { store, fallback });

        // Assert
        expect(distilled).toBe(0);
        expect(sent).toEqual({});
        expect(fallback).not.toHaveBeenCalled();
    });

    it("commands out of any repository do not count", async () => {
        // Arrange — 9 in a repository, the others in the folder itself
        const inRepo = Array.from({ length: 9 }, () => bash("git log", core));
        const outside = Array.from({ length: 20 }, () => bash("ls -la", folder));

        // Act
        const { sent } = await stored(sessionOf(say("what is here?"), ...inRepo, ...outside), [{ type: "discovery", title: "X", files: [] }]);

        // Assert
        expect(sent).toEqual({});
    });

    it.each([
        ["opened in the folder, only in it", () => folder, []],
        ["opened in the folder, and in an open repository too", () => folder, Array(12).fill("payment")],
        ["opened in an open repository", () => payment, []],
    ])("commands in a restricted repository never make a session worth distilling: %s", async (_label, cwdOf, others) => {
        // Arrange — the account has no access to `core`; an observation with no file could be about it
        const store = localStore.createLocalStore({ baseDir: tempDir("khala-restricted-") });
        store.saveAccess("core", "none", { owner: localStore.ownerOf({ url: URL, apiKey: ENV.KHALA_API_KEY }) });
        const fallback = jest.fn();
        const commands = [...Array(12).fill("core"), ...others].map((name) => bash(`git -C ${path.join(folder, name)} log`, cwdOf()));
        const event = { ...sessionOf(say("why does the retry fail?"), ...commands), cwd: cwdOf() };
        // The same session with a stretch long enough for the extractor (0.19.2): still blocked.
        const longEvent = { ...sessionOf(say(`why does the retry fail? ${"q".repeat(distillHook.MIN_STRETCH_CHARS)}`), ...commands), cwd: cwdOf() };

        // Act
        const { sent, distilled } = await stored(event, [{ type: "discovery", title: "X", files: [] }], { store, fallback });
        const long = await stored(longEvent, [{ type: "discovery", title: "X", files: [] }], { store, fallback });

        // Assert
        expect(distilled).toBe(0);
        expect(sent).toEqual({});
        expect(long.distilled).toBe(0);
        expect(long.sent).toEqual({});
        expect(long.skip).toMatchObject({ outcome: "not worth", reason: "restricted repository, no file touched" });
        expect(fallback).not.toHaveBeenCalled();
    });

    it("the files still decide first, whatever the model names", async () => {
        const event = sessionOf(say(DECISION), edit(`${core}/Order.java`), bash("ls", payment));
        const { sent } = await stored(event, [{ type: "change", title: "Order", files: [`${core}/Order.java`], repos: ["payment"] }]);
        expect(sent).toEqual({ core: [{ type: "change", title: "Order", filesModified: ["Order.java"] }] });
    });

    it("a file cited by its path from the folder is stored in its repository too, never under the folder", async () => {
        // Arrange — the conversation calls it core/Order.java; the prompt lists it once
        const event = sessionOf(say(DECISION), edit(`${core}/Order.java`), edit(`${folder}/notes.md`));

        // Act
        const { sent, prompt } = await stored(event, [
            { type: "change", title: "Order", files: ["core/Order.java"] },
            { type: "change", title: "Notes", files: ["notes.md"] },
        ]);

        // Assert
        expect(prompt.match(/Order\.java/g)).toHaveLength(1);
        expect(sent).toEqual({
            core: [{ type: "change", title: "Order", filesModified: ["Order.java"] }],
            [folderName]: [{ type: "change", title: "Notes", filesModified: ["notes.md"] }],
        });
    });

    it("when the local distillation fails, the server gets the project of the only repository", async () => {
        // Arrange
        const one = jest.fn();
        const two = jest.fn();

        // Act
        await stored(sessionOf(say(DECISION), bash("ls", core)), null, { fallback: one });
        await stored(sessionOf(say(DECISION), bash("ls", core), bash("ls", payment)), null, { fallback: two });

        // Assert — with several, the server infers for one project, as before
        expect(one.mock.calls[0][1].projectId).toBe("core");
        expect(two.mock.calls[0][1].projectId).toBeUndefined();
    });

    it("KHALA_PROJECT still names what has no repository of its own", async () => {
        const event = sessionOf(say(DECISION), bash("mvn test", core));
        const { sent } = await stored(event, [{ type: "decision", title: "D", files: [] }], { env: { ...ENV, KHALA_PROJECT: "acme" } });
        expect(Object.keys(sent)).toEqual(["acme"]);
    });

    it("an observation about a repository the account cannot access is dropped, not moved to the folder", async () => {
        // Arrange
        const store = localStore.createLocalStore({ baseDir: tempDir("khala-folder-blocked-") });
        store.saveAccess("core", "none", { owner: localStore.ownerOf({ url: URL, apiKey: ENV.KHALA_API_KEY }) });
        const event = sessionOf(say(DECISION), bash("mvn test", core), bash("ls", payment));

        // Act
        const { sent } = await stored(event, [
            { type: "decision", title: "Secret", files: [], repos: ["core"] },
            { type: "decision", title: "Open", files: [], repos: ["payment"] },
        ], { store });

        // Assert
        expect(sent).toEqual({ payment: [{ type: "decision", title: "Open" }] });
    });
});

describe("distill-local — what comes after the transcript", () => {
    it("always ends by asking for the JSON, after the given instructions when there are some", () => {
        // Arrange
        const exec = jest.fn(() => '{"request":"","observations":[]}');
        const env = { CLAUDE_CODE_PATH: __filename };

        // Act
        distillHook.distillLocally({ transcript: "hello", env, exec, closingBlock: "\n\nAnswer now." });
        distillHook.distillLocally({ transcript: "hello", env, exec });

        // Assert
        const inputs = exec.mock.calls.map(([, , options]) => options.input);
        const start = "\n\nThe transcript is over: do not continue it.";
        const end = "\nAnswer now ONLY with the JSON object described at the start.";
        expect(inputs[0]).toContain(`</transcript>\n\nAnswer now.${start}`);
        expect(inputs[1]).toContain(`</transcript>${start}`);
        for (const input of inputs) expect(input.endsWith(end)).toBe(true);
    });
});

describe("lookups — the repositories worked on are searched", () => {
    const prompt = "how many times does the order retry?";
    const fact = { id: "c1", score: 0.95, title: "Retry three times", text: "t", filesRead: ["Order.java"], createdAt: LATER };

    it("memory-answer asks the folder and the recent repositories, and checks the fact in its repository", async () => {
        // Arrange
        const event = { ...sessionOf(bash("ls", payment), bash("ls", core)), prompt };
        const search = jest.fn(async ({ projectId }) => (projectId === "core" ? [fact] : []));
        const barState = { recordMemory: jest.fn() };
        const out = collector();

        // Act
        await memoryAnswer.run({ ...ENV, KHALA_MEMORY_ANSWER: "1" }, out, { input: JSON.stringify(event), search, stateDir, barState });

        // Assert — the file is shown by a path that opens from the session's folder
        expect(search.mock.calls.map(([q]) => q.projectId)).toEqual([folderName, "core", "payment"]);
        expect(JSON.parse(out.data).hookSpecificOutput.additionalContext).toContain("Files: core/Order.java");
        expect(barState.recordMemory).toHaveBeenCalledWith(event.session_id, { projectId: "core", kind: "fact" });
    });

    it("memory-answer keeps quiet about a fact whose file changed in its repository", async () => {
        const event = { ...sessionOf(bash("ls", core)), prompt };
        const search = jest.fn(async ({ projectId }) => (projectId === "core" ? [{ ...fact, createdAt: "2001-01-01T00:00:00Z" }] : []));
        const out = collector();
        await memoryAnswer.run({ ...ENV, KHALA_MEMORY_ANSWER: "1" }, out, { input: JSON.stringify(event), search, stateDir, barState: { recordMemory: jest.fn() } });
        expect(out.data).toBe("");
    });

    it("prompt-context asks the repository in use, and the folder when none was used", async () => {
        // Arrange
        const fetchContext = jest.fn(async () => null);
        const env = { ...ENV, KHALA_CONTEXT_ON_PROMPT: "1" };
        const ask = (event) => promptContext.run(env, collector(), { input: JSON.stringify({ ...event, prompt }), fetchContext, stateDir });

        // Act
        await ask(sessionOf(bash("ls", payment), bash("ls", core)));
        await ask(sessionOf(say("hello there")));

        // Assert
        expect(fetchContext.mock.calls.map(([q]) => q.projectId)).toEqual(["core", folderName]);
    });

    it("error-recall asks the repository the command failed in", async () => {
        // Arrange
        const search = jest.fn(async () => [{ ...fact, type: "bugfix", filesModified: ["Order.java"] }]);
        const out = collector();
        const event = { ...sessionOf(), hook_event_name: "PostToolUseFailure", tool_name: "Bash", tool_input: { command: "cd core && mvn test" }, error: "Exit code 1\nError: Cannot find module 'x'" };

        // Act
        await errorRecall.run({ ...ENV, KHALA_ERROR_RECALL: "1" }, out, { input: JSON.stringify(event), search, stateDir });

        // Assert
        expect(search.mock.calls.map(([q]) => q.projectId)).toEqual(["core"]);
        expect(JSON.parse(out.data).hookSpecificOutput.additionalContext).toContain("Fix files: core/Order.java");
    });

    it("error-recall, for a command that names no repository, asks the last one worked on", async () => {
        const search = jest.fn(async () => []);
        const event = { ...sessionOf(bash("ls", core)), hook_event_name: "PostToolUseFailure", tool_name: "Bash", tool_input: { command: "npm test" }, error: "Exit code 1\nError: Cannot find module 'y'" };
        await errorRecall.run({ ...ENV, KHALA_ERROR_RECALL: "1" }, collector(), { input: JSON.stringify(event), search, stateDir });
        expect(search.mock.calls.map(([q]) => q.projectId)).toEqual(["core"]);
    });

    it("session-start (resume, compaction) adds the memory of the repositories already worked on", async () => {
        // Arrange
        const event = { ...sessionOf(bash("ls", core)), source: "compact" };
        const digests = {
            [folderName]: [{ id: "f", type: "discovery", title: "Local ports", files: [], createdAt: LATER }],
            core: [{ id: "c", type: "decision", title: "Retry three times", files: ["Order.java"], createdAt: LATER }],
        };
        const originalFetch = global.fetch;
        global.fetch = jest.fn(async (url) => ({ ok: true, status: 200, json: async () => ({ observations: digests[new globalThis.URL(url).searchParams.get("projectId")] }) }));
        const out = collector();

        // Act
        try {
            await sessionStart.run(ENV, out, { input: JSON.stringify(event), buildProjectMap: () => "", barState: { prune: jest.fn(), recordProject: jest.fn(), recordAccess: jest.fn() }, contextStore: { saveSessionContext: jest.fn() }, privateTmp: { pruneOld: jest.fn() } });
        } finally {
            global.fetch = originalFetch;
        }

        // Assert — the fact is fresh in ITS repository, and its path opens from the folder
        expect(JSON.parse(out.data).hookSpecificOutput.additionalContext).toContain("- Retry three times [core/Order.java]");
    });
});

describe("read gate — a large file of a repository inside the folder", () => {
    const CODE = `${Array.from({ length: 400 }, (_, i) => `export function step${i}() {\n  return ${i}; // ${"x".repeat(40)}\n}`).join("\n")}\n`;

    it("looks the file up, and reports both the denial and what was read after it, in the file's repository", async () => {
        // Arrange — the same file name in two repositories
        for (const repo of [core, payment]) fs.writeFileSync(path.join(repo, "big.js"), CODE);
        const base = sessionOf();
        const fetchByFile = jest.fn(async () => [{ id: "o", type: "decision", title: "Steps", text: "t", createdAt: LATER }]);
        const reportSaving = jest.fn(async () => ({ outcome: "recorded" }));
        const deny = async (repo) => {
            const out = collector();
            const event = { ...base, tool_name: "Read", tool_input: { file_path: path.join(repo, "big.js") } };
            await readGate.run({ ...ENV, KHALA_READ_GATE: "1", KHALA_READ_GATE_CONTROL: "0" }, out, { input: JSON.stringify(event), fetchByFile, reportSaving, stateDir, audit: jest.fn(), barState: { recordSaved: jest.fn() } });
            return out.data;
        };

        // Act
        const denials = [await deny(core), await deny(payment)];
        const postFollowups = jest.fn(async () => ({ outcome: "recorded" }));
        await usage.report(JSON.stringify(base), ENV, {
            readUsage: async () => ({ buckets: [], branches: null }),
            deniedFiles: () => ["core/big.js", "payment/big.js", "notes.md"],
            deniedSizes: () => ({}),
            followupsOf: async () => ["core/big.js", "payment/big.js", "notes.md"].map((file) => ({ path: file, chars: 10, reads: 1, wholeRead: false })),
            postFollowups,
            audit: jest.fn(),
        });

        // Assert — the server matches both reports by (session, project, path)
        expect(denials[0]).toContain("core/big.js");
        expect(denials[1]).toContain("payment/big.js");
        const keys = (mock) => mock.mock.calls.map(([body]) => [body.projectId, body.file]);
        expect(keys(fetchByFile)).toEqual([["core", "big.js"], ["payment", "big.js"]]);
        expect(keys(reportSaving)).toEqual([["core", "big.js"], ["payment", "big.js"]]);
        expect(postFollowups.mock.calls.map(([body]) => [body.projectId, body.followups.map((row) => row.path)])).toEqual([
            ["core", ["big.js"]],
            ["payment", ["big.js"]],
            [folderName, ["notes.md"]],
        ]);
    });
});

describe("a repository the account cannot access is never asked nor reported", () => {
    const owner = () => localStore.ownerOf({ url: URL, apiKey: ENV.KHALA_API_KEY });
    const prompt = "how many times does the order retry?";
    let store;
    beforeEach(() => {
        // As the real module: the store, and `ownerOf` next to it.
        store = { ...localStore.createLocalStore({ baseDir: tempDir("khala-folder-blocked-") }), ownerOf: localStore.ownerOf };
        store.saveAccess("core", "none", { owner: owner() });
    });
    const asked = (mock) => mock.mock.calls.map(([query]) => query.projectId);

    it("memory-answer asks the others", async () => {
        const search = jest.fn(async () => []);
        const event = { ...sessionOf(bash("ls", payment), bash("ls", core)), prompt };
        await memoryAnswer.run({ ...ENV, KHALA_MEMORY_ANSWER: "1" }, collector(), { input: JSON.stringify(event), search, stateDir, store, barState: { recordMemory: jest.fn() } });
        expect(asked(search)).toEqual([folderName, "payment"]);
    });

    it("prompt-context and error-recall ask nothing", async () => {
        const ask = jest.fn(async () => null);
        const event = sessionOf(bash("ls", core));
        await promptContext.run({ ...ENV, KHALA_CONTEXT_ON_PROMPT: "1" }, collector(), { input: JSON.stringify({ ...event, prompt }), fetchContext: ask, stateDir, store });
        const failed = { ...event, hook_event_name: "PostToolUseFailure", tool_name: "Bash", tool_input: { command: "cd core && mvn test" }, error: "Exit code 1\nError: Cannot find module 'z'" };
        await errorRecall.run({ ...ENV, KHALA_ERROR_RECALL: "1" }, collector(), { input: JSON.stringify(failed), search: ask, stateDir, store });
        expect(ask).not.toHaveBeenCalled();
    });

    it("the read gate lets the read through, and the follow-up of an earlier denial is not sent", async () => {
        // Arrange
        fs.writeFileSync(path.join(core, "large.js"), "const a = 1;\n".repeat(4000));
        const event = sessionOf();
        const fetchByFile = jest.fn();
        const reportSaving = jest.fn();
        const postFollowups = jest.fn(async () => ({ outcome: "recorded" }));
        const out = collector();

        // Act
        await readGate.run({ ...ENV, KHALA_READ_GATE: "1", KHALA_READ_GATE_CONTROL: "0" }, out, { input: JSON.stringify({ ...event, tool_name: "Read", tool_input: { file_path: path.join(core, "large.js") } }), fetchByFile, reportSaving, stateDir, store });
        await usage.report(JSON.stringify(event), ENV, {
            readUsage: async () => ({ buckets: [], branches: null }),
            deniedFiles: () => ["core/large.js", "payment/b.js"],
            deniedSizes: () => ({}),
            followupsOf: async () => ["core/large.js", "payment/b.js"].map((file) => ({ path: file, chars: 1, reads: 1, wholeRead: false })),
            postFollowups,
            audit: jest.fn(),
            store,
        });

        // Assert
        expect(out.data).toBe("");
        expect(fetchByFile).not.toHaveBeenCalled();
        expect(reportSaving).not.toHaveBeenCalled();
        expect(asked(postFollowups)).toEqual(["payment"]);
    });

    it("session-start does not fetch it, and a broken answer from another repository never costs the folder's memory", async () => {
        // Arrange — payment answers with a malformed item
        fs.writeFileSync(path.join(folder, "ports.md"), "8080\n");
        const digests = {
            [folderName]: [{ id: "f", type: "discovery", title: "Local ports", files: ["ports.md"], createdAt: LATER }],
            payment: [{ id: "p", type: "decision", title: "Broken", files: "Charge.java", createdAt: LATER }],
        };
        const originalFetch = global.fetch;
        const requested = [];
        global.fetch = jest.fn(async (url) => {
            const id = new globalThis.URL(url).searchParams.get("projectId");
            requested.push(id);
            return { ok: true, status: 200, json: async () => ({ observations: digests[id] }) };
        });
        const out = collector();

        // Act
        try {
            await sessionStart.run(ENV, out, { input: JSON.stringify(sessionOf(bash("ls", core), bash("ls", payment))), store, buildProjectMap: () => "", barState: { prune: jest.fn(), recordProject: jest.fn(), recordAccess: jest.fn() }, contextStore: { saveSessionContext: jest.fn() }, privateTmp: { pruneOld: jest.fn() } });
        } finally {
            global.fetch = originalFetch;
        }

        // Assert
        expect(requested.sort()).toEqual([folderName, "payment"].sort());
        expect(JSON.parse(out.data).hookSpecificOutput.additionalContext).toContain("Local ports");
    });
});
