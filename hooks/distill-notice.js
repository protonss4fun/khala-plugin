"use strict";

// The line the session start shows when the last local distillation failed for something only the
// person can fix: the `claude` CLI is missing or logged out. Every other failure either passes by
// itself (a limit, a timeout) or is not theirs to fix, and stays in the audit trail only.
//
// It reads the audit trail (`audit-log.js`), so `KHALA_AUDIT=0` also turns it off. Each failure is
// shown once, and at most one a day: the trail says nothing about a login done since, and someone
// who only uses the desktop app would see it at every start. When it was last shown is kept next to
// the trail, in `distill-notice` (a date, nothing else).

const fs = require("fs");
const path = require("path");
const audit = require("./audit-log");
const { translator } = require("./i18n");
const { agentOf } = require("./client-version");
const { BINARY_NOT_FOUND, NOT_LOGGED_IN, resolveClaudeBinary } = require("./distill-local");
const messages = require("./messages/distill-notice");

const DAY_MS = 24 * 60 * 60 * 1000;

const shownFile = (env) => path.join(path.dirname(audit.auditPath(env)), "distill-notice");

/** When the notice was last shown (ms), or 0. */
function lastShown(env) {
    try {
        return Date.parse(fs.readFileSync(shownFile(env), "utf8")) || 0;
    } catch {
        return 0;
    }
}

/** Remembers the notice was shown. Returns false when it could not: better silent than at every start. */
function markShown(env, now) {
    const file = shownFile(env);
    const tmp = `${file}.${process.pid}.tmp`;
    try {
        fs.writeFileSync(tmp, new Date(now).toISOString(), { encoding: "utf8", mode: 0o600 });
        fs.renameSync(tmp, file);
        return true;
    } catch {
        return false;
    }
}

/** The message for a failure only the person can fix, or "". */
function messageFor(reason, env) {
    const t = translator(messages, env);
    if (reason === BINARY_NOT_FOUND) return resolveClaudeBinary(env) ? "" : t("notFound");
    return reason.endsWith(`: ${NOT_LOGGED_IN}`) ? t("notLoggedIn") : "";
}

/**
 * The notice to show now. Asking counts as showing: the same failure is not returned twice.
 * @param {object} [env=process.env]
 * @param {number} [now] - clock in ms (tests)
 * @returns {string} the notice in the person's language, or "" when there is nothing to fix
 */
function localFailureNotice(env = process.env, now = Date.now()) {
    if (env.KHALA_AUDIT === "0") return "";
    // The other agents never run the local distillation: the trail is of Claude Code's sessions.
    if (agentOf(env) !== "claude-code") return "";
    const last = audit
        .readRecent(Infinity, env)
        .filter((entry) => entry.hook === "distill" && entry.step === "local")
        .pop();
    if (!last || last.outcome !== "failed") return "";
    const shown = lastShown(env);
    if (Date.parse(last.ts) <= shown || now - shown < DAY_MS) return "";
    const message = messageFor(String(last.reason), env);
    return message && markShown(env, now) ? message : "";
}

module.exports = { localFailureNotice };
