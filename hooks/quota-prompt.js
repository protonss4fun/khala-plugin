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
const { textsOf, refreshDay, hasDayCap } = require("./quota-guard");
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

/** The cap of the task this event would go past, or null. */
function taskOver(state, role, policy) {
    state.caps[role] = Rules.lowest(state.caps[role], Rules.capsOf(role, policy, "taskCap"));
    const task = Rules.reached({ caps: state.caps[role], extra: state.extra[role], spend: Ledger.spentInSession(state, role, policy) });
    return task && { kind: "task_cap", role, ...task };
}

/** The same for the cap of the day, which every session of the person in this project adds to. */
function dayOver(day, role, policy) {
    const today = Rules.reached({ caps: Rules.capsOf(role, policy, "dayCap"), extra: day.extra[role], spend: Ledger.spentToday(day, role) });
    return today && { kind: "day_cap", role, ...today };
}

/** Adds what this session spent since the last time to the day. */
function addToToday({ auth, projectId, today, env }, { sessionId, added, at }) {
    const rows = Object.entries(added).filter(([, spend]) => spend.nano || spend.tokens);
    if (rows.length === 0) return;
    Ledger.changeDay(auth, projectId, today, env, (day) => {
        for (const [role, spend] of rows) Ledger.addToDay(day, { sessionId, stretch: `${Ledger.UNWATCHED}:${role}`, role, spend, at });
    });
}

/** What the session spent so far: the last reading while it is new, else the transcript again. */
async function readingOf({ unwatched }, { transcriptPath, sessionId, policy, now, read = readUsage }) {
    if (unwatched && now - unwatched.at < FRESH_MS) return unwatched;
    return { totals: await spentOf(transcriptPath, sessionId, policy, read), at: now };
}

/** The session and its policy, or null where there is nothing to stop. */
function watchedOf(event, env, now) {
    const { quota, projectId } = barState.load(event.session_id);
    const auth = capture.resolveAuth(env);
    if (!quota || !auth || !event.transcript_path) return null;
    const { policy } = policyInForce(auth, projectId, env, now);
    const session = Ledger.readSession(event.session_id, env);
    return policy && !session.hasMod ? { auth, projectId, policy, session } : null;
}

/**
 * @param {object} event - Claude Code's event
 * @param {object} [env]
 * @param {{ read?: Function, now?: number, fetchImpl?: Function }} [deps]
 * @returns {Promise<(object|null)>} the cap that stops the event, or null
 */
async function check(event, env = process.env, deps = {}) {
    const now = deps.now || Date.now();
    const watched = watchedOf(event, env, now);
    if (!watched) return null;
    const { auth, projectId, policy, session } = watched;
    const sessionId = event.session_id;
    const { totals, at } = await readingOf(session, { transcriptPath: event.transcript_path, sessionId, policy, now, read: deps.read });
    const role = roleOfEvent(event, policy);
    const seen = Ledger.changeSession(sessionId, env, (state) => {
        // The module started while the transcript was being read.
        if (state.hasMod) return null;
        return { added: Ledger.noteUnwatched(state, totals, at), over: taskOver(state, role, policy) };
    });
    if (!seen) return null;
    const today = Ledger.dayOf(now);
    addToToday({ auth, projectId, today, env }, { sessionId, added: seen.added, at: now });
    if (seen.over || !hasDayCap(policy)) return seen.over;
    await refreshDay({ auth, projectId, env, now, fetchImpl: deps.fetchImpl }, today);
    return dayOver(Ledger.readDay(auth, projectId, today, env), role, policy);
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
