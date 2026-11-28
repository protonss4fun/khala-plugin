#!/usr/bin/env node
"use strict";

// Entry point of the Khala MCP server: 2 QUERY tools (any developer with an api-key) and 4
// MANAGEMENT tools (admin-only), consumed by Claude Code. **stdio** transport (the MCP standard):
// one JSON-RPC 2.0 message per line. stdout is the protocol CHANNEL: this module only writes the
// responses to it; diagnostics go to stderr.
//
// NATIVE MODULES ONLY, like the hooks. The installed plugin is a copy of the repository WITHOUT
// `node_modules` (`claude plugin install` does not run `npm install`): with the MCP SDK, the
// server died on `require` and Claude Code showed Khala as "failed to connect", leaving the
// developer without `search_memory`. The protocol Claude Code uses here is small (initialize,
// ping, tools/list, tools/call), and that is all this file implements.
//
// Authentication: the api-key from `/khala:login` (`KHALA_API_KEY`, falling back to the machine
// credential `~/.khala/credentials` and, with `KHALA_PROJECT_ENV=1`, to the project's `.env`; see
// `hooks/env-fallback.js`). The key owner's role is checked on EVERY management tool call
// (`mcp/tools.js`).
//
// Tool and parameter descriptions below are read by the model, so they are English only. Error
// text inside a tool result is localized in `mcp/tools.js`.

const fs = require("node:fs");
const path = require("node:path");
const readline = require("node:readline");
const { createTools } = require("./tools");

const SERVER_NAME = "khala-admin";
// The server announces the plugin version, so `initialize` tells which release is running.
const SERVER_VERSION = pluginVersion();

/** The version in `.claude-plugin/plugin.json`; "0.0.0" when the manifest cannot be read. */
function pluginVersion() {
    try {
        const manifest = JSON.parse(fs.readFileSync(path.join(__dirname, "..", ".claude-plugin", "plugin.json"), "utf8"));
        return typeof manifest.version === "string" && manifest.version ? manifest.version : "0.0.0";
    } catch {
        return "0.0.0";
    }
}

// MCP protocol versions this server speaks. The client asks for one; if it is not on the list we
// answer with the newest and the client decides (the `initialize` rule of the specification).
const SUPPORTED_PROTOCOL_VERSIONS = Object.freeze(["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"]);

// JSON-RPC 2.0 error codes.
const PARSE_ERROR = -32700;
const INVALID_REQUEST = -32600;
const METHOD_NOT_FOUND = -32601;
const INVALID_PARAMS = -32602;
const INTERNAL_ERROR = -32603;

const text = (description) => ({ type: "string", description });
const count = (description) => ({ type: ["string", "number"], description });

/** The 6 tools: name, title, description and the JSON Schema of the arguments. */
const TOOL_DEFINITIONS = Object.freeze([
    // ---- QUERY: any developer with an api-key (the backend applies tenant + ACL) ----------
    {
        name: "search_memory",
        title: "Search the team's memory",
        description:
            "Semantic (kNN) search over the team's knowledge: code, docs, ADRs and observations from " +
            "earlier sessions (POST /knowledge/search). Use it BEFORE rereading files or redoing an " +
            "investigation: that is what Khala exists for. No token cost: the embedding is a local model.",
        inputSchema: {
            type: "object",
            properties: {
                query: text("What you want to find (natural language)"),
                projectId: text("Restrict to one indexed project"),
                kind: text("Filter by type: code|doc|adr|claudemd|openapi|migration|config|observation"),
                limit: count("Max snippets (default 25, cap 100)"),
            },
            required: ["query"],
        },
    },
    {
        name: "get_context",
        title: "Compacted context for the prompt",
        description:
            "Returns the relevant context already COMPACTED, to inject into your reasoning (POST /knowledge/context). " +
            "Unlike search_memory, which returns the raw snippets, this one comes trimmed to spend few " +
            "tokens. Use it to get your bearings on a subject before acting.",
        inputSchema: {
            type: "object",
            properties: {
                query: text("Subject/question that needs context"),
                projectId: text("Restrict to one indexed project"),
                kind: text("Filter by content type"),
                limit: count("Max snippets considered"),
                minScore: count("Similarity cutoff (0-1)"),
            },
            required: ["query"],
        },
    },
    // ---- MANAGEMENT: TENANT_ADMIN/PLATFORM_ADMIN only ------------------------------------
    {
        name: "list_observations",
        title: "List observations",
        description:
            "[Admin-only] Lists the tenant's recent observations (the session-learning timeline, " +
            "GET /observations). Filters by project; 'userId' is not honored by the backend yet " +
            "(observations are not attributed to a developer today), and the result says so.",
        inputSchema: {
            type: "object",
            properties: {
                projectId: text("Filter by indexed project"),
                userId: text("Reserved: does not filter server-side yet"),
                limit: count("Max items (default 25, cap 100)"),
            },
        },
    },
    {
        name: "memory_cost",
        title: "Memory cost",
        description:
            "[Admin-only] What Khala's memory cost, measured (GET /metrics/usage): injected context " +
            "tokens, number of events and average latency. Without 'userId' it groups by developer " +
            "(compare developers); with 'userId' it shows that developer's breakdown by action.",
        inputSchema: {
            type: "object",
            properties: {
                userId: text("Filter by developer (uuid)"),
                projectId: text("Filter by project"),
            },
        },
    },
    {
        name: "dev_status",
        title: "Status per developer",
        description:
            "[Admin-only] Combines a developer's recent observations and the measured memory cost " +
            "(injected context tokens, events, latency) in one result. Without 'userId' it returns the " +
            "tenant-wide view (cost grouped by developer).",
        inputSchema: {
            type: "object",
            properties: { userId: text("The developer's uuid") },
        },
    },
    {
        name: "list_projects",
        title: "List projects",
        description: "[Admin-only] Lists the tenant's indexed projects (GET /knowledge/projects).",
        inputSchema: { type: "object", properties: {} },
    },
]);

