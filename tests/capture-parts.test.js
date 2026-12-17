"use strict";

// Tests for hooks/capture-parts.js (rule 05, AAA) and for the part path of the session-distill
// worker: when a part is due, that a part is distilled once, and that the worker lock keeps two
// workers of one session from reading the same stretch.

const fs = require("fs");
const os = require("os");
const path = require("path");

const parts = require("../hooks/capture-parts");
const distill = require("../hooks/session-distill");
const { createLocalStore } = require("../hooks/local-store");
const { recordDistilled, distilledOffset } = require("../hooks/distill-transcript");
const { tryLock, unlock } = require("../hooks/file-lock");
const sessionSeen = require("../hooks/session-seen");
const memorySettings = require("../hooks/memory-settings");

const ON = Object.freeze({ KHALA_CAPTURE_PARTS: "1" });
const ENV = Object.freeze({ ...ON, KHALA_API_KEY: "p4f_live_x", KHALA_URL: "http://localhost:5001", KHALA_PROJECT: "khala" });
const MINUTE = 60 * 1000;

let dir;
let transcript;

beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "khala-parts-"));
    transcript = path.join(dir, "s1.jsonl");
});

afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
});

/** A turn that edited a file, with `chars` characters of user text. */
function turn(chars, file = "/repos/khala/api/a.js") {
    return [
        JSON.stringify({ type: "user", message: { content: "x".repeat(chars) } }),
        JSON.stringify({ type: "assistant", message: { content: [{ type: "tool_use", name: "Edit", input: { file_path: file } }] } }),
    ].join("\n");
}

/** A turn of talk only: no file, no "record this" marker. */
function talk(chars, letter = "z") {
    return JSON.stringify({ type: "user", message: { content: letter.repeat(chars) } });
}

/** Appends to the transcript and returns its size. */
function write(text) {
    fs.appendFileSync(transcript, `${text}\n`);
    return fs.statSync(transcript).size;
}

const stopEvent = (extra = {}) => JSON.stringify({ transcript_path: transcript, cwd: "/repos/khala", session_id: "s1", hook_event_name: "Stop", ...extra });

describe("settings", () => {
    it("is off unless KHALA_CAPTURE_PARTS is 1 or true", () => {
        // Act / Assert
        expect(parts.isEnabled({})).toBe(false);
        expect(parts.isEnabled({ KHALA_CAPTURE_PARTS: "0" })).toBe(false);
        expect(parts.isEnabled({ KHALA_CAPTURE_PARTS: "1" })).toBe(true);
        expect(parts.isEnabled({ KHALA_CAPTURE_PARTS: " TRUE " })).toBe(true);
    });

    describe("the org's setting", () => {
        const env = Object.freeze({ KHALA_API_KEY: "p4f_live_parts", KHALA_URL: "http://localhost:5001" });
        const auth = Object.freeze({ url: env.KHALA_URL, apiKey: env.KHALA_API_KEY });

        afterEach(() => {
            fs.rmSync(memorySettings.settingsPath(auth), { force: true });
        });

        it("is on when the org turned it on, read with the session's own credential", () => {
            // Arrange
            memorySettings.saveSettings({ captureParts: true }, auth);

            // Act / Assert
            expect(parts.isEnabled(env)).toBe(true);
            expect(parts.isEnabled({})).toBe(false);
        });

        it("lets the machine win over the org, both ways", () => {
            // Arrange
            memorySettings.saveSettings({ captureParts: true }, auth);

            // Act / Assert
            expect(parts.isEnabled({ ...env, KHALA_CAPTURE_PARTS: "0" })).toBe(false);
            expect(parts.isEnabled({ ...env, KHALA_CAPTURE_PARTS: "false" })).toBe(false);
            memorySettings.saveSettings({ captureParts: false }, auth);
            expect(parts.isEnabled({ ...env, KHALA_CAPTURE_PARTS: "1" })).toBe(true);
            expect(parts.isEnabled(env)).toBe(false);
        });
    });

    it.each([
        ["the defaults", {}, 30000, 15 * MINUTE],
        ["a value inside the range", { KHALA_CAPTURE_PART_CHARS: "20000", KHALA_CAPTURE_PART_MINUTES: "5" }, 20000, 5 * MINUTE],
        ["a size below the floor and an interval above the ceiling", { KHALA_CAPTURE_PART_CHARS: "100", KHALA_CAPTURE_PART_MINUTES: "999" }, 4000, 120 * MINUTE],
        ["a size above the API cap", { KHALA_CAPTURE_PART_CHARS: "99999" }, 40000, 15 * MINUTE],
        ["values that are not numbers", { KHALA_CAPTURE_PART_CHARS: "abc", KHALA_CAPTURE_PART_MINUTES: "-3" }, 30000, 15 * MINUTE],
    ])("reads %s", (_label, env, chars, intervalMs) => {
        // Act / Assert
        expect(parts.settingsOf(env)).toEqual({ chars, intervalMs });
    });
});

