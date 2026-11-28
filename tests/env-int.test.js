"use strict";

const { positiveIntEnv } = require("../hooks/env-int");

describe("positiveIntEnv", () => {
    it("reads a positive integer", () => {
        // Arrange / Act / Assert
        expect(positiveIntEnv("X", 5, { X: "1200" })).toBe(1200);
        expect(positiveIntEnv("X", 5, { X: " 7 " })).toBe(7);
    });

    it.each([
        ["missing", undefined],
        ["empty", ""],
        ["not a number", "abc"],
        ["a number with a unit", "300ms"],
        ["zero", "0"],
        ["negative", "-10"],
        ["a fraction", "1.5"],
        ["beyond what a timer accepts", "99999999999"],
    ])("falls back to the default when the value is %s", (_label, raw) => {
        // Arrange / Act / Assert
        expect(positiveIntEnv("X", 5, { X: raw })).toBe(5);
    });
});
