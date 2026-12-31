"use strict";

// THE SMART QUOTA AT THE SESSION START — brings the policy and says whether this session is watched.
//
// `session-start.js` calls it after the organization's settings are renewed. With the smart quota off it asks nothing and only
// takes the mark off a session that had it.
//
// Native modules only (hooks/ has no node_modules).

const barState = require("./bar-state");
const memorySettings = require("./memory-settings");
const { translator } = require("./i18n");
const MESSAGES = require("./messages/quota-guard");
const { refreshPolicy, policyInForce } = require("./quota-policy");
const Ledger = require("./quota-ledger");

/**
 * Never throws.
 * @param {{ auth: { url: string, apiKey: string }, projectId: (string|null), sessionId: string }} session
 * @param {object} [env]
 * @param {{ fetchImpl?: Function, now?: number, state?: object }} [deps]
 * @returns {Promise<string>} what to tell the person, or ""
 */
async function startQuota({ auth, projectId, sessionId }, env = process.env, deps = {}) {
    const state = deps.state || barState;
    try {
        if (!sessionId) return "";
        if (!projectId || !memorySettings.isOn("smartQuota", env, auth)) {
            state.recordQuota(sessionId, false);
            return "";
        }
        await refreshPolicy(auth, projectId, env, { fetchImpl: deps.fetchImpl });
        const { policy, isExpired } = policyInForce(auth, projectId, env, deps.now);
        // Another program may open the session this time: the module says it is there at the next prompt.
        if (policy) Ledger.changeSession(sessionId, env, Ledger.forgetModule);
        state.recordQuota(sessionId, Boolean(policy));
        Ledger.prune(env, deps.now);
        return isExpired ? translator(MESSAGES, env)("expired") : "";
    } catch {
        return "";
    }
}

module.exports = { startQuota };
