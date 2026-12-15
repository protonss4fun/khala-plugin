"use strict";

// Tests for the read gate's control group (rule 05, AAA). What is pinned: the draw depends on the
// session id alone, about one session in ten is the control, a session takes part only when the
// org (or the machine) turned the experiment on with the gate on, what a session decided is kept
// for the whole session, and a control session is looked at but never denied.

const arm = require("../hooks/read-gate-arm");
const gate = require("../hooks/read-gate");
const usage = require("../hooks/session-usage");
const memorySettings = require("../hooks/memory-settings");
const sessionSeen = require("../hooks/session-seen");

// The memory control group (memory-arm.js) has its own tests: off here, so the reports carry only the read gate's fields.
const AUTH = { KHALA_API_KEY: "p4f_live_x", KHALA_URL: "http://localhost:5001", KHALA_PROJECT: "khala", KHALA_MEMORY_CONTROL: "0" };
const ON = { ...AUTH, KHALA_READ_GATE_CONTROL: "1" };
const OFF = { ...AUTH, KHALA_READ_GATE_CONTROL: "0" };
const CWD = "/repo/khala";

let serial = 0;
/** A fresh session id whose draw puts it in the group asked: no test meets another's kept decision. */
function sessionIn(group) {
    for (;;) {
        serial += 1;
        const id = `session-${process.pid}-${serial}`;
        if ((arm.drawOf(id) < arm.CONTROL_SHARE_PERCENT) === (group === "control")) return id;
    }
}

/** A session's state kept in memory, as the hooks would keep it on disk. */
function memory() {
    const store = {};
    return {
        store,
        opts: {
            dir: "/tmp/state",
            readFile: (p) => {
                if (!(p in store)) throw new Error("ENOENT");
                return store[p];
            },
            writeFile: (p, text) => { store[p] = text; },
        },
    };
}

describe("read-gate-arm — the draw", () => {
    it("gives the same number for the same session and a whole number from 0 to 99", () => {
        // Act
        const draws = Array.from({ length: 2000 }, (_, i) => arm.drawOf(`s-${i}`));

        // Assert
        expect(arm.drawOf("abc")).toBe(arm.drawOf("abc"));
        expect(Math.min(...draws)).toBeGreaterThanOrEqual(0);
        expect(Math.max(...draws)).toBeLessThanOrEqual(99);
        expect(draws.every(Number.isInteger)).toBe(true);
    });

    it("gives the draw the server gives for the same ids (the same table is pinned in the API's tests)", () => {
        // Act / Assert: below 10 is the control group; `a` draws exactly 10, the first treatment number
        expect(
            ["0f8fad5b-d9cb-469f-a165-70867728950e", "7c9e6679-7425-40de-944b-e07fc1f90ae7", "a", "vector-6", "vector-23", "vector-35"].map((id) => arm.drawOf(id)),
        ).toEqual([85, 48, 10, 0, 8, 3]);
        expect(arm.armOf("a", ON, null, memory().opts)).toBe("treatment");
        expect(arm.armOf("vector-23", ON, null, memory().opts)).toBe("control");
    });

    it("draws about one session in ten into the control group", () => {
        // Arrange
        const ids = Array.from({ length: 20000 }, (_, i) => `0f8fad5b-d9cb-469f-a165-${String(i).padStart(12, "0")}`);

        // Act
        const control = ids.filter((id) => arm.drawOf(id) < arm.CONTROL_SHARE_PERCENT).length;

        // Assert: 10% of 20,000 is 2,000; far outside 1,800 to 2,200 the draw would be broken
        expect(arm.CONTROL_SHARE_PERCENT).toBe(10);
        expect(control).toBeGreaterThan(1800);
        expect(control).toBeLessThan(2200);
    });
});

