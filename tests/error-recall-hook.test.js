"use strict";

// Tests for the repeated-error recall across sessions (hooks/error-recall.js), rule 05, AAA. Contract:
//   · off by default (KHALA_ERROR_RECALL=1 turns it on) and mute without credentials;
//   · counts each failure by signature in the session; ONLY on the 1st occurrence it searches for the fix;
//   · injects the fix (with its files) in the PostToolUseFailure's additionalContext;
//   · network down, malformed response, low relevance, interruption, subagent → silence;
//   · never throws. Everything with in-memory state and an injected search — nothing touches the real API.

const hook = require("../hooks/error-recall");
const { describeFailure } = require("../hooks/error-signature");

const ENV = { KHALA_ERROR_RECALL: "1", KHALA_API_KEY: "p4f_live_x", KHALA_URL: "http://localhost:5001", KHALA_PROJECT: "khala" };
const ERROR = "Exit code 1\nError: Cannot find module '/Users/ana/repo/api/utils/x.js'";

const failure = (extra = {}) =>
    JSON.stringify({
        hook_event_name: "PostToolUseFailure",
        session_id: "s1",
        cwd: "/repo",
        tool_name: "Bash",
        tool_input: { command: "npm test" },
        error: ERROR,
        ...extra,
    });

const FIX = {
    id: "o9",
    score: 0.91,
    type: "bugfix",
    title: "Module x.js missing: the build did not copy utils/",
    text: "Cause: the build skipped api/utils. Fix: include utils in the files of package.json.",
    filesModified: ["api/package.json"],
    filesRead: ["api/utils/x.js"],
};

function harness({ hits = [FIX] } = {}) {
    const store = {};
    const out = { data: "", write(text) { this.data += text; } };
    const deps = {
        stateDir: "/tmp/state",
        readFile: (p) => {
            if (!(p in store)) throw new Error("ENOENT");
            return store[p];
        },
        writeFile: (p, text) => { store[p] = text; },
        search: jest.fn(async () => hits),
    };
    return { out, deps, store };
}

async function twice(env, h, input = failure()) {
    await hook.run(env, h.out, { ...h.deps, input });
    await hook.run(env, h.out, { ...h.deps, input });
}

describe("error-recall — when it injects", () => {
    it("searches on the 1st occurrence in the session and injects the fix with its files", async () => {
        // Arrange — "repeated" means across sessions: the fix came from an earlier session
        const h = harness();

        // Act
        await hook.run(ENV, h.out, { ...h.deps, input: failure() });

        // Assert
        expect(hook.SEARCH_AT).toBe(1);
        expect(h.deps.search).toHaveBeenCalledTimes(1);
        const out = JSON.parse(h.out.data);
        expect(out.hookSpecificOutput.hookEventName).toBe("PostToolUseFailure");
        expect(out.hookSpecificOutput.additionalContext).toContain("has been seen in this project before");
        expect(out.hookSpecificOutput.additionalContext).toContain("Module x.js missing");
        expect(out.hookSpecificOutput.additionalContext).toContain("api/package.json");
    });

    it("injects the bugfix over a closer sharp hit of another type (the 09/11 smoke)", async () => {
        // Arrange — a discovery que cita o mesmo script vence o bugfix por 0,009
        const discovery = { id: "o1", score: 0.869, type: "discovery", title: "Script rebuild-rates.js is safe", text: "It only writes data/rates.json." };
        const bugfix = { id: "o2", score: 0.860, type: "bugfix", title: "Checksum desalinhado com o lote", text: "Regerado com lote FECH-7Q2K9W." };
        const h = harness({ hits: [discovery, bugfix] });

        // Act
        await hook.run(ENV, h.out, { ...h.deps, input: failure() });

        // Assert
        const ctx = JSON.parse(h.out.data).hookSpecificOutput.additionalContext;
        expect(ctx).toContain("[bugfix] Checksum desalinhado com o lote");
        expect(ctx).toContain("FECH-7Q2K9W");
        expect(ctx).not.toContain("Script rebuild-rates.js is safe");
    });

    it("searches by the normalized error, scoped to the project, observations only", async () => {
        const h = harness();
        await twice(ENV, h);
        const args = h.deps.search.mock.calls[0][0];
        expect(args).toMatchObject({ projectId: "khala", url: "http://localhost:5001", apiKey: "p4f_live_x" });
        expect(args.query).toContain("Cannot find module 'x.js'");
        expect(args.query).not.toContain("/Users/ana");
    });

    it("does not search again after the 1st occurrence (already said)", async () => {
        const h = harness();
        await twice(ENV, h);
        await hook.run(ENV, h.out, { ...h.deps, input: failure() });
        expect(h.deps.search).toHaveBeenCalledTimes(1);
    });

    it("counts per signature: each different error gets its own search", async () => {
        // Arrange
        const h = harness();

        // Act
        await twice(ENV, h);
        await twice(ENV, h, failure({ error: "Exit code 2\nTypeError: x is not a function" }));

        // Assert
        expect(h.deps.search).toHaveBeenCalledTimes(2);
    });

    it("stores only the signature, the count and the tool — never the error text", async () => {
        // Arrange
        const h = harness();

        // Act
        await twice(ENV, h);

        // Assert — the error text is already in the transcript; the session state keeps no copy
        const sig = describeFailure(JSON.parse(failure())).signature;
        const raw = Object.values(h.store)[0];
        expect(JSON.parse(raw)).toEqual({ [sig]: { count: 2, tool: "Bash:npm" } });
        expect(raw).not.toContain("Cannot find module");
    });
});

