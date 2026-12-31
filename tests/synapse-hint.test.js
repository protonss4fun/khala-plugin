"use strict";

// The reminder to record an inferred link (hooks/synapse-hint.js; rule 05, AAA): its text and when it
// is left out. Where it goes in the session start is in doc-offer.test.js and session-start-hook.test.js.

const { synapseHint } = require("../hooks/synapse-hint");

describe("synapse-hint", () => {
    it("names the tool, the keys, the proof and the test, in one stable paragraph", () => {
        // Act
        const text = synapseHint("shop");

        // Assert
        expect(text).toContain("record_synapse");
        expect(text).toContain("file:<projectId>:<path>");
        expect(text).toMatch(/code naming the indexed file/);
        expect(text).toMatch(/test naming the test file/);
        expect(text).toMatch(/starts as a hypothesis/);
        expect(text.split("\n")).toHaveLength(1);
        expect(synapseHint("other")).toBe(text);
    });

    it.each([null, undefined, ""])("is left out without a project (%p)", (projectId) => {
        expect(synapseHint(projectId)).toBe("");
    });

    it("is left out when the API says the project has no indexed file: every link would be refused", () => {
        expect(synapseHint("shop", { hasIndexedFiles: false })).toBe("");
    });

    it.each([true, undefined])("stays when it has one, or when the API does not say (%p)", (hasIndexedFiles) => {
        expect(synapseHint("shop", { hasIndexedFiles })).toBe(synapseHint("shop"));
    });

    it("is left out when the API says this person's links would be refused", () => {
        expect(synapseHint("shop", { mayReport: false })).toBe("");
    });

    it.each([true, null, undefined])("stays when they are accepted, or when the API did not say (%p)", (mayReport) => {
        expect(synapseHint("shop", { mayReport })).toBe(synapseHint("shop"));
    });
});
