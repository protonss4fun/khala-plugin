"use strict";

const { outline, formatOutline, MAX_SYMBOLS } = require("../hooks/file-outline");

describe("file-outline — a capped map", () => {
    // Arrange (shared): one function per line, far more than the cap.
    const total = MAX_SYMBOLS + 10;
    const source = Array.from({ length: total }, (_, i) => `function f${i}() {}`).join("\n");

    it("ends the last shown symbol before the next symbol, not at the end of the file", () => {
        // Act
        const symbols = outline(source, "big.js");

        // Assert
        expect(symbols).toHaveLength(MAX_SYMBOLS);
        const last = symbols[symbols.length - 1];
        expect(last.end).toBe(last.start);
    });

    it("says how many symbols were left out", () => {
        // Act
        const text = formatOutline(outline(source, "big.js"));

        // Assert
        expect(text.split("\n").pop()).toBe("  +10 symbols");
    });

    it("uses the singular when exactly one symbol was left out", () => {
        // Arrange
        const oneOver = Array.from({ length: MAX_SYMBOLS + 1 }, (_, i) => `function g${i}() {}`).join("\n");

        // Act
        const text = formatOutline(outline(oneOver, "big.js"));

        // Assert
        expect(text.split("\n").pop()).toBe("  +1 symbol");
    });

    it("adds no note when nothing was left out", () => {
        // Act
        const text = formatOutline(outline("function a() {}\nfunction b() {}", "small.js"));

        // Assert
        expect(text.split("\n")).toHaveLength(2);
    });
});
