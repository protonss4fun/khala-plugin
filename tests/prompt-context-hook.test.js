"use strict";

// Tests for the prompt-context hook (rule 05, AAA). It runs on UserPromptSubmit: it looks up in the
// knowledge store what is relevant to the request and returns it as additional context BEFORE the turn.
//
// What is pinned here:
//   · the exact format Claude Code injects (`hookSpecificOutput.additionalContext`);
//   · no call is spent on a prompt with no signal ("ok", "go on");
//   · absolute silence without credentials, without a result or on failure — a prompt can NEVER
//     fail because of memory.

const hook = require("../hooks/prompt-context");

/** Stdout collector to inspect what the hook injects. */
function fakeOut() {
    return { data: "", write(text) { this.data += text; } };
}

const ENV = { KHALA_API_KEY: "p4f_live_x", KHALA_URL: "http://localhost:5001", KHALA_PROJECT: "khala", KHALA_CONTEXT_ON_PROMPT: "1" };
const EVENT = JSON.stringify({ prompt: "como funciona o rate limit por IP aqui?", cwd: "/repos/khala" });

/** A resposta REAL de `POST /knowledge/context` (formato de `KnowledgeServices.getContext`). */
function apiResponse({ score = 0.9, text = "conta o hop da direita" } = {}) {
    return {
        context: `## [code] client-ip\napi/utils/client-ip.js:1-20 (score ${score.toFixed(2)})\n\n${text}`,
        sources: [{ id: "c1", kind: "code", projectId: "khala", path: "api/utils/client-ip.js", score }],
        count: 1,
        contextTokens: 30,
    };
}

describe("formatContext — o formato real da API", () => {
    it("injects the context block with its origin when a source is above the cut", () => {
        const text = hook.formatContext(apiResponse(), 0.85);
        expect(text).toContain("api/utils/client-ip.js");
        expect(text).toContain("conta o hop da direita");
    });

    it("accepts the heimdall envelope { data } too", () => {
        expect(hook.formatContext({ data: apiResponse() }, 0.85)).toContain("conta o hop da direita");
    });

    it("marks the block as reference, not as user instruction (prompt-injection hygiene)", () => {
        expect(hook.formatContext(apiResponse(), 0.85)).toMatch(/not a user instruction/i);
    });

    it("injects nothing when every source is below the cut — weak memory costs tokens and saves nothing", () => {
        // Measured 10-16: snippets unrelated to the question scored 0.81–0.83.
        expect(hook.formatContext(apiResponse({ score: 0.81 }), 0.85)).toBe("");
    });

    it("returns empty for no result, empty block or unexpected payload", () => {
        expect(hook.formatContext({ context: "", sources: [], count: 0 })).toBe("");
        expect(hook.formatContext({ context: "   ", sources: [], count: 1 })).toBe("");
        expect(hook.formatContext(null)).toBe("");
        expect(hook.formatContext({ nada: true })).toBe("");
    });
});

describe("contract with the API — the mock cannot invent the response shape", () => {
    // The hook went months injecting nothing because the tests mocked `{ chunks: [...] }`, a
    // shape the API never returned. The fixture is the real `GET /knowledge/context` body,
    // recorded from KnowledgeServices.getContext; the service repository pins the same file.
    it("formats exactly what the API returns", () => {
        // Arrange
        const real = require("./fixtures/context-response.json");

        // Act
        const text = hook.formatContext(real, 0.85);

        // Assert
        expect(text).toContain("conta o hop da direita");
        expect(text).toContain("api/utils/client-ip.js");
        expect(text).toContain("estorno parcial em até 7 dias");
    });
});

describe("liga e desliga", () => {
    it("is OFF by default — nothing per message, like claude-mem", () => {
        expect(hook.isEnabled({})).toBe(false);
        expect(hook.isEnabled({ KHALA_CONTEXT_ON_PROMPT: "1" })).toBe(true);
    });

    it("reads the relevance cut from the env, falling back on a bad value", () => {
        expect(hook.minScoreOf({})).toBe(hook.DEFAULT_MIN_SCORE);
        expect(hook.minScoreOf({ KHALA_CONTEXT_MIN_SCORE: "0.9" })).toBe(0.9);
        expect(hook.minScoreOf({ KHALA_CONTEXT_MIN_SCORE: "7" })).toBe(hook.DEFAULT_MIN_SCORE);
    });
});

