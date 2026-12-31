#!/usr/bin/env node
"use strict";

// THE SMART QUOTA'S GUARD — may this request go to the model?
//
// The module (quota-mod.ts) runs this file before and after each request to the model, only in a session the smart quota
// watches: `node quota-guard.js <hello|check|decide|record|route>`, with the event as JSON on stdin and the answer on stdout. When it
// fails, it exits 1 and the module pauses: a broken check never lets the spending go on.
//
//   hello   says the module is there, before each prompt
//   check   looks at the spending and the policy: go, or paused with what to ask the person
//   decide  what the person answered in the plugin's own question; nothing written in the conversation gets here
//   record  what the request spent
//   route   the model the policy gives a subagent
//
// What is approved is a fingerprint of the session, folder, role, model, account, exact request and extra amount: with one of
// them changed it is another request. The approval is spent once. Khala keeps who approved what; with it out of reach, the
// person can still answer for their own task here, never for the cap of the day.
//
// This is a brake for honest work, not a wall: a program that runs as the person can change these files and use their key.
//
// Native modules only (hooks/ has no node_modules).

const crypto = require("crypto");
const fs = require("fs");
const capture = require("./session-capture");
const barState = require("./bar-state");
const { translator } = require("./i18n");
const MESSAGES = require("./messages/quota-guard");
const { maskSecrets } = require("./secret-rules");
const { metersOf, METERS } = require("./usage-transcript");
const { activityOfAgent, signOf } = require("./usage-roles");
const { accountCodes } = require("./usage-account");
const { sentPath } = require("./session-usage");
const { policyInForce, refreshPolicy } = require("./quota-policy");
const Rules = require("./quota-rules");
const Ledger = require("./quota-ledger");

const REQUEST_TIMEOUT_MS = 3000;
const POLICY_TIMEOUT_MS = 1500;
const DAY_FRESH_MS = 5 * 60 * 1000;
// With Khala out of reach, not every request waits for it.
const DAY_RETRY_MS = 60 * 1000;
// Each round spends an approval that was waiting; a request can wait for the task's cap, the day's and the model's.
const MAX_ROUNDS = 4;
const COMMAND_SHOWN = 160;
const DAY_CAP = "day_cap";
const TASK_CAP = "task_cap";

const sha256 = (text) => crypto.createHash("sha256").update(text).digest("hex");

// ── Khala ───────────────────────────────────────────────────────────────────────────────────────

/**
 * One call to the API. Never throws.
 * @returns {Promise<{ body?: object, refused?: number, isOffline?: boolean }>} `refused`: the status of a 4xx
 */
async function call({ auth, fetchImpl = fetch }, method, route, body) {
    try {
        const response = await fetchImpl(`${String(auth.url).replace(/\/+$/, "")}${route}`, {
            method,
            headers: { ...capture.buildAuthHeaders({ apiKey: auth.apiKey }), accept: "application/json", ...(body ? { "content-type": "application/json" } : {}) },
            ...(body ? { body: JSON.stringify(body) } : {}),
            signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
        });
        if (response.ok) return { body: await response.json() };
        return response.status >= 400 && response.status < 500 ? { refused: response.status } : { isOffline: true };
    } catch {
        return { isOffline: true };
    }
}

/**
 * Brings the server's total of the day, at most every five minutes. A failure keeps the one there was.
 * @param {{ auth: object, projectId: string, env: object, now: number, fetchImpl?: Function }} ctx
 */
async function refreshDay(ctx, day) {
    const { server, rows, triedAt } = Ledger.readDay(ctx.auth, ctx.projectId, day, ctx.env);
    if ((server && ctx.now - server.askedAt < DAY_FRESH_MS) || ctx.now - triedAt < DAY_RETRY_MS) return;
    // The reports are read first: one that goes out during the request counts twice, never zero times.
    const reported = Object.fromEntries([...new Set(rows.map(({ session }) => session))].map((session) => [session, reportedAt(session)]));
    const query = `userId=me&groupBy=role&projectId=${encodeURIComponent(ctx.projectId)}&from=${day}&to=${day}`;
    const { body } = await call(ctx, "GET", `/quota/costs?${query}`);
    if (!Array.isArray(body?.data)) {
        Ledger.changeDay(ctx.auth, ctx.projectId, day, ctx.env, (state) => void (state.triedAt = ctx.now));
        return;
    }
    const roles = {};
    for (const row of body.data) {
        const role = row.role || Rules.DEFAULT_ROLE;
        const tokens = METERS.reduce((sum, meter) => sum + (Number(row[meter]) || 0), 0);
        roles[role] = Rules.add(roles[role], { nano: Number(row.costNanoUsd) || 0, tokens });
    }
    Ledger.changeDay(ctx.auth, ctx.projectId, day, ctx.env, (state) => {
        state.server = { askedAt: ctx.now, reported, roles };
    });
}

