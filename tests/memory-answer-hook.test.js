"use strict";

// Tests for the memory answer before exploration (rule 05, AAA). The promise: offer ONE fact only
// when it is highly relevant AND none of its files changed afterwards — and stay quiet in any
// doubt, because the cost of staying quiet is zero and the cost of being wrong is a wrong answer.

const fs = require("fs");
const hook = require("../hooks/memory-answer");
const memorySettings = require("../hooks/memory-settings");

const ENV = { KHALA_MEMORY_ANSWER: "1", KHALA_API_KEY: "p4f_live_x", KHALA_URL: "http://localhost:5001", KHALA_PROJECT: "khala", CLAUDE_PROJECT_DIR: "/repo" };
const PROMPT = "what is the relevance cutoff of the context search?";
const CREATED = "2026-10-16T12:00:00Z";
const BEFORE = Date.parse("2026-10-16T10:00:00Z");
const AFTER = Date.parse("2026-10-17T10:00:00Z");

const hit = (extra = {}) => ({
    id: "o1", score: 0.93, kind: "observation", title: "Relevance cutoff 0.85",
    text: "unrelated snippets scored 0.81", filesRead: ["api/config/validate-env.js"], createdAt: CREATED, ...extra,
});

// Session state in memory: never touch the real tmp (and one test does not leak into the next).
function memoryStore(initial = {}) {
    const store = { ...initial };
    return {
        store,
        stateDir: "/tmp/state",
        readFile: (p) => {
            if (!(p in store)) throw new Error("ENOENT");
            return store[p];
        },
        writeFile: (p, text) => { store[p] = text; },
    };
}

const promptEvent = (sessionId = "s1", prompt = PROMPT) => JSON.stringify({ prompt, cwd: "/repo/api", session_id: sessionId });

function harness({ hits = [hit()], mtimes = { "/repo/api/config/validate-env.js": BEFORE }, state = memoryStore() } = {}) {
    const out = { data: "", write(text) { this.data += text; } };
    const { store, ...stateDeps } = state;
    const deps = {
        ...stateDeps,
        input: promptEvent(),
        search: jest.fn(async () => hits),
        stat: (p) => {
            if (!(p in mtimes)) throw new Error("ENOENT");
            return { mtimeMs: mtimes[p] };
        },
    };
    return { out, deps, store };
}

const injected = (out) => JSON.parse(out.data).hookSpecificOutput.additionalContext;

describe("memory-answer — when it offers the fact", () => {
    it("injects ONE fresh, highly relevant fact with its files, framed as evidence", async () => {
        // Arrange
        const { out, deps } = harness();

        // Act
        await hook.run(ENV, out, deps);

        // Assert
        const text = injected(out);
        expect(text).toContain("Relevance cutoff 0.85");
        expect(text).toContain("api/config/validate-env.js");
        expect(text).toMatch(/evidence, not truth/);
        expect(deps.search.mock.calls[0][0]).toMatchObject({ query: PROMPT, projectId: "khala", minScore: 0.78 });
    });

    it("skips a stale hit and offers the next fresh one", async () => {
        const { out, deps } = harness({
            hits: [hit({ title: "Velho", filesRead: ["a.js"] }), hit({ title: "Novo" })],
            mtimes: { "/repo/a.js": AFTER, "/repo/api/config/validate-env.js": BEFORE },
        });
        await hook.run(ENV, out, deps);
        expect(injected(out)).toContain("Novo");
        expect(injected(out)).not.toContain("Velho");
    });

    it("cuts a long fact so the injection stays small", async () => {
        const { out, deps } = harness({ hits: [hit({ text: "x".repeat(5000) })] });
        await hook.run(ENV, out, deps);
        expect(injected(out).length).toBeLessThan(hook.MAX_CHARS + 400);
    });
});

