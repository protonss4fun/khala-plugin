#!/usr/bin/env node
"use strict";

// "Shared consciousness" CLI (Khala), behind /khala:share. Reads or flips the PER-USER toggle:
// ON (default), the developer CONTRIBUTES (SessionEnd/PreCompact writes observations) to and
// CONSUMES (SessionStart injects the digest) the tenant's collective memory; OFF, the developer is
// ISOLATED: no digest at the start, and the server discards what the capture sends. The prompt
// facts, Prism and the MCP searches still use the memory, and what the person asks to save
// (`save_memory`, /khala:doc) still goes to the team.
//
// Usage:
//   node scripts/khala-share.js         # shows the current state (GET /me)
//   node scripts/khala-share.js on      # turns it on (PATCH /me)
//   node scripts/khala-share.js off     # turns it off (PATCH /me)
//
// Zero external dependencies: uses Node 20's global `fetch`. Reads KHALA_URL/KHALA_API_KEY from
// the environment, falling back to the `.env` files and the machine credential (same fallback as the
// hooks, `hooks/env-fallback.js`: Claude Code does not load .env when running hooks/scripts).
// NEVER logs the full api-key. Text for a person comes from `hooks/messages/khala-share.js`.

const { clientHeader } = require("../hooks/client-version");
const { configuredValue } = require("../hooks/env-values");
const envFallback = require("../hooks/env-fallback");
const { format, translator } = require("../hooks/i18n");
const messages = require("../hooks/messages/khala-share");

const { DEFAULT_URL } = require("../hooks/default-url");
const REQUEST_TIMEOUT_MS = 10000;

/**
 * An error whose text is a catalog entry: `message` is English, `code`/`vars` localize it. */
function catalogError(code, vars) {
    return Object.assign(new Error(format(messages, "en", code, vars)), { code, vars });
}

/**
 * Normalizes the body of an HTTP response (the gateway may or may not wrap it in `data`).
 * @param {unknown} payload
 * @returns {(object|null)}
 */
function unwrapBody(payload) {
    if (!payload || typeof payload !== "object") return null;
    if (payload.data && typeof payload.data === "object") return payload.data;
    return payload;
}

/**
 * GET /me: reads the profile and preferences of the authenticated user (api-key).
 * @param {{ url: string, apiKey: string, fetchImpl: Function }} params
 * @returns {Promise<object>}
 */
async function getMe({ url, apiKey, fetchImpl }) {
    const endpoint = `${String(url).replace(/\/+$/, "")}/me`;
    const response = await fetchImpl(endpoint, {
        method: "GET",
        headers: { "x-api-key": apiKey, accept: "application/json", ...clientHeader() },
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    if (!response.ok) {
        throw catalogError("meFailed", { status: response.status });
    }
    const body = unwrapBody(await response.json());
    if (!body) throw catalogError("meGetUnexpected");
    return body;
}

/**
 * PATCH /me: updates the `sharedConsciousness` toggle.
 * @param {{ url: string, apiKey: string, fetchImpl: Function, sharedConsciousness: boolean }} params
 * @returns {Promise<object>}
 */
async function patchMe({ url, apiKey, fetchImpl, sharedConsciousness }) {
    const endpoint = `${String(url).replace(/\/+$/, "")}/me`;
    const response = await fetchImpl(endpoint, {
        method: "PATCH",
        headers: {
            "x-api-key": apiKey,
            "content-type": "application/json",
            accept: "application/json",
            ...clientHeader(),
        },
        body: JSON.stringify({ sharedConsciousness }),
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    if (!response.ok) {
        throw catalogError("meUpdateFailed", { status: response.status });
    }
    const body = unwrapBody(await response.json());
    if (!body) throw catalogError("mePatchUnexpected");
    return body;
}

/**
 * The readable status line from the `/me` projection, in the locale of `env`.
 * @param {object} me
 * @param {object} [env=process.env]
 * @returns {string}
 */
function statusLine(me, env = process.env) {
    const t = translator(messages, env);
    return `🧠 ${me.sharedConsciousness ? t("statusOn", { tenant: me.tenantId || "-" }) : t("statusOff")}`;
}

/**
 * Parses the command-line argument ("on"/"off"/absent). Any other value is INVALID USE (throws a
 * clear error).
 * @param {string[]} argv - usually process.argv.slice(2)
 * @returns {(boolean|null)} true/false for on/off; null when not given
 */
function parseArg(argv) {
    const raw = String((argv && argv[0]) || "")
        .trim()
        .toLowerCase();
    if (!raw) return null;
    if (raw === "on") return true;
    if (raw === "off") return false;
    throw catalogError("invalidArgument", { arg: argv[0] });
}

/**
 * CLI entry point. Every external dependency can be injected through `deps`, which tests use to
 * mock the network.
 * @param {string[]} [argv=process.argv.slice(2)]
 * @param {object} [env=process.env]
 * @param {{ write: Function }} [out=process.stdout]
 * @param {{ write: Function }} [errOut=process.stderr]
 * @param {{ fetchImpl?: Function }} [deps={}]
 * @returns {Promise<number>} exit code (0 = success)
 */
async function run(
    argv = process.argv.slice(2),
    env = process.env,
    out = process.stdout,
    errOut = process.stderr,
    deps = {}
) {
    const fetchImpl = deps.fetchImpl || fetch;
    // An unsubstituted `${...}` placeholder counts as absent (see hooks/env-values.js).
    const t = translator(messages, env);
    const fail = (error) => (error.code && Object.hasOwn(messages.en, error.code) ? t(error.code, error.vars) : error.message);
    const url = configuredValue(env.KHALA_URL) || DEFAULT_URL;
    const apiKey = configuredValue(env.KHALA_API_KEY);

    if (!apiKey) {
        errOut.write(`\n✗ ${t("noApiKey")}\n`);
        return 1;
    }

    let desired;
    try {
        desired = parseArg(argv);
    } catch (error) {
        errOut.write(`\n✗ ${fail(error)}\n`);
        return 1;
    }

    try {
        const me =
            desired === null
                ? await getMe({ url, apiKey, fetchImpl })
                : await patchMe({ url, apiKey, fetchImpl, sharedConsciousness: desired });
        out.write(`\n${statusLine(me, env)}\n`);
        return 0;
    } catch (error) {
        errOut.write(`\n✗ ${fail(error)}\n`);
        return 1;
    }
}

module.exports = { unwrapBody, getMe, patchMe, statusLine, parseArg, run };

// Direct execution (the slash command runs `node scripts/khala-share.js [on|off]`).
if (require.main === module) {
    envFallback.loadEnvFallback(process.env);
    run().then((code) => process.exit(code));
}
