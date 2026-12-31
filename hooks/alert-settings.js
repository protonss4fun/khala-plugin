"use strict";

// WHAT THE ORG ASKED THE SESSION TO WATCH: the alert settings of a project, kept on the machine.
//
// `GET /alerts/session/settings?projectId=` answers whether the org turned the session alerts on,
// which options, whether this person's findings may be sent (`report`), the instruction for the
// model that distills the session, and what the team already marked as wrong (`lessons`). It changes
// rarely and the hook that uses it runs on every tool call, so the API is asked at most once a day:
// session start renews the copy, and the other hooks only read it.
//
//   - up to FRESH_MS the copy answers with no request; `force` skips that;
//   - with the API down, the copy answers up to MAX_AGE_MS;
//   - one copy per account and project (`alerts.json` in `local-store.js`, 0600); losing access to
//     the project deletes it.
//
// `KHALA_SESSION_ALERTS` on the machine wins over the org (`1` on, `0` off and no request). Turned on
// by it with no copy, the local rules warn with the default options and nothing is sent.
//
// Native modules only (the hooks/ directory has no node_modules).

const localStore = require("./local-store");
const { buildAuthHeaders } = require("./auth-headers");
const { isProjectBlocked, isRestrictedResponse, markRestricted } = require("./project-access");
const { cleanBlock, cleanLine } = require("./sanitize");
const { REGISTERED_NAME } = require("./alert-options");

const DAY_MS = 24 * 60 * 60 * 1000;
const FRESH_MS = DAY_MS;
const MAX_AGE_MS = 7 * DAY_MS;
const REQUEST_TIMEOUT_MS = 2000;
const REVOKED_STATUS = new Set([401, 403]);

const OPTION_ID = /^[a-z][a-z0-9_]{0,39}$/;
const MAX_OPTIONS = 100;
const MAX_LESSONS = 50;
const PROMPT_MAX_CHARS = 20000;
const PATH_MAX_CHARS = 300;

/** The options of the `secret` category that the API turns on for a new org. */
const DEFAULT_SECRET_OPTIONS = Object.freeze(["login", "api_key", "database", "credential_link", "cloud", "certificate"]);

/**
 * @typedef {object} Settings
 * @property {boolean} enabled - did the org turn the session alerts on?
 * @property {boolean} report - may this person's findings be sent?
 * @property {string[]} options - the ids of the options that are on
 * @property {string} prompt - the instruction for the model that distills the session
 * @property {Array<{ option: string, file: string, field: string }>} lessons - what the team marked as wrong
 */

/** A lesson with the fields the hooks compare; text from the API is data, so it is cleaned. */
function cleanLesson(lesson) {
    const text = (value) => (typeof value === "string" ? cleanLine(value, PATH_MAX_CHARS) : "");
    return { option: text(lesson && lesson.option), file: text(lesson && lesson.file), field: text(lesson && lesson.field) };
}

/** The settings in the contract's shape, or null. */
function cleanSettings(value) {
    if (!value || typeof value.enabled !== "boolean" || !Array.isArray(value.options)) return null;
    const prompt = typeof value.prompt === "string" ? cleanBlock(value.prompt, Infinity) : "";
    return {
        enabled: value.enabled,
        report: value.report === true,
        options: value.options.filter((id) => typeof id === "string" && OPTION_ID.test(id)).slice(0, MAX_OPTIONS),
        // An instruction over the limit is dropped, never cut in half.
        prompt: prompt.length <= PROMPT_MAX_CHARS ? prompt : "",
        lessons: (Array.isArray(value.lessons) ? value.lessons : []).slice(0, MAX_LESSONS).map(cleanLesson),
    };
}

/** This account's copy for the project within MAX_AGE_MS, with its age; null otherwise. */
function savedCopy(auth, projectId, { store = localStore, now = Date.now } = {}) {
    if (!auth || !projectId) return null;
    const entry = store.loadAlerts(projectId, { owner: localStore.ownerOf(auth) });
    const settings = entry && cleanSettings(entry.settings);
    const age = entry ? now() - entry.settingsAt : NaN;
    return settings && age >= 0 && age <= MAX_AGE_MS ? { settings, age } : null;
}

/**
 * The settings saved for this account and project, with no request.
 * @param {({ url: string, apiKey: string }|null)} auth
 * @param {string} projectId
 * @param {object} [env=process.env]
 * @param {{ store?: object, now?: Function }} [deps] - tests
 * @returns {(Settings|null)}
 */
function readAlertSettings(auth, projectId, env = process.env, deps = {}) {
    const copy = savedCopy(auth, projectId, deps);
    if (copy) return copy.settings;
    if (env.KHALA_SESSION_ALERTS !== "1") return null;
    return { enabled: true, report: false, options: [...DEFAULT_SECRET_OPTIONS], prompt: "", lessons: [] };
}

