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

/** Código de erro (corpo do envelope do heimdall) da gravação recusada por falta de acesso. */
const RESTRICTED_CODE = "PROJECT_RESTRICTED";

/**
 * A resposta é a recusa de gravação em projeto restrito? O servidor responde 404 com
 * `PROJECT_RESTRICTED` em `cause.errors[].error`; um 404 sem esse código continua sendo uma recusa comum.
 * @param {{ status?: number, json?: Function }} response
 * @returns {Promise<boolean>}
 */
async function isRestrictedResponse(response) {
    if (!response || response.status !== 404 || typeof response.json !== "function") return false;
    try {
        const body = await response.json();
        // Envelope do heimdall: { name, cause: { errors: [{ error: "<CODE>", message }] }, requestId }.
        const errors = body && body.cause && body.cause.errors;
        return Array.isArray(errors) && errors.some((item) => item && item.error === RESTRICTED_CODE);
    } catch {
        return false;
    }
}

/**
 * Grava que esta conta ficou sem acesso ao projeto e apaga o que a máquina guardava dela
 * (cópia do digest e fila de reenvio). Nunca lança.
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
        // falha local não pode quebrar o hook: o servidor segue recusando a gravação
    }
}

module.exports = { isProjectBlocked, isRestrictedResponse, markRestricted, RESTRICTED_CODE };
