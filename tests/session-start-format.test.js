"use strict";

// Tests for the formatting side of hooks/session-start.js (rule 05, AAA): numbers, dates, the
// timeline, the console summary and the two-line app summary, in English (the suite's locale)
// and in Brazilian Portuguese (`KHALA_LANG: "pt-BR"`).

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

describe("session-start hook — formatting", () => {
    it("formats thousands with a dot separator (169821 → 169,821)", () => {
        expect(hook.formatNumber(169821)).toBe("169,821");
        expect(hook.formatNumber(0)).toBe("0");
        expect(hook.formatNumber("abc")).toBe("0");
    });

    it("formats the date in full (July 17, 2026)", () => {
        expect(hook.formatDateLong("2026-07-17T12:00:00.000Z")).toBe("July 17, 2026");
    });

    it("formats the time as 24h in the TZ time zone (the suite pins America/Sao_Paulo)", () => {
        // 12:30 UTC → 09:30 in America/Sao_Paulo (UTC-3).
        expect(hook.formatTime("2026-07-17T12:30:00.000Z")).toBe("09:30");
    });

    it("follows each person's TZ, so a global team sees local time", () => {
        // Arrange
        const tokyo = { ...process.env, TZ: "Asia/Tokyo" };

        // Act / Assert — 12:30 UTC → 21:30 in Tokyo (UTC+9)
        expect(hook.formatTime("2026-07-17T12:30:00.000Z", tokyo)).toBe("21:30");
    });

    it("ignores an invalid TZ and uses the machine zone", () => {
        // Arrange
        const { timeZoneOf } = require("../hooks/session-view");

        // Act / Assert
        expect(timeZoneOf({ TZ: "Not/AZone" })).toBeUndefined();
        expect(timeZoneOf({ TZ: "" })).toBeUndefined();
        expect(timeZoneOf({})).toBe(process.env.TZ);
        expect(timeZoneOf({ TZ: "Europe/Lisbon" })).toBe("Europe/Lisbon");
    });

    it("maps each real observation type to its own glyph", () => {
        expect(hook.markerFor("feature")).toBe("◆");
        expect(hook.markerFor("bugfix")).toBe("●");
        expect(hook.markerFor("refactor")).toBe("↻");
        expect(hook.markerFor("change")).toBe("✓");
        expect(hook.markerFor("security")).toBe("⚠");
        expect(hook.markerFor("decision")).toBe("⚖");
        expect(hook.markerFor("discovery")).toBe("○");
    });

    it("spells out the type label and falls back for unknown types", () => {
        expect(hook.typeLabel("bugfix")).toBe("Bugfix");
        expect(hook.typeLabel("security")).toBe("Security");
        // Unknown type: neutral glyph + the raw value itself (it never invents a label).
        expect(hook.markerFor("wat")).toBe("•");
        expect(hook.typeLabel("wat")).toBe("wat");
    });

    it("builds a legend from only the present types, in canonical order", () => {
        // decision/discovery/feature arrive out of order → legend in canonical order.
        const legend = hook.buildLegend(["decision", "discovery", "feature"]);
        expect(legend).toBe("Legend: ◆ Feature · ⚖ Decision · ○ Discovery");
        // No types → no legend (no noise).
        expect(hook.buildLegend([])).toBe("");
    });

    it("renders the timeline with a legend, date header and glyph+label items", () => {
        // Act
        const text = hook.formatTimeline([
            { id: "o1", type: "bugfix", title: "Fix trace", projectId: "checkout", createdAt: "2026-07-17T12:00:00.000Z" },
        ]);

        // Assert
        expect(text).toContain("Legend: ● Bugfix");
        expect(text).toContain("July 17, 2026");
        expect(text).toContain("▸ checkout"); // project sub-header
        expect(text).toContain("#1 09:00  ● Bugfix  Fix trace");
    });

    it("groups items by project within a date and numbers across the timeline", () => {
        // Act — two projects on the same day + distinct types.
        const text = hook.formatTimeline([
            { id: "o1", type: "feature", title: "New route", projectId: "core", createdAt: "2026-07-17T12:00:00Z" },
            { id: "o2", type: "change", title: "Tweak", projectId: "core", createdAt: "2026-07-17T11:00:00Z" },
            { id: "o3", type: "security", title: "Plug the hole", projectId: "checkout", createdAt: "2026-07-17T10:00:00Z" },
        ]);

        // Assert — legend with the 3 types, grouping by project, continuous numbering.
        expect(text).toContain("Legend: ◆ Feature · ✓ Change · ⚠ Security");
        expect(text).toContain("▸ core");
        expect(text).toContain("▸ checkout");
        expect(text).toContain("#1 09:00  ◆ Feature");
        expect(text).toContain("#2 08:00  ✓ Change");
        expect(text).toContain("#3 07:00  ⚠ Security  Plug the hole");
    });
});

