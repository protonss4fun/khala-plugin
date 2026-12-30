"use strict";

// SESSION ALERTS: what the machine found in a session, sent to the API and told to the person.
//
// A finding names the rule, the field, the file and the line it was seen on, that line with every
// secret masked; it never carries the value. `sendAlerts` takes
// it to `POST /alerts/session`, which opens the alert the org's admin sees. `secretNotice` is the
// text the person reads, and `withInstruction` the order for the model to open its next reply with
// it: the desktop app folds a hook's `systemMessage` away, and the person would never see it.
//
// Native modules only (hooks/ has no node_modules).

const localStore = require("./local-store");
const { buildAuthHeaders } = require("./auth-headers");
const { OUTCOME, outcomeOfStatus } = require("./api-outcome");
const { isProjectBlocked, isRestrictedResponse, markRestricted } = require("./project-access");
const { isNameConflictResponse, sessionConflicts } = require("./project-name-conflict");
const { CATEGORY_OF, PERSONAL } = require("./alert-options");
const { translator } = require("./i18n");
const messages = require("./messages/session-alerts");
const audit = require("./audit-log");

// The hook that found a secret is holding the tool's answer: a slow API goes to the queue.
const REQUEST_TIMEOUT_MS = 2000;
// The API's limit for one request.
const MAX_FINDINGS = 20;
// Findings named one by one in a notice; the others are counted.
const MAX_LISTED = 3;
// The fields the API accepts (an unknown one refuses the whole request).
const SENT_FIELDS = ["origin", "category", "option", "severity", "ruleId", "field", "file", "title", "why", "action", "seen"];

// Besides OUTCOME: the request went in and no alert was opened (the daily limit of this key, or the
// org does not take it). Nothing to resend, and nobody was told.
const UNRECORDED = "unrecorded";

/** A finding with only the fields of the contract; an empty one is left out. */
function toSent(finding) {
    return Object.fromEntries(SENT_FIELDS.filter((name) => typeof finding[name] === "string" && finding[name]).map((name) => [name, finding[name]]));
}

/**
 * Of the person's own life only the category leaves the machine. The contract asks for an option, and
 * the API drops it: the same one goes whatever was found, the first of that category the org left on.
 */
function withoutSubject(finding, options) {
    if (finding.category !== PERSONAL) return finding;
    return { ...finding, option: options.find((id) => CATEGORY_OF.get(id) === PERSONAL) };
}

/** Did every finding become an alert, now or before? */
async function outcomeOfAccepted(response) {
    const body = await response.json().catch(() => null);
    const { created = 0, duplicates = 0, limited = 0 } = (body && body.data) || {};
    return limited === 0 && created + duplicates > 0 ? OUTCOME.ACCEPTED : UNRECORDED;
}

/**
 * Sends the findings of one project. Never throws and never queues (see `reportAlerts`).
 * @param {{ url: string, apiKey: string, projectId: string, sessionId: string, findings: object[], timeoutMs?: number, fetchImpl?: Function, onResult?: Function }} params
 * @returns {Promise<"accepted"|"unrecorded"|"retry"|"rejected"|"restricted"|"name-taken">}
 */
async function sendAlerts({ url, apiKey, projectId, sessionId, findings, timeoutMs = REQUEST_TIMEOUT_MS, fetchImpl = fetch, onResult = () => undefined }) {
    try {
        const response = await fetchImpl(`${String(url).replace(/\/+$/, "")}/alerts/session`, {
            method: "POST",
            headers: { "Content-Type": "application/json", ...buildAuthHeaders({ apiKey }) },
            body: JSON.stringify({ projectId, sessionId, findings: findings.slice(0, MAX_FINDINGS).map(toSent) }),
            signal: AbortSignal.timeout(timeoutMs),
        });
        onResult({ status: response.status });
        if (await isRestrictedResponse(response)) return OUTCOME.RESTRICTED;
        if (await isNameConflictResponse(response)) return OUTCOME.NAME_TAKEN;
        const outcome = outcomeOfStatus(response.status);
        return outcome === OUTCOME.ACCEPTED ? await outcomeOfAccepted(response) : outcome;
    } catch (error) {
        onResult({ reason: audit.errorLabel(error) });
        return OUTCOME.RETRY;
    }
}

