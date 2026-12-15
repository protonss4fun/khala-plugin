"use strict";

// Tests for the memory control group (rule 05, AAA). What is pinned: the draw is the server's
// (`sha256("memory\n" + sessionId)`, first 32 bits, modulo 100, below 10 is the control), it does
// not follow the read gate's draw, the group is on by default and the machine's variable wins, and
// what a session decided is kept for the whole session.

const crypto = require("crypto");
const memoryArm = require("../hooks/memory-arm");
const readGateArm = require("../hooks/read-gate-arm");
const memorySettings = require("../hooks/memory-settings");
const sessionSeen = require("../hooks/session-seen");

const AUTH = { KHALA_API_KEY: "p4f_live_x", KHALA_URL: "http://localhost:5001" };
const OFF = { ...AUTH, KHALA_MEMORY_CONTROL: "0" };

/** The server's draw, written out on its own: a change to the plugin's must not pass unnoticed. */
const serverDraw = (sessionId) => crypto.createHash("sha256").update(`memory\n${sessionId}`).digest().readUInt32BE(0) % 100;

let serial = 0;
/** A fresh session id that the server's draw puts in the group asked. */
function sessionIn(group) {
    for (;;) {
        serial += 1;
        const id = `memory-session-${process.pid}-${serial}`;
        if ((serverDraw(id) < 10) === (group === "control")) return id;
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
            writeFile: (p, text) => {
                store[p] = text;
            },
        },
    };
}

describe("memory-arm — the draw", () => {
    it("draws as the server does: below 10 is the control group", () => {
        // Arrange
        const ids = ["a", "vector-6", "vector-19", "vector-23", "vector-35", "0f8fad5b-d9cb-469f-a165-70867728950e"];

        // Act
        const draws = ids.map((id) => memoryArm.memoryDrawOf(id));

        // Assert: the same numbers the server's formula gives, pinned so both sides keep them
        expect(draws).toEqual(ids.map(serverDraw));
        expect(draws).toEqual([92, 78, 0, 66, 21, 86]);
        expect(memoryArm.memoryArmOf("vector-19", AUTH, null, memory().opts)).toBe("control");
        expect(memoryArm.memoryArmOf("a", AUTH, null, memory().opts)).toBe("treatment");
    });

    it("does not follow the read gate's draw: the two experiments cross without mixing", () => {
        // Act / Assert: `vector-23` is a read gate control and a memory treatment; `vector-19` the other way round
        expect(readGateArm.drawOf("vector-23")).toBeLessThan(readGateArm.CONTROL_SHARE_PERCENT);
        expect(memoryArm.memoryArmOf("vector-23", AUTH, null, memory().opts)).toBe("treatment");
        expect(readGateArm.drawOf("vector-19")).toBeGreaterThanOrEqual(readGateArm.CONTROL_SHARE_PERCENT);
        expect(memoryArm.memoryArmOf("vector-19", AUTH, null, memory().opts)).toBe("control");
    });

    it("draws about one session in ten into the control group", () => {
        // Arrange
        const ids = Array.from({ length: 20000 }, (_, i) => `0f8fad5b-d9cb-469f-a165-${String(i).padStart(12, "0")}`);

        // Act
        const control = ids.filter((id) => memoryArm.memoryDrawOf(id) < memoryArm.CONTROL_SHARE_PERCENT).length;

        // Assert
        expect(memoryArm.CONTROL_SHARE_PERCENT).toBe(10);
        expect(control).toBeGreaterThan(1800);
        expect(control).toBeLessThan(2200);
    });
});

describe("memory-arm — who takes part", () => {
    it("puts every session in a group by default", () => {
        // Act / Assert
        expect(memoryArm.memoryArmOf(sessionIn("control"), AUTH, null, memory().opts)).toBe("control");
        expect(memoryArm.memoryArmOf(sessionIn("treatment"), AUTH, null, memory().opts)).toBe("treatment");
    });

    it("puts no session in a group when the machine turns the control group off", () => {
        // Act / Assert
        expect(memoryArm.memoryArmOf(sessionIn("control"), OFF, null, memory().opts)).toBeNull();
        expect(memoryArm.memoryArmOf(sessionIn("treatment"), OFF, null, memory().opts)).toBeNull();
    });

    it("follows the org's setting saved for the account, and the machine's variable wins over it", () => {
        // Arrange
        const env = { ...AUTH, KHALA_MEMORY_SETTINGS_FILE: `/tmp/khala-memory-arm-${process.pid}.json` };
        const auth = { url: AUTH.KHALA_URL, apiKey: AUTH.KHALA_API_KEY };
        memorySettings.saveSettings({ memoryControl: false }, auth, env);

        // Act
        const byOrg = memoryArm.memoryArmOf(sessionIn("control"), env, auth, memory().opts);
        const byMachine = memoryArm.memoryArmOf(sessionIn("control"), { ...env, KHALA_MEMORY_CONTROL: "1" }, auth, memory().opts);

        // Assert
        expect(byOrg).toBeNull();
        expect(byMachine).toBe("control");
        require("fs").rmSync(memorySettings.settingsPath(auth, env), { force: true });
    });

    it("puts no session in a group on a machine that does not report usage: its cost would never be compared", () => {
        // Act / Assert
        expect(memoryArm.memoryArmOf(sessionIn("control"), { ...AUTH, KHALA_SESSION_USAGE: "0" }, null, memory().opts)).toBeNull();
    });

    it.each([[undefined], [null], [""], [42]])("puts no session in a group without a session id: %p", (sessionId) => {
        // Act / Assert
        expect(memoryArm.memoryArmOf(sessionId, AUTH, null, memory().opts)).toBeNull();
    });
});