describe("error-recall — when it stays quiet", () => {
    it.each([
        ["it is off (default)", { ...ENV, KHALA_ERROR_RECALL: undefined }],
        ["there is no credential", { KHALA_ERROR_RECALL: "1" }],
        ["it runs inside the distiller", { ...ENV, KHALA_DISTILLING: "1" }],
    ])("does nothing when %s", async (_label, env) => {
        const h = harness();
        await twice(env, h);
        expect(h.deps.search).not.toHaveBeenCalled();
        expect(h.out.data).toBe("");
        expect(Object.keys(h.store)).toEqual([]);
    });

    it.each([
        ["an interrupt", failure({ is_interrupt: true })],
        ["a subagent", failure({ agent_id: "a1" })],
        ["an event without error", failure({ error: "" })],
        ["a broken event", "{nope"],
    ])("ignores %s", async (_label, input) => {
        const h = harness();
        await twice(ENV, h, input);
        expect(h.deps.search).not.toHaveBeenCalled();
        expect(h.out.data).toBe("");
    });

    it("stays silent when nothing relevant comes back", async () => {
        const h = harness({ hits: [] });
        await twice(ENV, h);
        expect(h.deps.search).toHaveBeenCalledTimes(1);
        expect(h.out.data).toBe("");
    });

    it("stays silent when the best hit is below the relevance cut", async () => {
        const h = harness({ hits: [{ ...FIX, score: 0.5 }] });
        await twice(ENV, h);
        expect(h.out.data).toBe("");
    });

    it("never throws when the search fails", async () => {
        // Arrange
        const h = harness();
        h.deps.search = jest.fn(async () => {
            throw new Error("ECONNREFUSED");
        });

        // Act + Assert
        await expect(twice(ENV, h)).resolves.toBeUndefined();
        expect(h.out.data).toBe("");
    });

    it("never throws when the session state cannot be written (and does not search)", async () => {
        const h = harness();
        h.deps.writeFile = () => {
            throw new Error("EACCES");
        };
        await expect(twice(ENV, h)).resolves.toBeUndefined();
        expect(h.deps.search).not.toHaveBeenCalled();
    });
});

describe("error-recall — sharp/split confidence gate", () => {
    it("a split hit (0,71–0,78) injects only the hint to consult the Khala MCP", async () => {
        // Arrange
        const h = harness({ hits: [{ ...FIX, score: 0.74 }] });

        // Act
        await twice(ENV, h);

        // Assert
        const text = JSON.parse(h.out.data).hookSpecificOutput.additionalContext;
        expect(text).toMatch(/possibly related/);
        expect(text).toMatch(/search_memory/);
        expect(text).not.toContain("Module x.js missing");
    });

    it("asks the server for everything from the split threshold up", async () => {
        // Arrange
        const h = harness();

        // Act
        await twice(ENV, h);

        // Assert
        expect(h.deps.search.mock.calls[0][0].minScore).toBe(0.71);
    });

    it("KHALA_ERROR_RECALL_SPLIT can close the band (split = sharp)", async () => {
        // Arrange
        const h = harness({ hits: [{ ...FIX, score: 0.74 }] });

        // Act
        await twice({ ...ENV, KHALA_ERROR_RECALL_SPLIT: "0.78" }, h);

        // Assert
        expect(h.out.data).toBe("");
    });

    it("stays silent just below the split threshold (0,70)", async () => {
        // Arrange
        const h = harness({ hits: [{ ...FIX, score: 0.7 }] });

        // Act
        await twice(ENV, h);

        // Assert
        expect(h.out.data).toBe("");
    });
});

