"use strict";

// Tests of the session-distill `run` flow (rule 05, AAA): orchestration, the session's tool
// errors, and the FALLBACK to the old path on every failure (whoever has no subscription keeps
// capturing memory as before). Absolute silence: the end of the session never breaks because
// of the hook.
//
// `execFileSync` and the network are injected; nothing is really executed or sent.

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
const { describeFailure, describeOutputFailure } = require("../hooks/error-signature");

// A small transcript, below the MAX_SUBAGENT_BYTES cap.
const SMALL = () => ({ size: 10 });

const event = JSON.stringify({ transcript_path: "/tmp/t.jsonl", cwd: "/repos/khala", session_id: "s1" });
// A session that EDITED a file (a session without any file is not distilled).
const jsonl = [
    JSON.stringify({ type: "user", message: { content: "fixed the rate limit" } }),
    JSON.stringify({ type: "assistant", message: { content: [{ type: "tool_use", name: "Edit", input: { file_path: "/repos/khala/api/utils/client-ip.js" } }] } }),
].join("\n");
const env = { KHALA_API_KEY: "p4f_live_x", KHALA_URL: "http://localhost:5001", KHALA_PROJECT: "khala" };

describe("run — repeated errors in the session (error recall)", () => {
    const ERROR_TEXT = "Exit code 1\nError: Cannot find module '/Users/ana/repo/x.js'";
    const failing = { tool_name: "Bash", tool_input: { command: "npm test" }, error: ERROR_TEXT };
    const SIG = describeFailure(failing).signature;
    // The failure as Claude Code writes it in the transcript: tool_use + tool_result with is_error.
    const withError = [
        jsonl,
        JSON.stringify({ type: "assistant", message: { content: [{ type: "tool_use", id: "tu1", name: "Bash", input: { command: "npm test" } }] } }),
        JSON.stringify({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "tu1", is_error: true, content: ERROR_TEXT }] } }),
    ].join("\n");
    const counts = () => ({ [SIG]: { count: 2, tool: "Bash:npm" }, fedcba9876543210: { count: 1, tool: "Bash:node" } });
    const base = { input: event, readdir: () => [], fallback: jest.fn() };

    it("takes the error text from the transcript (no copy on disk) and keeps only known signatures as concepts", async () => {
        // Arrange — the model returns the right signature, an invented one and an arbitrary concept
        const distill = jest.fn(() => [{ type: "bugfix", title: "Missing x.js module", concepts: [`error:${SIG}`, "error:ffffffffffffffff", "build"] }]);
        const postIngest = jest.fn(async () => true);

        // Act
        await hook.run(env, { ...base, readFile: () => withError, loadErrorCounts: counts, distill, postIngest });

        // Assert
        const { errorsBlock } = distill.mock.calls[0][0];
        expect(errorsBlock).toContain(`error:${SIG}`);
        expect(errorsBlock).toContain("Cannot find module 'x.js'");
        expect(errorsBlock).toContain("Tool errors in this session");
        expect(postIngest.mock.calls[0][0].observations[0].concepts).toEqual([`error:${SIG}`]);
    });

    it("lists errors seen once too, most frequent first (the next session searches on the 1st hit)", async () => {
        // Arrange
        const distill = jest.fn(() => [{ type: "bugfix", title: "X", concepts: ["error:fedcba9876543210"] }]);
        const postIngest = jest.fn(async () => true);

        // Act
        await hook.run(env, { ...base, readFile: () => withError, loadErrorCounts: counts, distill, postIngest });

        // Assert
        const { errorsBlock } = distill.mock.calls[0][0];
        expect(errorsBlock).toContain("error:fedcba9876543210 (Bash:node)");
        expect(errorsBlock.indexOf(`error:${SIG}`)).toBeLessThan(errorsBlock.indexOf("error:fedcba9876543210"));
        expect(postIngest.mock.calls[0][0].observations[0].concepts).toEqual(["error:fedcba9876543210"]);
    });

    it("keeps at most 5 errors, the most frequent ones (a count-3 error beats earlier count-1 ones)", async () => {
        // Arrange — 5 signatures with 1 occurrence before one with 3
        const many = {};
        for (let i = 0; i < 5; i += 1) many[`${i}`.repeat(16)] = { count: 1, tool: "Bash:grep" };
        many.abcdefabcdefabcd = { count: 3, tool: "Bash:npm" };
        const distill = jest.fn(() => []);

        // Act
        await hook.run(env, { ...base, readFile: () => withError, loadErrorCounts: () => many, distill, postIngest: jest.fn() });

        // Assert
        const { errorsBlock } = distill.mock.calls[0][0];
        expect(errorsBlock.match(/error:[0-9a-f]{16}/g)).toHaveLength(5);
        expect(errorsBlock.indexOf("error:abcdefabcdefabcd")).toBeLessThan(errorsBlock.indexOf("error:0000000000000000"));
        expect(errorsBlock).not.toContain("error:4444444444444444");
    });

    it("an error seen twice is, alone, worth a distillation (the threshold is 2)", async () => {
        // Arrange — no file touched and nothing recorded in the conversation
        const talk = JSON.stringify({ type: "user", message: { content: "run the tests" } });
        const distill = jest.fn(() => []);
        const loadErrorCounts = () => ({ fedcba9876543210: { count: 2, tool: "Bash:npm" } });

        // Act
        await hook.run(env, { ...base, readFile: () => talk, loadErrorCounts, distill, postIngest: jest.fn() });

        // Assert
        expect(distill).toHaveBeenCalledTimes(1);
    });

    it("an error seen once is not, alone, worth a distillation (a grep with no match exits 1)", async () => {
        // Arrange — no file touched, nothing recorded in the conversation, an error seen once
        const talk = JSON.stringify({ type: "user", message: { content: "look for x" } });
        const distill = jest.fn(() => []);
        const loadErrorCounts = () => ({ fedcba9876543210: { count: 1, tool: "Bash:grep" } });

        // Act
        await hook.run(env, { ...base, readFile: () => talk, loadErrorCounts, distill, postIngest: jest.fn() });

        // Assert
        expect(distill).not.toHaveBeenCalled();
    });

    it("takes the text of a failure announced by a Bash that exited 0 (piped test run)", async () => {
        // Arrange — `npm test | tail` exits 0: the tool_result comes without is_error, the failure in its output
        const command = "npm test 2>&1 | tail -40";
        const stdout = "> test\nFAILED: checksum 828e770d0d6f does not match expected 42edb54d8526";
        const sig = describeOutputFailure({ tool_name: "Bash", tool_input: { command }, tool_response: { stdout } }).signature;
        const piped = [
            jsonl,
            JSON.stringify({ type: "assistant", message: { content: [{ type: "tool_use", id: "tu2", name: "Bash", input: { command } }] } }),
            JSON.stringify({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "tu2", content: stdout }] } }),
        ].join("\n");
        const distill = jest.fn(() => []);

        // Act
        await hook.run(env, { ...base, readFile: () => piped, loadErrorCounts: () => ({ [sig]: { count: 2, tool: "Bash:npm" } }), distill, postIngest: jest.fn() });

        // Assert
        const { errorsBlock } = distill.mock.calls[0][0];
        expect(errorsBlock).toContain(`error:${sig}`);
        expect(errorsBlock).toContain("FAILED: checksum <id> does not match expected <id>");
    });

    it("lists a repeated error by signature and tool when the transcript has no matching text", async () => {
        // Arrange
        const distill = jest.fn(() => []);

        // Act
        await hook.run(env, { ...base, readFile: () => jsonl, loadErrorCounts: counts, distill, postIngest: jest.fn() });

        // Assert
        const { errorsBlock } = distill.mock.calls[0][0];
        expect(errorsBlock).toContain(`error:${SIG} (Bash:npm)`);
    });

    it("drops every concept when no error repeated (the prompt has no errors block)", async () => {
        // Arrange
        const distill = jest.fn(() => [{ type: "bugfix", title: "X", concepts: [`error:${SIG}`] }]);
        const postIngest = jest.fn(async () => true);

        // Act
        await hook.run(env, { ...base, readFile: () => withError, loadErrorCounts: () => ({}), distill, postIngest });

        // Assert
        expect(distill.mock.calls[0][0].errorsBlock).toBe("");
        expect(postIngest.mock.calls[0][0].observations[0].concepts).toBeUndefined();
    });

    it("a session whose only signal is a repeated error is still distilled", async () => {
        // Arrange — no file touched and nothing recorded in the conversation
        const talk = JSON.stringify({ type: "user", message: { content: "run the tests" } });
        const distill = jest.fn(() => []);

        // Act
        await hook.run(env, { ...base, readFile: () => talk, loadErrorCounts: counts, distill, postIngest: jest.fn() });

        // Assert
        expect(distill).toHaveBeenCalledTimes(1);
    });

    it("a broken error state never stops the distillation", async () => {
        // Arrange
        const distill = jest.fn(() => []);
        const loadErrorCounts = () => {
            throw new Error("EACCES");
        };

        // Act
        await hook.run(env, { ...base, readFile: () => jsonl, loadErrorCounts, distill, postIngest: jest.fn() });

        // Assert
        expect(distill.mock.calls[0][0].errorsBlock).toBe("");
    });
});