describe("memory-arm — what a session decided is kept", () => {
    it("keeps a control session in its group when the org turns the control group off later", () => {
        // Arrange
        const { opts } = memory();
        const session = sessionIn("control");
        expect(memoryArm.memoryArmOf(session, AUTH, null, opts)).toBe("control");

        // Act
        const later = memoryArm.memoryArmOf(session, OFF, null, opts);

        // Assert: it already ran without memory, so it stays control to the end
        expect(later).toBe("control");
    });

    it("keeps a session out when the control group is turned on after its first hook", () => {
        // Arrange
        const { opts } = memory();
        const session = sessionIn("control");
        expect(memoryArm.memoryArmOf(session, OFF, null, opts)).toBeNull();

        // Act / Assert: it already got memory, so it must never count as control
        expect(memoryArm.memoryArmOf(session, AUTH, null, opts)).toBeNull();
    });

    it("writes the decision once, under its own kind", () => {
        // Arrange
        const kept = memory();
        const session = sessionIn("treatment");

        // Act
        memoryArm.memoryArmOf(session, AUTH, null, kept.opts);
        memoryArm.memoryArmOf(session, AUTH, null, kept.opts);

        // Assert
        expect(memoryArm.DECISION_KIND).toBe("memory-arm");
        expect(memoryArm.DECISION_KIND).not.toBe(readGateArm.DECISION_KIND);
        expect(kept.store).toEqual({ [sessionSeen.seenPath(session, "memory-arm", "/tmp/state")]: JSON.stringify(["treatment"]) });
    });

    it("takes a session whose decision cannot be kept for no part: it could not answer the same later", () => {
        // Arrange
        const lost = {
            dir: "/tmp/state",
            readFile: () => {
                throw new Error("ENOENT");
            },
            writeFile: () => {
                throw new Error("EACCES");
            },
        };

        // Act / Assert
        expect(memoryArm.memoryArmOf(sessionIn("control"), AUTH, null, lost)).toBeNull();
    });

    it("renews the kept decision and the injected ids of a running session, and never throws when there is none", () => {
        // Arrange
        const touch = jest.fn();
        const failing = jest.fn(() => {
            throw new Error("ENOENT");
        });

        // Act
        memoryArm.keepMemoryDecision("s1", { dir: "/tmp/state", touch });

        // Assert
        expect(touch.mock.calls.map(([file]) => file)).toEqual(
            [memoryArm.DECISION_KIND, memoryArm.INJECTED_KIND].map((kind) => sessionSeen.seenPath("s1", kind, "/tmp/state")),
        );
        expect(touch.mock.calls.every(([, accessed, modified]) => accessed instanceof Date && modified instanceof Date)).toBe(true);
        expect(() => memoryArm.keepMemoryDecision("s1", { dir: "/tmp/state", touch: failing })).not.toThrow();
        expect(failing).toHaveBeenCalledTimes(2);
    });
});

describe("memory-arm — isControl, for the hooks", () => {
    it("says whether the session is a control, and no in doubt", () => {
        // Arrange
        const throwing = {
            dir: "/tmp/state",
            readFile: () => {
                throw new Error("ENOENT");
            },
            writeFile: () => {
                throw new Error("EACCES");
            },
        };
        const spy = jest.spyOn(sessionSeen, "loadSeen").mockImplementationOnce(() => {
            throw new Error("boom");
        });

        // Act
        const broken = memoryArm.isControl(sessionIn("control"), AUTH, null, memory().opts);
        spy.mockRestore();

        // Assert: a failure gives memory, as before the control group
        expect(broken).toBe(false);
        expect(memoryArm.isControl(sessionIn("control"), AUTH, null, memory().opts)).toBe(true);
        expect(memoryArm.isControl(sessionIn("treatment"), AUTH, null, memory().opts)).toBe(false);
        expect(memoryArm.isControl(sessionIn("control"), AUTH, null, throwing)).toBe(false);
    });
});

describe("memory-arm — a session that already got memory", () => {
    it("never becomes a control, whatever its draw: it is resumed from before the control group, or lost its decision", () => {
        // Arrange: session start of an older version already gave the model memory in this session
        const fs = require("fs");
        const os = require("os");
        const path = require("path");
        const sessionContext = require("../hooks/session-context");
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), "khala-memory-arm-"));
        const session = sessionIn("control");
        sessionContext.saveSessionContext(session, "Khala memory — 3 observations", { dir });

        // Act
        const arm = memoryArm.memoryArmOf(session, AUTH, null, { dir });

        // Assert
        expect(arm).toBeNull();
        expect(sessionSeen.loadSeen(session, memoryArm.DECISION_KIND, { dir })).toEqual(["none"]);
        expect(memoryArm.memoryArmOf(sessionIn("control"), AUTH, null, { dir })).toBe("control");
        fs.rmSync(dir, { recursive: true, force: true });
    });
});

describe("memory-arm — the machine's variable, as the README says", () => {
    it("takes `false` and `true` as well as `0` and `1`", () => {
        // Act / Assert
        expect(memoryArm.memoryArmOf(sessionIn("control"), { ...AUTH, KHALA_MEMORY_CONTROL: "false" }, null, memory().opts)).toBeNull();
        expect(memoryArm.memoryArmOf(sessionIn("control"), { ...AUTH, KHALA_MEMORY_CONTROL: "true" }, null, memory().opts)).toBe("control");
        expect(memoryArm.memoryArmOf(sessionIn("control"), { ...AUTH, KHALA_MEMORY_CONTROL: "yes" }, null, memory().opts)).toBe("control");
    });
});