describe("read-gate-arm — who takes part", () => {
    it("puts a session in one of the two groups when the control group is on", () => {
        // Act / Assert
        expect(arm.armOf(sessionIn("control"), ON, null, memory().opts)).toBe("control");
        expect(arm.armOf(sessionIn("treatment"), ON, null, memory().opts)).toBe("treatment");
    });

    it("puts no session in a group while the control group is off, which is the default", () => {
        // Act / Assert
        expect(arm.armOf(sessionIn("control"), AUTH, null, memory().opts)).toBeNull();
        expect(arm.armOf(sessionIn("control"), OFF, null, memory().opts)).toBeNull();
    });

    it("puts no session in a group when the gate itself is off: there is nothing to compare", () => {
        // Act / Assert
        expect(arm.armOf(sessionIn("control"), { ...ON, KHALA_READ_GATE: "0" }, null, memory().opts)).toBeNull();
        expect(arm.armOf(sessionIn("treatment"), { ...ON, KHALA_READ_GATE: "0" }, null, memory().opts)).toBeNull();
    });

    it("puts no session in a group on a machine that does not report usage: its cost would never be compared", () => {
        // Act / Assert
        expect(arm.armOf(sessionIn("control"), { ...ON, KHALA_SESSION_USAGE: "0" }, null, memory().opts)).toBeNull();
        expect(arm.armOf(sessionIn("control"), { ...ON, KHALA_SESSION_USAGE: "1" }, null, memory().opts)).toBe("control");
    });

    it.each([[undefined], [null], [""], [42]])("puts no session in a group without a session id: %p", (sessionId) => {
        // Act / Assert
        expect(arm.armOf(sessionId, ON, null, memory().opts)).toBeNull();
    });
});

describe("read-gate-arm — what a session decided is kept", () => {
    it("keeps a session out when the experiment is turned on after its first hook", () => {
        // Arrange: the session's first hook runs with the experiment off
        const { opts } = memory();
        const session = sessionIn("control");
        expect(arm.armOf(session, OFF, null, opts)).toBeNull();

        // Act: the org turns the experiment on while the session is open
        const later = arm.armOf(session, ON, null, opts);

        // Assert: it was denied files as usual, so it must never count as control
        expect(later).toBeNull();
    });

    it("keeps a session in its group when the experiment is turned off, or the gate, after its first hook", () => {
        // Arrange
        const { opts } = memory();
        const session = sessionIn("control");
        expect(arm.armOf(session, ON, null, opts)).toBe("control");

        // Act / Assert: it already ran without denials, so it stays control to the end
        expect(arm.armOf(session, OFF, null, opts)).toBe("control");
        expect(arm.armOf(session, { ...ON, KHALA_READ_GATE: "0" }, null, opts)).toBe("control");
    });

    it("writes the decision once", () => {
        // Arrange
        const kept = memory();
        const session = sessionIn("treatment");

        // Act
        arm.armOf(session, ON, null, kept.opts);
        arm.armOf(session, ON, null, kept.opts);

        // Assert
        expect(Object.values(kept.store).map((text) => JSON.parse(text))).toEqual([["treatment"]]);
    });

    it("takes a session whose decision cannot be kept for no part: it could not answer the same later", () => {
        // Arrange
        const lost = { dir: "/tmp/state", readFile: () => { throw new Error("ENOENT"); }, writeFile: () => { throw new Error("EACCES"); } };

        // Act / Assert
        expect(arm.armOf(sessionIn("treatment"), ON, null, lost)).toBeNull();
        expect(arm.armOf(sessionIn("control"), ON, null, lost)).toBeNull();
    });

    it("answers the first decision kept when two hooks decided at once", () => {
        // Arrange: one hook wrote `none`, the other `control`, in that order
        const { opts, store } = memory();
        const session = sessionIn("control");
        store[sessionSeen.seenPath(session, arm.DECISION_KIND, opts.dir)] = JSON.stringify(["none", "control"]);

        // Act / Assert
        expect(arm.armOf(session, ON, null, opts)).toBeNull();
    });

    it("skips a kept value it does not know and decides", () => {
        // Arrange
        const { opts, store } = memory();
        const session = sessionIn("control");
        store[sessionSeen.seenPath(session, arm.DECISION_KIND, opts.dir)] = JSON.stringify(["something-else"]);

        // Act / Assert
        expect(arm.armOf(session, ON, null, opts)).toBe("control");
        expect(JSON.parse(store[sessionSeen.seenPath(session, arm.DECISION_KIND, opts.dir)])).toEqual(["something-else", "control"]);
    });

    it("never takes a session the gate already denied a file in for a control, whatever its draw", () => {
        // Arrange: a session from before the experiment (or before this version), with no decision kept
        const { opts, store } = memory();
        const session = sessionIn("control");
        store[sessionSeen.seenPath(session, arm.GATE_SEEN_KIND, opts.dir)] = JSON.stringify(["hooks/denied-before.js"]);

        // Act / Assert
        expect(arm.armOf(session, ON, null, opts)).toBeNull();
        expect(JSON.parse(store[sessionSeen.seenPath(session, arm.DECISION_KIND, opts.dir)])).toEqual(["none"]);
        expect(arm.GATE_SEEN_KIND).toBe(gate.SEEN_KIND);
    });

    it("renews the kept decision of a running session, and never throws when there is none", () => {
        // Arrange
        const touch = jest.fn();
        const before = Date.now();
        const failing = jest.fn(() => { throw new Error("ENOENT"); });

        // Act
        arm.keepDecision("s1", { dir: "/tmp/state", touch });

        // Assert: the decision, the gate's two lists and the sizes at each denial, so none is dropped before the others
        expect(touch.mock.calls.map(([file]) => file)).toEqual(
            [arm.DECISION_KIND, arm.GATE_SEEN_KIND, arm.SIZES_KIND, arm.WOULD_KIND].map((kind) => sessionSeen.seenPath("s1", kind, "/tmp/state")),
        );
        expect(touch.mock.calls.every(([, accessed, modified]) => accessed instanceof Date && modified instanceof Date)).toBe(true);
        expect(touch.mock.calls.every(([, accessed, modified]) => [accessed, modified].every((time) => time.getTime() >= before && time.getTime() <= Date.now()))).toBe(true);
        expect(arm.SIZES_KIND).toBe(gate.SIZES_KIND);
        expect(() => arm.keepDecision("s1", { dir: "/tmp/state", touch: failing })).not.toThrow();
        expect(failing).toHaveBeenCalledTimes(4);
    });
});