describe("dueReason", () => {
    const settings = { chars: 30000, intervalMs: 15 * MINUTE };

    it.each([
        ["a full part, whatever the time", 30000, 0, "size"],
        ["enough text after the interval", 2000, 15 * MINUTE, "interval"],
        ["too little text after the interval", 1999, 60 * MINUTE, null],
        ["a small part before the interval", 29999, 15 * MINUTE - 1, null],
    ])("gives %s", (_label, newChars, sinceMs, expected) => {
        // Act / Assert
        expect(parts.dueReason({ newChars, sinceMs, settings })).toBe(expected);
    });
});

describe("partDue — the transcript on disk", () => {
    const seenOpts = () => ({ dir });

    it("is due by size when the new conversation reaches the part size", () => {
        // Arrange
        write(turn(31000));

        // Act
        const result = parts.partDue(JSON.parse(stopEvent()), ON, { seenOpts: seenOpts() });

        // Assert
        expect(result).toMatchObject({ due: true, reason: "size" });
    });

    it("counts the interval of a session never distilled from the first time it was seen", () => {
        // Arrange
        write(turn(3000));
        const event = JSON.parse(stopEvent());

        // Act
        const first = parts.partDue(event, ON, { seenOpts: seenOpts(), now: () => 1000 });
        const later = parts.partDue(event, ON, { seenOpts: seenOpts(), now: () => 1000 + 15 * MINUTE });

        // Assert
        expect(first).toEqual({ due: false, reason: "too little" });
        expect(later).toMatchObject({ due: true, reason: "interval" });
    });

    it("counts the interval from the last distillation, not from the first time the session was seen", () => {
        // Arrange — seen long ago, distilled recently, then 3,000 new characters
        const event = JSON.parse(stopEvent());
        const size = write(turn(31000));
        parts.partDue(event, ON, { seenOpts: seenOpts(), now: () => 0 });
        recordDistilled("s1", size, { seenOpts: seenOpts(), now: () => 60 * MINUTE });
        write(turn(3000));

        // Act
        const recent = parts.partDue(event, ON, { seenOpts: seenOpts(), now: () => 70 * MINUTE });
        const old = parts.partDue(event, ON, { seenOpts: seenOpts(), now: () => 75 * MINUTE });

        // Assert
        expect(recent).toEqual({ due: false, reason: "too little" });
        expect(old).toMatchObject({ due: true, reason: "interval", offset: size });
    });

    it("does not read the transcript when its new bytes alone cannot make a part", () => {
        // Arrange
        const fsImpl = { statSync: jest.fn(), readFileSync: jest.fn(), openSync: jest.fn() };

        // Act
        const result = parts.partDue(JSON.parse(stopEvent()), ON, { seenOpts: seenOpts(), stat: () => ({ size: 1500 }), fsImpl });

        // Assert
        expect(result).toEqual({ due: false, reason: "too little" });
        expect(fsImpl.readFileSync).not.toHaveBeenCalled();
        expect(fsImpl.openSync).not.toHaveBeenCalled();
    });

    it("is not due when the bytes are tool output, not conversation", () => {
        // Arrange
        const output = JSON.stringify({ type: "user", message: { content: [{ type: "tool_result", content: "y".repeat(40000) }] } });
        write(output);

        // Act
        const result = parts.partDue(JSON.parse(stopEvent()), ON, { seenOpts: seenOpts() });

        // Assert
        expect(result).toEqual({ due: false, reason: "too little" });
    });

    it("reads a transcript shorter than the recorded offset whole (the file was replaced)", () => {
        // Arrange
        recordDistilled("s1", 10 * 1000 * 1000, { seenOpts: seenOpts() });
        write(turn(31000));

        // Act
        const result = parts.partDue(JSON.parse(stopEvent()), ON, { seenOpts: seenOpts() });

        // Assert
        expect(result).toMatchObject({ due: true, reason: "size" });
    });

    it("is not due without a session or a transcript", () => {
        // Act / Assert
        expect(parts.partDue({ session_id: "s1" }, ON)).toEqual({ due: false, reason: "no transcript" });
        expect(parts.partDue(null, ON)).toEqual({ due: false, reason: "no transcript" });
    });
});

