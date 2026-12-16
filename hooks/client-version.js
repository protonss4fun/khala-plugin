"use strict";

// WHICH PLUGIN BUILD IS CALLING.
//
// Every call to the Khala API from the plugin (hooks, the MCP helper, /khala:share) carries
// `x-khala-client: khala-plugin/<version> (<agent>)`: the version of `.claude-plugin/plugin.json`
// and, in the User-Agent comment form, the agent that runs the hook. The API keeps the last version
// per key, so an org admin can tell who is still on an old build, and the last use per agent: the
// device login gives one key per machine, and the Connect page has to tell Antigravity's call from
// Claude Code's on it. Nothing personal: no hostname, no OS, no path.
//
// A manifest that cannot be read or has no x.y.z version sends no header (never a guess).
// Native modules only (the hooks/ directory has no node_modules).

const fs = require("fs");
const path = require("path");

const HEADER = "x-khala-client";
// Set by hooks/agent-hook.js from `--agent`; unset in a Claude Code hook, which runs directly.
const AGENT_ENV = "KHALA_CLIENT_AGENT";
// Adapter name → the agent id the API and the Connect page use (both Grok Build adapters are one agent).
const AGENT_IDS = Object.freeze({
    antigravity: "antigravity",
    codex: "codex",
    copilot: "copilot",
    devin: "devin",
    grok: "grok-build",
    "grok-tui": "grok-build",
    openclaw: "openclaw",
});
const MANIFEST = path.join(__dirname, "..", ".claude-plugin", "plugin.json");
// Plain x.y.z, the form scripts/check-plugin-version.js enforces; anything else sends no header.
const VERSION = /^\d+\.\d+\.\d+$/;

let cached;

/**
 * The plugin's version from its manifest.
 * @param {() => string} [read] - reads the manifest text (the real file by default)
 * @returns {?string} `x.y.z`, or null when the manifest is missing or has no such version
 */
function pluginVersion(read = () => fs.readFileSync(MANIFEST, "utf8")) {
    try {
        const version = JSON.parse(read()).version;
        return typeof version === "string" && VERSION.test(version) ? version : null;
    } catch {
        return null;
    }
}

/** `x.y.z` → [x, y, z]; any other form → null. */
function parseVersion(version) {
    const m = /^(\d+)\.(\d+)\.(\d+)$/.exec(String(version || "").trim());
    return m ? m.slice(1).map(Number) : null;
}

/** Is `head` strictly greater than `base`? An invalid version is never greater. */
function isNewer(head, base) {
    const h = parseVersion(head);
    const b = parseVersion(base);
    if (!h || !b) return false;
    for (let i = 0; i < 3; i += 1) {
        if (h[i] !== b[i]) return h[i] > b[i];
    }
    return false;
}

/**
 * The agent running this process: the adapter agent-hook.js names, or Claude Code when none does.
 * @param {object} [env=process.env]
 * @returns {?string} the agent id, or null for an adapter name it does not know (never a guess)
 */
function agentOf(env = process.env) {
    const adapter = env[AGENT_ENV];
    if (!adapter) return "claude-code";
    return Object.prototype.hasOwnProperty.call(AGENT_IDS, adapter) ? AGENT_IDS[adapter] : null;
}

/** Is it Claude Code with a person in front of it? `sdk-cli` is `claude -p`; `sdk-ts` and `sdk-py`, the SDK. */
function hasReader(env = process.env) {
    return agentOf(env) === "claude-code" && !String(env.CLAUDE_CODE_ENTRYPOINT || "").startsWith("sdk-");
}

/**
 * The header naming this plugin build and agent, to spread into a request's headers.
 * @param {object} [env=process.env]
 * @returns {Object<string, string>} `{ "x-khala-client": "khala-plugin/x.y.z (agent)" }`, or `{}`
 */
function clientHeader(env = process.env) {
    if (cached === undefined) cached = pluginVersion();
    if (!cached) return {};
    const agent = agentOf(env);
    return { [HEADER]: agent ? `khala-plugin/${cached} (${agent})` : `khala-plugin/${cached}` };
}

module.exports = { HEADER, AGENT_ENV, pluginVersion, parseVersion, isNewer, clientHeader, agentOf, hasReader };
