"use strict";

// THE READ GATE'S CONTROL GROUP — which sessions run without the gate's denials, on purpose.
//
// Tokens the gate keeps out of the context are not money saved: a denial costs extra turns. To
// know what the gate does to the real COST of a session, sessions with it are compared with
// sessions without it. When the org turns the control group on (`readGateControl`, off by
// default; `KHALA_READ_GATE_CONTROL` on the machine wins), about one session in ten is drawn into
// the `control` group, where the gate looks at each file as usual but does not deny; the others
// are the `treatment` group. That the session takes part, and how many files the gate acted on (or
// would have), goes to the server with the session's usage, where the two groups are compared.
//
// The draw comes from the session id alone (the server makes the same draw, so the group is never
// this machine's word). WHETHER a session takes part is decided once, at its first whole read of a
// large file or its first usage report, and kept for the session (session-seen.js): the org
// turning the experiment on or off, or the saved copy of its settings changing, never moves a
// running session into or out of a group. A session the gate already denied a file in never
// becomes a control. A session whose gate is off anyway (the machine's `KHALA_READ_GATE=0`, or
// the org's setting) takes no part. Known limit: a treatment session whose gate is turned off
// later goes on counting as treatment, which can only make the measured effect smaller.
//
// Native modules only (hooks/ has no node_modules).

const crypto = require("crypto");
const fs = require("fs");
const memorySettings = require("./memory-settings");
const sessionSeen = require("./session-seen");

// The share of the sessions drawn into the control group, in percent.
const CONTROL_SHARE_PERCENT = 10;
const ARMS = Object.freeze({ CONTROL: "control", TREATMENT: "treatment" });
// What a session decided, kept for the session: its group, or that it takes no part.
const DECISION_KIND = "read-gate-arm";
const NO_PART = "none";
// The files the gate denied in a session (the gate's own list, read-gate.js) and the files it
// would have denied in a control session.
const DECISIONS = new Set([ARMS.CONTROL, ARMS.TREATMENT, NO_PART]);
const GATE_SEEN_KIND = "read-gate";
const WOULD_KIND = "read-gate-would";
// The size of each file the gate denied in the session, as `<bytes>:<path>`: what "the whole file"
// meant at the denial, for the follow-up measurement (read-gate-followup.js).
const SIZES_KIND = "read-gate-size";

/**
 * The session's number in the draw: 0 to 99, the same for the same id, spread evenly over ids.
 * @param {string} sessionId
 * @returns {number}
 */
function drawOf(sessionId) {
    return crypto.createHash("sha256").update(String(sessionId)).digest().readUInt32BE(0) % 100;
}

/**
 * The group a session would get now, or null when it takes no part: the gate, the experiment or
 * the usage report is off, or the gate ALREADY denied a file in this session (it started before the experiment, or
 * before this version, or its kept decision was lost): such a session is never a control.
 */
function decide(sessionId, env, auth, opts) {
    if (!memorySettings.isOn("readGate", env, auth) || !memorySettings.isOn("readGateControl", env, auth)) return null;
    // Without the usage report the session's cost never reaches the comparison: no point in giving up the gate.
    if (env.KHALA_SESSION_USAGE === "0") return null;
    if (sessionSeen.loadSeen(sessionId, GATE_SEEN_KIND, opts).length > 0) return null;
    return drawOf(sessionId) < CONTROL_SHARE_PERCENT ? ARMS.CONTROL : ARMS.TREATMENT;
}

/** What is kept for the session: its group, null for "no part", undefined when nothing valid is kept. */
function keptOf(sessionId, opts) {
    // The first valid entry wins: of two hooks that decided at once, the first to write decided.
    const kept = sessionSeen.loadSeen(sessionId, DECISION_KIND, opts).find((entry) => DECISIONS.has(entry));
    if (kept === undefined) return undefined;
    return kept === NO_PART ? null : kept;
}

/**
 * The group of a session in the experiment, or null when it takes no part. Decided at the first
 * call for the session (its first whole read of a large file, or its first usage report) and kept:
 * later calls answer the same, whatever the settings became. Every caller answers what is KEPT,
 * not what it worked out: of two hooks deciding at once, the first to write wins for both. A
 * decision that cannot be kept is no decision: the session takes no part.
 * @param {string} sessionId
 * @param {object} [env=process.env]
 * @param {({ url: string, apiKey: string }|null)} [auth]
 * @param {{ dir?: string, readFile?: Function, writeFile?: Function }} [opts] - where the session's state lives (tests)
 * @returns {("control"|"treatment"|null)}
 */
function armOf(sessionId, env = process.env, auth = null, opts = {}) {
    if (typeof sessionId !== "string" || !sessionId) return null;
    const kept = keptOf(sessionId, opts);
    if (kept !== undefined) return kept;
    sessionSeen.markSeen(sessionId, DECISION_KIND, decide(sessionId, env, auth, opts) || NO_PART, opts);
    return keptOf(sessionId, opts) || null;
}

/**
 * Renews what is kept for a session that is still running (its decision, the gate's lists and the sizes at each denial), so
 * the cleanup of old state files (a week without a write) never drops them while the session
 * lives. Never throws. Known limit: a session left idle for more than a week loses them, and if it
 * is resumed then it decides again as a new one.
 * @param {string} sessionId
 * @param {{ dir?: string, touch?: Function }} [opts]
 */
function keepDecision(sessionId, opts = {}) {
    const now = new Date();
    for (const kind of [DECISION_KIND, GATE_SEEN_KIND, SIZES_KIND, WOULD_KIND]) {
        try {
            (opts.touch || fs.utimesSync)(sessionSeen.seenPath(sessionId, kind, opts.dir), now, now);
        } catch {
            // nothing kept under this kind, or it cannot be touched
        }
    }
}

module.exports = { armOf, drawOf, keepDecision, ARMS, CONTROL_SHARE_PERCENT, DECISION_KIND, GATE_SEEN_KIND, SIZES_KIND, WOULD_KIND };
