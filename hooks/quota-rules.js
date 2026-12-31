"use strict";

// THE RULES OF THE SMART QUOTA'S CAP — pure, with no file, clock or network.
//
// The cases in `tests/fixtures/quota-cap-cases.json` are the contract: another client of the same policy copies that file and
// has to give the same answers.
//
// Money is counted in whole nano-dollars (never a float of dollars) and is what the same use costs on the API at list price:
// for a subscription it is an estimate, not an invoice. A model with no known price counts its tokens only, so a cap in
// dollars does not stop it.
//
// Native modules only (hooks/ has no node_modules).

const { METERS } = require("./usage-transcript");
const { ROLE_OF, activityOfTurn } = require("./usage-roles");

const UNITS = Object.freeze({ usd_cents: "nano", tokens: "tokens" });
const NANO_PER_CENT = 10_000_000;
const PER_UNIT = Object.freeze({ usd_cents: NANO_PER_CENT, tokens: 1 });

// US$ per million tokens: input, output and cache read. The same table as the Khala API; a model that is not here has no price.
const PRICES = Object.freeze({
    "claude-fable-5-2": [8, 40, 0.2],
    "claude-mythos-5-2": [8, 40, 0.2],
    "claude-fable-5-1": [10, 50, 0.25],
    "claude-mythos-5-1": [10, 50, 0.25],
    "claude-fable-5": [10, 50, 1],
    "claude-mythos-5": [10, 50, 1],
    "claude-opus-5-6": [4, 20, 0.2],
    "claude-opus-5-5": [4, 20, 0.2],
    "claude-opus-5": [5, 25, 0.5],
    "claude-opus-4-8": [5, 25, 0.5],
    "claude-opus-4-7": [5, 25, 0.5],
    "claude-opus-4-6": [5, 25, 0.5],
    "claude-opus-4-5": [5, 25, 0.5],
    "claude-sonnet-5-6": [2, 10, 0.1],
    "claude-sonnet-5-5": [2, 10, 0.1],
    "claude-sonnet-5": [2, 10, 0.2],
    "claude-sonnet-4-6": [3, 15, 0.3],
    "claude-sonnet-4-5": [3, 15, 0.3],
    "claude-haiku-5-5": [0.1, 0.5, 0.01],
    "claude-haiku-4-5": [1, 5, 0.1],
});
// What may follow a known id: a release date and a variant (`claude-opus-5-5-20260401`, `claude-opus-5-5[1m]`).
const SUFFIX = /^(-\d{8})?(\[[a-z0-9]+\])?$/;
const CACHE_WRITE_5M = 1.25;
const CACHE_WRITE_1H = 2;

// Work nobody could classify still spends: it counts toward the builder's cap, which is what the main conversation does. The
// usage report keeps it without a role.
const DEFAULT_ROLE = "builder";
const HEAVY = "heavy";
const ECONOMY = "economy";

/** @returns {([number, number, number]|null)} input, output and cache read */
function priceOf(model) {
    const id = String(model || "").toLowerCase();
    const known = Object.keys(PRICES).find((name) => id.startsWith(name) && SUFFIX.test(id.slice(name.length)));
    return known ? PRICES[known] : null;
}

/**
 * What one request spent.
 * @param {string} model
 * @param {object} meters - the five counts of `usage-transcript.js`
 * @returns {{ nano: number, tokens: number }}
 */
function spendOf(model, meters) {
    const tokens = METERS.reduce((sum, meter) => sum + (meters[meter] || 0), 0);
    const price = priceOf(model);
    if (!price) return { nano: 0, tokens };
    const [input, output, cacheRead] = price;
    const inputs = meters.inputTokens + meters.cacheWrite5mTokens * CACHE_WRITE_5M + meters.cacheWrite1hTokens * CACHE_WRITE_1H;
    // US$ per million tokens is a thousand nano-dollars per token.
    return { nano: Math.round((inputs * input + meters.outputTokens * output + meters.cacheReadTokens * cacheRead) * 1000), tokens };
}

const add = (one, other) => ({ nano: (one?.nano || 0) + (other?.nano || 0), tokens: (one?.tokens || 0) + (other?.tokens || 0) });

