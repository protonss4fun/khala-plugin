"use strict";

// WHAT THE LAST SESSION EXPOSED, told to the person at the next start.
//
// The model that distills a session (here or on the server) runs after the session is over, so
// what it found has nobody to read it. It waits on this machine, with the project's alert settings
// (`alerts.json` in local-store.js), and the next session start shows it once. It is the person's
// own notice: whoever is isolated from the org gets it too.
//
// Native modules only (the hooks/ directory has no node_modules).

const localStore = require("./local-store");
const { isProjectBlocked } = require("./project-access");
const { readAlertSettings, alertsOn } = require("./alert-settings");
const { classificationOf, severityOf } = require("./session-alerts");
const { PERSONAL } = require("./alert-options");
const { maskSecrets } = require("./secret-rules");
const { cleanLine } = require("./sanitize");
const { translator } = require("./i18n");
const messages = require("./messages/session-alerts");

const MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
const MAX_KEPT = 10;
const MAX_LISTED = 3;
const TITLE_MAX = 160;

/** A found item as it is kept; null when its category is unknown. The person's own life keeps only the category. */
function toNotice(item, projectId, at) {
    if (!item || !Object.hasOwn(messages.en, `category.${item.category}`)) return null;
    const own = item.category === PERSONAL;
    const text = [item.title, item.file].find((value) => !own && typeof value === "string" && value.trim());
    return {
        category: item.category,
        option: own || typeof item.option !== "string" ? null : item.option,
        severity: item.severity === "high" ? "high" : "medium",
        title: text ? cleanLine(maskSecrets(text), TITLE_MAX) : "",
        file: own || typeof item.file !== "string" ? null : cleanLine(maskSecrets(item.file), TITLE_MAX),
        reported: item.reported === true,
        projectId: item.projectId || projectId,
        at,
    };
}

// The same problem found again (another part of the session) replaces what was kept: the title is
// the model's and changes at every run.
const keyOf = ({ projectId, category, option, file, title }) => JSON.stringify([projectId, category, option, file || title]);

/**
 * Keeps what was found for the next session start in this project. Never throws.
 * @param {{ url: string, apiKey: string }} auth
 * @param {string} projectId - the project of the session (the one the next start asks for)
 * @param {Array<{ category: string, option?: string, severity?: string, title?: string, file?: string, reported?: boolean, projectId?: string }>} items
 * @param {{ store?: object, now?: Function }} [deps] - tests
 * @returns {boolean} true when something was kept
 */
function saveNotices(auth, projectId, items, { store = localStore, now = Date.now } = {}) {
    const found = (Array.isArray(items) ? items : []).map((item) => toNotice(item, projectId, now())).filter(Boolean);
    if (!projectId || found.length === 0) return false;
    return store.updateAlerts(
        projectId,
        (entry) => {
            const kept = new Map([...((entry && entry.notices) || []), ...found].map((notice) => [keyOf(notice), notice]));
            return { ...entry, notices: [...kept.values()].slice(-MAX_KEPT) };
        },
        { owner: localStore.ownerOf(auth) }
    );
}

/**
 * Takes what was kept: of two sessions that start together, one gets it. Older than a week, or
 * about a project this account lost access to, it is dropped.
 * @param {{ url: string, apiKey: string }} auth
 * @param {string} projectId
 * @param {{ store?: object, now?: Function }} [deps] - tests
 * @returns {object[]}
 */
function takeNotices(auth, projectId, { store = localStore, now = Date.now } = {}) {
    const owner = localStore.ownerOf(auth);
    const keptIn = (entry) => (entry && Array.isArray(entry.notices) ? entry.notices : []);
    if (!projectId || keptIn(store.loadAlerts(projectId, { owner })).length === 0) return [];
    let taken = [];
    const emptied = store.updateAlerts(
        projectId,
        (entry) => {
            taken = keptIn(entry);
            return taken.length > 0 ? { ...entry, notices: [] } : null;
        },
        { owner }
    );
    if (!emptied) return [];
    return taken.filter((notice) => now() - notice.at <= MAX_AGE_MS && !isProjectBlocked(notice.projectId, { store, owner }));
}

/** The title after the classification, ended like a sentence. */
const sentenceOf = (title) => (title ? ` ${title}${/[.!?…]$/.test(title) ? "" : "."}` : "");

/**
 * The text the person reads at the session start, or "".
 * @param {object[]} notices
 * @param {object} [env=process.env]
 * @returns {string}
 */
function lastSessionNotice(notices, env = process.env) {
    const count = notices.length;
    if (count === 0) return "";
    const t = translator(messages, env);
    const item = (notice) => t("lastItem", { classification: classificationOf(notice, t), severity: severityOf(notice, t), title: sentenceOf(notice.title) });
    return [
        t("lastSession", { count }),
        ...notices.slice(0, MAX_LISTED).map(item),
        ...(count > MAX_LISTED ? [t("more", { count: count - MAX_LISTED })] : []),
        ...(notices.every((notice) => notice.reported) ? [t("adminTold")] : []),
    ].join(" ");
}

/**
 * What `postInference` needs to have the server look for what the org watches, and to keep what it
 * found: nothing when the alerts are off, so the request is the one from before them. The server only
 * looks when the org turned them on, so the machine's variable alone asks for nothing.
 * @param {{ auth: object, projectId: string, sessionProjectId?: string, env: object, store?: object }} params - `sessionProjectId`: the project the next start asks for, when it is another
 * @returns {{ alerts?: true, onAlerts?: Function }}
 */
function serverWatch({ auth, projectId, sessionProjectId, env, store }) {
    const settings = readAlertSettings(auth, projectId, env, { store });
    if (!settings || !settings.enabled || !alertsOn(settings, env)) return {};
    return { alerts: true, onAlerts: (items) => saveNotices(auth, sessionProjectId || projectId, items.map((item) => ({ ...item, projectId })), { store }) };
}

module.exports = { saveNotices, takeNotices, lastSessionNotice, serverWatch };
