"use strict";

const fs = require("fs");
const os = require("os");
const path = require("path");

const { readTail } = require("../hooks/session-distill");

describe("session-distill — readTail", () => {
    let dir;

    beforeEach(() => {
        dir = fs.mkdtempSync(path.join(os.tmpdir(), "khala-tail-"));
    });

    afterEach(() => {
        fs.rmSync(dir, { recursive: true, force: true });
    });

    it("reads a small transcript whole", () => {
        // Arrange
        const file = path.join(dir, "t.jsonl");
        fs.writeFileSync(file, '{"a":1}\n{"b":2}\n');

        // Act
        const text = readTail(file, 1024);

        // Assert
        expect(text).toBe('{"a":1}\n{"b":2}\n');
    });

    it("keeps only the last bytes of a large transcript, starting at a whole line", () => {
        // Arrange
        const file = path.join(dir, "t.jsonl");
        const lines = Array.from({ length: 100 }, (_, i) => JSON.stringify({ n: i }));
        fs.writeFileSync(file, `${lines.join("\n")}\n`);

        // Act
        const text = readTail(file, 50);

        // Assert
        const kept = text.split("\n").filter(Boolean);
        expect(text.length).toBeLessThanOrEqual(50);
        expect(kept.length).toBeGreaterThan(0);
        for (const line of kept) expect(() => JSON.parse(line)).not.toThrow();
        expect(kept[kept.length - 1]).toBe('{"n":99}');
    });

    it("returns nothing when the tail holds no complete line", () => {
        // Arrange
        const file = path.join(dir, "t.jsonl");
        fs.writeFileSync(file, "x".repeat(200));

        // Act / Assert
        expect(readTail(file, 50)).toBe("");
    });
});