describe("read-gate — a session of the control group", () => {
    const SOURCE = ["async function a() {", "  return 1;", "}", "function b() {", "  return 2;", "}", "function c() {}", "function d() {}", ""].join("\n");
    function harness() {
        const { store, opts } = memory();
        const out = { data: "", write(text) { this.data += text; } };
        const deps = {
            stateDir: opts.dir,
            stat: () => ({ isFile: () => true, size: 40000, mtimeMs: Date.parse("2026-10-16T10:00:00Z") }),
            readFile: opts.readFile,
            writeFile: opts.writeFile,
            fetchByFile: jest.fn(async () => []),
            readSource: () => SOURCE,
            reportSaving: jest.fn(async () => ({ outcome: "recorded", count: 9700, ms: 1 })),
            audit: jest.fn(),
        };
        return { out, deps, store };
    }
    const read = (sessionId, file = "hooks/big.js") => JSON.stringify({ session_id: sessionId, cwd: CWD, tool_name: "Read", tool_input: { file_path: `${CWD}/${file}` } });
    const listOf = (store, sessionId, kind) => JSON.parse(store[sessionSeen.seenPath(sessionId, kind, "/tmp/state")] || "[]");

    it("is looked at as usual but not denied: the file is noted, nothing is reported", async () => {
        // Arrange
        const { out, deps, store } = harness();
        const session = sessionIn("control");

        // Act
        await gate.run(ON, out, { ...deps, input: read(session) });

        // Assert
        expect(out.data).toBe("");
        expect(deps.fetchByFile).toHaveBeenCalledTimes(1);
        expect(deps.reportSaving).not.toHaveBeenCalled();
        expect(listOf(store, session, arm.WOULD_KIND)).toEqual(["hooks/big.js"]);
        expect(listOf(store, session, gate.SEEN_KIND)).toEqual([]);
        expect(listOf(store, session, gate.SIZES_KIND)).toEqual([]);
        // The decision is kept where the gate keeps its state, not in the default directory.
        expect(listOf(store, session, arm.DECISION_KIND)).toEqual(["control"]);
    });

    it("notes only a file the gate would have denied: one with nothing to hand over is not counted", async () => {
        // Arrange: no memory and no map that guides, so the treatment group would let this read through
        const { out, deps, store } = harness();
        const session = sessionIn("control");

        // Act
        await gate.run(ON, out, { ...deps, readSource: () => "const a = 1;\n", input: read(session) });

        // Assert
        expect(out.data).toBe("");
        expect(deps.fetchByFile).toHaveBeenCalledTimes(1);
        expect(listOf(store, session, arm.WOULD_KIND)).toEqual([]);
    });

    it("notes each file once and does not look the same file up again", async () => {
        // Arrange
        const { out, deps, store } = harness();
        const session = sessionIn("control");

        // Act
        await gate.run(ON, out, { ...deps, input: read(session) });
        await gate.run(ON, out, { ...deps, input: read(session) });
        await gate.run(ON, out, { ...deps, input: read(session, "hooks/other.js") });

        // Assert
        expect(out.data).toBe("");
        expect(deps.fetchByFile).toHaveBeenCalledTimes(2);
        expect(listOf(store, session, arm.WOULD_KIND)).toEqual(["hooks/big.js", "hooks/other.js"]);
    });

    it("is denied as usual in the treatment group, and with the control group off", async () => {
        // Arrange
        const treatment = harness();
        const off = harness();
        const session = sessionIn("treatment");

        // Act
        await gate.run(ON, treatment.out, { ...treatment.deps, input: read(session) });
        await gate.run(AUTH, off.out, { ...off.deps, input: read(sessionIn("control")) });

        // Assert
        expect(JSON.parse(treatment.out.data).hookSpecificOutput.permissionDecision).toBe("deny");
        expect(JSON.parse(off.out.data).hookSpecificOutput.permissionDecision).toBe("deny");
        expect(listOf(treatment.store, session, arm.WOULD_KIND)).toEqual([]);
        expect(listOf(treatment.store, session, gate.SEEN_KIND)).toEqual(["hooks/big.js"]);
    });

    it("stays denied after a denial even when the experiment is turned on: it never becomes control", async () => {
        // Arrange: a session drawn as control starts with the experiment off and is denied a file
        const { deps, store } = harness();
        const session = sessionIn("control");
        const first = { data: "", write(text) { this.data += text; } };
        const second = { data: "", write(text) { this.data += text; } };
        await gate.run(OFF, first, { ...deps, input: read(session) });

        // Act: the experiment is on now; the session reads another large file
        await gate.run(ON, second, { ...deps, input: read(session, "hooks/other.js") });

        // Assert
        expect(JSON.parse(first.data).hookSpecificOutput.permissionDecision).toBe("deny");
        expect(JSON.parse(second.data).hookSpecificOutput.permissionDecision).toBe("deny");
        expect(listOf(store, session, arm.WOULD_KIND)).toEqual([]);
    });

    it("follows the org's own setting, without the variable on the machine", async () => {
        // Arrange: the org turned the experiment on; this is the copy saved at session start
        const env = { ...AUTH, KHALA_MEMORY_SETTINGS_FILE: `/tmp/khala-arm-test-${process.pid}.json` };
        const auth = { url: AUTH.KHALA_URL, apiKey: AUTH.KHALA_API_KEY };
        memorySettings.saveSettings({ readGate: true, readGateControl: true }, auth, env);
        const { out, deps, store } = harness();
        const session = sessionIn("control");

        // Act
        await gate.run(env, out, { ...deps, input: read(session) });

        // Assert
        expect(out.data).toBe("");
        expect(listOf(store, session, arm.WOULD_KIND)).toEqual(["hooks/big.js"]);
        require("fs").rmSync(memorySettings.settingsPath(auth, env), { force: true });
    });
});

