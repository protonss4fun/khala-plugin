"use strict";

// Contract of GET /context/session-start with the API: the fixture is a copy of the API's own
// (`api/tests/fixtures/session-start-response.json`). If the API changes the shape, this fails.

const hook = require("../hooks/session-start");
const fixture = require("./fixtures/session-start-response.json");

describe("session-start contract", () => {
    it("carries projectAccess with one of the three known values", () => {
        // Arrange / Act / Assert
        expect(["open", "member", "none"]).toContain(fixture.projectAccess);
    });

    it("unwrapDigest reads the observations and the access from what the API returns", () => {
        // Act
        const digest = hook.unwrapDigest(fixture);

        // Assert
        expect(digest.projectAccess).toBe(fixture.projectAccess);
        expect(digest.observations).toHaveLength(fixture.observations.length);
        expect(digest.observations[0].title).toBe("IP do cliente");
    });

    it("carries whether the project has indexed files, and unwrapDigest reads it", () => {
        // Arrange / Act / Assert
        expect(fixture.hasIndexedFiles).toBe(true);
        expect(hook.unwrapDigest(fixture).hasIndexedFiles).toBe(true);
    });

    it("carries what waits for an admin on the console, and unwrapDigest reads it", () => {
        // Act
        const digest = hook.unwrapDigest(fixture);

        // Assert
        expect(fixture.alerts.pending).toBeGreaterThan(0);
        expect(fixture.skillSuggestions.pending).toBeGreaterThan(0);
        expect(digest.alerts).toEqual(fixture.alerts);
        expect(digest.skillSuggestions).toEqual(fixture.skillSuggestions);
    });

    it("carries baselineTokens, an additive number the hook does not need", () => {
        // Arrange / Act / Assert
        expect(Number.isInteger(fixture.baselineTokens)).toBe(true);
        expect(fixture.baselineTokens).toBeGreaterThanOrEqual(0);
    });

    it("accepts the answer with and without baselineTokens, and gives the model the same text", () => {
        // Arrange
        const { baselineTokens, ...older } = fixture;
        const options = { root: "/repos/khala", stat: () => ({ mtimeMs: 0 }), terminal: true, color: false, now: new Date("2026-12-14T12:00:00Z") };

        // Act
        const withField = hook.hookOutput(hook.unwrapDigest(fixture), "khala", options);
        const without = hook.hookOutput(hook.unwrapDigest(older), "khala", options);

        // Assert
        expect(baselineTokens).toBeDefined();
        expect(withField.hookSpecificOutput.additionalContext).toContain("IP do cliente");
        expect(withField).toEqual(without);
    });
});
