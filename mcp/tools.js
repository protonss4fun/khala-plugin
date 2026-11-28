"use strict";

// Khala MCP tools. Two groups, with deliberately different gates:
//
//   - QUERY (`search_memory`, `get_context`): for ANY developer with a valid api-key. This is
//     the reason the product exists: pull what the team already knows instead of rereading
//     files. Tenant scoping and the per-project ACL are enforced by the BACKEND (the api-key
//     resolves tenant and user), so there is no role gate here: querying your own team's memory
//     is normal use, not a manager privilege.
//
//   - MANAGEMENT (`list_observations`, `memory_cost`, `dev_status`, `list_projects`): for
//     MANAGERS/ADMINS only (TENANT_ADMIN or PLATFORM_ADMIN). Authenticated by the api-key issued
//     by `/khala:login` (`KHALA_API_KEY`). Before any action, each call checks the REAL role of
//     the key's owner through `GET /me` (fail-closed): a MEMBER api-key is refused with a clear
//     MCP error. The backend is also the source of truth for the role (the key inherits the role
//     of whoever created it, see `ApiKeyServices.authenticate`), but this gate avoids exposing
//     management data to a tool called by mistake with a MEMBER key.
//
// No `KHALA_API_KEY` configured gives a clear MCP error (never an unhandled exception, never a
// server crash). Same for network down or non-2xx HTTP. NEVER logs the api-key.
//
// Error text in a tool result is shown to a person, so it comes from `hooks/messages/mcp.js` in
// the locale of the environment the tools run with.

const { getConfig, getJson, postJson, resolvedEnv, unwrapObject, unwrapCollection } = require("./client");
const { format, translator } = require("../hooks/i18n");
const messages = require("../hooks/messages/mcp");

const ADMIN_ROLES = new Set(["TENANT_ADMIN", "PLATFORM_ADMIN"]);

// The English text of each gate, for tests and logs. A person gets it in their own language.
const NO_API_KEY_MESSAGE = format(messages, "en", "noApiKey");
const NOT_ADMIN_MESSAGE = format(messages, "en", "notAdmin");
/** Message of the PLAN gate on the management tools (the query tools work on any plan). */
const PLAN_REQUIRED_MESSAGE = (planName) => format(messages, "en", "planRequired", { planName });

/** An error whose text is a catalog entry: `code` and `vars` let the wrapper localize it. */
function catalogError(code, vars) {
    return Object.assign(new Error(format(messages, "en", code, vars)), { code, vars });
}

/** Formats the SUCCESS result of an MCP tool (a JSON text block). */
function jsonResult(data) {
    return { content: [{ type: "text", text: JSON.stringify(data, null, 2) }] };
}

/** Formats the ERROR result of an MCP tool. Never echoes the api-key. */
function errorResult(message) {
    return { content: [{ type: "text", text: `✗ ${message}` }], isError: true };
}

/**
 * ESTIMATED fields the tool never passes on (measured facts only).
 *
 * Since #42 the backend neither computes nor returns `tokensSaved`. The filter stays as a
 * version DEFENSE: this MCP server runs on the developer's machine (it ships with the plugin)
 * and talks to a remote backend whose deploy does not follow the plugin. A backend older than
 * #42 still sends the estimate, and without the filter it would show up for the assistant again.
 */
const ESTIMATED_FIELDS = ["tokensSaved"];

/** A copy of the object without the estimated fields (the input is not mutated). */
function omitEstimated(row) {
    if (!row || typeof row !== "object" || Array.isArray(row)) return row;
    return Object.fromEntries(Object.entries(row).filter(([key]) => !ESTIMATED_FIELDS.includes(key)));
}

/** Removes the estimated fields from every row (`data`) and from the usage envelope's `totals`. */
function withoutEstimates(envelope) {
    if (!envelope || typeof envelope !== "object") return envelope;
    const result = { ...envelope };
    if (Array.isArray(result.data)) result.data = result.data.map(omitEstimated);
    if (result.totals) result.totals = omitEstimated(result.totals);
    return result;
}

