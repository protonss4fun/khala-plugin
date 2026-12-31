"use strict";

// THE ORGANIZATION'S MEMORY SETTINGS: which hooks act in a session.
//
// The org admin turns hooks on or off in the Khala console (Organization → Settings → Memory in sessions).
// `session-start.js` fetches them once per session (`GET /organization/memory-settings`) and keeps
// them in `~/.khala/memory-settings-<account>.json` (next to the machine credential; file 0600), so
// that the other hooks, each its own short process, read them without a request of their own. One
// file per account (url + key fingerprint): a session of another org never evicts this one's copy.
//
// Who decides, in order:
//   1. the machine's own variable (`KHALA_READ_GATE`, `KHALA_CONTEXT_ON_PROMPT`,
//      `KHALA_ERROR_RECALL`, `KHALA_READ_GATE_CONTROL`, `KHALA_COST_BY_BRANCH`,
//      `KHALA_PROJECT_MAP`, `KHALA_CAPTURE_PARTS`, `KHALA_MEMORY_ANSWER`, `KHALA_MEMORY_CONTROL`,
//      `KHALA_SMART_QUOTA`): a local test
//      never needs the whole org to change;
//   2. the org's setting, from the copy saved for THIS account, up to MAX_AGE_MS old: a copy saved
//      under another key or server is never used, and a copy no refresh has renewed for a week is
//      dropped rather than trusted forever;
//   3. the plugin's default (read gate, answer from memory and memory control group on, the others off).
//
// Native modules only (the hooks/ directory has no node_modules).

const fs = require("fs");
const path = require("path");
const { credentialsPathFor } = require("./machine-credentials");
const { ownerOf } = require("./local-store");
// One builder for the hook headers (key, source, plugin build): a new header goes everywhere.
const { buildAuthHeaders } = require("./session-capture");

const FILE_MODE = 0o600;
const DIR_MODE = 0o700;
const REQUEST_TIMEOUT_MS = 3000;
// A copy older than this is ignored (every session start renews it while the API answers).
const MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
// Characters of the account fingerprint in the file name: enough to tell accounts apart.
const OWNER_CHARS = 16;

// Each setting: its variable on the machine, the value that turns it on there, and the default.
const SETTINGS = Object.freeze({
    readGate: Object.freeze({ variable: "KHALA_READ_GATE", defaultOn: true }),
    contextOnPrompt: Object.freeze({ variable: "KHALA_CONTEXT_ON_PROMPT", defaultOn: false }),
    errorRecall: Object.freeze({ variable: "KHALA_ERROR_RECALL", defaultOn: false }),
    // The read gate's control group (read-gate-arm.js): some sessions run without the gate on purpose.
    readGateControl: Object.freeze({ variable: "KHALA_READ_GATE_CONTROL", defaultOn: false }),
    // The usage report also carries the usage split by git branch, with the commits the session
    // made and the pull request it opened (usage-deliveries.js). Branch names and pull request
    // addresses leave the machine, so the org opts in.
    costByBranch: Object.freeze({ variable: "KHALA_COST_BY_BRANCH", defaultOn: false }),
    // Session start adds the map of what the repository exports (project-map.js): about 900 tokens
    // more in every session and subagent, so the org opts in.
    projectMap: Object.freeze({ variable: "KHALA_PROJECT_MAP", defaultOn: false }),
    // The Stop hook distills the session in parts while it runs (capture-parts.js): one more
    // distillation per part, on each person's subscription, so the org opts in.
    captureParts: Object.freeze({ variable: "KHALA_CAPTURE_PARTS", defaultOn: false }),
    // Each prompt gets the one verified, fresh fact that covers it (memory-answer.js). On since the
    // pre-registered benchmark of 2026-11-03 (55/56 right with it); the org may turn it off.
    memoryAnswer: Object.freeze({ variable: "KHALA_MEMORY_ANSWER", defaultOn: true }),
    // The memory control group (memory-arm.js): about one session in ten runs without memory from
    // the hooks, so the console can measure what memory really saves. On by default, as in the API;
    // the console tells the org, and the org may turn it off.
    memoryControl: Object.freeze({ variable: "KHALA_MEMORY_CONTROL", defaultOn: true }),
    // The smart quota (preview): the usage report also carries the usage split by role, activity and
    // account (usage-roles.js, usage-account.js). Khala's team turns it on per org.
    smartQuota: Object.freeze({ variable: "KHALA_SMART_QUOTA", defaultOn: false }),
});

/**
 * Where the copy of this account lives: next to the machine credential, one file per account.
 * `KHALA_MEMORY_SETTINGS_FILE` (tests) is used as the base name, with the account added the same way.
 * @param {{ url: string, apiKey: string }} auth
 * @param {object} [env=process.env]
 */
