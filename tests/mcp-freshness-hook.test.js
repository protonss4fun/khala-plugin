"use strict";

// Tests for the freshness check on the MCP tools (rule 05, AAA). The promise: a fact of this
// project whose files changed after it was written never reaches the model through
// `search_memory` or `get_context`; everything the hook cannot judge passes as served.

const hook = require("../hooks/mcp-freshness");

const ENV = { KHALA_PROJECT: "khala", CLAUDE_PROJECT_DIR: "/repo" };
const CREATED = "2026-11-30T12:00:00Z";
const BEFORE = Date.parse("2026-11-30T10:00:00Z");
const AFTER = Date.parse("2026-12-01T10:00:00Z");
const SEARCH_TOOL = "mcp__plugin_khala_khala__search_memory";
const CONTEXT_TOOL = "mcp__plugin_khala_khala__get_context";

const fact = (id, file, extra = {}) => ({
    id, kind: "observation", projectId: "khala", title: id, text: `fact ${id}`, filesRead: [file], createdAt: CREATED, ...extra,
});

/** `stat` over a fake disk: a path missing from `mtimes` does not exist. */
const statOf = (mtimes) => (p) => {
    if (!(p in mtimes)) throw new Error("ENOENT");
    return { mtimeMs: mtimes[p] };
};

/** Runs the hook on a tool answer and returns what it wrote (parsed), or null when it stayed quiet. */
async function runHook({ tool = SEARCH_TOOL, result, response, mtimes = {}, env = ENV, input, repoRoot = null, cwd = "/repo/api" } = {}) {
    const out = { data: "", write(text) { this.data += text; } };
    const toolResponse = response !== undefined ? response : [{ type: "text", text: JSON.stringify(result) }];
    const event = { hook_event_name: "PostToolUse", tool_name: tool, tool_response: toolResponse, cwd };
    const deps = { input: input !== undefined ? input : JSON.stringify(event), stat: statOf(mtimes), findRepoRoot: () => repoRoot };
    await hook.run(env, out, deps);
    return out.data ? JSON.parse(out.data) : null;
}

/** The tool result the model will see, read back from `updatedMCPToolOutput`. */
const seenByModel = (output) => JSON.parse(hook.responseText(output.hookSpecificOutput.updatedMCPToolOutput));

describe("mcp-freshness — search_memory", () => {
    it("takes out the fact whose file changed after it and keeps the rest, saying how many left", async () => {
        // Arrange
        const result = {
            data: [
                fact("fresh", "api/a.js"),
                fact("stale", "api/b.js"),
                { id: "code", kind: "code", projectId: "khala", path: "api/b.js", text: "snippet" },
                fact("other-project", "api/b.js", { projectId: "payments" }),
                fact("no-files", "x", { filesRead: [] }),
            ],
            pagination: { limit: 25, offset: 0, count: 5, total: 5 },
        };
        const mtimes = { "/repo/api/a.js": BEFORE, "/repo/api/b.js": AFTER };

        // Act
        const output = await runHook({ result, mtimes });

        // Assert
        expect(output.hookSpecificOutput.hookEventName).toBe("PostToolUse");
        const seen = seenByModel(output);
        expect(seen.data.map((item) => item.id)).toEqual(["fresh", "code", "other-project", "no-files"]);
        expect(seen.pagination).toEqual({ limit: 25, offset: 0, count: 4, total: 5 });
        expect(seen.staleOmitted).toBe(1);
        expect(seen.freshnessNotice).toContain("1 memory fact(s) left out");
    });

    it("treats a cited file that vanished as a change", async () => {
        // Arrange
        const result = { data: [fact("gone", "api/deleted.js")], pagination: { count: 1 } };

        // Act
        const output = await runHook({ result, mtimes: {} });

        // Assert
        expect(seenByModel(output).data).toEqual([]);
    });

    it("stays quiet when every fact of the project is fresh", async () => {
        // Arrange
        const result = { data: [fact("fresh", "api/a.js")], pagination: { count: 1 } };

        // Act
        const output = await runHook({ result, mtimes: { "/repo/api/a.js": BEFORE } });

        // Assert
        expect(output).toBeNull();
    });
});

