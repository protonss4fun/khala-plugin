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
    let clock = Date.now();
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
        const clock = h.deps.now;
        const idleAt = clock() + IDLE_MS;
        let written = false;
        h.deps.now = () => {
            const at = clock();
            if (!written && at >= idleAt) {
                written = true;
                fs.writeFileSync(turnFile(), JSON.stringify({ at }));
            }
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

    it("waits for the Stop of a turn in progress, and sends it anyway an hour after its prompt", async () => {
        // Arrange: the prompt of a long turn comes while the watcher waits; its Stop never does.
        const h = harness({
            onSleep: (n) => {
                if (n === 1) agentIdle.startTurn({ hook_event_name: "UserPromptSubmit", session_id: "s1" }, ADAPTER, h.deps);
            },
        });

        // Act
        await agentIdle.follow(stop(), ADAPTER, {}, h.deps);

        // Assert
        expect(h.slept.reduce((a, b) => a + b, 0)).toBe(IDLE_MS + agentIdle.BUSY_MAX_MS);
        expect(h.slept.every((ms) => ms <= IDLE_MS)).toBe(true);
        expect(h.captured).toHaveLength(1);
    });

    it("measures from the Stop that ends the turn in progress", async () => {
        // Arrange
        const h = harness({
            onSleep: (n) => {
                if (n === 1) agentIdle.startTurn({ hook_event_name: "UserPromptSubmit", session_id: "s1" }, ADAPTER, h.deps);
                if (n === 3) agentIdle.follow(stop(), ADAPTER, {}, h.deps);
            },
        });
        h.deps.isAlive = (pid) => pid === process.pid;

        // Act
        await agentIdle.follow(stop(), ADAPTER, {}, h.deps);

        // Assert
        expect(h.slept).toEqual([IDLE_MS, IDLE_MS, IDLE_MS, IDLE_MS]);
        expect(h.captured).toHaveLength(1);
    });

    it("never moves the stamp back: a Stop stamped late does not undo the next prompt", async () => {
        // Arrange
        const h = harness();
        fs.writeFileSync(pidFile(), "4242");
        h.deps.isAlive = () => true;
        agentIdle.startTurn({ hook_event_name: "UserPromptSubmit", session_id: "s1" }, ADAPTER, h.deps);

        // Act
        await agentIdle.follow(stop(), ADAPTER, {}, { ...h.deps, at: h.deps.now() - 1000 });

        // Assert
        expect(JSON.parse(fs.readFileSync(turnFile(), "utf8"))).toEqual({ at: h.deps.now(), busy: true });
    });

    it("startTurn stamps only a prompt of an agent with idleMs", () => {
        // Arrange
        const h = harness();

        // Act
        agentIdle.startTurn({ hook_event_name: "UserPromptSubmit", session_id: "s1" }, { name: "fake" }, h.deps);
        agentIdle.startTurn({ hook_event_name: "PreToolUse", session_id: "s1" }, ADAPTER, h.deps);

        // Assert
        expect(fs.readdirSync(dir)).toEqual([]);
    });

    it("tries again, after another quiet idleMs, a capture the server refused, up to IDLE_RETRIES times", async () => {
        // Arrange
        const h = harness();
        const outcomes = [];
        h.deps.capture = async (event, adapter, env, deps) => {
            outcomes.push(event.hook_event_name);
            deps.onOutcome({ outcome: "rejected", status: 503 });
            return false;
        };

        // Act
        const result = await agentIdle.follow(stop(), ADAPTER, {}, h.deps);

        // Assert
        expect(result).toBe(false);
        expect(outcomes).toHaveLength(1 + agentIdle.IDLE_RETRIES);
        expect(h.slept).toEqual(Array(1 + agentIdle.IDLE_RETRIES).fill(IDLE_MS));
    });

    it("stops trying once a retry is accepted, and never retries a capture that was only not due", async () => {
        // Arrange
        const h = harness();
        const answers = [{ outcome: "skipped", reason: "busy" }, { outcome: "accepted" }];
        let calls = 0;
        h.deps.capture = async (event, adapter, env, deps) => {
            const entry = answers[calls++];
            deps.onOutcome(entry);
            return entry.outcome === "accepted";
        };
        const h2 = harness();
        let notDue = 0;
        h2.deps.tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "khala-agent-idle-"));
        h2.deps.capture = async (event, adapter, env, deps) => {
            notDue += 1;
            deps.onOutcome({ outcome: "skipped", reason: "not due" });
            return false;
        };

        // Act
        const accepted = await agentIdle.follow(stop(), ADAPTER, {}, h.deps);
        await agentIdle.follow(stop(), ADAPTER, {}, h2.deps);

        // Assert
        expect(accepted).toBe(true);
        expect(calls).toBe(2);
        expect(notDue).toBe(1);
        fs.rmSync(h2.deps.tmpDir, { recursive: true, force: true });
    });

    it("takes over a pid file not touched in twice idleMs, even when its pid runs again (reused after a crash)", async () => {
        // Arrange
        const h = harness();
        fs.writeFileSync(pidFile(), "4242");
        const old = new Date(h.deps.now() - 2 * IDLE_MS - 1000);
        fs.utimesSync(pidFile(), old, old);
        h.deps.isAlive = () => true;

        // Act
        await agentIdle.follow(stop(), ADAPTER, {}, h.deps);

        // Assert
        expect(h.captured).toHaveLength(1);
    });

    it("lets a stamp from a clock that went back give way to the next Stop", async () => {
        // Arrange
        const h = harness();
        fs.writeFileSync(turnFile(), JSON.stringify({ at: h.deps.now() + 30 * 24 * 60 * 60 * 1000 }));

        // Act
        await agentIdle.follow(stop(), ADAPTER, {}, h.deps);

        // Assert
        expect(h.slept).toEqual([IDLE_MS]);
        expect(h.captured).toHaveLength(1);
    });

    it("ends without sending once another watcher took its pid file over (the machine slept)", async () => {
        // Arrange
        const h = harness({
            onSleep: (n) => {
                if (n === 1) fs.writeFileSync(pidFile(), "4242");
            },
        });

        // Act
        const result = await agentIdle.follow(stop(), ADAPTER, {}, h.deps);

        // Assert
        expect(result).toBe(false);
        expect(h.captured).toEqual([]);
        expect(fs.readFileSync(pidFile(), "utf8")).toBe("4242");
    });

    it("does not let a retry erase the prompt that came during the refused capture", async () => {
        // Arrange
        const h = harness();
        let calls = 0;
        h.deps.capture = async (event, adapter, env, deps) => {
            calls += 1;
            if (calls === 1) {
                agentIdle.startTurn({ hook_event_name: "UserPromptSubmit", session_id: "s1" }, ADAPTER, h.deps);
                deps.onOutcome({ outcome: "rejected", status: 503 });
                return false;
            }
            return true;
        };

        // Act
        await agentIdle.follow(stop(), ADAPTER, {}, h.deps);

        // Assert: the second try waited for the turn in progress, not for one more idleMs.
        expect(calls).toBe(2);
        expect(h.slept.reduce((a, b) => a + b, 0)).toBe(IDLE_MS + agentIdle.BUSY_MAX_MS);
    });

    it("counts a pid the system refuses to signal (EPERM: another user's process) as a dead watcher", async () => {
        // Arrange
        const h = harness();
        delete h.deps.isAlive;
        fs.writeFileSync(pidFile(), "4242");
        const kill = jest.spyOn(process, "kill").mockImplementation(() => {
            throw Object.assign(new Error("operation not permitted"), { code: "EPERM" });
        });

        // Act
        await agentIdle.follow(stop(), ADAPTER, {}, h.deps);

        // Assert
        kill.mockRestore();
        expect(h.captured).toHaveLength(1);
    });

    it("names its files so the weekly prune of khala- files removes those of sessions that never ended", () => {
        // Assert
        expect(agentIdle.PREFIX.startsWith("khala-")).toBe(true);
    });
});
