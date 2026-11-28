"use strict";

// REST client of the Khala MCP server. Mirrors `scripts/khala-share.js`: uses Node 20's global
// `fetch` (zero deps), an explicit timeout (rule 09), and resolves KHALA_URL/KHALA_API_KEY from
// the environment with the file fallback of `hooks/env-fallback.js`: Claude Code does NOT load
// `.env` when it starts an MCP server (same reason as the hooks). NEVER logs the api-key or any
// auth header. stdout is the MCP protocol channel: this module never writes to stdout/console.
// Failures become a `KhalaRequestError` (English message plus a `code` and `vars`) that the caller
// (`mcp/tools.js`) localizes into the tool result.

const { configuredValue } = require("../hooks/plugin-options");
const envFallback = require("../hooks/env-fallback");

const { DEFAULT_URL } = require("../hooks/default-url");
const { format } = require("../hooks/i18n");
const messages = require("../hooks/messages/mcp");
const REQUEST_TIMEOUT_MS = 10000;

/**
 * Reads KHALA_URL/KHALA_API_KEY from the plugin option and from files (the project `.env`, only
 * with `KHALA_PROJECT_ENV=1`; the machine credential `~/.khala/credentials`, where `/khala:login`
 * writes; and the `.env` at the plugin root) when they are not in the environment yet. A raw
 * `${...}` placeholder coming from `plugin.json` counts as absent. Same fallback as the hooks
 * (`hooks/env-fallback.js`). Silent when no file is readable: the caller reports the missing key.
 * @param {object} env - usually `process.env` (mutated in place)
 */
function loadEnvFallback(env) {
    envFallback.loadEnvFallback(env);
}

/**
 * Resolves `{ url, apiKey }` from the environment, with the file fallback. A missing `apiKey`
 * becomes `null` (the caller decides the error; this never throws).
 *
 * Resolves on a COPY of the environment, on every call: the MCP server lives for the whole
 * session, and caching the first key in `process.env` would keep using it after a new
 * `/khala:login` (the hooks would already send the new one — two organizations in one session).
 * @param {object} [env=process.env] - never mutated
 * @returns {{ url: string, apiKey: (string|null), project: (string|undefined), strict: boolean }}
 */
function getConfig(env = process.env) {
    return getConfigFrom(resolvedEnv(env));
}

/** A copy of `env` with the file fallback applied (credential files, plugin option). Never mutates `env`. */
function resolvedEnv(env = process.env) {
    const resolved = { ...env };
    loadEnvFallback(resolved);
    return resolved;
}

/**
 * The config from an already-resolved environment. `project`/`strict` come from the same
 * resolution as the key, so a `KHALA_PROJECT` set in a file pins the MCP tools like the hooks.
 */
function getConfigFrom(env) {
    return {
        url: configuredValue(env.KHALA_URL) || DEFAULT_URL,
        apiKey: configuredValue(env.KHALA_API_KEY) || null,
        project: configuredValue(env.KHALA_PROJECT) || undefined,
        strict: configuredValue(env.KHALA_PROJECT_STRICT) === "1",
    };
}

/** Builds the final URL (base + path + query string), skipping empty/undefined values. */
function buildUrl(baseUrl, routePath, query) {
    const endpoint = `${String(baseUrl).replace(/\/+$/, "")}${routePath}`;
    const params = new URLSearchParams();
    for (const [key, value] of Object.entries(query || {})) {
        if (value !== undefined && value !== null && value !== "") params.set(key, String(value));
    }
    const qs = params.toString();
    return qs ? `${endpoint}?${qs}` : endpoint;
}

/**
 * Unwraps a single-OBJECT response (e.g. `GET /me`): accepts both an already flat body and a
 * `{ data: {...} }` envelope. Never unwraps an array (that is a collection, see
 * `unwrapCollection`).
 * @param {unknown} payload
 * @returns {(object|null)}
 */
function unwrapObject(payload) {
    if (!payload || typeof payload !== "object") return null;
    if (payload.data && typeof payload.data === "object" && !Array.isArray(payload.data)) return payload.data;
    return payload;
}

