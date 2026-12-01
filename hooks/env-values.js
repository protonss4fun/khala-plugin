"use strict";

/**
 * What counts as a configured value in the environment the hooks and scripts read.
 *
 * Claude Code can hand a process a `${VAR}` it did not substitute (a `.claude/settings.json`
 * `env` entry that names an unset variable, for example). That raw text is not a value: it would
 * become an invalid URL or a fake api-key, and it would block the `.env` fallback. Every reader
 * of `KHALA_*` goes through `configuredValue`.
 *
 * The plugin has no options since 0.7.3: the key comes from the environment or from the files
 * that `env-fallback.js` reads (the machine credential `/khala:login` writes, first of all).
 */

// A `${VAR}` that nobody substituted.
const UNRESOLVED_PLACEHOLDER = /^\$\{[^}]+\}$/;

// The variables that can arrive as a raw placeholder and must then count as absent.
const KHALA_CREDENTIAL_VARS = Object.freeze(["KHALA_API_KEY", "KHALA_URL"]);

/**
 * Tells whether the value is a `${...}` placeholder that nobody substituted.
 * @param {unknown} value
 * @returns {boolean}
 */
function isUnresolvedPlaceholder(value) {
    return typeof value === "string" && UNRESOLVED_PLACEHOLDER.test(value.trim());
}

/**
 * A usable value: a non-empty string that is not a raw placeholder. Otherwise `undefined`.
 * @param {unknown} value
 * @returns {(string|undefined)}
 */
function configuredValue(value) {
    if (typeof value !== "string" || !value.trim() || isUnresolvedPlaceholder(value)) return undefined;
    return value.trim();
}

/**
 * Removes from the environment the `KHALA_*` variables that are still a raw placeholder.
 * Without that, `env.KHALA_URL || DEFAULT_URL` never falls back to the default and the `.env`
 * fallback is skipped.
 * @param {object} env - usually `process.env` (mutated in place)
 * @returns {object} the same `env`
 */
function dropUnresolvedPlaceholders(env) {
    for (const name of KHALA_CREDENTIAL_VARS) {
        if (isUnresolvedPlaceholder(env[name])) delete env[name];
    }
    return env;
}

module.exports = { configuredValue, dropUnresolvedPlaceholders, isUnresolvedPlaceholder };