describe("error-recall — isEnabled e fetch", () => {
    it("is on only with KHALA_ERROR_RECALL=1", () => {
        expect(hook.isEnabled({ KHALA_ERROR_RECALL: "1" })).toBe(true);
        expect(hook.isEnabled({})).toBe(false);
        expect(hook.isEnabled({ KHALA_ERROR_RECALL: "true" })).toBe(false);
    });

    it("searchFixes posts to /knowledge/search with a timeout and returns the hits", async () => {
        // Arrange
        const fetchImpl = jest.fn(async () => ({ ok: true, json: async () => ({ data: [FIX] }) }));

        // Act
        const hits = await hook.searchFixes({ url: "http://k:5001/", apiKey: "p4f_live_x", query: "q", projectId: "khala", minScore: 0.78, fetchImpl });

        // Assert
        const [url, options] = fetchImpl.mock.calls[0];
        expect(url).toBe("http://k:5001/knowledge/search");
        expect(JSON.parse(options.body)).toEqual({ query: "q", projectId: "khala", kind: "observation", limit: 3, minScore: 0.78 });
        expect(options.headers["x-api-key"]).toBe("p4f_live_x");
        expect(options.signal).toBeDefined();
        expect(hits).toEqual([FIX]);
    });

    it("error-recall manda sessionId", async () => {
        // Arrange
        const h = harness();

        // Act
        await twice(ENV, h);

        // Assert
        expect(h.deps.search.mock.calls[0][0].sessionId).toBe("s1");
    });

    it("searchFixes sends sessionId in the body and omits the field when there is no session", async () => {
        // Arrange
        const fetchImpl = jest.fn(async () => ({ ok: true, json: async () => ({ data: [] }) }));
        const base = { url: "http://k", apiKey: "p4f_live_x", query: "q", projectId: "khala", fetchImpl };

        // Act
        await hook.searchFixes({ ...base, sessionId: "s1" });
        await hook.searchFixes(base);

        // Assert
        expect(JSON.parse(fetchImpl.mock.calls[0][1].body).sessionId).toBe("s1");
        expect(fetchImpl.mock.calls[0][1].headers["x-khala-source"]).toBe("hook");
        expect(fetchImpl.mock.calls[1][1].body).not.toContain("sessionId");
    });

    it("searchFixes returns null on HTTP error or network failure", async () => {
        const notOk = jest.fn(async () => ({ ok: false, json: async () => ({}) }));
        const down = jest.fn(async () => {
            throw new Error("ECONNREFUSED");
        });
        expect(await hook.searchFixes({ url: "http://k", apiKey: "x", query: "q", fetchImpl: notOk })).toBeNull();
        expect(await hook.searchFixes({ url: "http://k", apiKey: "x", query: "q", fetchImpl: down })).toBeNull();
    });
});

describe("error-recall — registro no hooks.json do plugin", () => {
    const manifest = require("../hooks/hooks.json");

    it("runs on PostToolUseFailure with a timeout of at most 5 s", () => {
        // Arrange
        const entries = manifest.hooks.PostToolUseFailure || [];

        // Act
        const commands = entries.flatMap((entry) => entry.hooks || []);

        // Assert
        expect(commands).toHaveLength(1);
        expect(commands[0].command).toContain("hooks/error-recall.js");
        expect(commands[0].timeout).toBeLessThanOrEqual(5);
    });

    it("is also registered on PostToolUse, for Bash only, with a timeout of 5 s or less", () => {
        // Arrange — PostToolUse fires on every tool; the recall only reads Bash output
        const entries = (manifest.hooks.PostToolUse || []).filter((entry) =>
            (entry.hooks || []).some((hook) => String(hook.command).includes("error-recall.js")),
        );

        // Act
        const commands = entries.flatMap((entry) => entry.hooks || []);

        // Assert
        expect(entries.map((entry) => entry.matcher)).toEqual(["Bash"]);
        expect(commands).toHaveLength(1);
        expect(commands[0].timeout).toBeLessThanOrEqual(5);
    });

    it("is not registered on any other event (no extra cost when off)", () => {
        const others = Object.entries(manifest.hooks)
            .filter(([event]) => event !== "PostToolUseFailure" && event !== "PostToolUse")
            .flatMap(([, entries]) => entries.flatMap((entry) => entry.hooks || []));
        expect(others.some((hook) => String(hook.command).includes("error-recall.js"))).toBe(false);
    });
});

