"use strict";

// Tests for the send on idle (rule 05, AAA). The promise: when a session of an agent with `idleMs`
// goes quiet that long, one capture runs with the event Idle; a newer turn makes the watcher wait
// longer, a second watcher never starts while one lives, SessionEnd cancels it, and it never throws.

const fs = require("fs");
const os = require("os");
const path = require("path");

const agentIdle = require("../hooks/agent-idle");

const IDLE_MS = 10 * 60 * 1000;
const ADAPTER = { name: "fake", idleMs: IDLE_MS };
const stop = (name = "Stop") => ({ hook_event_name: name, session_id: "s1", cwd: "/repo" });

let dir;
beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "khala-agent-idle-"));
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

const turnFile = () => path.join(dir, `${agentIdle.PREFIX}s1.json`);
const pidFile = () => path.join(dir, `${agentIdle.PREFIX}s1.pid`);

/** A clock that only the fake sleep moves, and a capture that records what it was given. */
function harness({ onSleep } = {}) {
    let clock = 1000000;
    const slept = [];
    const captured = [];
    return {
        slept,
        captured,
        deps: {
            tmpDir: dir,
            now: () => clock,
            sleep: async (ms) => {
                slept.push(ms);
                clock += ms;
                if (onSleep) onSleep(slept.length, () => clock);
            },
            isAlive: () => false,
            capture: async (event, adapter) => captured.push({ event, adapter: adapter.name }) > 0,
        },
        advance: (ms) => (clock += ms),
    };
}

describe("agent-idle — follow", () => {
    it("captures once with the event Idle when the session stays quiet for idleMs", async () => {
        // Arrange
        const h = harness();

        // Act
        const result = await agentIdle.follow(stop(), ADAPTER, {}, h.deps);

        // Assert
        expect(result).toBe(true);
        expect(h.slept).toEqual([IDLE_MS]);
        expect(h.captured).toEqual([{ event: { ...stop(), hook_event_name: "Idle" }, adapter: "fake" }]);
        expect(fs.existsSync(pidFile())).toBe(false);
        expect(fs.statSync(turnFile()).mode & 0o777).toBe(0o600);
    });

    it("waits longer when a newer turn comes while it waits", async () => {
        // Arrange
        const later = 3 * 60 * 1000;
        const h = harness({
            onSleep: (n, clock) => {
                if (n === 1) fs.writeFileSync(turnFile(), JSON.stringify({ at: clock() - IDLE_MS + later }));
            },
        });

        // Act
        await agentIdle.follow(stop(), ADAPTER, {}, h.deps);

        // Assert
        expect(h.slept).toEqual([IDLE_MS, later]);
        expect(h.captured).toHaveLength(1);
    });

    it("only stamps the turn when a live watcher already waits for the session", async () => {
        // Arrange
        fs.writeFileSync(pidFile(), "4242");
        const h = harness();
        h.deps.isAlive = (pid) => pid === 4242;

        // Act
        const result = await agentIdle.follow(stop(), ADAPTER, {}, h.deps);

        // Assert
        expect(result).toBe(false);
        expect(h.slept).toEqual([]);
        expect(h.captured).toEqual([]);
        expect(JSON.parse(fs.readFileSync(turnFile(), "utf8")).at).toBe(h.deps.now());
        expect(fs.readFileSync(pidFile(), "utf8")).toBe("4242");
    });

    it("takes over the pid file a dead watcher left", async () => {
        // Arrange
        fs.writeFileSync(pidFile(), "4242");
        const h = harness();

        // Act
        await agentIdle.follow(stop(), ADAPTER, {}, h.deps);

        // Assert
        expect(h.captured).toHaveLength(1);
        expect(fs.existsSync(pidFile())).toBe(false);
    });

    it("ends without sending when SessionEnd came while it waited", async () => {
        // Arrange
        const h = harness({
            onSleep: () => {
                agentIdle.follow(stop("SessionEnd"), ADAPTER, {}, h.deps);
            },
        });

        // Act
        const result = await agentIdle.follow(stop(), ADAPTER, {}, h.deps);

        // Assert
        expect(result).toBe(false);
        expect(h.captured).toEqual([]);
        expect(fs.existsSync(turnFile())).toBe(false);
        expect(fs.existsSync(pidFile())).toBe(false);
    });

    it("watches again a turn that came after its last look, so that turn is not left unwatched", async () => {
        // Arrange: the newer turn lands right after the watcher decided the session was idle.
        const h = harness();
        let calls = 0;
        const clock = h.deps.now;
        h.deps.now = () => {
            calls += 1;
            const at = clock();
            if (calls === 3) fs.writeFileSync(turnFile(), JSON.stringify({ at }));
            return at;
        };

        // Act
        await agentIdle.follow(stop(), ADAPTER, {}, h.deps);

        // Assert
        expect(h.slept).toEqual([IDLE_MS, IDLE_MS]);
        expect(h.captured).toHaveLength(1);
    });

    it("does nothing for an adapter without idleMs, nor for events other than Stop and SessionEnd", async () => {
        // Arrange
        const h = harness();

        // Act
        const results = [
            await agentIdle.follow(stop(), { name: "fake" }, {}, h.deps),
            await agentIdle.follow(stop("PreCompact"), ADAPTER, {}, h.deps),
            await agentIdle.follow({ hook_event_name: "Stop" }, ADAPTER, {}, h.deps),
        ];

        // Assert
        expect(results).toEqual([false, false, false]);
        expect(h.captured).toEqual([]);
        expect(fs.readdirSync(dir)).toEqual([]);
    });

    it("never throws when the capture does, and frees the session for the next watcher", async () => {
        // Arrange
        const h = harness();
        h.deps.capture = async () => {
            throw new Error("boom");
        };

        // Act
        const result = await agentIdle.follow(stop(), ADAPTER, {}, h.deps);

        // Assert
        expect(result).toBe(false);
        expect(fs.existsSync(pidFile())).toBe(false);
    });

    it("names its files so the weekly prune of khala- files removes those of sessions that never ended", () => {
        // Assert
        expect(agentIdle.PREFIX.startsWith("khala-")).toBe(true);
    });
});
