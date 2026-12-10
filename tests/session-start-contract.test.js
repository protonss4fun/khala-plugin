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
});