/**
 * Unwraps a COLLECTION response (rule 22: `{ data, pagination }` or `{ data: [] }`). When
 * `payload.data` is already an array, the payload IS the final envelope and is returned as is
 * (keeps `pagination`/`totals`). It only unwraps when there is an extra wrapper
 * (`{ data: { data: [...], pagination } }`).
 * @param {unknown} payload
 * @returns {object}
 */
function unwrapCollection(payload) {
    if (!payload || typeof payload !== "object") return { data: [], pagination: { limit: 0, count: 0 } };
    if (Array.isArray(payload.data)) return payload;
    if (payload.data && typeof payload.data === "object") return payload.data;
    return payload;
}

/**
 * A failed request. `message` is English (for logs and tests); `code` and `vars` are the keys of
 * the `hooks/messages/mcp.js` catalog, so `mcp/tools.js` can show the person their own language.
 * It never carries the api-key.
 */
class KhalaRequestError extends Error {
    /**
     * @param {("networkError"|"httpError"|"notJson")} code
     * @param {object} vars - placeholders of that catalog entry
     */
    constructor(code, vars) {
        super(format(messages, "en", code, vars));
        this.name = "KhalaRequestError";
        this.code = code;
        this.vars = vars;
    }
}

/**
 * Sends the request with the explicit timeout and returns the parsed JSON body. Any failure
 * (network, timeout, non-2xx HTTP, non-JSON body) becomes a `KhalaRequestError`.
 */
async function requestJson(endpoint, init, routePath, fetchImpl) {
    let response;
    try {
        response = await fetchImpl(endpoint, { ...init, signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
    } catch (error) {
        throw new KhalaRequestError("networkError", { route: routePath, reason: error.message });
    }
    if (!response.ok) throw new KhalaRequestError("httpError", { route: routePath, status: response.status });
    try {
        return await response.json();
    } catch {
        throw new KhalaRequestError("notJson", { route: routePath });
    }
}

/**
 * Authenticated GET (by api-key) against the Khala backend. Explicit timeout (rule 09); any
 * failure (network, timeout, non-2xx HTTP, non-JSON body) becomes a `KhalaRequestError` with a
 * clear message. NEVER echoes the api-key.
 * @param {object} params
 * @param {string} params.url - Khala base URL (`KHALA_URL`)
 * @param {string} params.apiKey - the api-key in clear (`x-api-key`)
 * @param {string} params.path - endpoint path (e.g. `/observations`)
 * @param {object} [params.query] - query params (empty/undefined values are omitted)
 * @param {Function} [params.fetchImpl] - injection point for tests (default: global `fetch`)
 * @returns {Promise<unknown>} the parsed JSON body
 */
async function getJson({ url, apiKey, path: routePath, query, fetchImpl = fetch }) {
    const init = { method: "GET", headers: { "x-api-key": apiKey, "x-khala-source": "mcp", accept: "application/json" } };
    return requestJson(buildUrl(url, routePath, query), init, routePath, fetchImpl);
}

/**
 * POST with a JSON body. It exists because the knowledge QUERY routes (`/knowledge/search`,
 * `/knowledge/context`) take the query in the body, so `getJson` could not be reused. Same
 * error contract: a clear message, never the api-key.
 * @param {{ url: string, apiKey: string, path: string, body: object, fetchImpl?: Function }} params
 * @returns {Promise<object>}
 */
async function postJson({ url, apiKey, path: routePath, body, fetchImpl = fetch }) {
    const init = {
        method: "POST",
        headers: { "x-api-key": apiKey, "x-khala-source": "mcp", accept: "application/json", "content-type": "application/json" },
        body: JSON.stringify(body || {}),
    };
    return requestJson(buildUrl(url, routePath), init, routePath, fetchImpl);
}

module.exports = {
    DEFAULT_URL,
    REQUEST_TIMEOUT_MS,
    KhalaRequestError,
    loadEnvFallback,
    getConfig,
    getConfigFrom,
    resolvedEnv,
    buildUrl,
    unwrapObject,
    unwrapCollection,
    postJson,
    getJson,
};