/** Up to when Khala has what the session spent (session-usage.js); 0 when it has nothing. */
function reportedAt(sessionId) {
    try {
        return fs.statSync(sentPath(sessionId)).mtimeMs;
    } catch {
        return 0;
    }
}

// ── What the request is ─────────────────────────────────────────────────────────────────────────

/** Who is asking: the subagent, or the open stretch of the main conversation. Opens it on the first request. */
const subjectOf = (state, event, policy) => (event.agentId ? agentOf : mainOf)(state, event, policy);

function agentOf(state, { agentId, agentType, prompt = "" }, policy) {
    state.agents[agentId] ||= { activity: activityOfAgent(agentType), ...Ledger.textOf(prompt) };
    const { activity, command, digest } = state.agents[agentId];
    Ledger.keepNewest(state.agents, Ledger.MAX_AGENTS);
    return { key: agentId, stretch: agentId, command, digest, activity, role: Rules.roleOf(activity, policy) || Rules.DEFAULT_ROLE };
}

function mainOf(state, { turnId, prompt = "" }, policy) {
    if (turnId && state.open?.turnId !== turnId) Ledger.openStretch(state, policy, { turnId, ...Ledger.textOf(prompt) });
    const work = Ledger.workOf(state.open, policy);
    if (!state.open) return { key: "", stretch: "", ...Ledger.textOf(""), ...work };
    return { key: state.open.turnId, stretch: `${state.open.turnId}:${state.open.part}`, command: state.open.command, digest: state.open.digest, ...work };
}

/** The first thing that holds the request, or null; and the notice of 80%, once per cap. */
function heldBy(state, day, subject, { event, policy }) {
    const { role, activity, key } = subject;
    const kind = event.isCompact ? null : Rules.misfit({ activity, model: event.model, policy, builderModels: state.builderModels });
    if (kind && !state.granted.includes(`${kind}:${key}`)) return { held: { kind } };
    state.caps[role] = Rules.lowest(state.caps[role], Rules.capsOf(role, policy, "taskCap"));
    state.dayCaps[role] = Rules.lowest(state.dayCaps[role], Rules.capsOf(role, policy, "dayCap"));
    const task = { caps: state.caps[role], extra: state.extra[role], spend: Ledger.spentInSession(state, role, policy) };
    const today = { caps: state.dayCaps[role], extra: day.extra[role], spend: Ledger.spentToday(day, role) };
    for (const [name, limit] of [[TASK_CAP, task], [DAY_CAP, today]]) {
        const over = Rules.reached(limit);
        if (over) return { held: { kind: name, ...over } };
    }
    return policy.options.cap_80 === false ? {} : { notice: noticeOf(state, role, { near: task, nearDay: today }) };
}

/** The first cap at 80% nobody was told about. */
function noticeOf(state, role, limits) {
    for (const [text, limit] of Object.entries(limits)) {
        const close = Rules.near(limit);
        const mark = close && `${text}:${role}:${close.unit}:${close.cap}`;
        if (!close || state.warned.includes(mark)) continue;
        state.warned.push(mark);
        return { text, role, ...close };
    }
    return undefined;
}

/** Looks at the request under the session's lock. */
function look(ctx, event, policy, day) {
    return Ledger.changeSession(event.sessionId, ctx.env, (state) => {
        Ledger.seeModule(state);
        const subject = subjectOf(state, event, policy);
        const { held, notice } = heldBy(state, Ledger.readDay(ctx.auth, ctx.projectId, day, ctx.env), subject, { event, policy });
        return { notice, held: held && { ...held, role: subject.role, key: subject.key, command: subject.command, digest: subject.digest, model: event.model, day } };
    });
}

/** The fingerprint of what is approved. */
const hashOf = (held, event, account) =>
    sha256(JSON.stringify([event.sessionId, event.root || "", held.role, held.model, account, held.digest, held.extra || 0, held.unit || "", held.kind]));