describe("run — orchestration and fallback", () => {
    it("sends the distilled observations to /observations/ingest (no server-side LLM)", async () => {
        // Arrange
        const postIngest = jest.fn(async () => true);
        const fallback = jest.fn();

        // Act
        await hook.run(env, { input: event, readFile: () => jsonl, distill: () => [{ type: "bugfix", title: "Rate limit per IP" }], postIngest, fallback });

        // Assert — the cheap path: the RAW transcript does not leave the machine
        expect(postIngest).toHaveBeenCalledTimes(1);
        expect(postIngest.mock.calls[0][0]).toMatchObject({
            projectId: "khala",
            sessionId: "s1",
            observations: [{ type: "bugfix", title: "Rate limit per IP" }],
        });
        expect(fallback).not.toHaveBeenCalled();
    });

    it("offers the model the files a subagent read, while distilling only the main conversation", async () => {
        // Arrange — the main agent edited client-ip.js; a subagent read hooks/big.js
        const subagent = JSON.stringify({ type: "assistant", message: { content: [{ type: "tool_use", name: "Read", input: { file_path: "/repos/khala/hooks/big.js" } }] } });
        const distill = jest.fn(() => [{ type: "discovery", title: "Read gate", files: ["hooks/big.js"] }]);
        const postIngest = jest.fn(async () => true);
        const readFile = (f) => (f === "/tmp/t/subagents/agent-x.jsonl" ? subagent : jsonl);

        // Act
        await hook.run(env, { input: event, readFile, readdir: () => ["agent-x.jsonl"], stat: SMALL, distill, postIngest, fallback: jest.fn() });

        // Assert
        expect(distill.mock.calls[0][0].filesBlock).toContain("- hooks/big.js");
        expect(distill.mock.calls[0][0].transcript).not.toContain("big.js");
        expect(postIngest.mock.calls[0][0].observations[0].filesRead).toEqual(["hooks/big.js"]);
    });

    it("a session where ONLY a subagent touched files is not distilled for that alone", async () => {
        // Arrange — the main agent touched no file and recorded nothing; only the subagent read
        const talk = JSON.stringify({ type: "user", message: { content: "hi" } });
        const subagent = JSON.stringify({ type: "assistant", message: { content: [{ type: "tool_use", name: "Read", input: { file_path: "/repos/khala/hooks/big.js" } }] } });
        const distill = jest.fn(() => []);
        const readFile = (f) => (f === "/tmp/t/subagents/agent-x.jsonl" ? subagent : talk);

        // Act
        await hook.run(env, { input: event, readFile, readdir: () => ["agent-x.jsonl"], stat: SMALL, distill, postIngest: jest.fn(), fallback: jest.fn() });

        // Assert — not measured, so the subagent alone does not pay for a `claude -p`
        expect(distill).not.toHaveBeenCalled();
    });

    it("the commands of a subagent do not count either", async () => {
        // Arrange — a real repository (this one), so that only the author of the commands differs
        const cwd = path.join(__dirname, "..");
        const commands = Array.from({ length: 15 }, () => JSON.stringify({ type: "assistant", cwd, message: { content: [{ type: "tool_use", name: "Bash", input: { command: "git log" } }] } })).join("\n");
        const talk = JSON.stringify({ type: "user", message: { content: "hi" } });
        const input = JSON.stringify({ transcript_path: "/tmp/t.jsonl", cwd, session_id: "s1" });
        const distilled = async (main, subagent) => {
            const distill = jest.fn(() => []);
            const readFile = (f) => (f === "/tmp/t/subagents/agent-x.jsonl" ? subagent : main);
            await hook.run(env, { input, readFile, readdir: () => ["agent-x.jsonl"], stat: SMALL, distill, postIngest: jest.fn(), fallback: jest.fn() });
            return distill.mock.calls.length;
        };

        // Act and Assert
        expect(await distilled(talk, commands)).toBe(0);
        expect(await distilled(`${talk}\n${commands}`, talk)).toBe(1);
    });

    it("drains and enqueues with the account fingerprint, never the key", async () => {
        // Arrange
        const store = { drainQueue: jest.fn(async () => ({ sent: 0, remaining: 0 })), enqueueIngest: jest.fn(() => true) };
        const postIngest = jest.fn(async () => "retry");

        // Act
        await hook.run(env, { input: event, readFile: () => jsonl, readdir: () => [], distill: () => [{ type: "bugfix", title: "X" }], postIngest, fallback: jest.fn(), store });

        // Assert
        const { ownerOf } = require("../hooks/local-store");
        const owner = ownerOf({ url: "http://localhost:5001", apiKey: "p4f_live_x" });
        expect(store.drainQueue.mock.calls[0][2]).toEqual({ owner });
        expect(JSON.stringify(store.drainQueue.mock.calls)).not.toContain("p4f_live_x");
    });

    it("tells the model which files the session touched and records them on the observation", async () => {
        // Arrange — the session read and edited hooks/a.js; the model attributes the observation to it (and invents another)
        const withTools = [
            JSON.stringify({ type: "user", message: { content: "adjust the cutoff" } }),
            JSON.stringify({ type: "assistant", message: { content: [{ type: "tool_use", name: "Read", input: { file_path: "/repos/khala/hooks/a.js" } }] } }),
            JSON.stringify({ type: "assistant", message: { content: [{ type: "tool_use", name: "Edit", input: { file_path: "/repos/khala/hooks/a.js" } }] } }),
        ].join("\n");
        const distill = jest.fn(() => [{ type: "decision", title: "Cutoff 0.85", files: ["hooks/a.js", "invented.js"] }]);
        const postIngest = jest.fn(async () => true);

        // Act
        await hook.run(env, { input: event, readFile: () => withTools, distill, postIngest, fallback: jest.fn() });

        // Assert
        expect(distill.mock.calls[0][0].filesBlock).toContain("- hooks/a.js");
        expect(postIngest.mock.calls[0][0].observations).toEqual([{ type: "decision", title: "Cutoff 0.85", filesRead: ["hooks/a.js"], filesModified: ["hooks/a.js"] }]);
    });

    it("does not distill a session that read or edited no file (a question answered by grep)", async () => {
        // Arrange — measured on 16/10: every short question became 1–2 nearly identical
        // observations, and an ambiguous answer ("40") became a "fact" that fed later answers.
        const distill = jest.fn();
        const fallback = jest.fn();
        const onlyBash = JSON.stringify({ type: "assistant", message: { content: [{ type: "tool_use", name: "Bash", input: { command: "grep -n X a.js" } }] } });

        // Act
        await hook.run(env, { input: event, readFile: () => onlyBash, distill, postIngest: jest.fn(), fallback });

        // Assert
        expect(distill).not.toHaveBeenCalled();
        expect(fallback).not.toHaveBeenCalled();
    });

    it("falls back to the server-side capture when the local distillation failed", async () => {
        // Arrange — without a subscription/CLI the distiller returns null
        const postIngest = jest.fn();
        const fallback = jest.fn();

        // Act
        await hook.run(env, { input: event, readFile: () => jsonl, distill: () => null, postIngest, fallback });

        // Assert — whoever has no subscription keeps capturing as before
        expect(postIngest).not.toHaveBeenCalled();
        expect(fallback).toHaveBeenCalledTimes(1);
    });

    it("sends nothing when the distillation ran and found nothing durable", async () => {
        // Arrange — the model answered `observations: []`
        const postIngest = jest.fn();
        const fallback = jest.fn();

        // Act
        await hook.run(env, { input: event, readFile: () => jsonl, distill: () => [], postIngest, fallback });

        // Assert — the transcript does not go to the server
        expect(postIngest).not.toHaveBeenCalled();
        expect(fallback).not.toHaveBeenCalled();
    });

    it("falls back when the ingest endpoint refuses (backend down, 4xx/5xx)", async () => {
        // Arrange
        const fallback = jest.fn();

        // Act
        await hook.run(env, { input: event, readFile: () => jsonl, distill: () => [{ type: "decision", title: "X" }], postIngest: async () => false, fallback });

        // Assert
        expect(fallback).toHaveBeenCalledTimes(1);
    });

    it("stays silent without credentials (hook disabled for whoever does not use memory)", async () => {
        // Arrange
        const postIngest = jest.fn();
        const fallback = jest.fn();

        // Act
        await hook.run({}, { input: event, readFile: () => jsonl, distill: () => [], postIngest, fallback });

        // Assert — without an api-key nothing is sent; the fallback leaves silently too
        expect(postIngest).not.toHaveBeenCalled();
    });

    it("never throws on a broken event or unreadable transcript", async () => {
        // Arrange
        const unreadable = () => {
            throw new Error("EACCES");
        };

        // Act / Assert — memory is best-effort; breaking the end of the session is not an option
        await expect(hook.run(env, { input: "not json", fallback: jest.fn() })).resolves.toBeUndefined();
        await expect(hook.run(env, { input: event, readFile: unreadable, fallback: jest.fn() })).resolves.toBeUndefined();
    });
});
