"use strict";

// PreCompact and SessionEnd both distill the same session. The second run must only read what
// came after the first one, or the same conversation is ingested twice.

const fs = require("fs");
const os = require("os");
const path = require("path");

const hook = require("../hooks/session-distill");
const { createLocalStore } = require("../hooks/local-store");

const env = { KHALA_API_KEY: "p4f_live_x", KHALA_URL: "http://localhost:5001", KHALA_PROJECT: "khala" };

/** One conversation turn that edited a file (a session without files is not distilled). */
function turn(request, file) {
    return [
        JSON.stringify({ type: "user", message: { content: request } }),
        JSON.stringify({ type: "assistant", message: { content: [{ type: "tool_use", name: "Edit", input: { file_path: file } }] } }),
    ].join("\n");
}

describe("session-distill — each part of a transcript is distilled once", () => {
    let dir;
    let transcript;
    let deps;
    let event;

    beforeEach(() => {
        dir = fs.mkdtempSync(path.join(os.tmpdir(), "khala-distill-once-"));
        transcript = path.join(dir, "s1.jsonl");
        event = JSON.stringify({ transcript_path: transcript, cwd: "/repos/khala", session_id: "s1" });
        deps = {
            input: event,
            readdir: () => [],
            loadErrorCounts: () => ({}),
            distill: jest.fn(() => [{ type: "bugfix", title: "Rate limit fixed", files: ["api/a.js"] }]),
            postIngest: jest.fn(async () => true),
            fallback: jest.fn(),
            store: createLocalStore({ baseDir: path.join(dir, "store") }),
            seenOpts: { dir },
        };
    });

    afterEach(() => {
        fs.rmSync(dir, { recursive: true, force: true });
    });

    it("does not distill again when nothing new was said since the last run", async () => {
        // Arrange
        fs.writeFileSync(transcript, `${turn("fixed the rate limit", "/repos/khala/api/a.js")}\n`);

        // Act
        await hook.run(env, deps);
        await hook.run(env, deps);

        // Assert
        expect(deps.distill).toHaveBeenCalledTimes(1);
        expect(deps.postIngest).toHaveBeenCalledTimes(1);
        expect(hook.distilledOffset("s1", deps)).toBe(fs.statSync(transcript).size);
    });

    it("distills only the part written after the last run", async () => {
        // Arrange
        fs.writeFileSync(transcript, `${turn("fixed the rate limit", "/repos/khala/api/a.js")}\n`);
        await hook.run(env, deps);
        fs.appendFileSync(transcript, `${turn("renamed the retry helper", "/repos/khala/api/b.js")}\n`);

        // Act
        await hook.run(env, deps);

        // Assert
        expect(deps.distill).toHaveBeenCalledTimes(2);
        const second = deps.distill.mock.calls[1][0].transcript;
        expect(second).toContain("renamed the retry helper");
        expect(second).not.toContain("fixed the rate limit");
    });

    it("hands the server fallback only the new part", async () => {
        // Arrange
        fs.writeFileSync(transcript, `${turn("fixed the rate limit", "/repos/khala/api/a.js")}\n`);
        await hook.run(env, deps);
        fs.appendFileSync(transcript, `${turn("renamed the retry helper", "/repos/khala/api/b.js")}\n`);
        deps.distill = jest.fn(() => null);

        // Act
        await hook.run(env, deps);

        // Assert
        const { readFile } = deps.fallback.mock.calls[0][1];
        const handed = readFile(transcript);
        expect(handed).toContain("renamed the retry helper");
        expect(handed).not.toContain("fixed the rate limit");
    });

    it.each([
        ["did not deliver", false, 0],
        ["delivered", true, null],
    ])("records the offset after a fallback only when it %s", async (_label, delivered, expected) => {
        // Arrange
        fs.writeFileSync(transcript, `${turn("fixed the rate limit", "/repos/khala/api/a.js")}\n`);
        deps.distill = jest.fn(() => null);
        deps.fallback = jest.fn(async () => delivered);

        // Act
        await hook.run(env, deps);

        // Assert
        expect(deps.fallback).toHaveBeenCalledTimes(1);
        expect(hook.distilledOffset("s1", deps)).toBe(expected === null ? fs.statSync(transcript).size : expected);
    });

    it("rereads the whole transcript after an undelivered fallback", async () => {
        // Arrange
        fs.writeFileSync(transcript, `${turn("fixed the rate limit", "/repos/khala/api/a.js")}\n`);
        deps.distill = jest.fn(() => null);
        deps.fallback = jest.fn(async () => false);
        await hook.run(env, deps);
        fs.appendFileSync(transcript, `${turn("renamed the retry helper", "/repos/khala/api/b.js")}\n`);
        deps.distill = jest.fn(() => [{ type: "bugfix", title: "Both", files: ["api/a.js"] }]);

        // Act
        await hook.run(env, deps);

        // Assert
        const second = deps.distill.mock.calls[0][0].transcript;
        expect(second).toContain("fixed the rate limit");
        expect(second).toContain("renamed the retry helper");
    });

    it("keeps the offset when the run fails, so the next one retries", async () => {
        // Arrange
        fs.writeFileSync(transcript, `${turn("fixed the rate limit", "/repos/khala/api/a.js")}\n`);
        deps.distill = jest.fn(() => {
            throw new Error("boom");
        });

        // Act
        await hook.run(env, deps);

        // Assert
        expect(hook.distilledOffset("s1", deps)).toBe(0);
    });

    it("reads a replaced (shorter) transcript from the start", () => {
        // Arrange
        fs.writeFileSync(transcript, '{"a":1}\n');

        // Act
        const { text } = hook.readTranscriptFrom(transcript, 10_000);

        // Assert
        expect(text).toBe('{"a":1}\n');
    });
});