const success = (id, result) => ({ jsonrpc: "2.0", id, result });
const failure = (id, code, message) => ({ jsonrpc: "2.0", id, error: { code, message } });

/**
 * Builds the server: the `createTools` tools plus the JSON-RPC message dispatch. `deps` can be
 * injected for tests (`env`/`fetchImpl`); in production (`main()`) nothing is passed.
 * @param {{ env?: object, fetchImpl?: Function }} [deps={}]
 * @returns {{ tools: ReadonlyArray<object>, handlers: object, handle: (msg: object) => Promise<(object|null)> }}
 */
function buildServer(deps = {}) {
    const handlers = createTools(deps);
    const byName = new Map(TOOL_DEFINITIONS.map((tool) => [tool.name, tool]));

    async function callTool(id, rawParams) {
        const params = rawParams ?? {};
        const tool = byName.get(params.name);
        if (!tool) return failure(id, INVALID_PARAMS, `Unknown tool: ${params.name}`);
        const args = params.arguments && typeof params.arguments === "object" ? params.arguments : {};
        const missing = (tool.inputSchema.required || []).filter((field) => args[field] === undefined);
        if (missing.length) return failure(id, INVALID_PARAMS, `Missing arguments: ${missing.join(", ")}`);
        // Tools never throw: a business error comes back as a result with `isError` (mcp/tools.js).
        return success(id, await handlers[tool.name](args));
    }

    function initialize(id, params) {
        const requested = params?.protocolVersion;
        const protocolVersion = SUPPORTED_PROTOCOL_VERSIONS.includes(requested)
            ? requested
            : SUPPORTED_PROTOCOL_VERSIONS[0];
        return success(id, {
            protocolVersion,
            capabilities: { tools: { listChanged: false } },
            serverInfo: { name: SERVER_NAME, version: SERVER_VERSION },
        });
    }

    /**
     * Answers ONE message. A notification (no `id`) has no response: returns `null`.
     * @param {object} message - the already decoded JSON-RPC message
     * @returns {Promise<(object|null)>}
     */
    async function handle(message) {
        if (!message || message.jsonrpc !== "2.0" || typeof message.method !== "string") {
            return failure(message && message.id !== undefined ? message.id : null, INVALID_REQUEST, "Invalid JSON-RPC message");
        }
        const { id, method, params } = message;
        if (id === undefined) return null;
        const route = Object.hasOwn(routes, method) ? routes[method] : null;
        return route ? route(id, params) : failure(id, METHOD_NOT_FOUND, `Method not supported: ${method}`);
    }

    // The MCP methods Claude Code calls on a tools-only server.
    const routes = Object.freeze({
        initialize,
        ping: (id) => success(id, {}),
        "tools/list": (id) => success(id, { tools: TOOL_DEFINITIONS }),
        "tools/call": callTool,
    });

    return { tools: TOOL_DEFINITIONS, handlers, handle };
}

/**
 * Wires the server to a pair of streams: reads one message per line from `input` and writes each
 * response, one per line, to `output`. Returns a Promise that resolves when `input` closes and
 * the pending responses are out.
 * @param {{ handle: Function }} server
 * @param {{ input: NodeJS.ReadableStream, output: NodeJS.WritableStream, log?: (line: string) => void }} io
 * @returns {Promise<void>}
 */
function serve(server, { input, output, log = (line) => process.stderr.write(`${line}\n`) }) {
    const pending = new Set();
    const send = (response) => {
        if (response) output.write(`${JSON.stringify(response)}\n`);
    };

    const lines = readline.createInterface({ input, crlfDelay: Infinity });
    lines.on("line", (line) => {
        if (!line.trim()) return;
        let message;
        try {
            message = JSON.parse(line);
        } catch {
            send(failure(null, PARSE_ERROR, "Invalid JSON"));
            return;
        }
        const work = server
            .handle(message)
            .then(send)
            .catch((error) => {
                // Never echoes arguments (they may carry the api-key): only the error message.
                log(`[khala-mcp] error in ${message.method}: ${error.message}`);
                if (message.id !== undefined) send(failure(message.id, INTERNAL_ERROR, "Internal error in the MCP server"));
            })
            .finally(() => pending.delete(work));
        pending.add(work);
    });

    return new Promise((resolve) => {
        lines.on("close", () => Promise.allSettled([...pending]).then(() => resolve()));
    });
}

/** Starts the server on stdio (Claude Code talks to it over stdin/stdout). */
function main() {
    return serve(buildServer(), { input: process.stdin, output: process.stdout });
}

module.exports = { buildServer, serve, TOOL_DEFINITIONS, SUPPORTED_PROTOCOL_VERSIONS };

if (require.main === module) {
    main().catch((error) => {
        // stdout is the MCP channel: diagnostics go to stderr only (never logs the api-key).
        process.stderr.write(`[khala-mcp] fatal: ${error.message}\n`);
        process.exitCode = 1;
    });
}
