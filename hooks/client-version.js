"use strict";

// WHICH PLUGIN BUILD IS CALLING.
//
// Every call to the Khala API from the plugin (hooks, the MCP helper, /khala:share) carries
// `x-khala-client: khala-plugin/<version>`, the version of `.claude-plugin/plugin.json`. The API
// keeps the last one seen per key, so an org admin can tell who is still on an old build (for
// example, one without the read gate). Nothing personal: no hostname, no OS, no path.
//
// A manifest that cannot be read or has no x.y.z version sends no header (never a guess).
// Native modules only (the hooks/ directory has no node_modules).

const fs = require("fs");
const path = require("path");

const HEADER = "x-khala-client";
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

/**
 * The header naming this plugin build, to spread into a request's headers.
 * @returns {Object<string, string>} `{ "x-khala-client": "khala-plugin/x.y.z" }`, or `{}`
 */
function clientHeader() {
    if (cached === undefined) cached = pluginVersion();
    return cached ? { [HEADER]: `khala-plugin/${cached}` } : {};
}

module.exports = { HEADER, pluginVersion, clientHeader };