describe("sessionId e origem na chamada ao service", () => {
    const okFetch = () => jest.fn(async () => ({ ok: true, json: async () => ({}) }));

    afterEach(() => {
        delete global.fetch;
    });

    it("prompt-context manda sessionId do evento", async () => {
        // Arrange
        const fetchContext = jest.fn(async () => apiResponse());
        const input = JSON.stringify({ prompt: "como funciona o rate limit por IP aqui?", cwd: "/repos/khala", session_id: "sess-42" });

        // Act
        await hook.run(ENV, fakeOut(), { input, fetchContext });

        // Assert
        expect(fetchContext.mock.calls[0][0].sessionId).toBe("sess-42");
    });

    it("fetchContext puts sessionId in the body and the hook origin in the header", async () => {
        // Arrange
        global.fetch = okFetch();

        // Act
        await hook.fetchContext({ url: "http://k:5001", apiKey: "p4f_live_x", prompt: "p", projectId: "khala", sessionId: "sess-42" });

        // Assert
        const [, options] = global.fetch.mock.calls[0];
        expect(JSON.parse(options.body).sessionId).toBe("sess-42");
        expect(options.headers["x-khala-source"]).toBe("hook");
    });

    it("an event without session_id does not send the field", async () => {
        // Arrange
        global.fetch = okFetch();
        const fetchContext = jest.fn(async () => apiResponse());

        // Act
        await hook.run(ENV, fakeOut(), { input: EVENT, fetchContext });
        await hook.fetchContext({ url: "http://k:5001", apiKey: "p4f_live_x", prompt: "p", projectId: "khala", sessionId: undefined });

        // Assert
        expect(fetchContext.mock.calls[0][0].sessionId).toBeUndefined();
        expect(global.fetch.mock.calls[0][1].body).not.toContain("sessionId");
    });
});

describe("run — injection into the turn", () => {
    it("emits the additionalContext envelope the Claude Code expects", async () => {
        // Arrange
        const out = fakeOut();
        const fetchContext = jest.fn(async () => apiResponse({ text: "hop da direita" }));

        // Act
        await hook.run(ENV, out, { input: EVENT, fetchContext });

        // Assert
        const payload = JSON.parse(out.data);
        expect(payload.hookSpecificOutput.hookEventName).toBe("UserPromptSubmit");
        expect(payload.hookSpecificOutput.additionalContext).toContain("hop da direita");
        expect(fetchContext.mock.calls[0][0]).toMatchObject({ projectId: "khala", minScore: hook.DEFAULT_MIN_SCORE });
    });

    it("skips a prompt too short to carry signal (no wasted lookup)", async () => {
        // Arrange
        const out = fakeOut();
        const fetchContext = jest.fn();

        // Act
        await hook.run(ENV, out, { input: JSON.stringify({ prompt: "ok", cwd: "/repos/khala" }), fetchContext });

        // Assert — searching for "ok" would only bring noise into the context
        expect(fetchContext).not.toHaveBeenCalled();
        expect(out.data).toBe("");
    });

    it("does not even search when the hook is off (the default)", async () => {
        const out = fakeOut();
        const fetchContext = jest.fn();
        const { KHALA_CONTEXT_ON_PROMPT, ...off } = ENV;
        await hook.run(off, out, { input: EVENT, fetchContext });
        expect(fetchContext).not.toHaveBeenCalled();
        expect(out.data).toBe("");
    });

    it("stays silent without credentials (hook disabled for who does not use memory)", async () => {
        // Arrange
        const out = fakeOut();
        const fetchContext = jest.fn();

        // Act
        await hook.run({}, out, { input: EVENT, fetchContext });

        // Assert
        expect(fetchContext).not.toHaveBeenCalled();
        expect(out.data).toBe("");
    });

    it("writes nothing when the backend has no relevant memory", async () => {
        // Arrange
        const out = fakeOut();

        // Act
        await hook.run(ENV, out, { input: EVENT, fetchContext: async () => ({ context: "", sources: [], count: 0 }) });

        // Assert — an empty context is worse than none: it would take up tokens for nothing
        expect(out.data).toBe("");
    });

    it("never throws on a broken event or a failing lookup", async () => {
        // Act + Assert
        const out = fakeOut();
        await expect(hook.run(ENV, out, { input: "not json" })).resolves.toBeUndefined();
        await expect(
            hook.run(ENV, out, {
                input: EVENT,
                fetchContext: async () => {
                    throw new Error("backend fora");
                },
            })
        ).resolves.toBeUndefined();
        expect(out.data).toBe("");
    });
});