describe("memory-answer — sessionId e origem", () => {
    afterEach(() => {
        delete global.fetch;
    });

    it("memory-answer manda sessionId", async () => {
        // Arrange
        const { out, deps } = harness();

        // Act
        await hook.run(ENV, out, deps);

        // Assert
        expect(deps.search.mock.calls[0][0].sessionId).toBe("s1");
    });

    it("search sends sessionId in the body, the hook origin in the header, and omits the field without a session", async () => {
        // Arrange
        global.fetch = jest.fn(async () => ({ ok: true, json: async () => ({ data: [] }) }));
        const base = { url: "http://k", apiKey: "p4f_live_x", query: "q", projectId: "khala", minScore: 0.78 };

        // Act
        await hook.search({ ...base, sessionId: "s1" });
        await hook.search(base);

        // Assert
        expect(JSON.parse(global.fetch.mock.calls[0][1].body).sessionId).toBe("s1");
        expect(global.fetch.mock.calls[0][1].headers["x-khala-source"]).toBe("hook");
        expect(global.fetch.mock.calls[1][1].body).not.toContain("sessionId");
    });

    it("an event without session_id does not send the field", async () => {
        // Arrange
        const { out, deps } = harness();
        deps.input = JSON.stringify({ prompt: PROMPT, cwd: "/repo/api" });

        // Act
        await hook.run(ENV, out, deps);

        // Assert
        expect(deps.search.mock.calls[0][0].sessionId).toBeUndefined();
    });
});

