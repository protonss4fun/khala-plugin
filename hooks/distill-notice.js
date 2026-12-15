"use strict";

// The line the session start shows when the last local distillation failed for something only the
// person can fix: the `claude` CLI is missing or logged out. Every other failure either passes by
// itself (a limit, a timeout) or is not theirs to fix, and stays in the audit trail only.
//
// It reads the audit trail (`audit-log.js`), so `KHALA_AUDIT=0` also turns it off.

const audit = require("./audit-log");
const { translator } = require("./i18n");
const { agentOf } = require("./client-version");
const { BINARY_NOT_FOUND, NOT_LOGGED_IN, resolveClaudeBinary } = require("./distill-local");
const messages = require("./messages/distill-notice");

/**
 * @param {object} [env=process.env]
 * @returns {string} the notice in the person's language, or "" when there is nothing to fix
 */
function localFailureNotice(env = process.env) {
    // The other agents never run the local distillation: the trail is of Claude Code's sessions.
    if (agentOf(env) !== "claude-code") return "";
    const last = audit
        .readRecent(Infinity, env)
        .filter((entry) => entry.hook === "distill" && entry.step === "local")
        .pop();
    const reason = last && last.outcome === "failed" ? String(last.reason) : "";
    const t = translator(messages, env);
    if (reason === BINARY_NOT_FOUND) return resolveClaudeBinary(env) ? "" : t("notFound");
    return reason.endsWith(`: ${NOT_LOGGED_IN}`) ? t("notLoggedIn") : "";
}

module.exports = { localFailureNotice };
