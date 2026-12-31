"use strict";

// WHAT A SESSION SPENT, FOR THE CAP — kept on this machine, in `~/.khala/quota` (0600).
//
// One file per session (the spending of each role, the caps it started with, what a person approved) and one per person,
// project and UTC day (the spending of the day on this machine, so the total of the server can be brought up to date).
// Numbers, roles and ids only, except the start of the open request's text, with the credentials masked: it is what a person
// approves. A digest tells one request from another.
//
// The guard runs as a short process per request, and subagents run at the same time: every change goes under a lock.
//
// Native modules only (hooks/ has no node_modules).

const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const { writeJson, ownerOf } = require("./local-store");
const { withLock } = require("./file-lock");
const { quotaDir, digest } = require("./quota-policy");
const { maskSecrets } = require("./secret-rules");
const Rules = require("./quota-rules");

const DIR_MODE = 0o700;
// Longer than Claude Code keeps a transcript (30 days): a session resumed later still has its spending.
const KEEP_MS = 35 * 24 * 60 * 60 * 1000;
// Requests of the same work within a minute are one row of the day.
const ROW_MS = 60 * 1000;
const COMMAND_MAX = 2000;
// A long session starts many subagents, and the file is written again at every request.
const MAX_AGENTS = 200;
// The records a retry can bring again.
const MAX_RECORDED = 100;
const UNWATCHED = "unwatched";

const dayOf = (ms) => new Date(ms).toISOString().slice(0, 10);
const sessionPath = (sessionId, env) => path.join(quotaDir(env), `session-${digest(sessionId)}.json`);
const dayPath = (auth, projectId, day, env) => path.join(quotaDir(env), `day-${ownerOf(auth).slice(0, 16)}-${digest(projectId)}-${day}.json`);

function readFile(file, empty) {
    let text;
    try {
        text = fs.readFileSync(file, "utf8");
    } catch (error) {
        if (error && error.code === "ENOENT") return empty;
        throw error;
    }
    // A damaged file throws: a cap that forgot what was spent would let everything through.
    return { ...empty, ...JSON.parse(text) };
}

function change(file, empty, apply) {
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: DIR_MODE });
    return withLock(`${file}.lock`, () => {
        const state = readFile(file, empty);
        const result = apply(state);
        writeJson(file, state);
        return result;
    });
}

const EMPTY_SESSION = () => ({ totals: {}, open: null, agents: {}, caps: {}, dayCaps: {}, extra: {}, granted: [], recorded: {}, builderModels: [], warned: [], hasMod: false, unwatched: null, model: "" });
const EMPTY_DAY = () => ({ rows: [], extra: {}, server: null, triedAt: 0, recorded: {} });

const readSession = (sessionId, env) => readFile(sessionPath(sessionId, env), EMPTY_SESSION());
const changeSession = (sessionId, env, apply) => change(sessionPath(sessionId, env), EMPTY_SESSION(), apply);
const readDay = (auth, projectId, day, env) => readFile(dayPath(auth, projectId, day, env), EMPTY_DAY());
const changeDay = (auth, projectId, day, env, apply) => change(dayPath(auth, projectId, day, env), EMPTY_DAY(), apply);

/** The activity and the role of the main conversation's open stretch. `role` is the one the cap uses. */
function workOf(open, policy) {
    const activity = open ? Rules.activityOfTurn(new Set(open.signs)) : "";
    return { activity, role: Rules.roleOf(activity, policy) || Rules.DEFAULT_ROLE };
}

/** A request's text as it is kept: masked, cut, and the digest of the whole. */
const textOf = (text) => ({ command: maskSecrets(text).slice(0, COMMAND_MAX), digest: crypto.createHash("sha256").update(text).digest("hex") });

/** Keeps the newest `max` of a map written in order. */
function keepNewest(map, max) {
    for (const key of Object.keys(map).slice(0, -max)) delete map[key];
}

/** Closes the open stretch into its role and opens another. */
function openStretch(state, policy, { turnId, ...text }) {
    if (state.open) {
        const { role } = workOf(state.open, policy);
        state.totals[role] = Rules.add(state.totals[role], state.open);
    }
    state.open = { turnId, command: text.command, digest: text.digest, part: (state.open?.turnId === turnId ? state.open.part : 0) + 1, signs: [], nano: 0, tokens: 0 };
}