describe("mcp-freshness — get_context", () => {
    const blockOf = (id) => `## [observation] ${id}\nobservation (score 0.90)\n\nfact ${id}`;

    it("takes the stale source and its block out of the context and recounts the tokens", async () => {
        // Arrange
        const result = {
            context: [blockOf("fresh"), blockOf("stale")].join("\n\n---\n\n"),
            sources: [fact("fresh", "api/a.js"), fact("stale", "api/b.js")],
            count: 2,
            contextTokens: 99,
            baselineTokens: 40,
        };
        const mtimes = { "/repo/api/a.js": BEFORE, "/repo/api/b.js": AFTER };

        // Act
        const output = await runHook({ tool: CONTEXT_TOOL, result, mtimes });

        // Assert
        const seen = seenByModel(output);
        expect(seen.context).toBe(blockOf("fresh"));
        expect(seen.sources.map((s) => s.id)).toEqual(["fresh"]);
        expect(seen.count).toBe(1);
        expect(seen.contextTokens).toBe(Math.ceil(blockOf("fresh").length / 4));
        expect(seen.staleOmitted).toBe(1);
    });

    it("drops the whole block when it cannot be cut source by source", async () => {
        // Arrange — the fresh fact's text carries the separator, so the blocks outnumber the sources
        const result = {
            context: [blockOf("fresh"), "a rule", blockOf("stale")].join("\n\n---\n\n"),
            sources: [fact("fresh", "api/a.js"), fact("stale", "api/b.js")],
            count: 2,
        };
        const mtimes = { "/repo/api/a.js": BEFORE, "/repo/api/b.js": AFTER };

        // Act
        const output = await runHook({ tool: CONTEXT_TOOL, result, mtimes });

        // Assert
        const seen = seenByModel(output);
        expect(seen.context).toBe("");
        expect(seen.contextTokens).toBe(0);
        expect(seen.freshnessNotice).toContain("Call search_memory");
    });

    it("cuts the block of the API's recorded response (the contract fixture)", async () => {
        // Arrange — the observation of the fixture cites api/utils/client-ip.js, changed after it
        const result = require("./fixtures/context-response.json");
        const mtimes = { "/repo/api/utils/client-ip.js": AFTER, "/repo/api/server.js": BEFORE };

        // Act
        const output = await runHook({ tool: CONTEXT_TOOL, result, mtimes });

        // Assert
        const seen = seenByModel(output);
        // the team document (teamdoc) cites no repository file, so nothing judges it: it stays
        expect(seen.sources.map((s) => s.id)).toEqual(["c1", "t1"]);
        expect(seen.context).toContain("conta o hop da direita");
        expect(seen.context).toContain("estorno parcial em até 7 dias");
        expect(seen.context).not.toContain("Cloud Run");
    });

    it("judges nothing when an older API sends sources without files", async () => {
        // Arrange
        const result = { context: blockOf("old"), sources: [{ id: "old", kind: "observation", projectId: "khala" }], count: 1 };

        // Act
        const output = await runHook({ tool: CONTEXT_TOOL, result });

        // Assert
        expect(output).toBeNull();
    });
});