/**
 * Creates the query and management tools, all closed over the same `deps` (injection point for
 * tests: `env`/`fetchImpl`; production uses the global `process.env`/`fetch`).
 * @param {{ env?: object, fetchImpl?: Function }} [deps={}]
 * @returns {{ list_observations: Function, memory_cost: Function, dev_status: Function, list_projects: Function }}
 */
function createTools(deps = {}) {
    /**
     * The project a query uses. `KHALA_PROJECT` is the same override the hooks honor (see
     * hooks/project-id.js): without it, the MCP server searched the whole TENANT while the hooks
     * of the same session looked only at the session's project, giving two different memories in
     * one conversation. An explicit request from the model wins, except with
     * `KHALA_PROJECT_STRICT=1`, which pins everything to the project (the benchmark arm must not
     * reach the real memory).
     * @param {string} [requested] - the `projectId` the model passed
     * @returns {(string|undefined)}
     */
    function scopedProjectId(requested) {
        // Resolved like the key (env → plugin option → files), not read from the raw process env.
        const { project: pinned, strict } = getConfig(deps.env || process.env);
        if (pinned && strict) return pinned;
        return requested || pinned;
    }

    /**
     * Config for the QUERY tools: requires an api-key but does NOT check the role. Whoever has a
     * valid key is a member of the tenant, and reading your own team's memory is the normal flow.
     * @returns {{ url: string, apiKey: string }}
     */
    function requireApiKey() {
        const { url, apiKey } = getConfig(deps.env || process.env);
        if (!apiKey) throw catalogError("noApiKey");
        return { url, apiKey };
    }
    /**
     * Resolves the config and checks that the api-key owner's role is admin. Throws an `Error`
     * (caught by the tool wrapper) on any failure: no KHALA_API_KEY, network down, an
     * invalid/revoked api-key or a non-admin role.
     * @returns {Promise<{ url: string, apiKey: string, me: object }>}
     */
    async function requireAdmin() {
        const { url, apiKey } = getConfig(deps.env || process.env);
        if (!apiKey) throw catalogError("noApiKey");

        const raw = await getJson({ url, apiKey, path: "/me", fetchImpl: deps.fetchImpl });
        const me = unwrapObject(raw);
        if (!me || !ADMIN_ROLES.has(me.role)) throw catalogError("notAdmin");
        // The MANAGEMENT tools are a plan feature (Pro+). The role says "may"; the plan says
        // "is subscribed". A plan missing from the response (org without a tenant, an old /me)
        // does not block: the backend stays the source of truth for each endpoint.
        if (me.plan && me.plan.features && me.plan.features.mcpAdmin === false) {
            throw catalogError("planRequired", { planName: me.plan.name });
        }

        return { url, apiKey, me };
    }

    /**
     * GET /observations: the tenant/project observation timeline. `userId` is accepted but does
     * NOT filter server-side yet: observations carry no per-developer attribution today (only
     * `tenantId`/`projectId`/`sessionId`), so the result says so instead of faking a filter that
     * does not exist.
     */
    async function fetchObservations({ projectId, userId, limit } = {}, ctx) {
        const raw = await getJson({
            url: ctx.url,
            apiKey: ctx.apiKey,
            path: "/observations",
            query: { projectId: scopedProjectId(projectId), limit },
            fetchImpl: deps.fetchImpl,
        });
        const envelope = unwrapCollection(raw);
        if (!userId) return envelope;
        return {
            ...envelope,
            warning:
                "GET /observations does not filter by userId in the backend yet (observations are not " +
                "attributed to a developer today): the list below covers the whole tenant/project, not only " +
                `userId="${userId}".`,
        };
    }

    /**
     * GET /metrics/usage: the MEASURED cost of memory (injected context tokens, events and
     * latency). Without `userId` it groups by developer (`groupBy=user`) to compare developers;
     * with `userId` it keeps the default grouping (by action) filtered to that developer.
     *
     * The benchmarks showed that Khala does not save tokens, and the backend stopped estimating
     * it (#42). If an old backend still sends `tokensSaved`, the field is removed here, from every
     * row and from the totals (see `ESTIMATED_FIELDS`).
     */
    async function fetchMemoryCost({ userId, projectId } = {}, ctx) {
        const raw = await getJson({
            url: ctx.url,
            apiKey: ctx.apiKey,
            path: "/metrics/usage",
            query: { userId, projectId: scopedProjectId(projectId), groupBy: userId ? undefined : "user" },
            fetchImpl: deps.fetchImpl,
        });
        return withoutEstimates(unwrapCollection(raw));
    }

    /** GET /knowledge/projects: the tenant's indexed projects. */
    async function fetchProjects(_args, ctx) {
        const raw = await getJson({
            url: ctx.url,
            apiKey: ctx.apiKey,
            path: "/knowledge/projects",
            // Without a limit the API would return only 25 (rule 22); 100 is the cap and covers the largest tenant.
            query: { limit: 100 },
            fetchImpl: deps.fetchImpl,
        });
        return unwrapCollection(raw);
    }

    /**
     * Per-developer status: combines observations and the measured memory cost of the same
     * developer in one result (reuses the already resolved `ctx`, so a single `/me` call).
     * Without `userId` it returns the aggregate view (tenant observations plus cost grouped by
     * developer).
     */
    async function fetchDevStatus({ userId } = {}, ctx) {
        const [observations, memoryCost] = await Promise.all([
            fetchObservations({ userId }, ctx),
            fetchMemoryCost({ userId }, ctx),
        ]);
        return { userId: userId || null, observations, memoryCost };
    }

    /**
     * POST /knowledge/search: semantic (kNN) search over the tenant's knowledge. No LLM: the
     * embedding is OpenSearch's local model, so querying has no per-token cost.
     */
    async function searchMemory({ query, projectId, kind, limit } = {}, ctx) {
        if (!query || !String(query).trim()) throw catalogError("queryRequired");
        const raw = await postJson({
            url: ctx.url,
            apiKey: ctx.apiKey,
            path: "/knowledge/search",
            body: { query, projectId: scopedProjectId(projectId), kind, limit },
            fetchImpl: deps.fetchImpl,
        });
        return unwrapCollection(raw);
    }

    /**
     * POST /knowledge/context: COMPACTED context to inject into a prompt. Unlike
     * `search_memory`, it comes already trimmed and ready for the agent, optimized to spend few
     * tokens (it is the same endpoint the retrieval hook uses).
     */
    async function getContext({ query, projectId, kind, limit, minScore } = {}, ctx) {
        if (!query || !String(query).trim()) throw catalogError("contextQueryRequired");
        const raw = await postJson({
            url: ctx.url,
            apiKey: ctx.apiKey,
            path: "/knowledge/context",
            body: { query, projectId: scopedProjectId(projectId), kind, limit, minScore },
            fetchImpl: deps.fetchImpl,
        });
        return unwrapObject(raw) || raw;
    }

    /** The text of a failure, in the person's language when it is a catalog error. */
    function errorText(error) {
        if (!error.code || !Object.hasOwn(messages.en, error.code)) return error.message;
        // The locale may come from a file (`KHALA_LANG` in the machine credential), like the hooks.
        return translator(messages, resolvedEnv(deps.env || process.env))(error.code, error.vars);
    }

    /** Wraps a "raw" implementation (throws on error) into the MCP result format. */
    function wrap(rawImpl) {
        return async (args = {}) => {
            try {
                const ctx = await requireAdmin();
                const data = await rawImpl(args, ctx);
                return jsonResult(data);
            } catch (error) {
                return errorResult(errorText(error));
            }
        };
    }

    /** Same as `wrap`, but without the role gate: for the query tools. */
    function wrapOpen(rawImpl) {
        return async (args = {}) => {
            try {
                const data = await rawImpl(args, requireApiKey());
                return jsonResult(data);
            } catch (error) {
                return errorResult(errorText(error));
            }
        };
    }

    return {
        // Query: any developer with an api-key.
        search_memory: wrapOpen(searchMemory),
        get_context: wrapOpen(getContext),
        // Management: TENANT_ADMIN/PLATFORM_ADMIN only.
        list_observations: wrap(fetchObservations),
        memory_cost: wrap(fetchMemoryCost),
        dev_status: wrap(fetchDevStatus),
        list_projects: wrap(fetchProjects),
    };
}

module.exports = { createTools, ADMIN_ROLES, NO_API_KEY_MESSAGE, NOT_ADMIN_MESSAGE, PLAN_REQUIRED_MESSAGE };
