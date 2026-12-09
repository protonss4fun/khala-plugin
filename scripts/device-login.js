#!/usr/bin/env node
"use strict";

// Khala DEVICE-FLOW login CLI (RFC 8628), in the style of `gh auth login`.
// Called by the /khala:login slash command, which runs it as a Claude Code background task: the
// harness keeps the process alive on every OS and wakes the assistant when it exits. Flow:
//   1. POST /device/code  → asks for { deviceCode, userCode, verificationUriComplete, expiresIn, interval }.
//   2. Shows the link and the device code prominently (copyable) and opens the link in the browser.
//   3. POLLS POST /device/token every `interval` seconds until:
//        - status "approved" → writes the api-key to the MACHINE credential (~/.khala/credentials,
//          hooks/machine-credentials.js) and exits 0: one login covers every project.
//        - status "denied"/"expired" → a clear error, exits non-zero.
//        - `expiresIn` runs out unresolved → timeout, exits non-zero.
//
// Zero external dependencies: uses Node 20's global `fetch`. This is a CLI script (terminal UX):
// `process.stdout`/`process.stderr` are the expected output, not service logging. NEVER prints or
// logs the full token (only the masked prefix). Everything printed to a person comes from the
// `hooks/messages/device-login.js` catalog, in the locale of the environment.

const childProcess = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");
const machineCredentials = require("../hooks/machine-credentials");
const { projectEnvAllowed } = require("../hooks/env-fallback");
const { format, translator } = require("../hooks/i18n");
const envFallback = require("../hooks/env-fallback");

/** The person's language, also when `KHALA_LANG` sits in a credential file (as for the hooks). */
function translatorFor(env) {
    const resolved = { ...env };
    try {
        envFallback.loadEnvFallback(resolved);
    } catch {
        // no readable file: the environment alone decides
    }
    return translator(messages, resolved);
}
const messages = require("../hooks/messages/device-login");

const { DEFAULT_URL } = require("../hooks/default-url");
const DEFAULT_CLIENT_NAME = "claude-code-cli";
const DEFAULT_INTERVAL_SECONDS = 5;
const DEFAULT_EXPIRES_IN_SECONDS = 600;
const REQUEST_TIMEOUT_MS = 10000;

const STATUS_APPROVED = "approved";
const STATUS_DENIED = "denied";
const STATUS_EXPIRED = "expired";

/**
 * Masks a token for safe display (e.g. "p4f_live_abc123XYZ" → "p4f_live_…").
 * Never reveals the value: only a recognizable prefix (`p4f_live_…`); without one, just `…`.
 * @param {string} token
 * @returns {string}
 */
function maskToken(token) {
    if (!token) return "";
    const value = String(token);
    // Only a known-shape prefix (`p4f_live_`) is shown; any other key shows no characters at all.
    const prefixMatch = value.match(/^([a-zA-Z0-9]{1,8}_[a-zA-Z0-9]{1,8}_)/);
    return prefixMatch ? `${prefixMatch[1]}…` : "…";
}

/**
 * An error whose text is a catalog entry. `message` is English (logs, tests); `code` and `vars`
 * let `run` print it in the person's language.
 */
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
 * Does the project's `.env` have its own `KHALA_API_KEY`? With `KHALA_PROJECT_ENV=1` it wins over
 * the machine credential there (`hooks/env-fallback.js`); without the warning, the login
 * "succeeds" and the project keeps the old key. Without the opt-in, the project `.env` is not
 * even read.
 * @param {string} cwd
 * @param {typeof fs} fsImpl
 * @returns {boolean}
 */
function projectEnvHasKey(cwd, fsImpl) {
    try {
        return /^\s*KHALA_API_KEY\s*=\s*\S/m.test(fsImpl.readFileSync(path.join(cwd, ".env"), "utf8"));
    } catch {
        return false;
    }
}

/**
 * What the terminal shows after saving: who signed in, where the key went (masked) and, if this
 * project's `.env` has another key, that it wins here.
 */
function reportSaved(out, t, { approved, saved, cwd, fsImpl, env }) {
    out.write(`\n✓ ${t("authenticated", { email: approved.userEmail, org: approved.tenantName })}\n`);
    out.write(`✓ ${t("tokenSaved", { file: saved, token: maskToken(approved.apiKey) })}\n`);
    if (projectEnvAllowed(env) && projectEnvHasKey(cwd, fsImpl)) {
        out.write(`⚠ ${t("projectEnvOverride", { file: path.join(cwd, ".env") })}\n`);
    }
}

/** The text of a failure: the catalog entry in the person's language, else the raw message. */
function failureText(error, t) {
    return error.code && Object.hasOwn(messages.en, error.code) ? t(error.code, error.vars) : error.message;
}