/**
 * The cap that was reached, or null. A cap is reached when the spending gets to it: the next request is the one that waits.
 * @param {{ caps: object, extra?: object, spend: { nano: number, tokens: number } }} params - `caps` and `extra` by unit
 * @returns {({ unit: string, cap: number, spent: number, extra: number }|null)} `cap` with what was already approved;
 *   `extra` is what to ask for: half the cap at a time, enough to go on
 */
function reached({ caps = {}, extra = {}, spend }) {
    for (const [unit, field] of Object.entries(UNITS)) {
        const base = caps[unit];
        if (!base) continue;
        const cap = base + (extra[unit] || 0);
        const spent = Math.floor(spend[field] / PER_UNIT[unit]);
        if (spent < cap) continue;
        const step = Math.ceil(base / 2);
        return { unit, cap, spent, extra: step * (Math.floor((spent - cap) / step) + 1) };
    }
    return null;
}

/** Did the spending get to 80% of a cap? @returns {({ unit: string, cap: number, spent: number }|null)} */
function near({ caps = {}, extra = {}, spend }) {
    for (const [unit, field] of Object.entries(UNITS)) {
        if (!caps[unit]) continue;
        const cap = caps[unit] + (extra[unit] || 0);
        const spent = Math.floor(spend[field] / PER_UNIT[unit]);
        if (spent * 5 >= cap * 4) return { unit, cap, spent };
    }
    return null;
}

/**
 * The caps of a session after the policy was read again: a lower one counts at once, a higher one only for a new session, so
 * nobody raises the cap of the work that is stopped.
 * @param {object} [kept] - by unit
 * @param {object} now - by unit
 */
function lowest(kept, now) {
    if (!kept) return { ...now };
    const caps = {};
    for (const unit of Object.keys(UNITS)) {
        const values = [kept[unit], now[unit]].filter(Boolean);
        if (values.length) caps[unit] = Math.min(...values);
    }
    return caps;
}

const entryOf = (list, id) => (Array.isArray(list) ? list.find((item) => item && item.id === id) : undefined);

/** Who does an activity in this policy; "" when the activity is not known. */
const roleOf = (activity, policy) => (activity ? entryOf(policy.activities, activity)?.role || ROLE_OF[activity] || "" : "");
const isHeavy = (activity, policy) => entryOf(policy.activities, activity)?.weight === HEAVY;
const ruleOf = (role, policy) => entryOf(policy.roles, role) || {};

/** The caps of a role by unit. @param {("taskCap"|"dayCap")} which */
function capsOf(role, policy, which) {
    const rule = ruleOf(role, policy);
    return rule[which] && UNITS[rule.capUnit] ? { [rule.capUnit]: rule[which] } : {};
}

/** The same model, whatever the date, the variant or the case. */
const plain = (model) => String(model || "").toLowerCase().replace(/\[[a-z0-9]+\]$/, "").replace(/-\d{8}$/, "");
const isEconomy = (model) => /haiku/i.test(String(model || ""));

/**
 * Work this model should not do without a person's yes, or null.
 * @param {{ activity: string, model: string, policy: object, builderModels?: string[] }} params
 * @returns {("heavy_on_economy"|"same_model"|null)}
 */
function misfit({ activity, model, policy, builderModels = [] }) {
    if (!activity) return null;
    const role = roleOf(activity, policy);
    // The policy naming an economy model for the role is the approval: it asks for one to be saved.
    if (isHeavy(activity, policy) && isEconomy(model) && ruleOf(role, policy).tier !== ECONOMY) return "heavy_on_economy";
    if (role !== "checker") return null;
    const builder = ruleOf("builder", policy).model;
    // An organization that set neither model did not ask for the two to differ.
    if (!builder && !ruleOf("checker", policy).model) return null;
    return [builder, ...builderModels].filter(Boolean).map(plain).includes(plain(model)) ? "same_model" : null;
}

/** The model the policy gives a role, when Claude Code can run it; "" otherwise. */
function modelFor(role, policy) {
    const { model } = ruleOf(role, policy);
    return typeof model === "string" && model.startsWith("claude-") ? model : "";
}

module.exports = {
    DEFAULT_ROLE,
    UNITS,
    PRICES,
    priceOf,
    spendOf,
    add,
    reached,
    near,
    lowest,
    roleOf,
    capsOf,
    misfit,
    modelFor,
    activityOfTurn,
};
