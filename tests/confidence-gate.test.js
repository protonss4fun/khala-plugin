"use strict";

// Tests for the sharp/split confidence gate (hooks/confidence-gate.js), rule 05, AAA.
// sharp ≥ high threshold → injects the answer; split ≤ score < sharp → only the "there is
// possibly related memory" hint; below → silence. Thresholds read from the environment, always valid.

const { readThresholds, classify, SPLIT_HINT } = require("../hooks/confidence-gate");

const DEFAULTS = { sharp: 0.78, split: 0.71 };

describe("readThresholds", () => {
    it("uses the defaults when the environment says nothing", () => {
        expect(readThresholds({}, "KHALA_X", DEFAULTS)).toEqual({ sharp: 0.78, split: 0.71 });
    });

    it("reads <PREFIX>_SHARP and <PREFIX>_SPLIT", () => {
        // Arrange
        const env = { KHALA_X_SHARP: "0.9", KHALA_X_SPLIT: "0.6" };

        // Act
        const thresholds = readThresholds(env, "KHALA_X", DEFAULTS);

        // Assert
        expect(thresholds).toEqual({ sharp: 0.9, split: 0.6 });
    });

    it("keeps <PREFIX>_MIN_SCORE working as the sharp threshold (old name)", () => {
        expect(readThresholds({ KHALA_X_MIN_SCORE: "0.85" }, "KHALA_X", DEFAULTS).sharp).toBe(0.85);
        expect(readThresholds({ KHALA_X_MIN_SCORE: "0.85", KHALA_X_SHARP: "0.8" }, "KHALA_X", DEFAULTS).sharp).toBe(0.8);
    });

    it("ignores invalid values (falls back to the defaults)", () => {
        for (const bad of ["", "abc", "0", "-0.1", "1.5", "NaN"]) {
            expect(readThresholds({ KHALA_X_SHARP: bad, KHALA_X_SPLIT: bad }, "KHALA_X", DEFAULTS)).toEqual(DEFAULTS);
        }
    });

    it("never lets split go above sharp (the band would invert)", () => {
        expect(readThresholds({ KHALA_X_SPLIT: "0.95" }, "KHALA_X", DEFAULTS)).toEqual({ sharp: 0.78, split: 0.78 });
    });

    it("a default split equal to sharp means the split band is closed", () => {
        const t = readThresholds({}, "KHALA_X", { sharp: 0.78, split: 0.78 });
        expect(classify(0.75, t)).toBe("silent");
        expect(classify(0.78, t)).toBe("sharp");
    });
});

describe("classify", () => {
    const t = { sharp: 0.78, split: 0.71 };

    it.each([
        [0.93, "sharp"],
        [0.78, "sharp"],
        [0.7799, "split"],
        [0.71, "split"],
        [0.7099, "silent"],
        [0.2, "silent"],
    ])("score %p → %s", (score, expected) => {
        expect(classify(score, t)).toBe(expected);
    });

    it("treats a missing or non-numeric score as silent", () => {
        expect(classify(undefined, t)).toBe("silent");
        expect(classify("x", t)).toBe("silent");
        expect(classify(null, t)).toBe("silent");
    });
});

describe("SPLIT_HINT", () => {
    it("points to the Khala MCP and asserts no fact", () => {
        expect(SPLIT_HINT).toMatch(/possibly related/);
        expect(SPLIT_HINT).not.toMatch(/[ãõçáéíóú]/);
        expect(SPLIT_HINT).toMatch(/search_memory/);
    });
});
