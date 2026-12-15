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

describe("subagent-start hook — a session of the memory control group", () => {
    const memoryArm = require("../hooks/memory-arm");
    const sessionStart = require("../hooks/session-start");
    const sessionContext = require("../hooks/session-context");

    /** A fresh session id that the memory draw puts in the group asked. */
    function sessionIn(group) {
        for (let i = 0; ; i += 1) {
            const id = `subagent-${process.pid}-${Date.now()}-${i}`;
            if ((memoryArm.memoryDrawOf(id) < memoryArm.CONTROL_SHARE_PERCENT) === (group === "control")) return id;
        }
    }

    afterEach(() => {
        delete global.fetch;
    });

    it("gives the subagent nothing in a control session: session start recorded no memory for it", async () => {
        // Arrange: the real record, written by session start of a control session
        const session = sessionIn("control");
        global.fetch = jest.fn(async () => ({ ok: true, status: 200, json: async () => ({ observations: [{ id: "o1", title: "x" }] }) }));
        const env = { KHALA_API_KEY: "key-123", KHALA_PROJECT: "khala" };
        await sessionStart.run(env, { write: jest.fn() }, { input: JSON.stringify({ session_id: session, cwd: "/repo" }), refreshSettings: async () => null });
        const out = { write: jest.fn() };

        // Act
        await hook.run(env, out, { input: JSON.stringify({ session_id: session, agent_id: "agent-1" }), contextStore: sessionContext });

        // Assert
        expect(global.fetch.mock.calls.map(([url]) => String(url))).not.toContainEqual(expect.stringContaining("/context/session-start"));
        expect(out.write).not.toHaveBeenCalled();
    });
});
