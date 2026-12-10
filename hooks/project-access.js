"use strict";

// Is the project restricted for this person? The session start learns the access from the API
// and persists it (`local-store.js`); the hooks that WRITE (capture, distillation, queue) ask
// here before storing or sending anything. Never throws: a doubt means "not blocked" (today's
// behavior), because the API still refuses what the person cannot write.

const localStore = require("./local-store");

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
        return store.loadAccess(projectId, { owner }) === "none";
    } catch {
        return false;
    }
}

module.exports = { isProjectBlocked };