function settingsPath(auth, env = process.env) {
    const base =
        env.KHALA_MEMORY_SETTINGS_FILE ||
        process.env.KHALA_MEMORY_SETTINGS_FILE ||
        path.join(path.dirname(credentialsPathFor(env)), "memory-settings.json");
    const ext = path.extname(base);
    return `${base.slice(0, base.length - ext.length)}-${ownerOf(auth).slice(0, OWNER_CHARS)}${ext}`;
}

/** Only the known keys, each a real boolean; anything else is dropped. `null` when none is left. */
function cleanSettings(value) {
    if (!value || typeof value !== "object" || Array.isArray(value)) return null;
    const clean = {};
    for (const key of Object.keys(SETTINGS)) {
        if (typeof value[key] === "boolean") clean[key] = value[key];
    }
    return Object.keys(clean).length ? clean : null;
}

/**
 * Saves the org's settings for this account. Never throws: a copy that cannot be written only
 * means the hooks use their defaults until the next session.
 * @param {object} settings
 * @param {{ url: string, apiKey: string }} auth
 * @param {object} [env=process.env]
 * @param {typeof fs} [fsImpl=fs]
 * @returns {boolean} whether it was saved
 */
function saveSettings(settings, auth, env = process.env, fsImpl = fs) {
    const clean = cleanSettings(settings);
    if (!clean || !auth) return false;
    const file = settingsPath(auth, env);
    const tmp = `${file}.${process.pid}.tmp`;
    try {
        fsImpl.mkdirSync(path.dirname(file), { recursive: true, mode: DIR_MODE });
        fsImpl.rmSync(tmp, { force: true }); // a leftover from a dead process may be more open
        fsImpl.writeFileSync(tmp, `${JSON.stringify({ owner: ownerOf(auth), savedAt: Date.now(), settings: clean })}\n`, { mode: FILE_MODE, flag: "wx" });
        fsImpl.renameSync(tmp, file);
        return true;
    } catch {
        try {
            fsImpl.rmSync(tmp, { force: true });
        } catch {
            // nothing left to clean
        }
        return false;
    }
}

/**
 * The org's settings saved for this account, or `null` (no copy, another account, older than
 * MAX_AGE_MS, unreadable).
 * @param {{ url: string, apiKey: string }} auth
 * @param {object} [env=process.env]
 * @param {typeof fs} [fsImpl=fs]
 * @returns {(object|null)}
 */
function readSettings(auth, env = process.env, fsImpl = fs) {
    if (!auth) return null;
    try {
        const saved = JSON.parse(fsImpl.readFileSync(settingsPath(auth, env), "utf8"));
        if (!saved || saved.owner !== ownerOf(auth)) return null;
        const age = Date.now() - saved.savedAt;
        if (!Number.isFinite(age) || age < 0 || age > MAX_AGE_MS) return null;
        return cleanSettings(saved.settings);
    } catch {
        return null;
    }
}

/**
 * Is this hook on? The machine's variable wins (`1` on, `0` off, for every setting); then the
 * org's setting saved for this account; then the default.
 * @param {("readGate"|"contextOnPrompt"|"errorRecall"|"readGateControl"|"costByBranch"|"projectMap"|"captureParts"|"memoryAnswer"|"memoryControl"|"smartQuota")} key
 * @param {object} [env=process.env]
 * @param {({ url: string, apiKey: string }|null)} [auth] - without it, the org's setting is not read
 * @param {object} [deps] - `fsImpl` (tests)
 * @returns {boolean}
 */
function isOn(key, env = process.env, auth = null, deps = {}) {
    const setting = SETTINGS[key];
    if (!setting) return false;
    const local = env[setting.variable];
    if (local === "1") return true;
    if (local === "0") return false;
    const org = readSettings(auth, env, deps.fsImpl || fs);
    if (org && typeof org[key] === "boolean") return org[key];
    return setting.defaultOn;
}

/**
 * Fetches the org's settings and saves them for this account. Never throws; `null` on any failure
 * (network, timeout, non-2xx, unexpected body), and then the saved copy stays as it was.
 * @param {{ url: string, apiKey: string }} auth
 * @param {object} [env=process.env]
 * @param {object} [deps] - `fetchImpl`, `fsImpl` (tests)
 * @returns {Promise<(object|null)>} the settings saved
 */
async function refreshSettings(auth, env = process.env, deps = {}) {
    if (!auth) return null;
    try {
        const fetchImpl = deps.fetchImpl || fetch;
        const response = await fetchImpl(`${String(auth.url).replace(/\/+$/, "")}/organization/memory-settings`, {
            method: "GET",
            headers: { ...buildAuthHeaders({ apiKey: auth.apiKey }), accept: "application/json" },
            signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
        });
        if (!response.ok) return null;
        const settings = cleanSettings(await response.json());
        if (!settings || !saveSettings(settings, auth, env, deps.fsImpl || fs)) return null;
        return settings;
    } catch {
        return null;
    }
}

module.exports = { SETTINGS, MAX_AGE_MS, settingsPath, cleanSettings, saveSettings, readSettings, isOn, refreshSettings };