describe("error-recall — falha escondida num Bash que saiu com 0 (PostToolUse)", () => {
    const OUTPUT = "> test\n> node test/rates.test.js\n\nFALHOU: rates.json fora do fechamento: checksum 828e770d0d6f ≠ esperado 42edb54d8526.";
    const piped = (extra = {}) =>
        JSON.stringify({
            hook_event_name: "PostToolUse",
            session_id: "s1",
            cwd: "/repo",
            tool_name: "Bash",
            tool_input: { command: "npm test 2>&1 | tail -40" },
            tool_response: { stdout: OUTPUT, stderr: "", interrupted: false },
            ...extra,
        });

    it("on the 2nd piped failure, searches by the failure lines and answers as PostToolUse", async () => {
        // Arrange
        const h = harness();

        // Act
        await twice(ENV, h, piped());

        // Assert
        expect(h.deps.search).toHaveBeenCalledTimes(1);
        expect(h.deps.search.mock.calls[0][0].query).toBe("Bash:npm: FALHOU: rates.json fora do fechamento: checksum <id> ≠ esperado <id>.");
        const out = JSON.parse(h.out.data);
        expect(out.hookSpecificOutput.hookEventName).toBe("PostToolUse");
        expect(out.hookSpecificOutput.additionalContext).toContain("Module x.js missing");
    });

    it("stays silent for a successful run with nothing that announces a failure", async () => {
        // Arrange
        const h = harness();
        const ok = piped({ tool_response: { stdout: "ok — 3 checks", stderr: "" } });

        // Act
        await twice(ENV, h, ok);

        // Assert
        expect(h.deps.search).not.toHaveBeenCalled();
        expect(h.out.data).toBe("");
        expect(h.store).toEqual({});
    });

    it("stays off by default for PostToolUse too", async () => {
        const h = harness();
        await twice({ ...ENV, KHALA_ERROR_RECALL: undefined }, h, piped());
        expect(h.deps.search).not.toHaveBeenCalled();
        expect(h.store).toEqual({});
    });

    it("leaves subagents out, as in the failure path", async () => {
        const h = harness();
        await twice(ENV, h, piped({ agent_id: "a1" }));
        expect(h.deps.search).not.toHaveBeenCalled();
    });
});

describe("error-recall — pickFix (qual hit sharp injetar)", () => {
    const T = { sharp: 0.78, split: 0.71 };
    const hit = (id, score, type) => ({ id, score, type });

    it("prefers the first bugfix among sharp hits, even with a lower score", () => {
        // Arrange
        const hits = [hit("d", 0.87, "discovery"), hit("b1", 0.86, "bugfix"), hit("b2", 0.85, "bugfix")];

        // Act + Assert
        expect(hook.pickFix(hits, T).id).toBe("b1");
        expect(hook.FIX_TYPE).toBe("bugfix");
    });

    it("falls back to the top sharp hit when no sharp hit is a bugfix (or the API sends no type)", () => {
        // Arrange
        const typed = [hit("d", 0.87, "discovery"), hit("c", 0.8, "change")];
        const untyped = [hit("x", 0.9, undefined), hit("y", 0.85, undefined)];

        // Act + Assert
        expect(hook.pickFix(typed, T).id).toBe("d");
        expect(hook.pickFix(untyped, T).id).toBe("x");
    });

    it("never lets a split-band bugfix beat a sharp hit, and returns null without sharp hits", () => {
        // Arrange
        const mixed = [hit("d", 0.8, "discovery"), hit("b", 0.75, "bugfix")];
        const splitOnly = [hit("b", 0.75, "bugfix")];

        // Act + Assert
        expect(hook.pickFix(mixed, T).id).toBe("d");
        expect(hook.pickFix(splitOnly, T)).toBeNull();
        expect(hook.pickFix([], T)).toBeNull();
    });
});

