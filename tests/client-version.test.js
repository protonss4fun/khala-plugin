"use strict";

// client-version tests (rule 05, AAA). Every API call names the plugin build that makes it
// (`x-khala-client: khala-plugin/<version>`), from the manifest; never a guess.

const { HEADER, pluginVersion, clientHeader } = require("../hooks/client-version");
const manifest = require("../.claude-plugin/plugin.json");

describe("client-version", () => {
    it("names the build from the manifest the plugin ships with", () => {
        // Act / Assert
        expect(clientHeader()).toEqual({ [HEADER]: `khala-plugin/${manifest.version}` });
        expect(HEADER).toBe("x-khala-client");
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
});