describe("run — the Stop hook", () => {
    it("dispatches the distillation worker when a part is due", async () => {
        // Arrange
        write(turn(31000));
        const dispatch = jest.fn(() => "/tmp/event.json");
        const input = stopEvent();

        // Act
        const sent = await parts.run(ENV, { input, dispatch, seenOpts: { dir } });

        // Assert
        expect(sent).toBe(true);
        expect(dispatch).toHaveBeenCalledWith(input);
    });

    it.each([
        ["it is off", { ...ENV, KHALA_CAPTURE_PARTS: "0" }, stopEvent()],
        ["there is no credential", ON, stopEvent()],
        ["it runs inside the distiller", { ...ENV, KHALA_DISTILLING: "1" }, stopEvent()],
        ["the Stop hook is already continuing the turn", ENV, stopEvent({ stop_hook_active: true })],
        ["the event is not JSON", ENV, "not json"],
        ["the transcript is missing", ENV, JSON.stringify({ transcript_path: "/nope/x.jsonl", session_id: "s1" })],
    ])("does nothing when %s", async (_label, env, input) => {
        // Arrange
        write(turn(31000));
        const dispatch = jest.fn();

        // Act
        const sent = await parts.run(env, { input, dispatch, seenOpts: { dir } });

        // Assert
        expect(sent).toBe(false);
        expect(dispatch).not.toHaveBeenCalled();
    });

    it("does not dispatch when the part is not due yet", async () => {
        // Arrange
        write(turn(3000));
        const dispatch = jest.fn();

        // Act
        const sent = await parts.run(ENV, { input: stopEvent(), dispatch, seenOpts: { dir } });

        // Assert
        expect(sent).toBe(false);
        expect(dispatch).not.toHaveBeenCalled();
    });
});