describe("formatSummary — the person's summary, at claude-mem's level and with measured facts only", () => {
    const items = [
        { id: "o1", type: "feature", title: "New route", projectId: "core", createdAt: "2026-10-16T12:00:00Z" },
        { id: "o2", type: "discovery", title: "Store ID at Adyen", projectId: "checkout", createdAt: "2026-10-17T03:30:00Z" },
        { id: "o3", type: "change", title: "Tweak", projectId: "core", createdAt: "2026-10-15T12:00:00Z" },
    ];
    // 2026-10-19 19:40 in Brazil — fixed, so the header does not depend on the clock.
    const NOW = new Date("2026-10-19T22:40:00Z");

    // The content is checked without color; colors have their own cases at the end of the block.
    const plain = (obs, chars, projectId) => hook.formatSummary(obs, chars, projectId, { color: false, now: NOW });

    it("opens with the project, the time and a rule, like claude-mem's header", () => {
        const [first, second] = plain(items.slice(0, 1), 2527, "my-app").split("\n");
        expect(first).toBe("[my-app] Khala memory · 2026-10-19 19:40");
        expect(second).toBe("─".repeat(60));
    });

    it("says what it costs in the context", () => {
        const text = plain(items.slice(0, 1), 2527, "my-app");
        // Measured on 2026-10-18: 2,527 characters ≈ 720 tokens.
        expect(text).toMatch(/Loaded\s+1 observation · ~722 tokens in context/);
        expect(text).not.toContain("Projetos"); // a single project — the line would be noise
    });

    it("outside a project, falls back to the team memory and lists the projects", () => {
        const text = plain(items, 100, "");
        expect(text).toContain("[team] Khala memory");
        expect(text).toMatch(/Projects\s+core 2 · checkout 1/); // largest to smallest
    });

    it("shows the whole timeline to the person, with the cost of reading each item", () => {
        const withCost = items.map((obs, i) => ({ ...obs, tokens: 100 * (i + 1) }));
        const text = plain(withCost, 100, "");
        expect(text).toContain("October 17, 2026");
        expect(text).toMatch(/○ Discovery\s+Store ID at Adyen {2}\(~200t\)/);
        expect(text).toMatch(/New route {2}\(~100t\)/);
    });

    it("never shows the unmeasured 'economy' again", () => {
        // Until 2026-10-19: "Your savings: 971,800 tokens (58% reduction from reuse)" — a FIXED 600
        // tokens per source, which the benchmark refuted.
        const text = plain(items, 100);
        expect(text).not.toMatch(/saving|reduction|investment|%/i);
    });

    it("an empty memory says how it fills up, in one line under the header", () => {
        expect(plain([], 0, "my-app")).toBe(
            `[my-app] Khala memory · 2026-10-19 19:40\n${"─".repeat(60)}\nNo observations in this project yet — they come from sessions that touch files.`
        );
    });

    it("paints the console summary like claude-mem: cyan header, dim labels, green cost", () => {
        const text = hook.formatSummary(items.slice(0, 1), 2527, "my-app", { now: NOW });
        expect(text).toContain("\x1b[1m\x1b[36m[my-app] Khala memory · 2026-10-19 19:40\x1b[0m");
        expect(text).toContain("\x1b[2mLoaded   \x1b[0m"); // padded to the label column
        expect(text).toContain("\x1b[32m~722 tokens in context\x1b[0m");
        // Stripping the colors leaves exactly the uncolored text — color does not change the content.
        expect(text.replace(ANSI_CODES, "")).toBe(plain(items.slice(0, 1), 2527, "my-app"));
    });

    it("color: false leaves no escape code behind", () => {
        expect(plain(items, 100, "my-app")).not.toContain("\x1b[");
    });
});

