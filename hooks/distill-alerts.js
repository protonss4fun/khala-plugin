"use strict";

// THE ALERTS OF THE DISTILLATION: the model that reads the session for its memory also says what
// the org asked to watch (an open route, a customer's data, a secret someone typed).
//
// The instruction comes ready from the API (`prompt` in alert-settings.js). What the model answers
// is checked here before it goes anywhere: an option the org left on, at most MAX_ALERTS, its
// sentences masked by the local rules, no secret the rule already told in this session, nothing
// about a project this account lost access to. Each alert goes to the project of its file.
//
// Native modules only (hooks/ has no node_modules).

const path = require("path");
const files = require("./session-files");
const localStore = require("./local-store");
const sessionSeen = require("./session-seen");
const { isProjectBlocked } = require("./project-access");
const { readAlertSettings, alertsOn, watchedByProject } = require("./alert-settings");
const { reportAlerts } = require("./session-alerts");
const { saveNotices } = require("./alert-notices");
const { placeOf, safeName, STATE_KIND, FILE_MAX, SEEN_MAX } = require("./secret-alert");
const { CATEGORY_OF, PERSONAL } = require("./alert-options");

// What the instruction asks for, whatever the model answers.
const MAX_ALERTS = 3;
// The API's limits.
const TITLE_MAX = 160;
const SENTENCE_MAX = 300;

const URL_LIKE = /^[a-z][a-z0-9+.-]*:\/\//i;
// `a.js:12`, `a.js:12-20`
const LINE_SUFFIX = /:\d+(?:[-:]\d+)*$/;

const textOf = (value, max) => (typeof value === "string" ? safeName(value, max) : null);

/** An alert of the model as a finding; null for an option that does not exist. Of the person's own life, only the option. */
function toFinding(raw) {
    const option = raw && typeof raw.option === "string" ? raw.option : "";
    const category = CATEGORY_OF.get(option);
    if (!category) return null;
    if (category === PERSONAL) return { origin: "prompt", category, option, severity: "medium", file: null };
    return {
        origin: "prompt",
        category,
        option,
        severity: raw.severity === "high" ? "high" : "medium",
        title: textOf(raw.title, TITLE_MAX),
        why: textOf(raw.why, SENTENCE_MAX),
        action: textOf(raw.action, SENTENCE_MAX),
        seen: textOf(raw.seen, SEEN_MAX),
        file: typeof raw.file === "string" && !URL_LIKE.test(raw.file.trim()) ? raw.file.trim().replace(LINE_SUFFIX, "") : null,
    };
}

/**
 * The finding with its project and the file's name there. A file of a repository the session worked
 * in goes to that repository; one outside all of them keeps only its name, like in secret-alert.js.
 * `certain` is false when nothing says which repository it is about.
 */
function located(finding, { groups, home, cwd, env }) {
    const abs = finding.file ? path.resolve(cwd, finding.file) : null;
    const [group] = groups.filter(({ prefix }) => abs && prefix && files.toRelative(abs, prefix)).sort((a, b) => b.prefix.length - a.prefix.length);
    const inside = Boolean(abs && files.toRelative(abs, cwd));
    const place = group ? { file: files.toRelative(abs, group.prefix), projectId: group.projectId } : inside ? placeOf(abs, cwd, env) : { file: abs && path.basename(abs), projectId: home };
    return { ...finding, path: abs, projectId: place.projectId, file: safeName(place.file, FILE_MAX), certain: Boolean(group) || inside };
}

/** Did the rule already tell this secret in this session? One without a file may be any of them. */
function toldByRule(finding, told) {
    if (finding.category !== "secret") return false;
    return finding.path ? told.some((seen) => seen.path === finding.path) : told.length > 0;
}

/**
 * The alerts of one distillation.
 * @param {{ auth: object, env: object, store?: object, groups: object[], home: string, cwd: string, sessionId: string, deps?: object, trail?: Function }} params -
 *   `groups`: the session's repositories (session-distill.js), the home one first; `home`: the
 *   project of what cites no file
 * @returns {{ ask: { alertPrompt?: string, onAlerts?: Function }, report: () => Promise<void> }} `ask`:
 *   what `distillLocally` takes, empty when there is nothing to ask for; `report`: sends what it found
 */
function watchSession({ auth, env, store = localStore, groups, home, cwd, sessionId, deps = {}, trail = () => undefined }) {
    const sessionProject = groups[0].projectId;
    const settings = readAlertSettings(auth, sessionProject, env, { store });
    if (!settings || !settings.prompt || !alertsOn(settings, env)) return { ask: {}, report: async () => undefined };

    let alerts = [];
    const owner = localStore.ownerOf(auth);
    const someBlocked = groups.some((group) => group.blocked);
    const mayLeave = (finding) => !isProjectBlocked(finding.projectId, { store, owner }) && (finding.certain || !someBlocked);

    /** Sends the alerts and keeps them for the next session start. Never throws. */
    async function report() {
        if (alerts.length === 0) return;
        try {
            const told = Object.values(sessionSeen.loadCounts(sessionId, STATE_KIND, { dir: deps.alertStateDir }));
            const found = alerts
                .map(toFinding)
                .filter(Boolean)
                .map((finding) => located(finding, { groups, home, cwd, env }))
                .filter((finding) => mayLeave(finding) && !toldByRule(finding, told));
            const watched = await watchedByProject(found, { auth, env, home: { projectId: sessionProject, settings }, refresh: deps.refreshAlertSettings, store });
            let left = MAX_ALERTS;
            for (const { projectId, settings: own, findings } of watched) {
                const sent = findings.slice(0, left);
                left -= sent.length;
                if (sent.length === 0) continue;
                const reported = await reportAlerts({ auth, projectId, sessionId, findings: sent, settings: own }, { send: deps.sendAlerts, store, trail: (fields) => trail("alerts", fields) });
                // Turned restricted by this very request: what the machine kept of it was just deleted.
                if (isProjectBlocked(projectId, { store, owner })) continue;
                saveNotices(auth, sessionProject, sent.map((finding) => ({ ...finding, reported })), { store });
            }
        } catch {
            // An alert never costs the session its memory.
        }
    }
    return { ask: { alertPrompt: settings.prompt, onAlerts: (found) => (alerts = found) }, report };
}

module.exports = { watchSession, MAX_ALERTS };
