"use strict";

// Tests for what hooks/session-start.js sends to the model (rule 05, AAA): the prompt start stays
// stable, `KHALA_SESSION_CONTEXT` modes, and freshness before injecting.

// The local copy of the digest lives in `~/.khala`: the test must never write there. In-memory fake.
jest.mock("../hooks/local-store", () => ({
    saveDigest: jest.fn(() => true),
    loadDigest: jest.fn(() => null),
    loadAlerts: jest.fn(() => null),
    clearDigest: jest.fn(() => true),
    ownerOf: jest.requireActual("../hooks/local-store").ownerOf,
}));

const localStore = require("../hooks/local-store");
const hook = require("../hooks/session-start");

// No local copy by default in every test: a test that sets one up does not leak into another.
// Tests that build the environment from `process.env` must not inherit the surface of whoever runs
// them (in the desktop app the process carries `CLAUDE_CODE_ENTRYPOINT=claude-desktop`): the
// default here is the terminal; the cases outside it ask for the surface explicitly.
const ENTRYPOINT = process.env.CLAUDE_CODE_ENTRYPOINT;
beforeEach(() => {
    localStore.loadDigest.mockReturnValue(null);
    delete process.env.CLAUDE_CODE_ENTRYPOINT;
});
afterAll(() => {
    if (ENTRYPOINT !== undefined) process.env.CLAUDE_CODE_ENTRYPOINT = ENTRYPOINT;
});

// ANSI color codes (ESC + "[…m"); built from a string because `no-control-regex` rejects \x1b in a regex literal.
const ANSI_CODES = new RegExp(`${String.fromCharCode(27)}\\[[0-9;]*m`, "g");

// A fake `stat` where every file predates any observation — everything cites a fresh file.
const FRESH_STAT = () => ({ mtimeMs: 0 });

describe("hookOutput — the start of the prompt does not change when only the counters change", () => {
    const items = [{ id: "o1", type: "bugfix", title: "Fix trace", projectId: "checkout", createdAt: "2026-07-17T12:00:00Z", files: ["src/trace.js"] }];

    it("two digests that differ only in the server counters inject the SAME model context", () => {
        // Arrange — measured on 2026-10-16: investimento 48,159 → 63,351 between two calls.
        const now = new Date("2026-10-19T22:40:00Z");
        for (const mode of ["compact", "full"]) {
            const opts = { now, mode, root: "/repo", stat: FRESH_STAT };
            const before = hook.hookOutput({ economia: { investimento: 48159 }, observations: items }, "", opts);
            const after = hook.hookOutput({ economia: { investimento: 63351 }, observations: items }, "", opts);

            // Assert — this is what keeps the prompt cache warm between sessions.
            expect(after.hookSpecificOutput.additionalContext).toBe(before.hookSpecificOutput.additionalContext);
            expect(after.systemMessage).toBe(before.systemMessage);
        }
    });

    it("without observations, the model receives nothing at all, in any mode", () => {
        for (const mode of ["none", "compact", "full"]) {
            const out = hook.hookOutput({ economia: { investimento: 1 }, observations: [] }, "", { mode });
            expect(out.hookSpecificOutput).toBeUndefined();
            expect(out.systemMessage).toContain("No observations in the team yet");
        }
    });
});

