"use strict";

// THE QUOTA POLICY OF THE PROJECT: which model does each kind of work and how much each role may spend.
//
// Set in the Khala console (Quota and models). `session-start.js` fetches it at each session start, only with the smart quota
// on, and keeps it in `~/.khala/quota-policy-<account>-<project>.json` (0600), one file per account and project. With the API
// out, the copy counts for up to 7 days; after that the quota stops acting and the person is told. A project the person lost
// access to has its copy deleted.
//
// Native modules only (hooks/ has no node_modules).

const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const { credentialsPathFor } = require("./machine-credentials");
const { ownerOf, writeJson } = require("./local-store");
const { buildAuthHeaders } = require("./session-capture");
const { isRestrictedResponse } = require("./project-access");
const memorySettings = require("./memory-settings");

const CONTRACT = "quota/1";
const MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
// During a session, the first request of a turn asks again when the copy is older than this: a lower cap counts at once.
const FRESH_MS = 10 * 60 * 1000;
const REQUEST_TIMEOUT_MS = 3000;
const NAME_CHARS = 16;

const digest = (text) => crypto.createHash("sha256").update(String(text)).digest("hex").slice(0, NAME_CHARS);

/** The folder of the quota's own files. */
const quotaDir = (env = process.env) => path.join(path.dirname(credentialsPathFor(env)), "quota");

function policyPath(auth, projectId, env = process.env) {
    return path.join(path.dirname(credentialsPathFor(env)), `quota-policy-${ownerOf(auth).slice(0, NAME_CHARS)}-${digest(projectId)}.json`);
}

/** Only what the guard uses; null for a body of another contract. */
function cleanPolicy(body) {
    if (!body || body.contract !== CONTRACT || typeof body.enabled !== "boolean") return null;
    const { enabled, version, options, activities, roles } = body;
    if (!Array.isArray(activities) || !Array.isArray(roles)) return null;
    return { enabled, version, options: options && typeof options === "object" ? options : {}, activities, roles };
}

/**
 * The saved copy of this account and project.
 * @returns {({ policy: object, ageMs: number }|null)} null with no copy, another account's or an unreadable one
 */
function readPolicy(auth, projectId, env = process.env, now = Date.now()) {
    try {
        const saved = JSON.parse(fs.readFileSync(policyPath(auth, projectId, env), "utf8"));
        // Saved a moment after `now` was read: new. Saved far in the future: a clock that went wrong.
        const ageMs = now - saved.savedAt;
        if (saved.owner !== ownerOf(auth) || !(ageMs > -FRESH_MS)) return null;
        const policy = cleanPolicy({ contract: CONTRACT, ...saved.policy });
        return policy ? { policy, ageMs } : null;
    } catch {
        return null;
    }
}

function forgetPolicy(auth, projectId, env = process.env) {
    fs.rmSync(policyPath(auth, projectId, env), { force: true });
}

/** An answer that says the quota does not act here: turned off, or no access to the project. */
async function isOver(response) {
    if (response.status !== 404) return false;
    if (await isRestrictedResponse(response.clone())) return true;
    const body = await response.json().catch(() => null);
    return JSON.stringify(body || "").includes("QUOTA_DISABLED");
}

/**
 * Asks the API and keeps the answer. Never throws.
 * @param {{ url: string, apiKey: string }} auth
 * @param {string} projectId
 * @param {object} [env]
 * @param {{ fetchImpl?: Function, timeoutMs?: number }} [deps]
 * @returns {Promise<("saved"|"over"|"failed")>} `failed` leaves the copy as it was
 */
async function refreshPolicy(auth, projectId, env = process.env, deps = {}) {
    try {
        const response = await (deps.fetchImpl || fetch)(`${String(auth.url).replace(/\/+$/, "")}/quota/policy?projectId=${encodeURIComponent(projectId)}`, {
            headers: { ...buildAuthHeaders({ apiKey: auth.apiKey }), accept: "application/json" },
            signal: AbortSignal.timeout(deps.timeoutMs || REQUEST_TIMEOUT_MS),
        });
        if (!response.ok) {
            if (!(await isOver(response))) return "failed";
            forgetPolicy(auth, projectId, env);
            return "over";
        }
        const policy = cleanPolicy(await response.json());
        if (!policy) return "failed";
        const file = policyPath(auth, projectId, env);
        fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
        writeJson(file, { owner: ownerOf(auth), savedAt: Date.now(), policy });
        return "saved";
    } catch {
        return "failed";
    }
}

/**
 * The policy that acts now.
 * @returns {{ policy: (object|null), isExpired: boolean, isFresh: boolean }} no policy: the quota is off here;
 *   `isExpired`: there was one, too old to trust
 */
function policyInForce(auth, projectId, env = process.env, now = Date.now()) {
    const none = { policy: null, isExpired: false, isFresh: false };
    if (!auth || !projectId || !memorySettings.isOn("smartQuota", env, auth)) return none;
    const saved = readPolicy(auth, projectId, env, now);
    if (!saved || !saved.policy.enabled) return none;
    if (saved.ageMs > MAX_AGE_MS) return { ...none, isExpired: true };
    return { policy: saved.policy, isExpired: false, isFresh: saved.ageMs < FRESH_MS };
}

module.exports = { MAX_AGE_MS, FRESH_MS, quotaDir, policyPath, readPolicy, refreshPolicy, policyInForce, digest };