/** What a role spent while no module watched (quota-prompt.js): the transcript now, less what it had at first sight. */
function spentUnwatched({ unwatched }, role) {
    if (!unwatched) return Rules.add();
    const now = Rules.add(unwatched.totals[role]);
    const base = Rules.add(unwatched.base[role]);
    // A turn that turned out to be other work takes its spending to another role.
    return { nano: Math.max(0, now.nano - base.nano), tokens: Math.max(0, now.tokens - base.tokens) };
}

/**
 * Takes what the transcript says now, with no module. @returns {object} what each role spent since the last time; less than
 * zero for a role that lost a turn to another
 */
function noteUnwatched(state, totals, at) {
    const roles = [...new Set([...Object.keys(totals), ...Object.keys(state.unwatched?.totals || {})])];
    const before = Object.fromEntries(roles.map((role) => [role, spentUnwatched(state, role)]));
    state.unwatched = { base: state.unwatched?.base || totals, totals, at };
    return Object.fromEntries(
        roles.map((role) => {
            const now = spentUnwatched(state, role);
            return [role, { nano: now.nano - before[role].nano, tokens: now.tokens - before[role].tokens }];
        })
    );
}

/** Puts what was spent with no module into the totals. */
function settleUnwatched(state) {
    for (const role of Object.keys(state.unwatched?.totals || {})) state.totals[role] = Rules.add(state.totals[role], spentUnwatched(state, role));
    state.unwatched = null;
}

/** At a session start: the module has to show up again. */
function forgetModule(state) {
    settleUnwatched(state);
    state.hasMod = false;
}

/** The module is here. */
function seeModule(state) {
    settleUnwatched(state);
    state.hasMod = true;
}

/** What a role spent in the session. */
function spentInSession(state, role, policy) {
    const closed = Rules.add(state.totals[role], spentUnwatched(state, role));
    return state.open && workOf(state.open, policy).role === role ? Rules.add(closed, state.open) : closed;
}

/** Adds a request to the day, or moves the rows of its stretch to the role the stretch turned out to be. */
function addToDay(day, { sessionId, stretch, role, spend, at }) {
    for (const row of day.rows) if (stretch && row.session === sessionId && row.stretch === stretch) row.role = role;
    const last = day.rows.findLast((row) => row.session === sessionId && row.stretch === stretch && row.role === role);
    // The row takes the time of its last request: a report sent in between is counted twice until the next one, never zero times.
    if (last && at - last.since < ROW_MS) Object.assign(last, Rules.add(last, spend), { at });
    else day.rows.push({ session: sessionId, stretch, role, since: at, at, ...spend });
}

/**
 * What the person spent today in a role: the server's total (every machine, up to each session's last report) and what this
 * machine spent after it. Without the server's, this machine's.
 */
function spentToday(day, role) {
    const { server } = day;
    const isAfter = (row) => !server || row.at > Math.min(server.askedAt, server.reported[row.session] ?? 0);
    const mine = day.rows.filter((row) => row.role === role && isAfter(row));
    return mine.reduce((sum, row) => Rules.add(sum, row), Rules.add(server?.roles[role]));
}

/** Deletes the files no session uses any more. Never throws. */
function prune(env, now = Date.now()) {
    try {
        const dir = quotaDir(env);
        for (const name of fs.readdirSync(dir)) {
            if (!/^(session|day)-/.test(name)) continue;
            const file = path.join(dir, name);
            if (now - fs.statSync(file).mtimeMs > KEEP_MS) fs.rmSync(file, { recursive: true, force: true });
        }
    } catch {
        // cleaned at another start
    }
}

module.exports = {
    dayOf,
    sessionPath,
    dayPath,
    readSession,
    changeSession,
    readDay,
    changeDay,
    workOf,
    openStretch,
    spentInSession,
    noteUnwatched,
    textOf,
    keepNewest,
    MAX_AGENTS,
    MAX_RECORDED,
    UNWATCHED,
    forgetModule,
    seeModule,
    addToDay,
    spentToday,
    prune,
};