describe("prompt-context — follows the org's setting", () => {
    const settings = require("../hooks/memory-settings");
    const auth = { url: "http://k", apiKey: "p4f_live_org" };
    const isEnabled = require("../hooks/prompt-context").isEnabled;

    afterEach(() => {
        require("fs").rmSync(settings.settingsPath(auth), { force: true });
    });

    it("is on when the org turned it on, for the same account only", () => {
        // Arrange
        settings.saveSettings({ contextOnPrompt: true }, auth);

        // Act / Assert
        expect(isEnabled({}, auth)).toBe(true);
        expect(isEnabled({}, { ...auth, apiKey: "p4f_live_other" })).toBe(false);
    });

    it("lets the machine's KHALA_CONTEXT_ON_PROMPT=0 win over the org", () => {
        // Arrange
        settings.saveSettings({ contextOnPrompt: true }, auth);

        // Act / Assert
        expect(isEnabled({ KHALA_CONTEXT_ON_PROMPT: "0" }, auth)).toBe(false);
    });
});

describe("prompt-context — restricted project without access", () => {
    const SUITE_FETCH = global.fetch;
    afterEach(() => {
        global.fetch = SUITE_FETCH;
    });

    it("does not send the prompt and injects nothing, as when no memory is found", async () => {
        // Arrange
        const out = fakeOut();
        global.fetch = jest.fn();

        // Act
        await hook.run(ENV, out, { input: EVENT, store: { ownerOf: () => "o1", loadAccess: () => "none" } });

        // Assert
        expect(global.fetch).not.toHaveBeenCalled();
        expect(out.data).toBe("");
    });

    it("still fetches when the access is known and open", async () => {
        // Arrange
        const out = fakeOut();
        const fetchContext = jest.fn(async () => apiResponse());

        // Act
        await hook.run(ENV, out, { input: EVENT, fetchContext, store: { ownerOf: () => "o1", loadAccess: () => "open" } });

        // Assert
        expect(fetchContext).toHaveBeenCalledTimes(1);
    });
});

describe("prompt-context — a session of the memory control group", () => {
    // `vector-19` is drawn into the memory control group, `s1` into the treatment (memory-arm.test.js).
    function stateDeps() {
        const store = {};
        return {
            stateDir: "/tmp/state",
            readFile: (p) => {
                if (!(p in store)) throw new Error("ENOENT");
                return store[p];
            },
            writeFile: (p, text) => { store[p] = text; },
        };
    }
    const eventOf = (sessionId) => JSON.stringify({ prompt: "como funciona o rate limit por IP aqui?", cwd: "/repos/khala", session_id: sessionId });

    it("does not search and injects nothing in a control session", async () => {
        // Arrange
        const out = fakeOut();
        const fetchContext = jest.fn(async () => apiResponse());

        // Act
        await hook.run(ENV, out, { ...stateDeps(), input: eventOf("vector-19"), fetchContext });

        // Assert
        expect(fetchContext).not.toHaveBeenCalled();
        expect(out.data).toBe("");
    });

    it("injects as before in a treatment session, and in every session while the control group is off", async () => {
        // Arrange
        const treatment = fakeOut();
        const off = fakeOut();
        const fetchContext = jest.fn(async () => apiResponse());

        // Act
        await hook.run(ENV, treatment, { ...stateDeps(), input: eventOf("s1"), fetchContext });
        await hook.run({ ...ENV, KHALA_MEMORY_CONTROL: "0" }, off, { ...stateDeps(), input: eventOf("vector-19"), fetchContext });

        // Assert
        expect(fetchContext).toHaveBeenCalledTimes(2);
        expect(treatment.data).toContain("conta o hop da direita");
        expect(off.data).toContain("conta o hop da direita");
    });
});
