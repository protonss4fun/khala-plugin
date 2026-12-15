"use strict";

// THE MEMORY CONTROL GROUP — which sessions run without memory from the hooks, on purpose.
//
// The console estimates what memory saves from what each observation cost to discover. To know how
// much of that estimate is real, sessions with memory are compared with sessions without it. While
// the control group is on (`memoryControl`, ON by default; `KHALA_MEMORY_CONTROL` on the machine
// wins), about one session in ten is drawn into the `control` group: session start gives the model
// no observations, and the per-prompt context, the answer from memory, the error recall and the
// subagents' start inject nothing; the read gate hands over the file's map alone. The session is still captured: it goes on making memory for the
// others. The other sessions are the `treatment` group. The group goes to the server with the
// session's usage (session-usage.js), where the two groups are compared.
//
// The draw is `sha256("memory\n" + sessionId)`, first 32 bits, modulo 100: the server makes the same
// draw, so the group is never this machine's word. The salt makes it independent of the read gate's
// draw (read-gate-arm.js): the two experiments cross without mixing. WHETHER a session takes part is
// decided once, at its first hook that asks, and kept for the session (session-seen.js): the org
// turning the control group on or off never moves a running session into or out of a group.
//
// Nothing on the session bar says a session is a control: the person being measured must not
// change how they work because of it. The console tells the org about the control group.
//
// Native modules only (hooks/ has no node_modules).

const fs = require("fs");
const memorySettings = require("./memory-settings");
const sessionSeen = require("./session-seen");
const sessionContext = require("./session-context");
const { drawOf, ARMS, CONTROL_SHARE_PERCENT } = require("./read-gate-arm");

// The salt of the draw; the server uses the same.
const DRAW_SALT = "memory\n";
// What a session decided, kept for the session: its group, or that it takes no part.
const DECISION_KIND = "memory-arm";
const NO_PART = "none";
const DECISIONS = new Set([ARMS.CONTROL, ARMS.TREATMENT, NO_PART]);
// The observations the answer from memory and the error recall injected in the session, for the
// usage report: the server counts what each one saved, once per session.
const INJECTED_KIND = "memory-injected";
// The most ids one usage report carries (the server takes no more).
const MAX_INJECTED_IDS = 200;

/**
 * The session's number in the memory draw: 0 to 99, the same the server works out.
 * @param {string} sessionId
 * @returns {number}
 */
function memoryDrawOf(sessionId) {
    return drawOf(`${DRAW_SALT}${sessionId}`);
}

/** Is the control group on? The machine's `1`/`true` or `0`/`false` wins; then the org; then on. */
function controlOn(env, auth) {
    const local = String(env.KHALA_MEMORY_CONTROL || "").trim().toLowerCase();
    if (local === "true") return true;
    if (local === "false") return false;
    return memorySettings.isOn("memoryControl", env, auth);
}

/**
 * The group a session would get now, or null when it takes no part: the control group or the usage
 * report is off, or session start ALREADY gave the model memory in this session (resumed from
 * before this version, or its kept decision was lost): such a session is never a control.
 */
function decide(sessionId, env, auth, opts) {
    if (!controlOn(env, auth)) return null;
    // Without the usage report the session's cost never reaches the comparison: no point in giving up memory.
    if (env.KHALA_SESSION_USAGE === "0") return null;
    if (sessionContext.loadSessionContext(sessionId, { dir: opts.dir })) return null;
    return memoryDrawOf(sessionId) < CONTROL_SHARE_PERCENT ? ARMS.CONTROL : ARMS.TREATMENT;
}

/** What is kept for the session: its group, null for "no part", undefined when nothing valid is kept. */
function keptOf(sessionId, opts) {
    // The first valid entry wins: of two hooks that decided at once, the first to write decided.
    const kept = sessionSeen.loadSeen(sessionId, DECISION_KIND, opts).find((entry) => DECISIONS.has(entry));
    if (kept === undefined) return undefined;
    return kept === NO_PART ? null : kept;
}

/**
 * The session's group in the memory control group, or null when it takes no part. Decided at the
 * first call for the session and kept: later calls answer the same, whatever the settings became.
 * A decision that cannot be kept is no decision: the session takes no part (and gets memory).
 * @param {string} sessionId
 * @param {object} [env=process.env]
 * @param {({ url: string, apiKey: string }|null)} [auth] - without it, the org's setting is not read
 * @param {{ dir?: string, readFile?: Function, writeFile?: Function }} [opts] - where the session's state lives (tests)
 * @returns {("control"|"treatment"|null)}
 */
function memoryArmOf(sessionId, env = process.env, auth = null, opts = {}) {
    if (typeof sessionId !== "string" || !sessionId) return null;
    const kept = keptOf(sessionId, opts);
    if (kept !== undefined) return kept;
    sessionSeen.markSeen(sessionId, DECISION_KIND, decide(sessionId, env, auth, opts) || NO_PART, opts);
    return keptOf(sessionId, opts) || null;
}

/**
 * Would the draw put this session in the control group? Only the draw: whether it takes part is
 * `memoryArmOf`'s answer. Session start uses it to wait for the org's fresh settings only then.
 * @param {string} sessionId
 * @returns {boolean}
 */
function drawnIntoControl(sessionId) {
    return typeof sessionId === "string" && sessionId !== "" && memoryDrawOf(sessionId) < CONTROL_SHARE_PERCENT;
}

/**
 * Is this a control session? Never throws: in doubt the session gets memory, as before.
 * @param {string} sessionId
 * @param {object} env
 * @param {({ url: string, apiKey: string }|null)} auth
 * @param {object} [opts]
 * @returns {boolean}
 */
function isControl(sessionId, env, auth, opts = {}) {
    try {
        return memoryArmOf(sessionId, env, auth, opts) === ARMS.CONTROL;
    } catch {
        return false;
    }
}

/**
 * Renews what is kept for a running session (its decision and the injected ids), so the cleanup
 * of old state files (a week without a write) never drops them while the session lives. Never throws.
 * @param {string} sessionId
 * @param {{ dir?: string, touch?: Function }} [opts]
 */
function keepMemoryDecision(sessionId, opts = {}) {
    const now = new Date();
    for (const kind of [DECISION_KIND, INJECTED_KIND]) {
        try {
            (opts.touch || fs.utimesSync)(sessionSeen.seenPath(sessionId, kind, opts.dir), now, now);
        } catch {
            // nothing kept under this kind, or it cannot be touched
        }
    }
}

module.exports = { memoryArmOf, memoryDrawOf, drawnIntoControl, isControl, keepMemoryDecision, ARMS, CONTROL_SHARE_PERCENT, DECISION_KIND, INJECTED_KIND, MAX_INJECTED_IDS, DRAW_SALT };