describe("the distillation worker on a part", () => {
    let deps;

    beforeEach(() => {
        deps = {
            readdir: () => [],
            loadErrorCounts: () => ({}),
            distill: jest.fn(() => [{ type: "feature", title: "Part distilled", files: ["api/a.js"] }]),
            postIngest: jest.fn(async () => true),
            fallback: jest.fn(),
            store: createLocalStore({ baseDir: path.join(dir, "store") }),
            seenOpts: { dir },
            tmpDir: dir,
            lockPollMs: 5,
            audit: jest.fn(),
        };
    });

    const steps = () => deps.audit.mock.calls.map(([entry]) => `${entry.step}:${entry.outcome}`);
    const lockDir = () => `${sessionSeen.seenPath("s1", "distill-run", dir)}.lock`;

    it("distills a due part once and records how far it went", async () => {
        // Arrange
        const size = write(turn(31000));

        // Act
        await distill.run(ENV, { ...deps, input: stopEvent() });
        await distill.run(ENV, { ...deps, input: stopEvent() });

        // Assert
        expect(deps.distill).toHaveBeenCalledTimes(1);
        expect(deps.postIngest).toHaveBeenCalledTimes(1);
        expect(distilledOffset("s1", deps)).toBe(size);
        expect(steps()).toContain("skip:not due");
    });

    it("leaves a part that another worker of the session is distilling", async () => {
        // Arrange
        write(turn(31000));
        expect(tryLock(lockDir())).toBe(true);

        // Act
        await distill.run(ENV, { ...deps, input: stopEvent() });
        unlock(lockDir());

        // Assert
        expect(deps.distill).not.toHaveBeenCalled();
        expect(distilledOffset("s1", deps)).toBe(0);
        expect(steps()).toContain("skip:busy");
    });

    it("makes SessionEnd wait for a part still running, then distill only what came after it", async () => {
        // Arrange — a part holds the lock; it ends by recording the offset and releasing it
        const partEnd = write(turn(31000));
        expect(tryLock(lockDir())).toBe(true);
        write(turn(100));
        const ending = distill.run(ENV, { ...deps, input: stopEvent({ hook_event_name: "SessionEnd" }) });

        // Act
        await new Promise((resolve) => setTimeout(resolve, 30));
        recordDistilled("s1", partEnd, deps);
        unlock(lockDir());
        await ending;

        // Assert
        expect(deps.distill).toHaveBeenCalledTimes(1);
        expect(deps.distill.mock.calls[0][0].transcript).toBe(`user: ${"x".repeat(100)}`);
        expect(distilledOffset("s1", deps)).toBe(fs.statSync(transcript).size);
    });

    it("releases the lock after a failure, so a later worker runs", async () => {
        // Arrange
        write(turn(31000));
        deps.distill.mockImplementationOnce(() => {
            throw new Error("boom");
        });

        // Act — the retry comes after the interval (see the back-off below)
        await distill.run(ENV, { ...deps, input: stopEvent(), now: () => 0 });
        await distill.run(ENV, { ...deps, input: stopEvent(), now: () => 15 * MINUTE });

        // Assert
        expect(deps.distill).toHaveBeenCalledTimes(2);
        expect(deps.postIngest).toHaveBeenCalledTimes(1);
        expect(steps()).toContain("error:failed");
    });

    it("does not try a failed part again on every turn: it waits for the interval or another part of text", async () => {
        // Arrange — the local distillation fails and so does the server fallback
        write(turn(31000));
        deps.distill.mockReturnValue(null);
        deps.fallback.mockResolvedValue(false);
        const dispatch = jest.fn(() => "/tmp/event.json");
        await distill.run(ENV, { ...deps, input: stopEvent(), now: () => 0 });

        // Act
        const nextTurn = await parts.run(ENV, { input: stopEvent(), dispatch, seenOpts: { dir }, now: () => MINUTE });
        const afterInterval = await parts.run(ENV, { input: stopEvent(), dispatch, seenOpts: { dir }, now: () => 15 * MINUTE });
        write(turn(31000));
        const afterMoreText = await parts.run(ENV, { input: stopEvent(), dispatch, seenOpts: { dir }, now: () => 2 * MINUTE });

        // Assert
        expect(nextTurn).toBe(false);
        expect(afterInterval).toBe(true);
        expect(afterMoreText).toBe(true);
        expect(distilledOffset("s1", deps)).toBe(0);
    });

    it("sends a due part with no file and nothing recorded to the extractor at once: it decides", async () => {
        // Arrange — since 17/12/2026 a part is long enough for the extractor (MIN_STRETCH_CHARS)
        const size = write(talk(31000));

        // Act
        await distill.run(ENV, { ...deps, input: stopEvent(), now: () => 0 });

        // Assert
        expect(steps()).not.toContain("skip:deferred");
        expect(deps.distill).toHaveBeenCalledTimes(1);
        expect(deps.distill.mock.calls[0][0].transcript).toMatch(/^user: z+$/);
        expect(distilledOffset("s1", deps)).toBe(size);
    });

    it("no longer waits for commands: a due part with only 6 of them is distilled on its own", async () => {
        // Arrange — 6 commands in each part, below the 10 that make a session worth distilling
        const work = () => [talk(31000), ...Array.from({ length: 6 }, () => JSON.stringify({ type: "assistant", cwd: "/repos/khala", message: { content: [{ type: "tool_use", name: "Bash", input: { command: "git log" } }] } }))].join("\n");
        const inRepo = { ...deps, rootOf: () => "/repos/khala", input: stopEvent() };
        write(work());
        await distill.run(ENV, { ...inRepo, now: () => 0 });
        const callsAfterFirst = deps.distill.mock.calls.length;
        write(work());

        // Act
        await distill.run(ENV, { ...inRepo, now: () => 15 * MINUTE });

        // Assert
        expect(callsAfterFirst).toBe(1);
        expect(deps.distill).toHaveBeenCalledTimes(2);
    });

    it("tries a deferred part again after a little more text, before its start goes past the cap", async () => {
        // Arrange — a part deferred from offset 0 (today only a session with a restricted repository defers one)
        write(talk(31000));
        parts.recordAttempt("s1", { offset: 0, newChars: 31000, deferred: true }, { seenOpts: { dir }, now: () => 0 });
        const dispatch = jest.fn(() => "/tmp/event.json");

        // Act
        const sameTurn = await parts.run(ENV, { input: stopEvent(), dispatch, seenOpts: { dir }, now: () => MINUTE });
        write(turn(2100));
        const littleLater = await parts.run(ENV, { input: stopEvent(), dispatch, seenOpts: { dir }, now: () => 2 * MINUTE });

        // Assert
        expect(sameTurn).toBe(false);
        expect(littleLater).toBe(true);
    });

    it("keeps, in a part, an error of its own stretch even when older errors repeated more", async () => {
        // Arrange — five older errors repeated 3x, and one in this stretch repeated 2x
        const ERROR_TEXT = "Exit code 1\nError: Cannot find module './x'";
        const { describeFailure } = require("../hooks/error-signature");
        const SIG = describeFailure({ tool_name: "Bash", tool_input: { command: "npm test" }, error: ERROR_TEXT }).signature;
        write(talk(31000));
        write(JSON.stringify({ type: "assistant", message: { content: [{ type: "tool_use", id: "tu1", name: "Bash", input: { command: "npm test" } }] } }));
        write(JSON.stringify({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "tu1", is_error: true, content: ERROR_TEXT }] } }));
        const older = Object.fromEntries(["a", "b", "c", "d", "e"].map((c) => [c.repeat(16), { count: 3, tool: "Bash:npm" }]));
        const counts = () => ({ ...older, [SIG]: { count: 2, tool: "Bash:npm" } });

        // Act
        await distill.run(ENV, { ...deps, loadErrorCounts: counts, input: stopEvent() });

        // Assert
        expect(deps.distill).toHaveBeenCalledTimes(1);
        const { errorsBlock } = deps.distill.mock.calls[0][0];
        expect(errorsBlock).toContain(`error:${SIG}`);
        expect(errorsBlock).not.toContain("aaaaaaaaaaaaaaaa");
    });

    it("counts, in a part, only the errors of its own stretch", async () => {
        // Arrange — an error repeated earlier in the session, with no sample in this stretch
        write(talk(31000));
        const counts = () => ({ "0123456789abcdef": { count: 3, tool: "Bash:npm" } });

        // Act
        await distill.run(ENV, { ...deps, loadErrorCounts: counts, input: stopEvent() });

        // Assert — the long stretch goes to the extractor, without the older error
        expect(deps.distill).toHaveBeenCalledTimes(1);
        expect(deps.distill.mock.calls[0][0].errorsBlock || "").not.toContain("0123456789abcdef");
    });

    it("takes over the lock of a worker that died", async () => {
        // Arrange — a lock left behind, older than the stale age
        write(turn(31000));
        expect(tryLock(lockDir())).toBe(true);
        const old = new Date(Date.now() - 10 * MINUTE);
        fs.utimesSync(lockDir(), old, old);

        // Act
        await distill.run(ENV, { ...deps, input: stopEvent() });

        // Assert
        expect(deps.distill).toHaveBeenCalledTimes(1);
        expect(fs.existsSync(lockDir())).toBe(false);
    });
});
