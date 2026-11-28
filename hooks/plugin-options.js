"use strict";

/**
 * The plugin options (`userConfig` in `.claude-plugin/plugin.json`) become the variables that
 * hooks and the MCP server already read.
 *
 * Claude Code keeps `api_key` in its secure storage (it is `sensitive`) and hands it to hooks as
 * `CLAUDE_PLUGIN_OPTION_API_KEY`: the option name goes in UPPERCASE. For the MCP server,
 * `plugin.json` forwards the same name through `${user_config.api_key}`. One helper therefore
 * serves all three readers.
 *
 * Precedence: environment (`KHALA_API_KEY`) → plugin option → files (`env-fallback.js`). Whoever
 * already exports the variable keeps control; the option only fills in what is missing. An
 * unsubstituted `${...}` placeholder counts as absent at every step.
 */

const OPTIONS = Object.freeze({ API_KEY: "KHALA_API_KEY", URL: "KHALA_URL" });
const OPTIONS_KEY = "API_KEY";
const OPTIONS_URL = "URL";

// A `${VAR}` that Claude Code did not substitute. `plugin.json` forwards
// `"KHALA_URL": "${KHALA_URL}"` to the MCP server; without the variable in the environment, the
// text reaches the process RAW.
const UNRESOLVED_PLACEHOLDER = /^\$\{[^}]+\}$/;

// Everything `plugin.json` forwards to the MCP server, which can therefore arrive raw.
const FORWARDED_VARS = Object.freeze([
    ...Object.values(OPTIONS),
    ...Object.keys(OPTIONS).map((option) => `CLAUDE_PLUGIN_OPTION_${option}`),
]);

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
 * Removes from the environment the forwarded variables that are still a raw placeholder.
 * Without that, `env.KHALA_URL || DEFAULT_URL` never falls back to the default and the `.env`
 * fallback is skipped.
 * @param {object} env - usually `process.env` (mutated in place)
 * @returns {object} the same `env`
 */
function dropUnresolvedPlaceholders(env) {
    for (const name of FORWARDED_VARS) {
        if (isUnresolvedPlaceholder(env[name])) delete env[name];
    }
    return env;
}

/**
 * Copies the plugin options into `KHALA_*` when the environment does not have the key yet. The
 * option's key goes only to the option's URL (or, without one, the default): never to a
 * `KHALA_URL` from the environment, which a project `.claude/settings.json` can set. With the key
 * in the environment, the option's URL only fills in a missing one.
 * @param {object} env - usually `process.env` (mutated in place)
 * @returns {object} the same `env`
 */
function applyPluginOptions(env) {
    dropUnresolvedPlaceholders(env);
    const optionKey = configuredValue(env[`CLAUDE_PLUGIN_OPTION_${OPTIONS_KEY}`]);
    const optionUrl = configuredValue(env[`CLAUDE_PLUGIN_OPTION_${OPTIONS_URL}`]);
    if (configuredValue(env[OPTIONS.API_KEY])) {
        if (!configuredValue(env[OPTIONS.URL]) && optionUrl) env[OPTIONS.URL] = optionUrl;
        return env;
    }
    if (!optionKey) return env;
    env[OPTIONS.API_KEY] = optionKey;
    if (optionUrl) env[OPTIONS.URL] = optionUrl;
    else delete env[OPTIONS.URL];
    return env;
}

/**
 * Where the credential came from, so `/khala debug` can say so without showing the value.
 * @param {object} env
 * @returns {"environment"|"plugin option"|"none"}
 */
function credentialSource(env) {
    if (configuredValue(env.KHALA_API_KEY)) return "environment";
    if (configuredValue(env.CLAUDE_PLUGIN_OPTION_API_KEY)) return "plugin option";
    return "none";
}

module.exports = {
    applyPluginOptions,
    credentialSource,
    configuredValue,
    dropUnresolvedPlaceholders,
    isUnresolvedPlaceholder,
    OPTIONS,
};
