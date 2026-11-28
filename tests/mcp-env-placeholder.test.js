"use strict";

// Regression for the bug "MCP does not connect without KHALA_* in the environment" (rule 05, AAA).
// It uses the REAL client and tools (no client mock): Claude Code hands the MCP server the raw
// text `${KHALA_URL}`/`${KHALA_API_KEY}`, and the tool returned
// "Failed to parse URL from ${KHALA_URL}/me" instead of asking for the login.

const fs = require("node:fs");

const { getConfig, DEFAULT_URL } = require("../mcp/client");
const { createTools, NO_API_KEY_MESSAGE } = require("../mcp/tools");

/** What `plugin.json` delivers when nothing is configured in Claude Code. */
function unresolvedEnv() {
    return {
        KHALA_URL: "${KHALA_URL}",
        KHALA_API_KEY: "${KHALA_API_KEY}",
        CLAUDE_PLUGIN_OPTION_API_KEY: "${user_config.api_key}",
        CLAUDE_PLUGIN_OPTION_URL: "${user_config.url}",
    };
}

/** No readable `.env`: neither the project's nor the plugin root's. */
function withoutEnvFiles() {
    return jest.spyOn(fs, "readFileSync").mockImplementation(() => {
        throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
    });
}

afterEach(() => {
    jest.restoreAllMocks();
});

describe("MCP with unresolved ${...} placeholders", () => {
    it("getConfig falls back to DEFAULT_URL instead of the raw ${KHALA_URL}", () => {
        // Arrange
        withoutEnvFiles();

        // Act
        const config = getConfig(unresolvedEnv());

        // Assert
        expect(config).toEqual({ url: DEFAULT_URL, apiKey: null, project: undefined, strict: false });
    });

    it("getConfig reads the api-key from the .env when the environment only has the placeholder", () => {
        // Arrange
        jest.spyOn(fs, "readFileSync").mockReturnValue("KHALA_API_KEY=p4f_live_dotenv\n");

        // Act
        const config = getConfig(unresolvedEnv());

        // Assert
        expect(config).toEqual({ url: DEFAULT_URL, apiKey: "p4f_live_dotenv", project: undefined, strict: false });
    });

    it("dev_status asks for /khala:login and never calls the network with a broken URL", async () => {
        // Arrange
        withoutEnvFiles();
        const fetchImpl = jest.fn();
        const tools = createTools({ env: unresolvedEnv(), fetchImpl });

        // Act
        const result = await tools.dev_status({});

        // Assert
        expect(result.isError).toBe(true);
        expect(result.content[0].text).toContain(NO_API_KEY_MESSAGE);
        expect(result.content[0].text).toContain("/khala:login");
        expect(result.content[0].text).not.toContain("parse URL");
        expect(fetchImpl).not.toHaveBeenCalled();
    });
});

describe("MCP with the empty defaults of plugin.json (${KHALA_API_KEY:-})", () => {
    /** What Claude Code delivers when KHALA_* is not in the shell: an empty string. */
    const emptyEnv = () => ({ KHALA_URL: "", KHALA_API_KEY: "" });

    it("getConfig reads the machine credential when the environment only has empty strings", () => {
        // Arrange
        jest.spyOn(fs, "readFileSync").mockImplementation((file) => {
            if (String(file) === process.env.KHALA_CREDENTIALS_FILE)
                return "KHALA_URL=http://khala.local:5001\nKHALA_API_KEY=p4f_live_machine\n";
            throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
        });

        // Act
        const config = getConfig(emptyEnv());

        // Assert
        expect(config).toEqual({ url: "http://khala.local:5001", apiKey: "p4f_live_machine", project: undefined, strict: false });
    });

    it("dev_status asks for /khala:login when nothing is configured anywhere", async () => {
        // Arrange
        withoutEnvFiles();
        const fetchImpl = jest.fn();
        const tools = createTools({ env: emptyEnv(), fetchImpl });

        // Act
        const result = await tools.dev_status({});

        // Assert
        expect(result.isError).toBe(true);
        expect(result.content[0].text).toContain(NO_API_KEY_MESSAGE);
        expect(fetchImpl).not.toHaveBeenCalled();
    });
});
