"use strict";

// client-version tests (rule 05, AAA). Every API call names the plugin build that makes it
// (`x-khala-client: khala-plugin/<version>`), from the manifest; never a guess.

const { HEADER, AGENT_ENV, pluginVersion, isNewer, clientHeader, agentOf } = require("../hooks/client-version");
const manifest = require("../.claude-plugin/plugin.json");

describe("client-version", () => {
    it("names the build from the manifest and, in a Claude Code hook, the agent claude-code", () => {
        // Act / Assert
        expect(clientHeader({})).toEqual({ [HEADER]: `khala-plugin/${manifest.version} (claude-code)` });
        expect(HEADER).toBe("x-khala-client");
    });

    it.each([
        ["antigravity", "antigravity"],
        ["codex", "codex"],
        ["copilot", "copilot"],
        ["devin", "devin"],
        ["grok", "grok-build"],
        ["grok-tui", "grok-build"],
        ["openclaw", "openclaw"],
    ])("run by agent-hook.js --agent %s: the header names %s, the id the Connect page checks", (adapter, id) => {
        // Act / Assert
        expect(agentOf({ [AGENT_ENV]: adapter })).toBe(id);
        expect(clientHeader({ [AGENT_ENV]: adapter })[HEADER]).toBe(`khala-plugin/${manifest.version} (${id})`);
    });

    it("every adapter the plugin ships has an agent id (a new one cannot go out unnamed)", () => {
        // Act / Assert
        for (const adapter of Object.keys(require("../hooks/agents"))) {
            expect(agentOf({ [AGENT_ENV]: adapter })).toMatch(/^[a-z][a-z-]+$/);
        }
    });

    it("an adapter it does not know: the build alone, never a guessed agent", () => {
        // Act / Assert
        expect(agentOf({ [AGENT_ENV]: "evil" })).toBeNull();
        expect(clientHeader({ [AGENT_ENV]: "evil" })[HEADER]).toBe(`khala-plugin/${manifest.version}`);
    });

    it("reads an x.y.z version", () => {
        // Act / Assert
        expect(pluginVersion(() => JSON.stringify({ version: "1.2.3" }))).toBe("1.2.3");
    });

    it.each([
        ["no version", JSON.stringify({ name: "khala" })],
        ["not x.y.z", JSON.stringify({ version: "1.2.3; rm -rf" })],
        ["not a string", JSON.stringify({ version: 7 })],
        ["broken JSON", "{"],
    ])("%s → no version, so no header (never a guess)", (_case, text) => {
        // Act / Assert
        expect(pluginVersion(() => text)).toBeNull();
    });

    it("a manifest that cannot be read → no version", () => {
        // Act / Assert
        expect(
            pluginVersion(() => {
                throw new Error("ENOENT");
            })
        ).toBeNull();
    });

    it.each([
        ["0.15.0", "0.9.0", true],
        ["0.9.0", "0.15.0", false],
        ["1.0.0", "0.99.99", true],
        ["0.15.10", "0.15.9", true],
        ["0.15.0", "0.15.0", false],
        ["0.15", "0.14.0", false],
        ["0.15.0", null, false],
    ])("isNewer(%s, %s) is %s: numbers are compared, not text", (head, base, expected) => {
        expect(isNewer(head, base)).toBe(expected);
    });
});