// ── What the person reads ───────────────────────────────────────────────────────────────────────

/** The request in one line, with no secret in it. */
function shortOf(command) {
    const line = command.replace(/\s+/g, " ").trim();
    return line.length > COMMAND_SHOWN ? `${line.slice(0, COMMAND_SHOWN)}…` : line;
}

function textsOf(env) {
    const t = translator(MESSAGES, env);
    const number = (value, digits) => new Intl.NumberFormat(t.locale, { minimumFractionDigits: digits, maximumFractionDigits: digits }).format(value);
    const amount = (unit, value) => (unit === "tokens" ? t("tokens", { n: number(value, 0) }) : `US$ ${number(value / 100, 2)}`);
    const role = (id) => t(`role_${id}`);
    const why = (held) =>
        t(`why_${held.kind}`, {
            role: role(held.role),
            model: held.model,
            spent: held.unit && amount(held.unit, held.spent),
            cap: held.unit && amount(held.unit, held.cap),
        });
    const expected = (held, estimate) =>
        Number.isFinite(estimate?.amount) ? t("estimate", { amount: amount(held.unit || "usd_cents", estimate.amount), n: estimate.sessions }) : t("noEstimate");
    return {
        t,
        paused: (held, how) => t("paused", { why: why(held), how: t(how) }),
        notice: ({ text, ...near }) => t(text, { role: role(near.role), spent: amount(near.unit, near.spent), cap: amount(near.unit, near.cap) }),
        /** The question, with its answers. With a reason asked for, no button approves: the text the person writes does. */
        question: (held, { estimate, needsReason }) => {
            const extra = held.unit && amount(held.unit, held.extra);
            const vars = { why: why(held), next: t("next", { command: shortOf(held.command || t("noText")) }), extra, estimate: expected(held, estimate) };
            const approve = held.unit ? t("approveCap", { extra }) : t("approveModel");
            return {
                question: [t(held.unit ? "askCap" : "askModel", vars), needsReason ? t("askReason") : ""].filter(Boolean).join(" "),
                options: needsReason ? [t("deny"), t("denyToo")] : [approve, t("deny")],
                approve: needsReason ? null : approve,
                deny: t("deny"),
            };
        },
    };
}

// ── The four commands ───────────────────────────────────────────────────────────────────────────

/** Puts the approval to use: more room under the cap, or this one piece of work. */
function grant(ctx, event, held) {
    const raise = (state) => {
        const extra = (state.extra[held.role] ||= {});
        extra[held.unit] = (extra[held.unit] || 0) + held.extra;
    };
    if (held.kind === DAY_CAP) Ledger.changeDay(ctx.auth, ctx.projectId, held.day, ctx.env, raise);
    else Ledger.changeSession(event.sessionId, ctx.env, held.kind === TASK_CAP ? raise : (state) => void state.granted.push(`${held.kind}:${held.key}`));
}

/** Spends an approval on the server and puts it to use. @returns {Promise<boolean>} */
async function spend(ctx, event, held, id) {
    const { body } = await call(ctx, "POST", `/quota/decisions/${encodeURIComponent(id)}/consume`, { requestHash: held.hash });
    // The kind too: an approval of the task never opens the day.
    if (body?.status !== "used" || body.kind !== held.kind || (held.unit && (body.extra !== held.extra || body.unit !== held.unit))) return false;
    grant(ctx, event, held);
    return true;
}

/** Opens the request on Khala, or finds the one already open for the same fingerprint. */
async function openRequest(ctx, event, held) {
    return call(ctx, "POST", "/quota/decisions", {
        projectId: ctx.projectId,
        sessionId: event.sessionId,
        requestHash: held.hash,
        kind: held.kind,
        role: held.role,
        model: held.model,
        ...(ctx.account ? { account: ctx.account } : {}),
        command: held.command || textsOf(ctx.env).t("noText"),
        ...(held.unit ? { unit: held.unit, cap: held.cap, spent: held.spent, extra: held.extra } : {}),
    });
}

