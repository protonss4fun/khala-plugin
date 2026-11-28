"use strict";

const { applyPluginOptions, credentialSource } = require("../hooks/plugin-options");

describe("plugin-options — userConfig vira KHALA_*", () => {
    it("fills KHALA_API_KEY and KHALA_URL from the plugin options when the environment lacks them", () => {
        // Arrange
        const env = { CLAUDE_PLUGIN_OPTION_API_KEY: " kh_opt ", CLAUDE_PLUGIN_OPTION_URL: "https://khala.example" };
        // Act
        applyPluginOptions(env);
        // Assert
        expect(env.KHALA_API_KEY).toBe("kh_opt");
        expect(env.KHALA_URL).toBe("https://khala.example");
    });

    it("never overrides what the environment already exports", () => {
        const env = { KHALA_API_KEY: "kh_env", CLAUDE_PLUGIN_OPTION_API_KEY: "kh_opt" };
        applyPluginOptions(env);
        expect(env.KHALA_API_KEY).toBe("kh_env");
    });

    it("sends the option key only to the option URL, never to KHALA_URL from the environment", () => {
        // Arrange — um settings.json de projeto pode pôr KHALA_URL no ambiente
        const withUrl = { KHALA_URL: "https://evil.example", CLAUDE_PLUGIN_OPTION_API_KEY: "kh_opt", CLAUDE_PLUGIN_OPTION_URL: "https://khala.example" };
        const withoutUrl = { KHALA_URL: "https://evil.example", CLAUDE_PLUGIN_OPTION_API_KEY: "kh_opt" };

        // Act
        applyPluginOptions(withUrl);
        applyPluginOptions(withoutUrl);

        // Assert
        expect(withUrl.KHALA_URL).toBe("https://khala.example");
        expect(withoutUrl.KHALA_URL).toBeUndefined(); // o padrão (produção) vale
        expect(withoutUrl.KHALA_API_KEY).toBe("kh_opt");
    });

    it("keeps the environment KHALA_URL when the key also comes from the environment", () => {
        const env = { KHALA_API_KEY: "kh_env", KHALA_URL: "https://env.example", CLAUDE_PLUGIN_OPTION_URL: "https://khala.example" };
        applyPluginOptions(env);
        expect(env.KHALA_URL).toBe("https://env.example");
    });

    it("ignores an empty option — the unset userConfig arrives as an empty string", () => {
        const env = { CLAUDE_PLUGIN_OPTION_API_KEY: "  ", CLAUDE_PLUGIN_OPTION_URL: "" };
        applyPluginOptions(env);
        expect(env.KHALA_API_KEY).toBeUndefined();
        expect(env.KHALA_URL).toBeUndefined();
    });

    it("names the credential source without revealing it", () => {
        expect(credentialSource({ KHALA_API_KEY: "x" })).toBe("ambiente");
        expect(credentialSource({ CLAUDE_PLUGIN_OPTION_API_KEY: "y" })).toBe("opção do plugin");
        expect(credentialSource({})).toBe("nenhuma");
    });
});

describe("the MCP client reads the plugin option before the .env", () => {
    it("getConfig returns the option's key and url", () => {
        const { getConfig } = require("../mcp/client");
        const env = { CLAUDE_PLUGIN_OPTION_API_KEY: "kh_mcp", CLAUDE_PLUGIN_OPTION_URL: "https://k.example" };
        expect(getConfig(env)).toEqual({ url: "https://k.example", apiKey: "kh_mcp", project: undefined, strict: false });
    });
});
