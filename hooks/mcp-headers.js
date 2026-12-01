#!/usr/bin/env node
"use strict";

// THE MCP TOOLS USE THE MACHINE LOGIN.
//
// Claude Code runs this file (the `headersHelper` of the `khala` MCP server in plugin.json) when
// it connects, and sends what it prints as extra HTTP headers. It prints the key that
// `/khala:login` saved in `~/.khala/credentials` as `Authorization: Bearer p4f_live_...`, so the
// MCP tools work right after the login, without copying the key into `/plugin configure`.
//
// The key from `/plugin configure` still wins: it goes in the static `x-api-key` header, and the
// API reads `x-api-key` before the bearer token. An empty option sends an empty `x-api-key`,
// which the API ignores.
//
// The key is only ever sent to the URL it was issued for (README). The MCP server is fixed to
// production, so a login to another environment (`KHALA_URL=http://localhost:5001`) prints
// nothing here.
//
// Claude Code runs a plugin's helper without credential-like variables (`KHALA_API_KEY` is
// removed), so the file is the only source. Output is always one JSON object and exit 0: a
// missing or unusable login prints `{}`, and Claude Code then connects without the header.
// Nothing goes to stderr, which could end up in a log with the key.
//
// Native modules only (the hooks/ directory has no node_modules).

const fs = require("fs");
const { parseEnvContent } = require("./env-fallback");
const { credentialsPath } = require("./machine-credentials");
const { DEFAULT_URL } = require("./default-url");

// What the API accepts as a bearer api-key: the plaintext prefix, then one ASCII token (a header
// value outside ASCII would break the connection, even for a key set in the option).
const API_KEY = /^p4f_live_[A-Za-z0-9_-]+$/;

/** True when `url` is the production API, ignoring letter case in the host, a default port and a trailing slash. */
function isProduction(url) {
    try {
        const given = new URL(url);
        const prod = new URL(DEFAULT_URL);
        const path = (u) => u.pathname.replace(/\/+$/, "");
        return given.origin === prod.origin && path(given) === path(prod) && !given.search && !given.hash;
    } catch {
        return false; // not a URL
    }
}

/**
 * The headers for the MCP server, from the machine credential.
 * @param {Object<string, string>} [env] - the helper's environment, `process.env` by default (`KHALA_CREDENTIALS_FILE` moves the file)
 * @returns {{ Authorization?: string }}
 */
function headersFor(env = process.env) {
    let raw;
    try {
        raw = fs.readFileSync(credentialsPath(env), "utf8");
    } catch {
        return {}; // no login on this machine
    }
    const { KHALA_API_KEY: apiKey, KHALA_URL: url } = parseEnvContent(raw);
    if (!apiKey || !API_KEY.test(apiKey)) return {};
    if (url && !isProduction(url)) return {};
    return { Authorization: `Bearer ${apiKey}` };
}

/**
 * The process Claude Code runs: prints the headers as JSON and exits 0.
 * @param {{ write: (text: string) => void }} [out] - where the JSON goes (stdout)
 * @param {Object<string, string>} [env] - the helper's environment
 * @returns {number} the exit code
 */
function main(out = process.stdout, env = process.env) {
    let headers;
    try {
        headers = headersFor(env);
    } catch {
        headers = {}; // never fail the MCP connection, which also carries the option's key
    }
    out.write(`${JSON.stringify(headers)}\n`);
    return 0;
}

module.exports = { headersFor, main };

if (require.main === module) {
    process.exitCode = main();
}