describe("mcp-freshness — the shape of the answer", () => {
    const result = { data: [fact("stale", "api/b.js")], pagination: { count: 1 } };
    const mtimes = { "/repo/api/b.js": AFTER };

    it("keeps an object answer an object, with its other fields", async () => {
        // Arrange
        const response = { content: [{ type: "text", text: JSON.stringify(result) }], isError: false };

        // Act
        const output = await runHook({ response, mtimes });

        // Assert
        const updated = output.hookSpecificOutput.updatedMCPToolOutput;
        expect(updated.isError).toBe(false);
        expect(JSON.parse(updated.content[0].text).data).toEqual([]);
    });

    it("puts the notice before the facts, so an agent that cuts a long answer keeps it", async () => {
        // Arrange
        const context = { context: `## [observation] stale\n\nfact stale`, sources: [fact("stale", "api/b.js")], count: 1 };

        // Act
        const search = await runHook({ response: JSON.stringify(result), mtimes });
        const ctx = await runHook({ tool: CONTEXT_TOOL, response: JSON.stringify(context), mtimes });

        // Assert
        expect(Object.keys(JSON.parse(search.hookSpecificOutput.updatedMCPToolOutput)).slice(0, 2)).toEqual(["staleOmitted", "freshnessNotice"]);
        expect(Object.keys(JSON.parse(ctx.hookSpecificOutput.updatedMCPToolOutput)).slice(0, 2)).toEqual(["staleOmitted", "freshnessNotice"]);
    });

    it("keeps its own notice when the server sends fields of the same name", async () => {
        // Act
        const output = await runHook({ response: JSON.stringify({ ...result, staleOmitted: 0, freshnessNotice: "server" }), mtimes });

        // Assert
        const seen = JSON.parse(output.hookSpecificOutput.updatedMCPToolOutput);
        expect(seen.staleOmitted).toBe(1);
        expect(seen.freshnessNotice).toMatch(/^1 memory fact\(s\) left out/);
        expect(Object.keys(seen).slice(0, 2)).toEqual(["staleOmitted", "freshnessNotice"]);
    });

    it("keeps a string answer a string", async () => {
        // Act
        const output = await runHook({ response: JSON.stringify(result), mtimes });

        // Assert
        expect(JSON.parse(output.hookSpecificOutput.updatedMCPToolOutput).data).toEqual([]);
    });
});

describe("mcp-freshness — when it leaves the answer alone", () => {
    it("ignores a tool error message, which is not JSON", async () => {
        // Act
        const output = await runHook({ response: [{ type: "text", text: "Field 'query' is required." }] });

        // Assert
        expect(output).toBeNull();
    });

    it("ignores any other tool", async () => {
        // Act
        const output = await runHook({
            tool: "mcp__plugin_khala_khala__list_observations",
            result: { data: [fact("stale", "api/b.js")] },
            mtimes: { "/repo/api/b.js": AFTER },
        });

        // Assert
        expect(output).toBeNull();
    });

    const staleAnswer = { result: { data: [fact("stale", "api/b.js")] }, mtimes: { "/repo/api/b.js": AFTER } };

    it("stays quiet without a project root", async () => {
        // Act — the same stale fact the other tests take out, with no root to read it from
        const output = await runHook({ ...staleAnswer, env: { KHALA_PROJECT: "khala" }, cwd: null });

        // Assert
        expect(output).toBeNull();
    });

    it("stays quiet when the session was opened below the repository root", async () => {
        // Act — the fact's path may be relative to /repo, so read from /repo/api it would look vanished
        const output = await runHook({ ...staleAnswer, env: { KHALA_PROJECT: "khala" }, cwd: "/repo/api", repoRoot: "/repo" });

        // Assert
        expect(output).toBeNull();
    });

    it("ignores the same tool names on another MCP server", async () => {
        // Act
        const output = await runHook({ ...staleAnswer, tool: "mcp__other__search_memory" });

        // Assert
        expect(output).toBeNull();
    });

    it("never throws on input that is not JSON", async () => {
        // Act + Assert
        await expect(runHook({ input: "not json" })).resolves.toBeNull();
    });
});

describe("mcp-freshness — registration in the plugin's hooks.json", () => {
    const manifest = require("../hooks/hooks.json");
    const entry = manifest.hooks.PostToolUse.find((e) => e.hooks.some((h) => h.command.includes("mcp-freshness.js")));

    it("runs on both query tools of the khala server, and nothing else", () => {
        // Arrange
        const matcher = new RegExp(`^(?:${entry.matcher})$`);

        // Act + Assert
        expect(matcher.test(SEARCH_TOOL)).toBe(true);
        expect(matcher.test(CONTEXT_TOOL)).toBe(true);
        expect(matcher.test("mcp__khala__search_memory")).toBe(true);
        expect(matcher.test("mcp__other__search_memory")).toBe(false);
        expect(matcher.test("mcp__plugin_khala_khala__list_observations")).toBe(false);
        expect(matcher.test("Bash")).toBe(false);
    });
});
