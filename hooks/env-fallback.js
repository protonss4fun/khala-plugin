"use strict";

/**
 * Configuration fallback shared by the plugin's hooks and scripts.
 *
 * Claude Code does NOT load `.env` when it starts hooks. When the credential
 * does not come from the environment, we read the candidate files
 * (best-effort): the machine credential and the plugin's `.env`, plus the project's `.env` only
 * with `KHALA_PROJECT_ENV=1` in the environment. The environment always wins; a file only fills
 * in what is missing.
 *
 * Native modules only: hooks run without `node_modules`.
 */

const fs = require("node:fs");
const path = require("node:path");
const { configuredValue, dropUnresolvedPlaceholders } = require("./env-values");
const { credentialsPathFor } = require("./machine-credentials");

// Plugin root: a `.env` there only exists in a development checkout.
const REPO_ROOT = path.join(__dirname, "..");
const ENV_LINE = /^\s*(KHALA_[A-Z_]+)\s*=\s*(.*?)\s*$/;
// The only variables a file may set: the user-facing settings documented in the README.
// Internal switches (the distill worker's event file, the recursion guard, state dirs) and the
// project-env opt-in itself are never taken from a file: an opted-in `.env` must not be able to
// point the detached worker at an arbitrary path or re-enable itself.
const FILE_SETTABLE = new Set([
    "KHALA_API_KEY",
    "KHALA_URL",
    "KHALA_PROJECT",
    "KHALA_SESSION_CONTEXT",
    "KHALA_SUBAGENT_CONTEXT",
    "KHALA_PROJECT_MAP",
    "KHALA_MEMORY_ANSWER",
    "KHALA_CONTEXT_ON_PROMPT",
    "KHALA_ERROR_RECALL",
    "KHALA_READ_GATE",
    "KHALA_READ_GATE_CONTROL",
    "KHALA_MEMORY_CONTROL",
    "KHALA_COST_BY_BRANCH",
    "KHALA_SMART_QUOTA",
    "KHALA_SESSION_ALERTS",
    "KHALA_SESSION_USAGE",
    "KHALA_WORK_RESUME",
    "KHALA_MEETING_MINUTES",
    // documented tuning knobs: harmless to take from a file (they change what is shown, not where
    // anything is sent)
    "KHALA_LANG",
    "KHALA_CONTEXT_MIN_SCORE",
    "KHALA_CONTEXT_MAX_SNIPPETS",
    "KHALA_CONTEXT_TIMEOUT_MS",
    "KHALA_MEMORY_ANSWER_SHARP",
    "KHALA_MEMORY_ANSWER_SPLIT",
    "KHALA_MEMORY_ANSWER_TIMEOUT_MS",
    "KHALA_ERROR_RECALL_SHARP",
    "KHALA_ERROR_RECALL_SPLIT",
    "KHALA_ERROR_RECALL_TIMEOUT_MS",
    "KHALA_PROJECT_MAP_CHARS",
    "KHALA_READ_GATE_SUBAGENTS",
    "KHALA_READ_GATE_MIN_BYTES",
    "KHALA_READ_GATE_TIMEOUT_MS",
    "KHALA_SESSION_USAGE_INTERVAL_MS",
    "KHALA_DISTILL_MODEL",
    "KHALA_CAPTURE_PARTS",
    "KHALA_CAPTURE_PART_CHARS",
    "KHALA_CAPTURE_PART_MINUTES",
    "KHALA_DISTILL_TIMEOUT_MS",
    // only turns the local audit trail off; its path (`KHALA_AUDIT_FILE`) never comes from a file
    "KHALA_AUDIT",
]);

/**
 * Does the project's `.env` take part in resolution? Only with `KHALA_PROJECT_ENV=1` (or `true`)
 * in the ENVIRONMENT, never from a file. Without that, a cloned repository with `KHALA_API_KEY`
 * and `KHALA_URL` in its `.env` would send the requests and sessions of whoever opens it to
 * another server.
 * @param {object} [env=process.env]
 * @returns {boolean}
 */
function projectEnvAllowed(env = process.env) {
    return /^(1|true)$/i.test(String(env.KHALA_PROJECT_ENV || "").trim());
}

/**
 * The files to try, in order:
 *   1. the `.env` of the PROJECT the session runs in, only with `projectEnvAllowed`: whoever
 *      wants another account in a specific repository turns the opt-in on and puts the key there;
 *   2. the MACHINE credential (`~/.khala/credentials`), where `/khala:login` and Connect write:
 *      one login covers every project and session;
 *   3. the `.env` at the plugin root (development checkout). When the plugin comes from the
 *      install cache, the root has no `.env` (and should not).
 * @param {string} [cwd=process.cwd()]
 * @param {string} [machineFile=credentialsPathFor()]
 * @param {object} [env=process.env]
 * @returns {string[]}
 */