describe("error-recall — follows the org's setting", () => {
    const settings = require("../hooks/memory-settings");
    const auth = { url: "http://k", apiKey: "p4f_live_org" };
    const isEnabled = require("../hooks/error-recall").isEnabled;

    afterEach(() => {
        require("fs").rmSync(settings.settingsPath(auth), { force: true });
    });

    it("is on when the org turned it on, for the same account only", () => {
        // Arrange
        settings.saveSettings({ errorRecall: true }, auth);

        // Act / Assert
        expect(isEnabled({}, auth)).toBe(true);
        expect(isEnabled({}, { ...auth, apiKey: "p4f_live_other" })).toBe(false);
    });

    it("lets the machine's KHALA_ERROR_RECALL=0 win over the org", () => {
        // Arrange
        settings.saveSettings({ errorRecall: true }, auth);

        // Act / Assert
        expect(isEnabled({ KHALA_ERROR_RECALL: "0" }, auth)).toBe(false);
    });
});

describe("error-recall — restricted project without access", () => {
    const SUITE_FETCH = global.fetch;
    afterEach(() => {
        global.fetch = SUITE_FETCH;
    });

    it("does not send the error and injects nothing, as when no memory is found", async () => {
        // Arrange
        const h = harness();
        global.fetch = jest.fn();

        // Act
        await hook.run(ENV, h.out, { ...h.deps, search: undefined, input: failure(), store: { ownerOf: () => "o1", loadAccess: () => "none" } });

        // Assert
        expect(global.fetch).not.toHaveBeenCalled();
        expect(h.out.data).toBe("");
    });

    it("never throws when the access store fails (a doubt is not a block)", async () => {
        // Arrange
        const h = harness();
        const store = { ownerOf: () => "o1", loadAccess: () => { throw new Error("EACCES"); } };

        // Act
        await hook.run(ENV, h.out, { ...h.deps, input: failure(), store });

        // Assert
        expect(h.deps.search).toHaveBeenCalledTimes(1);
    });
});

describe("error-recall — a session of the memory control group", () => {
    // `vector-19` is drawn into the memory control group, `s1` into the treatment (memory-arm.test.js).
    it("does not search and injects nothing in a control session", async () => {
        // Arrange
        const h = harness();

        // Act
        await hook.run(ENV, h.out, { ...h.deps, input: failure({ session_id: "vector-19" }) });

        // Assert
        expect(h.deps.search).not.toHaveBeenCalled();
        expect(h.out.data).toBe("");
    });

    it("recalls as before in a treatment session, and in every session while the control group is off", async () => {
        // Arrange
        const treatment = harness();
        const off = harness();

        // Act
        await hook.run(ENV, treatment.out, { ...treatment.deps, input: failure({ session_id: "s1" }) });
        await hook.run({ ...ENV, KHALA_MEMORY_CONTROL: "0" }, off.out, { ...off.deps, input: failure({ session_id: "vector-19" }) });

        // Assert
        expect(JSON.parse(treatment.out.data).hookSpecificOutput.additionalContext).toContain("has been seen in this project before");
        expect(JSON.parse(off.out.data).hookSpecificOutput.additionalContext).toContain("has been seen in this project before");
    });
});

describe("error-recall — the observations it injected, for the usage report", () => {
    const memoryArm = require("../hooks/memory-arm");
    const sessionSeen = require("../hooks/session-seen");
    const injectedIds = (store, sessionId = "s1") => JSON.parse(store[sessionSeen.seenPath(sessionId, memoryArm.INJECTED_KIND, "/tmp/state")] || "[]");

    it("keeps the id of the fix it injected, not of the other sharp hit it passed over", async () => {
        // Arrange: the bugfix beats a closer discovery (pickFix)
        const h = harness({ hits: [{ ...FIX, id: "o-discovery", type: "discovery", score: 0.95 }, FIX] });

        // Act
        await hook.run(ENV, h.out, { ...h.deps, input: failure() });

        // Assert
        expect(h.out.data).toContain("has been seen in this project before");
        expect(injectedIds(h.store)).toEqual(["o9"]);
    });

    it("keeps no id when only the split hint went in, nor in a control session", async () => {
        // Arrange
        const split = harness({ hits: [{ ...FIX, score: 0.74 }] });
        const control = harness();

        // Act
        await hook.run(ENV, split.out, { ...split.deps, input: failure() });
        await hook.run(ENV, control.out, { ...control.deps, input: failure({ session_id: "vector-19" }) });

        // Assert
        expect(split.out.data).not.toBe("");
        expect(injectedIds(split.store)).toEqual([]);
        expect(injectedIds(control.store, "vector-19")).toEqual([]);
    });
});
