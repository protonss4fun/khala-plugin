#!/usr/bin/env node
"use strict";

// THE CAP WITHOUT THE MODULE — a partial pause, for a Claude Code that does not run modules (quota-mod.ts).
//
// There, the plugin can stop a prompt (UserPromptSubmit) and a tool (PreToolUse), but not a request already on its way, a
// summary nor a subagent's model, and it cannot ask the person. So it only stops at the caps: the spending comes from the
// transcript, counted from the first time this hook sees the session.
//
// With the module running, the module does all of it and this hook leaves at once. Silent on any problem: with no module there
// is no way to hold every request anyway, and a broken hook must not stop someone's prompt.
//
// Native modules only (hooks/ has no node_modules).

const capture = require("./session-capture");
const barState = require("./bar-state");
const { METERS } = require("./usage-transcript");
const { signOf } = require("./usage-roles");
const { readUsage } = require("./session-usage");
const { policyInForce } = require("./quota-policy");
const { textsOf } = require("./quota-guard");
const Rules = require("./quota-rules");
const Ledger = require("./quota-ledger");

// Reading the transcript again at every tool call would weigh on a long session.
const FRESH_MS = 20 * 1000;

/** What the transcript says each role spent so far. */
async function spentOf(transcriptPath, sessionId, policy, read) {
    const { roles } = await read(transcriptPath, sessionId, { byRole: {} });
    const totals = {};
    for (const { activity, buckets } of roles || []) {
        const role = Rules.roleOf(activity, policy) || Rules.DEFAULT_ROLE;
        for (const bucket of buckets) {
            const meters = Object.fromEntries(METERS.map((meter) => [meter, bucket[meter]]));
            totals[role] = Rules.add(totals[role], Rules.spendOf(bucket.model, meters));
        }
    }
    return totals;
}

/** The role this event works for: the tool's, or the main conversation's. */
const roleOfEvent = (event, policy) => Rules.roleOf(event.tool_name ? signOf({ name: event.tool_name, input: event.tool_input }) : "", policy) || Rules.DEFAULT_ROLE;

/** The cap this event would go past, or null. */
function overCap(state, day, role, policy) {
    state.caps[role] = Rules.lowest(state.caps[role], Rules.capsOf(role, policy, "taskCap"));
    const task = Rules.reached({ caps: state.caps[role], extra: state.extra[role], spend: Ledger.spentInSession(state, role, policy) });
    if (task) return { kind: "task_cap", role, ...task };
    const inSession = Ledger.spentUnwatched(state, role);
    const today = Rules.reached({ caps: Rules.capsOf(role, policy, "dayCap"), extra: day.extra[role], spend: Rules.add(Ledger.spentToday(day, role), inSession) });
    return today && { kind: "day_cap", role, ...today };
}

/**
 * @param {object} event - Claude Code's event
 * @param {object} [env]
 * @param {{ read?: Function, now?: number }} [deps]
 * @returns {Promise<(object|null)>} the cap that stops the event, or null
 */
async function check(event, env = process.env, deps = {}) {
    const { session_id: sessionId, transcript_path: transcriptPath } = event;
    const { quota, projectId } = barState.load(sessionId);
    const auth = capture.resolveAuth(env);
    if (!quota || !auth || !transcriptPath) return null;
    const now = deps.now || Date.now();
    const { policy } = policyInForce(auth, projectId, env, now);
    const { hasMod, unwatched } = Ledger.readSession(sessionId, env);
    if (!policy || hasMod) return null;
    const isFresh = unwatched && now - unwatched.at < FRESH_MS;
    const totals = isFresh ? unwatched.totals : await spentOf(transcriptPath, sessionId, policy, deps.read || readUsage);
    const day = Ledger.readDay(auth, projectId, Ledger.dayOf(now), env);
    return Ledger.changeSession(sessionId, env, (state) => {
        // The module started while the transcript was being read.
        if (state.hasMod) return null;
        state.unwatched = { base: state.unwatched?.base || totals, totals, at: isFresh ? unwatched.at : now };
        return overCap(state, day, roleOfEvent(event, policy), policy);
    });
}

/** What Claude Code reads to stop the event. */
function stopOf(event, held, env) {
    const text = textsOf(env).paused(held, "howUnwatched");
    if (event.hook_event_name === "UserPromptSubmit") return { decision: "block", reason: text };
    // Denying the tool alone would send the refusal to the model: the turn ends here.
    return { continue: false, stopReason: text, hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: text } };
}

/** Direct execution. @param {{ readStdin?: Function, out?: { write: Function } }} [deps] */
async function main(env = process.env, deps = {}) {
    try {
        const event = JSON.parse(await (deps.readStdin || (() => capture.readStdin(process.stdin)))());
        // The cheap question first: most sessions have no quota.
        if (!barState.load(event.session_id).quota || capture.isInsideDistill(env)) return;
        capture.loadEnvFallback(env);
        const held = await check(event, env, deps);
        if (held) (deps.out || process.stdout).write(`${JSON.stringify(stopOf(event, held, env))}\n`);
    } catch {
        // the event goes on
    }
}

module.exports = { check, main };

if (require.main === module) main();
