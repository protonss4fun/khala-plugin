"use strict";

// Tests for hooks/start-context.js (rule 05, AAA): on the session's first tool call the model gets
// exactly the text session start kept for it, once; every other case stays silent.

const fs = require("fs");
const os = require("os");
const path = require("path");
const hook = require("../hooks/start-context");

const GIVEN = "Khala memory — observations from earlier sessions of this team.\n- Retries use exponential backoff [src/retry.js]";
const BASE_ENV = Object.freeze({ KHALA_API_KEY: "key-123" });
const EVENT = JSON.stringify({ hook_event_name: "PostToolUse", session_id: "s-1", cwd: "/repo", tool_name: "list_dir" });

/** A context store that answers `text` for session `s-1` only. */
function fakeContextStore(text = GIVEN) {
    return { loadSessionContext: jest.fn((sessionId) => (sessionId === "s-1" ? text : "")) };
}

let dir;
beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "khala-start-context-"));
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

/** Runs the hook and returns what it printed (parsed), or `null` when it printed nothing. */
async function runHook({ env = BASE_ENV, input = EVENT, contextStore = fakeContextStore() } = {}) {
    const out = { write: jest.fn() };
    await hook.run({ ...env }, out, { input, contextStore, seenOpts: { dir } });
    return out.write.mock.calls.length ? JSON.parse(out.write.mock.calls[0][0]) : null;
}

describe("start-context hook — the session start's memory on the first tool call", () => {
    it("prints the text session start kept, as PostToolUse context", async () => {
        // Arrange
        const contextStore = fakeContextStore();

        // Act
        const output = await runHook({ contextStore });

        // Assert
        expect(output).toEqual({ hookSpecificOutput: { hookEventName: "PostToolUse", additionalContext: GIVEN } });
        expect(contextStore.loadSessionContext).toHaveBeenCalledWith("s-1");
    });

    it("gives it once per session, even to calls of the same step", async () => {
        // Act
        const outputs = await Promise.all([runHook(), runHook(), runHook()]);
        const later = await runHook();

        // Assert
        expect(outputs.filter(Boolean)).toHaveLength(1);
        expect(later).toBeNull();
    });

    it("waits for a session start that has not kept its text yet, without spending its one turn", async () => {
        // Act
        const early = await runHook({ contextStore: fakeContextStore("") });
        const after = await runHook();

        // Assert
        expect(early).toBeNull();
        expect(after).toEqual({ hookSpecificOutput: { hookEventName: "PostToolUse", additionalContext: GIVEN } });
    });
});

describe("start-context hook — gives it again after a reopen or a compaction", () => {
    it.each(["SessionStart", "PreCompact"])("%s clears the claim, so the next tool result carries the context again", async (event) => {
        // Arrange
        const first = await runHook();

        // Act
        const cleared = await runHook({ input: JSON.stringify({ hook_event_name: event, session_id: "s-1" }) });
        const again = await runHook();

        // Assert
        expect(first).not.toBeNull();
        expect(cleared).toBeNull();
        expect(again).toEqual({ hookSpecificOutput: { hookEventName: "PostToolUse", additionalContext: GIVEN } });
    });

    it("a reset for a session that never got it changes nothing", async () => {
        // Act
        const cleared = await runHook({ input: JSON.stringify({ hook_event_name: "PreCompact", session_id: "s-9" }) });
        const given = await runHook();

        // Assert
        expect(cleared).toBeNull();
        expect(given).not.toBeNull();
    });
});

describe("start-context hook — fails silently", () => {
    it.each([
        ["no api-key is configured", { env: {} }],
        ["the machine turns it off", { env: { ...BASE_ENV, KHALA_START_CONTEXT: "0" } }],
        ["it runs inside the distiller's child session", { env: { ...BASE_ENV, KHALA_DISTILLING: "1" } }],
        ["the call is a subagent's", { input: JSON.stringify({ session_id: "s-1", agent_id: "a-1" }) }],
        ["the call belongs to another session", { input: JSON.stringify({ session_id: "s-2" }) }],
        ["the event has no session id", { input: "{}" }],
        ["the event is not JSON", { input: "{not json" }],
        ["the store throws", { contextStore: { loadSessionContext: () => { throw new Error("boom"); } } }],
    ])("prints nothing when %s", async (_label, opts) => {
        // Act
        const output = await runHook(opts);

        // Assert
        expect(output).toBeNull();
    });

    it("prints nothing when the claim cannot be written", async () => {
        // Arrange
        const out = { write: jest.fn() };
        const seenOpts = { dir, readFile: () => "{}", writeFile: () => { throw new Error("disk full"); } };

        // Act
        await hook.run({ ...BASE_ENV }, out, { input: EVENT, contextStore: fakeContextStore(), seenOpts });

        // Assert
        expect(out.write).not.toHaveBeenCalled();
    });
});
