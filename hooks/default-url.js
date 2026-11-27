"use strict";

// Where the plugin reaches Khala when nothing configures KHALA_URL: the production API,
// served under /api by the portal's Firebase Hosting rewrite. For another server, export
// KHALA_URL before running /khala:login: the login stores that URL with the key, and a key
// read from a file only ever goes to the URL stored next to it (an exported KHALA_URL does not
// redirect it — log in again to switch servers).
// hooks/connect.ts keeps its own copy (TypeScript, no CommonJS import); a test pins both.
const DEFAULT_URL = "https://console.khala.p4f.app/api";

module.exports = { DEFAULT_URL };