describe("KHALA_SESSION_CONTEXT — how much of the memory goes to the model", () => {
    const NOW = new Date("2026-10-19T22:40:00Z");
    const HEADER = "Khala memory — observations from earlier sessions of this team. They are EVIDENCE, not fact: check the code before stating anything based on them.";
    // 12 observations, one per hour; #11 is the most recent.
    const twelve = Array.from({ length: 12 }, (_, i) => ({
        id: `o${i}`,
        type: "change",
        title: `Item ${i}`,
        projectId: "khala",
        createdAt: new Date(Date.UTC(2026, 9, 19, i)).toISOString(),
        files: [`src/f${i}.js`, `src/g${i}.js`, `src/h${i}.js`],
    }));
    const plain = (obs, mode) => hook.hookOutput({ observations: obs }, "khala", { color: false, now: NOW, mode, root: "/repo", stat: FRESH_STAT });

    it("defaults to compact — the configuration measured in the 2026-11-03 benchmark", () => {
        const out = plain(twelve, undefined);
        expect(out.hookSpecificOutput.additionalContext).toBe(plain(twelve, "compact").hookSpecificOutput.additionalContext);
        expect(out.systemMessage).toContain("Item 11");
    });

    it("none still turns the model context off when asked explicitly", () => {
        const out = plain(twelve, "none");
        expect(out.hookSpecificOutput).toBeUndefined();
        expect(Object.keys(out)).toEqual(["systemMessage"]);
    });

    it("none: the summary line says nothing went to the model, with no token number", () => {
        const { systemMessage } = plain(twelve, "none");
        expect(systemMessage).toMatch(/Loaded\s+12 observations · 12 fresh · 0 stale · 0 without a file · nothing in the model's context/);
        expect(systemMessage).not.toMatch(/tokens in context/);
    });

    it("an invalid value falls back to the default (compact), without throwing", () => {
        for (const value of ["bogus", "FULLL", "", "  ", 42, null]) {
            expect(hook.resolveContextMode(value)).toBe("compact");
        }
        expect(hook.resolveContextMode(" Compact ")).toBe("compact");
    });

    it("compact: evidence header + the 8 most recent items, title and files", () => {
        const ctx = plain(twelve, "compact").hookSpecificOutput.additionalContext;
        const lines = ctx.split("\n");
        expect(lines[0]).toBe(HEADER);
        expect(lines).toHaveLength(1 + 8);
        expect(lines[1]).toBe("- Item 11 [src/f11.js, src/g11.js +1]");
        expect(lines[8]).toBe("- Item 4 [src/f4.js, src/g4.js +1]");
        expect(ctx).not.toContain("Item 3 ");
        expect(ctx).not.toContain("\x1b[");
        expect(ctx).not.toMatch(/\d{2}:\d{2}/); // no time: stable text for the cache
    });

    it("compact: never passes 1,200 characters, dropping whole items", () => {
        const long = twelve.map((obs) => ({ ...obs, title: `${obs.title} ${"x".repeat(300)}` }));
        const ctx = plain(long, "compact").hookSpecificOutput.additionalContext;
        expect(ctx.length).toBeLessThanOrEqual(1200);
        expect(ctx.startsWith(HEADER)).toBe(true);
        ctx.split("\n").slice(1).forEach((line) => expect(line).toMatch(/^- Item \d+ x{300} \[.+ \+1\]$/));
        expect(ctx.split("\n").length).toBeLessThan(1 + 8);
    });

    it("compact: the summary line reports the measured size of what went", () => {
        const out = plain(twelve, "compact");
        const tokens = Math.ceil(out.hookSpecificOutput.additionalContext.length / 3.5);
        expect(out.systemMessage).toContain(`~${hook.formatNumber(tokens)} tokens in context`);
    });

    it("full: identical to the previous behavior (header + whole timeline)", () => {
        const out = plain(twelve, "full");
        expect(out.hookSpecificOutput).toEqual({
            hookEventName: "SessionStart",
            additionalContext: `${HEADER}\n${hook.formatTimeline(twelve)}`,
        });
        const tokens = Math.ceil(out.hookSpecificOutput.additionalContext.length / 3.5);
        expect(out.systemMessage).toContain(`~${hook.formatNumber(tokens)} tokens in context`);
    });

    it("run reads KHALA_SESSION_CONTEXT from the environment", async () => {
        global.fetch = jest.fn().mockResolvedValue({ ok: true, status: 200, json: async () => ({ economia: {}, observations: twelve }) });
        const outFor = async (mode) => {
            const sink = { write: jest.fn() };
            const env = { KHALA_API_KEY: "p4f_live_abc", NO_COLOR: "1", ...(mode ? { KHALA_SESSION_CONTEXT: mode } : {}) };
            await hook.run(env, sink, { input: JSON.stringify({ cwd: "/repo/khala" }), stat: FRESH_STAT });
            return JSON.parse(sink.write.mock.calls[0][0]);
        };
        try {
            const facts = (out) => out.hookSpecificOutput.additionalContext.split("\n\n")[0].split("\n");
            expect(facts(await outFor())).toHaveLength(9);
            expect((await outFor("none")).hookSpecificOutput).toBeUndefined();
            expect(facts(await outFor("compact"))).toHaveLength(9);
            expect((await outFor("full")).hookSpecificOutput.additionalContext).toContain("Legend:");
        } finally {
            delete global.fetch;
        }
    });
});

describe("freshness before injecting — the model never gets a stale or unverifiable fact", () => {
    const NOW = new Date("2026-10-19T22:40:00Z");
    const CREATED = "2026-10-19T12:00:00Z";
    const CREATED_MS = Date.parse(CREATED);
    // /repo/fresh.js old · /repo/changed.js edited later · gone.js does not exist.
    const stat = (abs) => {
        const mtimes = { "/repo/fresh.js": CREATED_MS - 1000, "/repo/changed.js": CREATED_MS + 1000 };
        if (!(abs in mtimes)) throw new Error("ENOENT");
        return { mtimeMs: mtimes[abs] };
    };
    const items = [
        { id: "f", type: "feature", title: "Fresh fact", projectId: "khala", createdAt: CREATED, files: ["fresh.js"] },
        { id: "s", type: "bugfix", title: "Stale fact", projectId: "khala", createdAt: CREATED, files: ["changed.js"] },
        { id: "g", type: "change", title: "Vanished fact", projectId: "khala", createdAt: CREATED, files: ["gone.js"] },
        { id: "u", type: "decision", title: "Fact without a file", projectId: "khala", createdAt: CREATED },
    ];
    const out = (mode, extra = {}) => hook.hookOutput({ observations: items }, "khala", { color: false, now: NOW, mode, root: "/repo", stat, ...extra });

    it("compact and full inject only the fresh observation", () => {
        for (const mode of ["compact", "full"]) {
            const ctx = out(mode).hookSpecificOutput.additionalContext;
            expect(ctx).toContain("Fresh fact");
            expect(ctx).not.toMatch(/Stale fact|Vanished fact|Fact without a file|stale/);
        }
    });

    it("with nothing fresh, the model receives nothing — even in full", () => {
        const onlyOld = { observations: items.slice(1) };
        for (const mode of ["compact", "full"]) {
            expect(hook.hookOutput(onlyOld, "khala", { color: false, now: NOW, mode, root: "/repo", stat }).hookSpecificOutput).toBeUndefined();
        }
    });

    it("none stays without context, but still measures freshness for the person", () => {
        const result = out("none");
        expect(result.hookSpecificOutput).toBeUndefined();
        expect(result.systemMessage).toMatch(/Loaded\s+4 observations · 1 fresh · 2 stale · 1 without a file · nothing in the model's context/);
    });

    it("the summary line carries the measured counts next to the measured cost", () => {
        const result = out("compact");
        const tokens = Math.ceil(result.hookSpecificOutput.additionalContext.length / 3.5);
        expect(result.systemMessage).toContain(`4 observations · 1 fresh · 2 stale · 1 without a file · ~${hook.formatNumber(tokens)} tokens in context`);
    });

    it("the person still sees every observation, with only the stale ones marked", () => {
        const lines = out("full").systemMessage.split("\n");
        const line = (title) => lines.find((l) => l.includes(title));
        expect(line("Stale fact")).toMatch(/Stale fact {2}stale$/);
        expect(line("Vanished fact")).toMatch(/stale$/);
        expect(line("Fresh fact")).not.toContain("stale");
        expect(line("Fact without a file")).not.toContain("stale");
    });

    it("the stale marker is dim with color, and NO_COLOR leaves no escape code", () => {
        const colored = out("compact", { color: true }).systemMessage;
        expect(colored).toContain("\x1b[2mstale\x1b[0m");
        expect(colored.replace(ANSI_CODES, "")).toBe(out("compact").systemMessage);
        expect(out("compact").systemMessage).not.toContain("\x1b[");
    });

    it("run resolves paths against the session's project root and honors NO_COLOR", async () => {
        global.fetch = jest.fn().mockResolvedValue({ ok: true, status: 200, json: async () => ({ observations: items }) });
        const sink = { write: jest.fn() };
        const seen = [];
        const spy = (abs) => {
            seen.push(abs);
            return stat(abs.replace("/work/khala", "/repo"));
        };
        try {
            const env = { KHALA_API_KEY: "p4f_live_abc", NO_COLOR: "1", KHALA_SESSION_CONTEXT: "full", CLAUDE_PROJECT_DIR: "/work/khala" };
            await hook.run(env, sink, { input: "{}", stat: spy });
        } finally {
            delete global.fetch;
        }
        const result = JSON.parse(sink.write.mock.calls[0][0]);
        expect(seen).toEqual(expect.arrayContaining(["/work/khala/fresh.js", "/work/khala/changed.js", "/work/khala/gone.js"]));
        expect(result.hookSpecificOutput.additionalContext).toContain("Fresh fact");
        expect(result.hookSpecificOutput.additionalContext).not.toContain("Stale fact");
        expect(result.systemMessage).not.toContain("\x1b[");
        expect(result.systemMessage).toContain("1 fresh · 2 stale · 1 without a file");
    });
});