describe("formatTimeline — the session request and the files, as in claude-mem", () => {
    const session = [
        { id: "a", type: "feature", title: "Colors in the summary", projectId: "khala", createdAt: "2026-10-19T19:00:00Z", sessionId: "s1", request: "Colorful summary", files: ["hooks/session-start.js", "hooks/README.md"] },
        { id: "b", type: "change", title: "Color test", projectId: "khala", createdAt: "2026-10-19T19:00:00Z", sessionId: "s1", request: "Colorful summary", files: ["api/tests/session-start-hook.test.js"] },
        { id: "c", type: "decision", title: "No savings on screen", projectId: "khala", createdAt: "2026-10-19T18:00:00Z", sessionId: "s0", request: "Measured facts only", files: [] },
    ];

    it("opens each session with what was asked, once", () => {
        const text = hook.formatTimeline(session);
        expect(text.match(/» Colorful summary/g)).toHaveLength(1);
        expect(text).toContain("» Measured facts only");
        expect(text.indexOf("» Colorful summary")).toBeLessThan(text.indexOf("Colors in the summary"));
    });

    it("groups items under the file they explain, counting the other files", () => {
        const text = hook.formatTimeline(session);
        expect(text).toContain("hooks/session-start.js +1");
        expect(text).toContain("api/tests/session-start-hook.test.js");
        expect(text).toMatch(/ general\n/); // the observation without a file falls under "general"
    });

    it("prints the time only when it changes", () => {
        const text = hook.formatTimeline(session);
        expect(text).toMatch(/#1 16:00/);
        expect(text).toMatch(/#2 {8}✓ Change/); // same time: a space in place of the time
        expect(text).toMatch(/#3 15:00/);
    });

    it("old observations, with no request nor files, keep the plain layout", () => {
        const text = hook.formatTimeline([{ id: "o", type: "bugfix", title: "X", projectId: "p", createdAt: "2026-10-19T19:00:00Z" }]);
        expect(text).not.toMatch(/»|general/);
        expect(text).toContain("    #1 16:00  ● Bugfix  X");
    });

    it("pads the numbers so #1 and #10 line up", () => {
        const ten = Array.from({ length: 10 }, (_, i) => ({ id: `o${i}`, type: "change", title: `T${i}`, projectId: "p", createdAt: "2026-10-19T19:00:00Z" }));
        const text = hook.formatTimeline(ten);
        expect(text).toContain("#1  16:00");
        expect(text).toContain("#10        ✓");
    });

    it("the model's timeline has neither colors nor per-item cost", () => {
        const text = hook.formatTimeline(session.map((obs) => ({ ...obs, tokens: 300 })));
        expect(text).not.toContain("\x1b[");
        expect(text).not.toMatch(/~300t/);
    });
});

describe("outside the terminal — the summary fits in two lines (desktop app and phone)", () => {
    const NOW = new Date("2026-10-19T22:40:00Z");
    const items = [
        { id: "o1", type: "feature", title: "Oldest", projectId: "core", createdAt: "2026-10-15T12:00:00Z", files: ["a.js"] },
        { id: "o2", type: "bugfix", title: "Newest", projectId: "core", createdAt: "2026-10-18T12:00:00Z", files: ["b.js"] },
        { id: "o3", type: "change", title: "Middle", projectId: "core", createdAt: "2026-10-17T12:00:00Z" },
        { id: "o4", type: "decision", title: "Very old", projectId: "core", createdAt: "2026-10-01T12:00:00Z" },
    ];

    it.each([
        [undefined, true],
        ["", true],
        ["cli", true],
        ["claude-desktop", false],
        ["claude-vscode", false],
        ["sdk-ts", false],
    ])("CLAUDE_CODE_ENTRYPOINT=%p → terminal? %p", (entrypoint, expected) => {
        expect(hook.isTerminal({ CLAUDE_CODE_ENTRYPOINT: entrypoint })).toBe(expected);
    });

    it("two plain lines: the count, what reached the model, and the three most recent titles", () => {
        // Act
        const text = hook.formatAppSummary(items, 2527, "khala");

        // Assert
        expect(text).toBe("Khala · khala · 4 observations · ~722 tokens in context\nRecent: Newest · Middle · Oldest");
        expect(text).not.toMatch(/─|Legend|Loaded/);
        expect(text).not.toMatch(ANSI_CODES);
    });

    it("says 'nothing in context' when nothing went to the model, and counts the stale ones only when there are any", () => {
        const freshness = { counts: { fresh: 1, stale: 2, unverifiable: 1 } };
        expect(hook.formatAppSummary(items.slice(0, 1), 0, "khala", { freshness }).split("\n")[0]).toBe(
            "Khala · khala · 1 observation · 2 stale · nothing in context"
        );
        const none = { counts: { fresh: 1, stale: 0, unverifiable: 0 } };
        expect(hook.formatAppSummary(items.slice(0, 1), 0, "khala", { freshness: none })).not.toContain("stale");
    });

    it("an empty memory is one line, for the project or for the team", () => {
        expect(hook.formatAppSummary([], 0, "khala")).toBe("Khala · khala · no observations yet in this project");
        expect(hook.formatAppSummary([], 0, "")).toBe("Khala · team · no observations yet in the team");
    });

    it("with the API down, says the copy is local and from when", () => {
        const text = hook.formatAppSummary(items.slice(0, 1), 0, "khala", { offline: { savedAt: "2026-10-19T15:00:00Z" } });
        expect(text.split("\n")[0]).toBe("Khala · khala · offline, local copy from 2026-10-19 12:00 · 1 observation · nothing in context");
    });

    it("an unreadable saved date drops only the date, never the summary", () => {
        const text = hook.formatAppSummary(items.slice(0, 1), 0, "khala", { offline: { savedAt: "not a date" } });
        expect(text.split("\n")[0]).toBe("Khala · khala · offline, local copy · 1 observation · nothing in context");
    });

    it("a title with line breaks stays on one line — the summary never grows a third balloon", () => {
        const broken = [{ ...items[0], title: "First line\nsecond   line" }];
        const text = hook.formatAppSummary(broken, 0, "khala");
        expect(text.split("\n")).toHaveLength(2);
        expect(text.split("\n")[1]).toBe("Recent: First line second line");
    });

    it("cuts a long title with an ellipsis instead of wrapping the line", () => {
        const long = [{ ...items[0], title: "x".repeat(80) }];
        const recent = hook.formatAppSummary(long, 0, "khala").split("\n")[1];
        expect(recent).toBe(`Recent: ${"x".repeat(59)}…`);
    });

    it("hookOutput with terminal: false swaps only the person's summary — the model gets the same context", () => {
        const opts = { color: true, now: NOW, mode: "compact", root: "/repo", stat: FRESH_STAT };
        const app = hook.hookOutput({ observations: items }, "khala", { ...opts, terminal: false });
        const term = hook.hookOutput({ observations: items }, "khala", opts);

        expect(app.systemMessage.split("\n")).toHaveLength(2);
        expect(app.systemMessage).not.toContain("\x1b[");
        expect(term.systemMessage).toContain("─".repeat(60));
        expect(app.hookSpecificOutput).toEqual(term.hookSpecificOutput);
    });

    it("run in the desktop app prints the two-line summary; in the terminal, the full one", async () => {
        const digest = { observations: items };
        global.fetch = jest.fn().mockResolvedValue({ ok: true, status: 200, json: async () => digest });
        const app = { write: jest.fn() };
        const term = { write: jest.fn() };

        try {
            await hook.run({ KHALA_API_KEY: "p4f_live_abc", CLAUDE_CODE_ENTRYPOINT: "claude-desktop" }, app, { input: "{}" });
            await hook.run({ KHALA_API_KEY: "p4f_live_abc", CLAUDE_CODE_ENTRYPOINT: "cli" }, term, { input: "{}" });
        } finally {
            delete global.fetch;
        }

        expect(JSON.parse(app.write.mock.calls[0][0]).systemMessage).toMatch(/^Khala · .+ · 4 observations · .+\nRecent: Newest · /);
        expect(JSON.parse(term.write.mock.calls[0][0]).systemMessage).toContain("Loaded");
    });
});


describe("session-start hook — Brazilian Portuguese (KHALA_LANG=pt-BR)", () => {
    const PT = { KHALA_LANG: "pt-BR" };
    const NOW = new Date("2026-10-19T22:40:00Z");
    const items = [
        { id: "o1", type: "feature", title: "Nova rota", projectId: "core", createdAt: "2026-10-16T12:00:00Z", files: ["a.js"] },
        { id: "o2", type: "bugfix", title: "Corrige trace", projectId: "core", createdAt: "2026-10-17T12:00:00Z" },
    ];

    it("formats numbers and dates the Brazilian way", () => {
        // Arrange / Act / Assert
        expect(hook.formatNumber(169821, PT)).toBe("169.821");
        expect(hook.formatDateLong("2026-07-17T12:00:00.000Z", PT)).toBe("17 de julho de 2026");
        expect(hook.formatTime("2026-07-17T12:30:00.000Z", PT)).toBe("09:30");
    });

    it("spells out the type labels and the legend in Portuguese", () => {
        // Arrange / Act / Assert
        expect(hook.typeLabel("bugfix", PT)).toBe("Correção");
        expect(hook.typeLabel("security", PT)).toBe("Segurança");
        expect(hook.buildLegend(["decision", "discovery", "feature"], PT)).toBe("Legenda: ◆ Feature · ⚖ Decisão · ○ Descoberta");
    });

    it("renders the timeline in Portuguese", () => {
        // Arrange — same day and project, one item with a file and one without
        const sameDay = items.map((obs) => ({ ...obs, createdAt: "2026-10-17T12:00:00Z" }));

        // Act
        const text = hook.formatTimeline(sameDay, { env: PT });

        // Assert
        expect(text).toContain("Legenda: ◆ Feature · ● Correção");
        expect(text).toContain("17 de outubro de 2026");
        expect(text).toMatch(/● Correção\s+Corrige trace/);
        expect(text).toMatch(/\n {4}geral\n/); // the observation without a file falls under "geral"
    });

    it("writes the console summary in Portuguese, with the Brazilian date stamp", () => {
        // Act
        const text = hook.formatSummary(items, 2527, "meu-app", { color: false, now: NOW, env: PT });

        // Assert
        expect(text.split("\n")[0]).toBe("[meu-app] memória do Khala · 19/10/2026 19:40");
        expect(text).toMatch(/Carregado\s+2 observações · ~722 tokens no contexto/);
        expect(text).toMatch(/Buscar\s+peça ao Claude para procurar na memória \(search_memory\)/);
    });

    it("says nothing went to the model, and that the memory is empty, in Portuguese", () => {
        // Arrange / Act
        const none = hook.formatSummary(items, 0, "meu-app", { color: false, now: NOW, env: PT });
        const empty = hook.formatSummary([], 0, "", { color: false, now: NOW, env: PT });

        // Assert
        expect(none).toMatch(/nada no contexto do modelo/);
        expect(empty).toContain("[time] memória do Khala");
        expect(empty).toContain("Ainda sem observações no time — elas nascem das sessões que mexem em arquivo.");
    });

    it("shows the offline banner and the freshness counts in Portuguese", () => {
        // Arrange
        const freshness = { counts: { fresh: 1, stale: 2, unverifiable: 1 }, statuses: new Map() };

        // Act
        const text = hook.formatSummary(items, 100, "meu-app", { color: false, now: NOW, env: PT, freshness, offline: { savedAt: "2026-11-02T15:00:00.000Z" } });

        // Assert
        expect(text).toMatch(/Khala fora do ar · cópia local de 2 de novembro de 2026, 12:00/);
        expect(text).toContain("1 fresca · 2 desatualizadas · 1 sem arquivo");
    });

    it("writes the two-line app summary in Portuguese", () => {
        // Arrange
        const freshness = { counts: { fresh: 1, stale: 1, unverifiable: 0 } };
        const offline = { savedAt: "2026-10-19T15:00:00Z" };

        // Act
        const text = hook.formatAppSummary(items, 0, "khala", { freshness, offline, env: PT });
        const empty = hook.formatAppSummary([], 0, "", { env: PT });

        // Assert
        expect(text).toBe(
            "Khala · khala · fora do ar, cópia local de 19/10/2026 12:00 · 2 observações · 1 desatualizada · nada no contexto\nRecentes: Corrige trace · Nova rota"
        );
        expect(empty).toBe("Khala · time · ainda sem observações no time");
    });

    it("hookOutput takes the person's locale from env, while the model context stays English", () => {
        // Arrange
        const withFile = [{ ...items[0], files: ["a.js"] }];
        const options = { color: false, now: NOW, mode: "compact", root: "/repo", stat: FRESH_STAT, env: PT };

        // Act
        const out = hook.hookOutput({ observations: withFile }, "khala", options);

        // Assert
        expect(out.systemMessage).toContain("memória do Khala");
        expect(out.hookSpecificOutput.additionalContext).toContain("EVIDENCE, not fact");
        expect(out.hookSpecificOutput.additionalContext).not.toMatch(/memória|EVIDÊNCIA/);
    });
});