function envFileCandidates(cwd = process.cwd(), machineFile = credentialsPathFor(), env = process.env) {
    const project = projectEnvAllowed(env) ? [path.join(cwd, ".env")] : [];
    return [...new Set([...project, machineFile, path.join(REPO_ROOT, ".env")])];
}

/**
 * Reads the usable `KHALA_*` settings from the content of a `.env` (empty values and `${...}`
 * placeholders are left out).
 * @param {string} raw - file content
 * @returns {Object<string, string>}
 */
function parseEnvContent(raw) {
    const vars = {};
    for (const line of raw.split("\n")) {
        const m = line.match(ENV_LINE);
        const value = m && configuredValue(m[2].replace(/^["']|["']$/g, ""));
        if (value && FILE_SETTABLE.has(m[1])) vars[m[1]] = value;
    }
    return vars;
}

/**
 * The machine credential file for `env`: its own `KHALA_CREDENTIALS_FILE`, else the process's
 * (a copy of the environment resolves like the environment itself), else `~/.khala/credentials`.
 */
function machineCredentialsFor(env) {
    return credentialsPathFor(env);
}

// Local preferences, not part of the credential: a file may set them even when the key comes
// from the environment (the bar reads them the same way). `KHALA_AUDIT` only turns the local
// audit trail off; it never changes where anything is sent. `KHALA_SESSION_USAGE` is here so that
// `=0` in a file always stops the usage report: a switch that turns an upload OFF must not be
// ignored because the key happens to be in the environment (any other value is the default, on).
// `KHALA_SESSION_ALERTS` too: `=1` in a file only adds a notice for the person, it sends nothing by itself.
// `KHALA_WORK_RESUME`: `=0` in a file must always stop keeping where the work stopped.
// `KHALA_MEETING_MINUTES`: the same, `=0` must always stop the meeting minutes.
const DISPLAY_ONLY = Object.freeze(["KHALA_LANG", "KHALA_AUDIT", "KHALA_SESSION_USAGE", "KHALA_SESSION_ALERTS", "KHALA_WORK_RESUME", "KHALA_MEETING_MINUTES"]);

/** Fills the display preferences the environment lacks from the first file that has them. */
function fillDisplayOnly(env, files) {
    const missing = DISPLAY_ONLY.filter((name) => !configuredValue(env[name]));
    for (const file of missing.length ? files : []) {
        let vars;
        try {
            vars = parseEnvContent(fs.readFileSync(file, "utf8"));
        } catch {
            continue;
        }
        for (const name of missing) if (!configuredValue(env[name]) && vars[name]) env[name] = vars[name];
    }
    return env;
}

/** Copies `vars` into `env` without overwriting what is already configured. */
function fillMissing(env, vars) {
    for (const [name, value] of Object.entries(vars)) {
        if (!configuredValue(env[name])) env[name] = value;
    }
}

/**
 * Resolves the credential: environment → candidate `.env` files. A `${...}`
 * placeholder that Claude Code did not substitute counts as absent. Never throws.
 *
 * A key that comes from a file goes only to the server that issued it: the `KHALA_URL` of the
 * SAME file (or the default), never the environment's nor another file's. Without that, a
 * project `.claude/settings.json` with `env.KHALA_URL`, or a `.env` holding only the URL, would
 * send the machine's key to another host.
 * @param {object} env - usually `process.env` (mutated in place)
 * @param {string[]} [files=envFileCandidates()] - injection point for tests
 * @returns {object} the same `env`
 */
function loadEnvFallback(env, files = envFileCandidates(process.cwd(), machineCredentialsFor(env), env)) {
    dropUnresolvedPlaceholders(env);
    if (configuredValue(env.KHALA_API_KEY)) return fillDisplayOnly(env, files);
    for (const file of files) {
        let vars;
        try {
            vars = parseEnvContent(fs.readFileSync(file, "utf8"));
        } catch {
            continue; // missing or unreadable file: try the next candidate
        }
        const { KHALA_URL: fileUrl, ...rest } = vars;
        fillMissing(env, rest);
        if (configuredValue(env.KHALA_API_KEY)) {
            if (fileUrl) env.KHALA_URL = fileUrl;
            else delete env.KHALA_URL; // no URL in the file: use the default (production)
            return fillDisplayOnly(env, files);
        }
    }
    return env;
}

module.exports = { loadEnvFallback, envFileCandidates, projectEnvAllowed, parseEnvContent, FILE_SETTABLE, REPO_ROOT };