/** The login's disk: the fs, the machine credential and the project folder (injectable in tests). */
function diskOf(env, deps) {
    return {
        fsImpl: deps.fsImpl || fs,
        credentialsFile: deps.credentialsFile || machineCredentials.credentialsPathFor(env),
        cwd: deps.cwd || process.cwd(),
    };
}

/** `SystemRoot` when it is a plain `C:\\Windows`-like folder; anything else falls back to that one. */
function windowsRoot(env) {
    return /^[A-Za-z]:\\[^\\/]+$/.test(env.SystemRoot || "") ? env.SystemRoot : "C:\\Windows";
}

/**
 * How each OS opens a URL in the default browser. Windows: no `cmd /c start`, which splits on `&`,
 * and an absolute rundll32 path, since a bare name is looked up in the project folder first.
 */
const BROWSER_OPENERS = Object.freeze({
    win32: (uri, env) => [path.win32.join(windowsRoot(env), "System32", "rundll32.exe"), ["url.dll,FileProtocolHandler", uri]],
    darwin: (uri) => ["open", [uri]],
});
const DEFAULT_OPENER = (uri) => ["xdg-open", [uri]];
const LOOPBACK_HOSTS = Object.freeze(["localhost", "127.0.0.1", "[::1]"]);

/**
 * May the link open by itself? Only on Khala's own server (https, the default host) or a local
 * dev server: a `KHALA_URL` planted in a project's settings must not open a site before the person
 * reads the `Server:` line. Any other link is only printed.
 * @param {string} link the server's `verificationUriComplete`
 * @param {string} server the API in use
 * @returns {boolean}
 */
function isTrustedLink(link, server) {
    let linkUrl;
    let serverUrl;
    try {
        linkUrl = new URL(link);
        serverUrl = new URL(server);
    } catch {
        return false;
    }
    if (LOOPBACK_HOSTS.includes(serverUrl.hostname)) return LOOPBACK_HOSTS.includes(linkUrl.hostname);
    const official = new URL(DEFAULT_URL);
    return serverUrl.origin === official.origin && linkUrl.protocol === "https:" && linkUrl.hostname === official.hostname;
}

/**
 * Opens `uri` in the default browser, without a shell and without waiting. Only http(s) links are
 * opened: the link comes from the server, and any other scheme could start a local program.
 * Never throws: with no browser (SSH, CI) the person still has the link on screen.
 * @param {string} uri
 * @param {{ platform?: string, spawnImpl?: Function, env?: object }} [deps]
 * @returns {boolean} whether an opener was started (not that a browser showed up)
 */
function openBrowser(uri, { platform = process.platform, spawnImpl = childProcess.spawn, env = process.env } = {}) {
    let url;
    try {
        url = new URL(uri);
    } catch {
        return false;
    }
    if (url.protocol !== "https:" && url.protocol !== "http:") return false;
    const [command, args] = (BROWSER_OPENERS[platform] || DEFAULT_OPENER)(url.href, env);
    try {
        const child = spawnImpl(command, args, { stdio: "ignore", detached: true, windowsHide: true });
        // A missing opener (no xdg-open) fails here, after spawn returns: it must not end the login.
        child.on("error", () => {});
        child.unref();
        return true;
    } catch {
        return false;
    }
}

/** Prints the link and the code, opens a trusted link in the browser and says the login is waiting. */
function showLink(out, t, { uri, code, server, openImpl }) {
    out.write(`\n${t("open", { uri, code })}\n`);
    if (isTrustedLink(uri, server) && openImpl(uri)) out.write(`${t("browserOpened")}\n`);
    out.write(`\n${t("waiting")}\n`);
}

/** Async sleep, in seconds (testable by injecting `sleepImpl`). */
function sleep(seconds) {
    return new Promise((resolve) => setTimeout(resolve, seconds * 1000));
}

/**
 * POST /device/code: asks the backend for a new deviceCode/userCode pair.
 * @param {{ url: string, fetchImpl: Function, clientName?: string }} params
 * @returns {Promise<object>}
 */