/** What a refusal says of the project, for the next sends: no access, or a name that is not available. */
function noteRefusal(outcome, projectId, { store, owner, conflicts }) {
    if (outcome === OUTCOME.RESTRICTED) markRestricted(projectId, { store, owner });
    if (outcome === OUTCOME.NAME_TAKEN) conflicts.add(projectId);
}

/**
 * Sends the findings of one project when this person's may be sent; with the API down they wait in
 * the project's queue, which the distillation drains.
 * @param {{ auth: object, projectId: string, sessionId: string, findings: object[], settings: object }} params
 * @param {{ send?: Function, store?: object, trail?: Function }} [deps] - tests
 * @returns {Promise<boolean>} was the org's admin told?
 */
async function reportAlerts({ auth, projectId, sessionId, findings: found, settings }, { send = sendAlerts, store = localStore, trail = () => undefined } = {}) {
    if (!settings || !settings.enabled || !settings.report || !sessionId || !projectId) return false;
    const owner = localStore.ownerOf(auth);
    const conflicts = sessionConflicts(sessionId, auth);
    if (isProjectBlocked(projectId, { store, owner }) || conflicts.has(projectId)) return false;
    const findings = found.map((finding) => withoutSubject(finding, settings.options));
    let result = {};
    const outcome = await send({ ...auth, projectId, sessionId, findings, onResult: (seen) => (result = seen) });
    noteRefusal(outcome, projectId, { store, owner, conflicts });
    const queued = outcome === OUTCOME.RETRY && store.enqueueIngest(projectId, { type: "alerts", projectId, sessionId, findings: findings.map(toSent) }, { owner });
    trail({ outcome: queued ? "queued" : outcome, project: projectId, count: findings.length, ...result });
    return outcome === OUTCOME.ACCEPTED;
}

/** `Category › Option`, by the names of the console; the category alone when there is no option. */
function classificationOf({ category, option }, t) {
    const name = (key) => (Object.prototype.hasOwnProperty.call(messages.en, key) ? t(key) : "");
    return [name(`category.${category}`), option ? name(`option.${option}`) : ""].filter(Boolean).join(" › ");
}

const severityOf = ({ severity }, t) => t(severity === "high" ? "severityHigh" : "severityMedium");

/** One secret: its classification and where it is. */
function secretItem(finding, t) {
    const place = finding.file || t(finding.source === "tool" ? "toolOutput" : "commandOutput");
    const where = finding.field ? t("fieldIn", { field: finding.field, place }) : t("inPlace", { place });
    return t("item", { classification: classificationOf(finding, t), severity: severityOf(finding, t), where });
}

/**
 * What the person reads when a secret shows up.
 * @param {object[]} findings - `source: "tool"` when a finding without a file came from a tool other than the shell
 * @param {{ notified?: boolean, env?: object }} [options] - `notified`: the API took every finding
 * @returns {string}
 */
function secretNotice(findings, { notified = false, env = process.env } = {}) {
    const t = translator(messages, env);
    const count = findings.length;
    return [
        t("secretFound", { count }),
        ...findings.slice(0, MAX_LISTED).map((finding) => secretItem(finding, t)),
        ...(count > MAX_LISTED ? [t("more", { count: count - MAX_LISTED })] : []),
        t("advice", { count }),
        ...(notified ? [t("notified")] : []),
    ].join(" ");
}

/** The notice for the model, with the order to open its next reply with it. */
function withInstruction(notice) {
    return [
        "The person's own Khala plugin found something it was asked to watch for, and the app may hide the plugin's notice from them.",
        "Start your next reply with this notice, word for word, then go on with the task:",
        "",
        notice,
        "",
        "Never repeat the exposed value in your text, in a file or in a command.",
    ].join("\n");
}

module.exports = { sendAlerts, reportAlerts, secretNotice, withInstruction, classificationOf, severityOf, UNRECORDED, MAX_FINDINGS };
