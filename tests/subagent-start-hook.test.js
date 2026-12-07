"use strict";

// Tests for hooks/subagent-start.js (rule 05, AAA): the subagent gets exactly the text session
// start gave the model in this session, and the hook fails SILENTLY in every other case —
// spawning a subagent must never break.

const fs = require("fs");
const path = require("path");
const hook = require("../hooks/subagent-start");

const GIVEN = "Khala memory — observations from earlier sessions of this team.\n- Retries use exponential backoff [src/retry.js]";
const BASE_ENV = Object.freeze({ KHALA_API_KEY: "key-123" });
const EVENT = JSON.stringify({ session_id: "s-1", cwd: "/repo", agent_type: "Explore", agent_id: "agent-1" });

/** A context store that answers `text` for session `s-1` only. */
function fakeContextStore(text = GIVEN) {
    return { loadSessionContext: jest.fn((sessionId) => (sessionId === "s-1" ? text : "")) };
}

/** Runs the hook and returns what it printed (parsed), or `null` when it printed nothing. */
async function runHook({ env = BASE_ENV, input = EVENT, contextStore = fakeContextStore() } = {}) {
    const out = { write: jest.fn() };
    await hook.run({ ...env }, out, { input, contextStore });
    return out.write.mock.calls.length ? JSON.parse(out.write.mock.calls[0][0]) : null;
}

describe("subagent-start hook — gives the subagent the session's memory", () => {
    it("prints the text the model got at session start, as SubagentStart context, with nothing for the person", async () => {
        // Arrange
        const contextStore = fakeContextStore();

        // Act
        const output = await runHook({ contextStore });

        // Assert
        expect(output).toEqual({ hookSpecificOutput: { hookEventName: "SubagentStart", additionalContext: GIVEN } });
        expect(contextStore.loadSessionContext).toHaveBeenCalledWith("s-1");
    });

    it("ships with a SubagentStart entry in hooks.json that runs this script", () => {
        // Arrange
        const hooks = JSON.parse(fs.readFileSync(path.join(__dirname, "..", "hooks", "hooks.json"), "utf8")).hooks;

        // Act
        const commands = hooks.SubagentStart.flatMap((entry) => entry.hooks.map((h) => h.command));

        // Assert
        expect(commands).toEqual(['node "${CLAUDE_PLUGIN_ROOT}/hooks/subagent-start.js"']);
    });
});

describe("subagent-start hook — fails silently", () => {
    it.each([
        ["no api-key is configured", { env: {} }],
        ["the machine turns it off", { env: { ...BASE_ENV, KHALA_SUBAGENT_CONTEXT: "0" } }],
        ["it runs inside the distiller's child session", { env: { ...BASE_ENV, KHALA_DISTILLING: "1" } }],
        ["session start gave the model nothing", { contextStore: fakeContextStore("") }],
        ["the subagent belongs to another session", { input: JSON.stringify({ session_id: "s-2" }) }],
        ["the event has no session id", { input: "{}" }],
        ["the event is not JSON", { input: "{not json" }],
    ])("prints nothing when %s", async (_label, overrides) => {
        // Arrange (in the overrides)

        // Act
        const output = await runHook(overrides);

        // Assert
        expect(output).toBeNull();
    });

    it("prints nothing and does not throw when the store breaks", async () => {
        // Arrange
        const contextStore = {
            loadSessionContext: jest.fn(() => {
                throw new Error("disk gone");
            }),
        };

        // Act
        const output = await runHook({ contextStore });

        // Assert
        expect(output).toBeNull();
        expect(contextStore.loadSessionContext).toHaveBeenCalledTimes(1);
    });

    it("treats any value but 0 as on", () => {
        // Arrange / Act / Assert
        expect(hook.isDisabled({ KHALA_SUBAGENT_CONTEXT: " 0 " })).toBe(true);
        expect(hook.isDisabled({ KHALA_SUBAGENT_CONTEXT: "1" })).toBe(false);
        expect(hook.isDisabled({})).toBe(false);
    });
});