describe("session-usage — the session's part in the experiment goes with its usage", () => {
    const buckets = [{ date: "2026-12-03", model: "claude-opus-5-5", inputTokens: 2, cacheWrite5mTokens: 0, cacheWrite1hTokens: 0, cacheReadTokens: 9, outputTokens: 4, requests: 1 }];
    const event = (sessionId) => JSON.stringify({ hook_event_name: "SessionEnd", session_id: sessionId, transcript_path: "/t/x.jsonl", cwd: CWD });
    const base = () => ({
        readUsage: jest.fn(async () => ({ buckets: buckets, branches: null })),
        postUsage: jest.fn(async () => ({ outcome: "recorded", status: 200, ms: 1 })),
        deniedFiles: jest.fn(() => []),
        audit: jest.fn(),
    });
    const common = (sessionId) => ({ url: "http://localhost:5001", apiKey: "p4f_live_x", projectId: "khala", sessionId, buckets });
    const SUITE_FETCH = global.fetch;
    afterEach(() => {
        global.fetch = SUITE_FETCH;
    });

    it("sends the group and the files the gate acted on: denied in treatment, noted in control", async () => {
        // Arrange: tests/setup-env.js points HOME at a scratch directory, where the lists are kept
        const control = sessionIn("control");
        const treatment = sessionIn("treatment");
        // Each session decides at its first hook, with the experiment on, and then meets its files.
        expect([arm.armOf(control, ON), arm.armOf(treatment, ON)]).toEqual(["control", "treatment"]);
        ["a.js", "b.js", "c.js"].forEach((file) => sessionSeen.markSeen(control, arm.WOULD_KIND, file));
        ["a.js", "b.js"].forEach((file) => sessionSeen.markSeen(treatment, gate.SEEN_KIND, file));
        sessionSeen.markSeen(treatment, arm.WOULD_KIND, "never-used.js");
        const deps = { ...base(), keepDecision: jest.fn() };

        // Act
        await usage.report(event(control), ON, deps);
        await usage.report(event(treatment), ON, deps);

        // Assert
        expect(deps.postUsage.mock.calls.map(([body]) => body)).toEqual([
            { ...common(control), arm: "control", gateFiles: 3 },
            { ...common(treatment), arm: "treatment", gateFiles: 2 },
        ]);
        // The worker of a running session renews its kept decision.
        expect(deps.keepDecision.mock.calls).toEqual([[control], [treatment]]);
    });

    it("sends nothing about the experiment while the control group is off: the report is what it always was", async () => {
        // Arrange
        const deps = { ...base(), keepDecision: jest.fn() };
        const session = sessionIn("control");

        // Act
        await usage.report(event(session), AUTH, deps);

        // Assert
        expect(deps.postUsage).toHaveBeenCalledWith(common(session));
        // A session that takes no part keeps that decision alive too: it must not decide again later.
        expect(deps.keepDecision).toHaveBeenCalledWith(session);
    });

    it("follows the org's own setting, without the variable on the machine", async () => {
        // Arrange
        const env = { ...AUTH, KHALA_MEMORY_SETTINGS_FILE: `/tmp/khala-arm-usage-${process.pid}.json` };
        const auth = { url: AUTH.KHALA_URL, apiKey: AUTH.KHALA_API_KEY };
        memorySettings.saveSettings({ readGate: true, readGateControl: true }, auth, env);
        const deps = base();
        const session = sessionIn("treatment");

        // Act
        await usage.report(event(session), env, deps);

        // Assert
        expect(deps.postUsage.mock.calls[0][0]).toMatchObject({ arm: "treatment", gateFiles: 0 });
        require("fs").rmSync(memorySettings.settingsPath(auth, env), { force: true });
    });

    it("sends the experiment in every report when the rows go in several", async () => {
        // Arrange
        const many = Array.from({ length: 250 }, (_, i) => ({ ...buckets[0], model: `m-${i}` }));
        const deps = { ...base(), readUsage: jest.fn(async () => ({ buckets: many, branches: null })) };

        // Act
        await usage.report(event(sessionIn("control")), ON, deps);

        // Assert
        expect(deps.postUsage.mock.calls.map(([body]) => [body.arm, body.gateFiles])).toEqual([["control", 0], ["control", 0]]);
    });

    it("sends the usage again without the experiment when the server refuses the report's shape", async () => {
        // Arrange: a server that does not know the new fields answers 400
        const session = sessionIn("control");
        const deps = { ...base(), postUsage: jest.fn().mockResolvedValueOnce({ outcome: "rejected", status: 400, ms: 1 }).mockResolvedValueOnce({ outcome: "recorded", status: 200, ms: 1 }) };

        // Act
        await usage.report(event(session), ON, deps);

        // Assert
        expect(deps.postUsage.mock.calls.map(([body]) => body)).toEqual([{ ...common(session), arm: "control", gateFiles: 0 }, common(session)]);
        expect(deps.audit).toHaveBeenCalledWith(expect.objectContaining({ hook: "usage", outcome: "recorded", count: 1, reason: "sent without the experiment" }));
    });

    it("does not say the usage went without the experiment when the second send is refused too", async () => {
        // Arrange
        const deps = { ...base(), postUsage: jest.fn(async () => ({ outcome: "rejected", status: 400, ms: 1 })) };

        // Act
        await usage.report(event(sessionIn("control")), ON, deps);

        // Assert
        expect(deps.postUsage).toHaveBeenCalledTimes(2);
        expect(deps.audit).toHaveBeenCalledWith({ hook: "usage", step: "report", session: expect.any(String), project: "khala", outcome: "rejected", status: 400, ms: 1, count: 0 });
    });

    it("does not send again after a refusal that is not about the shape, nor when there was no experiment", async () => {
        // Arrange
        const throttled = { ...base(), postUsage: jest.fn(async () => ({ outcome: "rejected", status: 429, ms: 1 })) };
        const unauthorized = { ...base(), postUsage: jest.fn(async () => ({ outcome: "rejected", status: 401, ms: 1 })) };
        const forbidden = { ...base(), postUsage: jest.fn(async () => ({ outcome: "rejected", status: 403, ms: 1 })) };
        const unreachable = { ...base(), postUsage: jest.fn(async () => ({ outcome: "failed", reason: "TypeError", ms: 1 })) };
        const plain = { ...base(), postUsage: jest.fn(async () => ({ outcome: "rejected", status: 400, ms: 1 })) };

        // Act
        await usage.report(event(sessionIn("control")), ON, throttled);
        for (const deps of [unauthorized, forbidden, unreachable]) await usage.report(event(sessionIn("control")), ON, deps);
        await usage.report(event(sessionIn("control")), AUTH, plain);

        // Assert
        expect(throttled.postUsage).toHaveBeenCalledTimes(1);
        for (const deps of [unauthorized, forbidden, unreachable]) expect(deps.postUsage).toHaveBeenCalledTimes(1);
        expect(plain.postUsage).toHaveBeenCalledTimes(1);
    });

    it("postUsage puts the experiment in the body only when there is a group", async () => {
        // Arrange
        global.fetch = jest.fn(async () => ({ ok: true, status: 200 }));

        // Act
        await usage.postUsage({ ...common("s1"), arm: "control", gateFiles: 4 });
        await usage.postUsage({ ...common("s1"), gateFiles: 4 });

        // Assert
        expect(JSON.parse(global.fetch.mock.calls[0][1].body)).toEqual({ projectId: "khala", sessionId: "s1", arm: "control", gateFiles: 4, buckets });
        expect(JSON.parse(global.fetch.mock.calls[1][1].body)).toEqual({ projectId: "khala", sessionId: "s1", buckets });
    });

    it("still reports the usage when working out the session's part fails", async () => {
        // Arrange
        const session = sessionIn("control");
        const failingGroup = { ...base(), armOf: jest.fn(() => { throw new Error("boom"); }) };
        const failingCount = { ...base(), gateFiles: jest.fn(() => { throw new Error("boom"); }) };

        // Act
        await usage.report(event(session), ON, failingGroup);
        await usage.report(event(session), ON, failingCount);

        // Assert
        expect(failingGroup.postUsage).toHaveBeenCalledWith(common(session));
        expect(failingCount.postUsage).toHaveBeenCalledWith(common(session));
    });
});
