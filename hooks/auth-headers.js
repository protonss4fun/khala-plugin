"use strict";

// The auth headers of every request the hooks make. Headless auth is EXCLUSIVELY the per-tenant
// API KEY (`x-api-key`), issued by the device flow and bound to the user: it resolves the tenant
// on its own. Never logged. In a file of its own so that a module session-capture.js depends on
// can use it too.

const { clientHeader } = require("./client-version");

/**
 * @param {{ apiKey: string }} auth
 * @returns {Object<string, string>}
 */
function buildAuthHeaders({ apiKey }) {
    return { "x-api-key": apiKey, "x-khala-source": "hook", ...clientHeader() };
}

module.exports = { buildAuthHeaders };