describe("memory-answer — a decision with no file to check", () => {
    const ASK = "Implement the format the team already decided for the masked address in obfuscateEmail";
    const decision = (extra = {}) => hit({
        id: "d1", type: "decision", title: "New obfuscateEmail format", score: 0.82, filesRead: undefined,
        text: "obfuscateEmail shows two letters, a tilde and the length; the address keeps only its suffix", ...extra,
    });
    const answerFor = async (hits, prompt = ASK) => {
        const { out, deps } = harness({ hits });
        await hook.run(ENV, out, { ...deps, input: promptEvent("s1", prompt) });
        return out.data;
    };

    it("injects it, saying there is no file and that it may be about something else", async () => {
        const { out, deps } = harness({ hits: [decision()] });
        await hook.run(ENV, out, { ...deps, input: promptEvent("s1", ASK) });

        const text = injected(out);
        expect(text).toContain("New obfuscateEmail format");
        expect(text).toContain("a tilde and the length");
        expect(text).toMatch(/names no file/);
        expect(text).toMatch(/not an instruction from the person/);
        expect(text).toMatch(/needs the person's yes/);
        expect(text).not.toMatch(/Follow it/);
        expect(text).not.toMatch(/have NOT changed/);
        expect(text).not.toContain("Files:");
    });

    it.each([
        ["shares only one relevant word with the prompt", [decision()], "Fix the lint error in the address form of the portal"],
        ["scores below the cut", [decision({ score: 0.75 })], ASK],
        ["is not a decision", [decision({ type: "discovery" })], ASK],
        ["names a file that changed", [decision({ filesRead: ["a.js"] })], ASK],
    ])("stays quiet when it %s", async (_label, hits, prompt) => {
        expect(await answerFor(hits, prompt)).toBe("");
    });

    it("lets a fact with unchanged files win, even with a lower score", async () => {
        const text = await answerFor([decision({ score: 0.95 }), hit({ score: 0.8 })]);
        expect(text).toContain("Relevance cutoff 0.85");
        expect(text).not.toContain("New obfuscateEmail format");
    });
});

describe("memory-answer — when it stays quiet", () => {
    it.each([
        ["a file changed after the fact", { mtimes: { "/repo/api/config/validate-env.js": AFTER } }],
        ["a file no longer exists", { mtimes: {} }],
        ["the fact names no file (freshness cannot be checked)", { hits: [hit({ filesRead: [], filesModified: [] })] }],
        ["the score is below the cut (backend ignored minScore)", { hits: [hit({ score: 0.75 })] }],
        ["nothing matched", { hits: [] }],
        ["the search failed", { hits: null }],
    ])("writes nothing when %s", async (_label, opts) => {
        const { out, deps } = harness(opts);
        await hook.run(ENV, out, deps);
        expect(out.data).toBe("");
    });

    it.each([
        ["it is turned off (KHALA_MEMORY_ANSWER=0)", { ...ENV, KHALA_MEMORY_ANSWER: "0" }],
        ["there is no credential", { KHALA_MEMORY_ANSWER: "1" }],
        ["it runs inside the distiller", { ...ENV, KHALA_DISTILLING: "1" }],
    ])("does not even search when %s", async (_label, env) => {
        const { out, deps } = harness();
        await hook.run(env, out, deps);
        expect(deps.search).not.toHaveBeenCalled();
        expect(out.data).toBe("");
    });

    it("ignores a short prompt and a broken event", async () => {
        const { out, deps } = harness();
        await hook.run(ENV, out, { ...deps, input: JSON.stringify({ prompt: "ok", cwd: "/repo" }) });
        await hook.run(ENV, out, { ...deps, input: "not json" });
        expect(deps.search).not.toHaveBeenCalled();
        expect(out.data).toBe("");
    });

    it("never lets a path escape the project root", async () => {
        const { out, deps } = harness({ hits: [hit({ filesRead: ["../../etc/passwd"] })], mtimes: { "/etc/passwd": BEFORE } });
        await hook.run(ENV, out, deps);
        expect(out.data).toBe("");
    });
});

describe("memory-answer — who turns it on", () => {
    const env = Object.freeze({ KHALA_API_KEY: "p4f_live_answer", KHALA_URL: "http://localhost:5001", KHALA_PROJECT: "khala", CLAUDE_PROJECT_DIR: "/repo" });
    const auth = Object.freeze({ url: env.KHALA_URL, apiKey: env.KHALA_API_KEY });

    afterEach(() => {
        fs.rmSync(memorySettings.settingsPath(auth), { force: true });
    });

    it("is on when neither the org nor the machine says otherwise", () => {
        // Act / Assert
        expect(hook.isEnabled({}, auth)).toBe(true);
        expect(hook.isEnabled({})).toBe(true);
    });

    it("follows the org when it turns it off, and only for that account", () => {
        // Arrange
        memorySettings.saveSettings({ memoryAnswer: false }, auth);

        // Act / Assert
        expect(hook.isEnabled({}, auth)).toBe(false);
        // Without the account, the org's copy is never read.
        expect(hook.isEnabled({})).toBe(true);
    });

    it("lets the machine win over the org, both ways", () => {
        // Arrange
        memorySettings.saveSettings({ memoryAnswer: false }, auth);

        // Act / Assert
        expect(hook.isEnabled({ KHALA_MEMORY_ANSWER: "1" }, auth)).toBe(true);
        expect(hook.isEnabled({ KHALA_MEMORY_ANSWER: " TRUE " }, auth)).toBe(true);
        memorySettings.saveSettings({ memoryAnswer: true }, auth);
        expect(hook.isEnabled({ KHALA_MEMORY_ANSWER: "0" }, auth)).toBe(false);
        expect(hook.isEnabled({ KHALA_MEMORY_ANSWER: "false" }, auth)).toBe(false);
    });

    it("does not search when the org turned it off, with the session's own credential", async () => {
        // Arrange
        memorySettings.saveSettings({ memoryAnswer: false }, auth);
        const { out, deps } = harness();

        // Act
        await hook.run(env, out, deps);

        // Assert
        expect(deps.search).not.toHaveBeenCalled();
        expect(out.data).toBe("");
    });

    it("leaves an unknown machine value to the org", () => {
        // Arrange
        memorySettings.saveSettings({ memoryAnswer: false }, auth);

        // Act / Assert
        expect(hook.isEnabled({ KHALA_MEMORY_ANSWER: "off" }, auth)).toBe(false);
    });

    it("does not search with KHALA_MEMORY_ANSWER=false, which used to leave it on", async () => {
        // Arrange
        const { out, deps } = harness();

        // Act
        await hook.run({ ...env, KHALA_MEMORY_ANSWER: "false" }, out, deps);

        // Assert
        expect(deps.search).not.toHaveBeenCalled();
        expect(out.data).toBe("");
    });

    it("answers when the machine turns it on over the org", async () => {
        // Arrange
        memorySettings.saveSettings({ memoryAnswer: false }, auth);
        const { out, deps } = harness();

        // Act
        await hook.run({ ...env, KHALA_MEMORY_ANSWER: "1" }, out, deps);

        // Assert
        expect(deps.search).toHaveBeenCalledTimes(1);
        expect(injected(out)).toContain("Relevance cutoff 0.85");
    });
});

describe("memory-answer — the same fact is not repeated in the session", () => {
    const outFor = () => ({ data: "", write(text) { this.data += text; } });

    it("injects the same fact only once across two prompts of the same session", async () => {
        // Arrange
        const { deps } = harness();
        const first = outFor();
        const second = outFor();

        // Act
        await hook.run(ENV, first, { ...deps, input: promptEvent("s1") });
        await hook.run(ENV, second, { ...deps, input: promptEvent("s1", "and the relevance cutoff, what is it again?") });

        // Assert
        expect(injected(first)).toContain("Relevance cutoff 0.85");
        expect(second.data).toBe("");
        expect(deps.search).toHaveBeenCalledTimes(2);
    });

    it("offers the next fresh fact when the best one was already shown", async () => {
        const { deps } = harness({ hits: [hit(), hit({ id: "o2", title: "Outro fato" })] });
        const first = outFor();
        const second = outFor();
        await hook.run(ENV, first, deps);
        await hook.run(ENV, second, deps);
        expect(injected(first)).toContain("Relevance cutoff 0.85");
        expect(injected(second)).toContain("Outro fato");
    });

    it("injects again in a different session", async () => {
        const { deps } = harness();
        const a = outFor();
        const b = outFor();
        await hook.run(ENV, a, { ...deps, input: promptEvent("s1") });
        await hook.run(ENV, b, { ...deps, input: promptEvent("s2") });
        expect(injected(a)).toContain("Relevance cutoff 0.85");
        expect(injected(b)).toContain("Relevance cutoff 0.85");
    });

    it("still injects when the session state file is corrupted", async () => {
        const state = memoryStore({ "/tmp/state/khala-memory-answer-s1.json": "{not json" });
        const { out, deps } = harness({ state });
        await hook.run(ENV, out, deps);
        expect(injected(out)).toContain("Relevance cutoff 0.85");
    });

    it("still injects when the state cannot be written (costs one repeat, never the fact)", async () => {
        const { out, deps } = harness();
        await hook.run(ENV, out, { ...deps, writeFile: () => { throw new Error("EACCES"); } });
        expect(injected(out)).toContain("Relevance cutoff 0.85");
    });

    it("keys a fact by its id, and falls back to title + date without one", () => {
        expect(hook.factKey(hit())).toBe("o1");
        expect(hook.factKey(hit({ id: undefined }))).toBe(`Relevance cutoff 0.85@${CREATED}`);
    });

    it("stays off with KHALA_MEMORY_ANSWER=0 and writes no session state", async () => {
        const { out, deps, store } = harness();
        await hook.run({ ...ENV, KHALA_MEMORY_ANSWER: "0" }, out, deps);
        expect(out.data).toBe("");
        expect(Object.keys(store)).toEqual([]);
    });

    it("is on by default — the configuration measured in the 2026-11-03 benchmark", async () => {
        // Arrange
        const { out, deps } = harness();
        const { KHALA_MEMORY_ANSWER, ...envWithoutFlag } = ENV;

        // Act
        await hook.run(envWithoutFlag, out, deps);

        // Assert
        expect(KHALA_MEMORY_ANSWER).toBe("1");
        expect(deps.search).toHaveBeenCalledTimes(1);
        expect(injected(out)).toContain("Relevance cutoff 0.85");
    });
});

describe("memory-answer — sharp/split confidence gate", () => {
    const SPLIT_ENV = { ...ENV, KHALA_MEMORY_ANSWER_SPLIT: "0.71" };

    it("keeps the split band CLOSED by default: a 0,75 hit stays silent (default unchanged)", async () => {
        // Arrange
        const { out, deps } = harness({ hits: [hit({ score: 0.75 })] });

        // Act
        await hook.run(ENV, out, deps);

        // Assert
        expect(out.data).toBe("");
        expect(deps.search.mock.calls[0][0].minScore).toBe(0.78);
    });

    it("with KHALA_MEMORY_ANSWER_SPLIT=0.71, a 0,75 hit gets only the hint, never the fact", async () => {
        // Arrange
        const { out, deps } = harness({ hits: [hit({ score: 0.75 })] });

        // Act
        await hook.run(SPLIT_ENV, out, deps);

        // Assert
        const text = injected(out);
        expect(text).toMatch(/possibly related/);
        expect(text).toMatch(/search_memory/);
        expect(text).not.toContain("Relevance cutoff 0.85");
        expect(deps.search.mock.calls[0][0].minScore).toBe(0.71);
    });

    it("a sharp hit still injects the fact when the split band is open", async () => {
        const { out, deps } = harness({ hits: [hit({ score: 0.93 })] });
        await hook.run(SPLIT_ENV, out, deps);
        expect(injected(out)).toContain("Relevance cutoff 0.85");
    });

    it("prefers a sharp fresh fact over a split hit that comes first", async () => {
        const { out, deps } = harness({ hits: [hit({ id: "s", score: 0.74, title: "Talvez" }), hit({ id: "o1", score: 0.9 })] });
        await hook.run(SPLIT_ENV, out, deps);
        expect(injected(out)).toContain("Relevance cutoff 0.85");
    });

    it("does not repeat the same hint in the session", async () => {
        // Arrange
        const { deps } = harness({ hits: [hit({ score: 0.75 })] });
        const first = { data: "", write(t) { this.data += t; } };
        const second = { data: "", write(t) { this.data += t; } };

        // Act
        await hook.run(SPLIT_ENV, first, deps);
        await hook.run(SPLIT_ENV, second, deps);

        // Assert
        expect(injected(first)).toMatch(/possibly related/);
        expect(second.data).toBe("");
    });

    it("stays silent below the split threshold", async () => {
        const { out, deps } = harness({ hits: [hit({ score: 0.6 })] });
        await hook.run(SPLIT_ENV, out, deps);
        expect(out.data).toBe("");
    });
});

describe("memory-answer — what is left for the session bar", () => {
    const fakeBar = () => ({ recordMemory: jest.fn() });

    it.each([
        ["fact", "a fresh, sharp fact was injected", ENV, {}],
        ["none", "the search ran and nothing was relevant", ENV, { hits: [] }],
        ["none", "the only hit was stale", ENV, { mtimes: { "/repo/api/config/validate-env.js": AFTER } }],
    ])("records %s when %s", async (kind, _label, env, opts) => {
        // Arrange
        const { out, deps } = harness(opts);
        const barState = fakeBar();

        // Act
        await hook.run(env, out, { ...deps, barState });

        // Assert
        expect(barState.recordMemory).toHaveBeenCalledWith("s1", { projectId: "khala", kind });
    });

    it("records hint when only the split warning went in", async () => {
        const { out, deps } = harness({ hits: [hit({ score: 0.75 })] });
        const barState = fakeBar();

        await hook.run({ ...ENV, KHALA_MEMORY_ANSWER_SPLIT: "0.71" }, out, { ...deps, barState });

        expect(barState.recordMemory).toHaveBeenCalledWith("s1", { projectId: "khala", kind: "hint" });
    });

    it("records nothing when the search failed (the connection dot says the Khala is down, not 'nothing relevant')", async () => {
        const { out, deps } = harness({ hits: null });
        const barState = fakeBar();

        await hook.run(ENV, out, { ...deps, barState });

        expect(barState.recordMemory).not.toHaveBeenCalled();
    });

    it("still injects the fact when writing for the bar throws", async () => {
        // Arrange
        const { out, deps } = harness();
        const barState = { recordMemory: () => { throw new Error("EACCES"); } };

        // Act
        await hook.run(ENV, out, { ...deps, barState });

        // Assert
        expect(injected(out)).toContain("Relevance cutoff 0.85");
    });

    it("memoryKind maps the answer to the bar's kind", () => {
        expect(hook.memoryKind(null)).toBe("none");
        expect(hook.memoryKind({ key: "o1" })).toBe("fact");
        expect(hook.memoryKind({ key: "hint:o1" })).toBe("hint");
    });
});

describe("memory-answer — restricted project without access", () => {
    const SUITE_FETCH = global.fetch;
    afterEach(() => {
        global.fetch = SUITE_FETCH;
    });

    it("sends nothing and writes nothing, as when no memory is found", async () => {
        // Arrange
        const { out, deps, store } = harness();
        global.fetch = jest.fn();
        const barState = { recordMemory: jest.fn() };

        // Act
        await hook.run(ENV, out, { ...deps, search: undefined, barState, store: { ownerOf: () => "o1", loadAccess: () => "none" } });

        // Assert
        expect(global.fetch).not.toHaveBeenCalled();
        expect(out.data).toBe("");
        expect(store).toEqual({});
        expect(barState.recordMemory).not.toHaveBeenCalled();
    });

    it("still searches when the access is known and open", async () => {
        // Arrange
        const { out, deps } = harness();

        // Act
        await hook.run(ENV, out, { ...deps, store: { ownerOf: () => "o1", loadAccess: () => "member" } });

        // Assert
        expect(deps.search).toHaveBeenCalledTimes(1);
    });
});

describe("memory-answer — a session of the memory control group", () => {
    // `vector-19` is drawn into the memory control group, `s1` into the treatment (memory-arm.test.js).
    it("does not search and injects nothing in a control session", async () => {
        // Arrange
        const { out, deps } = harness();

        // Act
        await hook.run(ENV, out, { ...deps, input: promptEvent("vector-19") });

        // Assert
        expect(deps.search).not.toHaveBeenCalled();
        expect(out.data).toBe("");
    });

    it("answers as before in a treatment session, and in every session while the control group is off", async () => {
        // Arrange
        const treatment = harness();
        const off = harness();

        // Act
        await hook.run(ENV, treatment.out, { ...treatment.deps, input: promptEvent("s1") });
        await hook.run({ ...ENV, KHALA_MEMORY_CONTROL: "0" }, off.out, { ...off.deps, input: promptEvent("vector-19") });

        // Assert
        expect(injected(treatment.out)).toContain("Relevance cutoff 0.85");
        expect(injected(off.out)).toContain("Relevance cutoff 0.85");
    });
});

describe("memory-answer — the observations it injected, for the usage report", () => {
    const memoryArm = require("../hooks/memory-arm");
    const sessionSeen = require("../hooks/session-seen");
    const injectedIds = (store, sessionId = "s1") => JSON.parse(store[sessionSeen.seenPath(sessionId, memoryArm.INJECTED_KIND, "/tmp/state")] || "[]");

    it("keeps the id of the fact it injected, and not the stale candidate it skipped", async () => {
        // Arrange
        const mtimes = { "/repo/api/config/validate-env.js": BEFORE, "/repo/api/stale.js": AFTER };
        const { out, deps, store } = harness({ hits: [hit({ id: "o-stale", filesRead: ["api/stale.js"] }), hit({ id: "o-fresh" })], mtimes });

        // Act
        await hook.run(ENV, out, deps);

        // Assert
        expect(injected(out)).toContain("Relevance cutoff 0.85");
        expect(injectedIds(store)).toEqual(["o-fresh"]);
    });

    it("keeps no id when only the split hint went in: the observation itself was not injected", async () => {
        // Arrange
        const { out, deps, store } = harness({ hits: [hit({ id: "o-split", score: 0.75 })] });

        // Act
        await hook.run({ ...ENV, KHALA_MEMORY_ANSWER_SPLIT: "0.71" }, out, deps);

        // Assert
        expect(out.data).not.toBe("");
        expect(injectedIds(store)).toEqual([]);
    });

    it("keeps no id for a fact without one, and nothing in a control session", async () => {
        // Arrange
        const noId = harness({ hits: [hit({ id: undefined })] });
        const control = harness();

        // Act
        await hook.run(ENV, noId.out, noId.deps);
        await hook.run(ENV, control.out, { ...control.deps, input: promptEvent("vector-19") });

        // Assert
        expect(noId.out.data).not.toBe("");
        expect(injectedIds(noId.store)).toEqual([]);
        expect(injectedIds(control.store, "vector-19")).toEqual([]);
    });

    it("keeps each id once over the session", async () => {
        // Arrange
        const { out, deps, store } = harness({ hits: [hit({ id: "o1" }), hit({ id: "o2" })] });

        // Act: the second prompt gets the next fact, the third gets nothing new
        await hook.run(ENV, out, deps);
        await hook.run(ENV, out, deps);
        await hook.run(ENV, out, deps);

        // Assert
        expect(injectedIds(store)).toEqual(["o1", "o2"]);
    });
});
