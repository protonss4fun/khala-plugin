"use strict";

// Is the project restricted for this person? The session start learns the access from the API
// and persists it (`local-store.js`); the hooks that WRITE (capture, distillation, queue) ask
// here before storing or sending anything. Never throws: a doubt means "not blocked" (today's
// behavior), because the API still refuses what the person cannot write.

const localStore = require("./local-store");
const { RESTRICTED } = require("./access-values");

/**
 * True when the last known access of THIS account on the project is "none".
 * @param {string} projectId
 * @param {{ store?: object, owner?: string, url?: string, apiKey?: string }} [deps]
 *   the account comes from `owner` (a fingerprint) or from `url` + `apiKey`
 * @returns {boolean}
 */
function isProjectBlocked(projectId, deps = {}) {
    try {
        if (!projectId) return false;
        const store = deps.store || localStore;
        const owner = deps.owner !== undefined ? deps.owner : store.ownerOf({ url: deps.url, apiKey: deps.apiKey });
        return store.loadAccess(projectId, { owner }) === RESTRICTED;
    } catch {
        return false;
    }
}

/** Error code (in the heimdall error envelope) of a write refused for lack of access. */
const RESTRICTED_CODE = "PROJECT_RESTRICTED";

/**
 * Is the response the refusal of a write to a restricted project? The server answers 404 with
 * `PROJECT_RESTRICTED` in `cause.errors[].error`; a 404 without that code is still a plain refusal.
 * @param {{ status?: number, json?: Function }} response
 * @returns {Promise<boolean>}
 */
async function isRestrictedResponse(response) {
    if (!response || response.status !== 404 || typeof response.json !== "function") return false;
    try {
        const body = await response.json();
        // heimdall envelope: { name, cause: { errors: [{ error: "<CODE>", message }] }, requestId }.
        const errors = body && body.cause && body.cause.errors;
        return Array.isArray(errors) && errors.some((item) => item && item.error === RESTRICTED_CODE);
    } catch {
        return false;
    }
}

/**
 * Records that this account lost access to the project and deletes what the machine kept for it
 * (digest copy and retry queue). Never throws.
 * @param {string} projectId
 * @param {{ store?: object, owner?: string, url?: string, apiKey?: string }} [deps]
 * @returns {void}
 */
function markRestricted(projectId, deps = {}) {
    try {
        const store = deps.store || localStore;
        const owner = deps.owner !== undefined ? deps.owner : store.ownerOf({ url: deps.url, apiKey: deps.apiKey });
        store.saveAccess(projectId, RESTRICTED, { owner });
        store.forgetProject(projectId, { owner });
    } catch {
        // a local failure must not break the hook: the server keeps refusing the write
    }
}

module.exports = { isProjectBlocked, isRestrictedResponse, markRestricted, RESTRICTED_CODE };