async function requestDeviceCode({ url, fetchImpl, clientName }) {
    const endpoint = `${String(url).replace(/\/+$/, "")}/device/code`;
    const response = await fetchImpl(endpoint, {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json" },
        body: JSON.stringify({ clientName: clientName || DEFAULT_CLIENT_NAME }),
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    if (!response.ok) {
        throw catalogError("codeRequestFailed", { status: response.status });
    }
    const body = unwrapBody(await response.json());
    if (!body || !body.deviceCode || !body.userCode || !body.verificationUriComplete) {
        throw catalogError("codeUnexpected");
    }
    return body;
}

/**
 * POST /device/token: checks the current status of the device flow.
 * @param {{ url: string, fetchImpl: Function, deviceCode: string }} params
 * @returns {Promise<object>}
 */
async function pollOnce({ url, fetchImpl, deviceCode }) {
    const endpoint = `${String(url).replace(/\/+$/, "")}/device/token`;
    const response = await fetchImpl(endpoint, {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json" },
        body: JSON.stringify({ deviceCode }),
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    if (!response.ok) {
        throw catalogError("statusFailed", { status: response.status });
    }
    const body = unwrapBody(await response.json());
    if (!body || !body.status) {
        throw catalogError("statusUnexpected");
    }
    return body;
}

/**
 * Polls `POST /device/token` every `interval` seconds until `approved` (returns the body with the
 * api-key), `denied`/`expired` (throws a clear error), or until `expiresIn` runs out unresolved
 * (throws a timeout error).
 * @param {{ url: string, fetchImpl: Function, deviceCode: string, interval: number,
 *   expiresIn: number, sleepImpl?: Function, now?: Function }} params
 * @returns {Promise<object>}
 */
async function pollUntilResolved({ url, fetchImpl, deviceCode, interval, expiresIn, sleepImpl = sleep, now = Date.now }) {
    const deadline = now() + expiresIn * 1000;
    for (;;) {
        if (now() >= deadline) {
            throw catalogError("timedOut");
        }
        await sleepImpl(interval);
        const result = await pollOnce({ url, fetchImpl, deviceCode });
        if (result.status === STATUS_APPROVED) return result;
        if (result.status === STATUS_DENIED) {
            throw catalogError("denied");
        }
        if (result.status === STATUS_EXPIRED) {
            throw catalogError("expired");
        }
        // status "pending" (or unknown, to be safe): keep polling.
    }
}

/**
 * CLI entry point. Reads `KHALA_URL` (default: the production API, `hooks/default-url.js`),
 * requests the device code, waits for the approval in the browser and writes the api-key to the
 * machine credential (`~/.khala/credentials`). Every external dependency (fetch, fs, sleep, the
 * credential file) can be injected through `deps`, which tests use to mock network and disk.
 * @param {object} [env=process.env]
 * @param {{ write: Function }} [out=process.stdout]
 * @param {{ write: Function }} [errOut=process.stderr]
 * @param {{ fetchImpl?: Function, fsImpl?: typeof fs, credentialsFile?: string, cwd?: string, sleepImpl?: Function, now?: Function, openImpl?: Function }} [deps={}]
 * @returns {Promise<number>} exit code (0 = success)
 */
async function run(env = process.env, out = process.stdout, errOut = process.stderr, deps = {}) {
    const fetchImpl = deps.fetchImpl || fetch;
    const { fsImpl, credentialsFile, cwd } = diskOf(env, deps);
    const url = env.KHALA_URL || DEFAULT_URL;
    const t = translatorFor(env);

    try {
        out.write(`${t("requesting")}\n`);
        // Off the default, the server is shown: a KHALA_URL in the environment chooses where the key is born.
        if (url !== DEFAULT_URL) out.write(`${t("server", { url })}\n`);
        const codeResponse = await requestDeviceCode({ url, fetchImpl, clientName: DEFAULT_CLIENT_NAME });
        const { deviceCode, userCode, verificationUriComplete, expiresIn, interval } = codeResponse;

        showLink(out, t, { uri: verificationUriComplete, code: userCode, server: url, openImpl: deps.openImpl || openBrowser });

        const approved = await pollUntilResolved({
            url,
            fetchImpl,
            deviceCode,
            interval: interval || DEFAULT_INTERVAL_SECONDS,
            expiresIn: expiresIn || DEFAULT_EXPIRES_IN_SECONDS,
            sleepImpl: deps.sleepImpl || sleep,
            now: deps.now || Date.now,
        });

        const saved = machineCredentials.writeCredentials({ apiKey: approved.apiKey, url }, { file: credentialsFile, fsImpl });

        reportSaved(out, t, { approved, saved, cwd, fsImpl, env });
        return 0;
    } catch (error) {
        errOut.write(`\n✗ ${failureText(error, t)}\n`);
        return 1;
    }
}

module.exports = {
    openBrowser,
    isTrustedLink,
    maskToken,
    projectEnvHasKey,
    unwrapBody,
    requestDeviceCode,
    pollOnce,
    pollUntilResolved,
    run,
};

// Direct execution (the slash command runs `node scripts/device-login.js`).
if (require.main === module) {
    // exitCode, not exit(): the output may still be in flight on a pipe (the background task).
    run().then((code) => {
        process.exitCode = code;
    });
}