/**
 * What the API last said of this person's writes, with no request: false with sharing off or a profile
 * that only reads. Unlike `readAlertSettings`, a machine that turned the alerts on by itself says nothing here.
 * @param {({ url: string, apiKey: string }|null)} auth
 * @param {string} projectId
 * @param {{ store?: object, now?: Function }} [deps] - tests
 * @returns {(boolean|null)} null when there is no copy
 */
function mayReport(auth, projectId, deps = {}) {
    const copy = savedCopy(auth, projectId, deps);
    return copy ? copy.settings.report : null;
}

/** Are the session alerts on? The machine's variable wins over the org; off by default. */
function alertsOn(settings, env = process.env) {
    if (env.KHALA_SESSION_ALERTS === "1") return true;
    if (env.KHALA_SESSION_ALERTS === "0") return false;
    return Boolean(settings && settings.enabled);
}

/** Saves the settings (or drops them, with null) and keeps the rest of the entry. */
function saveCopy(auth, projectId, settings, { store = localStore, now = Date.now } = {}) {
    const saved = settings ? { settings, settingsAt: now() } : { settings: null, settingsAt: 0 };
    store.updateAlerts(projectId, (entry) => (entry || settings ? { ...entry, ...saved } : null), { owner: localStore.ownerOf(auth) });
}

/** Asks the API and saves the answer. A refused key or project deletes the copy. */
async function fetchSettings(auth, projectId, deps) {
    const response = await (deps.fetchImpl || fetch)(`${String(auth.url).replace(/\/+$/, "")}/alerts/session/settings?projectId=${encodeURIComponent(projectId)}`, {
        method: "GET",
        headers: { ...buildAuthHeaders({ apiKey: auth.apiKey }), accept: "application/json" },
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    if (REVOKED_STATUS.has(response.status)) saveCopy(auth, projectId, null, deps);
    if (await isRestrictedResponse(response)) markRestricted(projectId, { ...auth, store: deps.store });
    if (!response.ok) return;
    const body = await response.json();
    const settings = cleanSettings(body && body.data ? body.data : body);
    if (settings) saveCopy(auth, projectId, settings, deps);
}

/**
 * The settings of the project, asking the API when the copy is older than a day. Never throws.
 * @param {({ url: string, apiKey: string }|null)} auth
 * @param {string} projectId
 * @param {object} [env=process.env]
 * @param {{ force?: boolean, fetchImpl?: Function, store?: object, now?: Function }} [options] - `force`: ask even with a fresh copy
 * @returns {Promise<(Settings|null)>}
 */
async function refreshAlertSettings(auth, projectId, env = process.env, { force = false, ...deps } = {}) {
    const copy = savedCopy(auth, projectId, deps);
    const ask = auth && projectId && env.KHALA_SESSION_ALERTS !== "0" && !isProjectBlocked(projectId, { ...auth, store: deps.store });
    if (ask && (force || !copy || copy.age > FRESH_MS)) {
        try {
            await fetchSettings(auth, projectId, deps);
        } catch {
            // the API is down: the copy, if there is one, still answers
        }
    }
    return readAlertSettings(auth, projectId, env, deps);
}

/**
 * Did the org leave the option on, and did the team not mark this very place as wrong? A secret's
 * place is its file and field; what the model found has no field, so it is the option in that file.
 */
function isWatched(finding, { options, prompt, lessons }) {
    const asked = options.includes(finding.option) || (finding.option === REGISTERED_NAME && prompt.includes(REGISTERED_NAME));
    const same = (a, b) => (a || "") === (b || "");
    const isRule = finding.origin === "rule";
    return asked && !lessons.some((lesson) => (lesson.file || lesson.field) && same(lesson.file, finding.file) && same(lesson.field, finding.field) && (isRule || lesson.option === finding.option));
}

/**
 * The findings to tell, by project, each with its project's settings: the session's project has
 * them at hand; another one's are asked for, and unknown they send nothing.
 * @param {Array<{ projectId: string, option: string, origin: string, file?: string, field?: string }>} findings
 * @param {{ auth: object, env: object, home: { projectId: string, settings: Settings }, refresh?: Function, store?: object }} session
 * @returns {Promise<Array<{ projectId: string, settings: Settings, findings: object[] }>>} only projects with a finding
 */
async function watchedByProject(findings, { auth, env, home, refresh = refreshAlertSettings, store }) {
    const groups = new Map();
    for (const finding of findings) groups.set(finding.projectId, [...(groups.get(finding.projectId) || []), finding]);
    const watched = await Promise.all(
        [...groups].map(async ([projectId, own]) => {
            const settings = projectId === home.projectId ? home.settings : (await refresh(auth, projectId, env, { store })) || { ...home.settings, lessons: [], report: false };
            return { projectId, settings, findings: alertsOn(settings, env) ? own.filter((finding) => isWatched(finding, settings)) : [] };
        })
    );
    return watched.filter((group) => group.findings.length > 0);
}

module.exports = { readAlertSettings, refreshAlertSettings, mayReport, watchedByProject, alertsOn, DEFAULT_SECRET_OPTIONS };
