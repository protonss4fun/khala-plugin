"use strict";

// Tests of what counts as a configured value (rule 05, AAA). The plugin has no options since
// 0.7.3, so a `CLAUDE_PLUGIN_OPTION_*` left in the environment must not feed the credential.

const { configuredValue, dropUnresolvedPlaceholders } = require("../hooks/env-values");
const { loadEnvFallback } = require("../hooks/env-fallback");

describe("env-values — configuredValue", () => {
    it("trims a real value", () => {
        // Act + Assert
        expect(configuredValue("  p4f_live_x  ")).toBe("p4f_live_x");
    });

    it.each([
        ["an empty string", ""],
        ["only spaces", "   "],
        ["a raw placeholder", "${KHALA_API_KEY}"],
        ["a non-string", 42],
        ["undefined", undefined],
    ])("treats %s as absent", (_label, value) => {
        // Act + Assert
        expect(configuredValue(value)).toBeUndefined();
    });
});

describe("env-values — the old plugin options", () => {
    it("ignores a leftover CLAUDE_PLUGIN_OPTION_API_KEY: it never becomes KHALA_API_KEY", () => {
        // Arrange
        const env = { CLAUDE_PLUGIN_OPTION_API_KEY: "p4f_live_opt", CLAUDE_PLUGIN_OPTION_URL: "https://khala.example" };

        // Act — no files to fall back on
        loadEnvFallback(env, []);

        // Assert
        expect(env.KHALA_API_KEY).toBeUndefined();
        expect(env.KHALA_URL).toBeUndefined();
    });

    it("leaves the old option variables alone when dropping placeholders", () => {
        // Arrange
        const env = { CLAUDE_PLUGIN_OPTION_API_KEY: "${user_config.api_key}" };

        // Act
        dropUnresolvedPlaceholders(env);

        // Assert — not a variable the plugin reads any more
        expect(env).toEqual({ CLAUDE_PLUGIN_OPTION_API_KEY: "${user_config.api_key}" });
    });
});