/** The pause, with the question when this person can answer it. */
function pauseOf(ctx, policy, held, answer) {
    const texts = textsOf(ctx.env);
    const isDay = held.kind === DAY_CAP;
    const canAsk = answer.isOffline ? !isDay : answer.body?.canResolve === true;
    let how = isDay ? "howDay" : "howAsk";
    if (answer.isOffline && isDay) how = "howOffline";
    if (answer.refused) how = answer.refused === 429 ? "howTooMany" : "howRefused";
    const needsReason = policy.options.approval_reason === true;
    return {
        go: false,
        text: texts.paused(held, how),
        ...(canAsk ? { ask: { ...texts.question(held, { estimate: answer.body?.estimate, needsReason }), held, decisionId: answer.body?.id || null } } : {}),
    };
}

/** The policy, asked again on the first request of a turn when the copy is old. */
async function policyNow(ctx, event) {
    const saved = policyInForce(ctx.auth, ctx.projectId, ctx.env, ctx.now);
    if (event.index !== 0 || saved.isFresh || (!saved.policy && !saved.isExpired)) return saved;
    await refreshPolicy(ctx.auth, ctx.projectId, ctx.env, { fetchImpl: ctx.fetchImpl, timeoutMs: POLICY_TIMEOUT_MS });
    return policyInForce(ctx.auth, ctx.projectId, ctx.env, ctx.now);
}

const hasDayCap = (policy) => policy.roles.some((role) => role?.dayCap);

async function check(ctx, event) {
    const { policy, isExpired } = await policyNow(ctx, event);
    // Said once per turn: a session open for a week outlived its copy of the policy.
    if (!policy) return { go: true, ...(isExpired && event.index === 0 ? { notice: textsOf(ctx.env).t("expired") } : {}) };
    const day = Ledger.dayOf(ctx.now);
    if (hasDayCap(policy)) await refreshDay(ctx, day);
    for (let round = 0; round < MAX_ROUNDS; round += 1) {
        const { held, notice } = look(ctx, event, policy, day);
        if (!held) return { go: true, ...(notice ? { notice: textsOf(ctx.env).notice(notice) } : {}) };
        const pause = await settle(ctx, event, policy, held);
        if (pause) return pause;
    }
    throw new Error("quota: too many requests waiting at once");
}

/** Uses the approval that is waiting for this request, and then answers null; else the pause. */
async function settle(ctx, event, policy, held) {
    // A summary is not worth a question: it waits with the work.
    if (event.isCompact) return { go: false, text: textsOf(ctx.env).paused(held, "howAsk") };
    // Asked only here: a request that goes through has no use for the account.
    ctx.account ??= (await accountCodes(event.sessionId, ctx.env, ctx.auth, { fetchImpl: ctx.fetchImpl }))(ctx.now);
    held.hash = hashOf(held, event, ctx.account);
    const answer = await openRequest(ctx, event, held);
    const isUsed = answer.body?.status === "approved" && (await spend(ctx, event, held, answer.body.id));
    return isUsed ? null : pauseOf(ctx, policy, held, answer);
}

/** What the person answered in the plugin's question. The module checks again after a yes. */
async function decide(ctx, event) {
    const { held, decisionId, isApproved, reason } = event;
    const texts = textsOf(ctx.env);
    const answer = decisionId
        ? await call(ctx, "POST", `/quota/decisions/${encodeURIComponent(decisionId)}/resolve`, {
              decision: isApproved ? "approve" : "deny",
              ...(reason ? { reason: maskSecrets(reason).slice(0, 500) } : {}),
          })
        : { isOffline: true };
    if (!isApproved) return { go: false, text: texts.paused(held, "howDenied") };
    if (answer.body?.status === "approved") {
        return (await spend(ctx, event, held, decisionId)) ? { go: true } : { go: false, text: texts.paused(held, "howRefused") };
    }
    // With Khala out of reach, the person still answers for their own task.
    if (answer.isOffline && held.kind !== DAY_CAP) {
        grant(ctx, event, held);
        return { go: true };
    }
    return { go: false, text: texts.paused(held, answer.isOffline ? "howOffline" : "howRefused") };
}

/** The usage as the module gives it, in the transcript's words. */
function usageOf(usage) {
    const { ephemeral_5m_input_tokens: short, ephemeral_1h_input_tokens: long, ...rest } = usage;
    if (short === undefined && long === undefined) return metersOf(rest);
    // `/cost` prices the part that names no lifetime as five minutes.
    const unnamed = Math.max(0, (rest.cache_creation_input_tokens || 0) - (short || 0) - (long || 0));
    return metersOf({ ...rest, cache_creation: { ephemeral_5m_input_tokens: (short || 0) + unnamed, ephemeral_1h_input_tokens: long || 0 } });
}

/** Runs `apply` once per record: a retry after half of it was written gets what the first time gave. */
function once(state, id, apply) {
    if (id && Object.hasOwn(state.recorded, id)) return state.recorded[id];
    const result = apply() ?? true;
    if (id) state.recorded[id] = result;
    Ledger.keepNewest(state.recorded, Ledger.MAX_RECORDED);
    return result;
}

function record(ctx, event) {
    const { policy } = policyInForce(ctx.auth, ctx.projectId, ctx.env, ctx.now);
    if (!policy || !event.usage) return { go: true };
    const meters = usageOf(event.usage);
    const { role, stretch, spent } = Ledger.changeSession(event.sessionId, ctx.env, (state) => once(state, event.recordId, () => addToSession(state, event, policy, meters)));
    Ledger.changeDay(ctx.auth, ctx.projectId, Ledger.dayOf(ctx.now), ctx.env, (day) =>
        once(day, event.recordId, () => Ledger.addToDay(day, { sessionId: event.sessionId, stretch, role, spend: spent, at: ctx.now }))
    );
    return { go: true };
}

/** Adds a request to the session. @returns {{ role: string, stretch: string, spent: object }} */
function addToSession(state, event, policy, meters) {
    // A summary right after a resume does not say its model: it is the one of the session's last request.
    const model = event.model || state.model || "";
    if (!event.agentId) state.model = model;
    const spent = Rules.spendOf(model, meters);
    const before = subjectOf(state, event, policy);
    if (event.agentId || !state.open) {
        state.totals[before.role] = Rules.add(state.totals[before.role], spent);
        return { role: before.role, stretch: before.stretch, spent };
    }
    Object.assign(state.open, Rules.add(state.open, spent));
    const signs = (event.toolUses || []).map(signOf).filter(Boolean);
    state.open.signs = [...new Set([...state.open.signs, ...signs])];
    const after = subjectOf(state, event, policy);
    if (after.activity === "code" && !state.builderModels.includes(event.model)) state.builderModels.push(event.model);
    // The approved plan is carried out under the same request, and it is other work.
    if (signs.includes("plan")) Ledger.openStretch(state, policy, state.open);
    return { role: after.role, stretch: after.stretch, spent };
}

function route(ctx, event) {
    const { policy } = policyInForce(ctx.auth, ctx.projectId, ctx.env, ctx.now);
    const role = policy && Rules.roleOf(activityOfAgent(event.agentType), policy);
    const model = role ? Rules.modelFor(role, policy) : "";
    return model ? { model } : {};
}

/** The module is in this session: `quota-prompt.js`, which runs right after, leaves the prompt to it. */
function hello(ctx, event) {
    Ledger.changeSession(event.sessionId, ctx.env, Ledger.seeModule);
    return { go: true };
}

const COMMANDS = Object.freeze({ hello, check, decide, record, route });

/**
 * Runs one command.
 * @param {("hello"|"check"|"decide"|"record"|"route")} name
 * @param {object} event - `sessionId` and what the command needs
 * @param {object} [env]
 * @param {{ fetchImpl?: Function, now?: number, projectId?: string }} [deps]
 * @returns {Promise<object>}
 */
async function run(name, event, env = process.env, deps = {}) {
    const auth = capture.resolveAuth(env);
    const projectId = deps.projectId || barState.load(event.sessionId).projectId;
    if (!auth) return { go: true };
    // The module only asks in a watched session, which has a project: without it the bar's file was lost, and the check failed.
    if (!projectId) throw new Error("quota: the session's project is unknown");
    return COMMANDS[name]({ env, auth, projectId, now: deps.now || Date.now(), fetchImpl: deps.fetchImpl }, event);
}

module.exports = { run, hashOf, textsOf, refreshDay, hasDayCap };

// Direct execution (quota-mod.ts runs `node hooks/quota-guard.js <command>`).
if (require.main === module) {
    capture.loadEnvFallback(process.env);
    capture
        .readStdin(process.stdin)
        .then((raw) => run(process.argv[2], JSON.parse(raw)))
        .then((answer) => process.stdout.write(JSON.stringify(answer)))
        .catch(() => {
            process.exitCode = 1;
        });
}
