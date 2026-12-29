"use strict";

// WHAT THE MODEL GOT AT SESSION START — kept per session for the subagents.
//
// SessionStart's `additionalContext` reaches only the main conversation. `subagent-start.js`
// hands each subagent the same text, without the reminder to ask about a document (doc-offer.js), so
// session start writes it here and the subagent hook reads it back: no second request, no second
// freshness check, no chance of a different project or of a copy the session itself did not get (a
// 4xx at session start leaves nothing to hand over).
//
// One file per session in the user's private scratch directory (`~/.khala/tmp`, 0700 — see
// private-tmp.js): `khala-context-<session>.txt`, mode 0600 (it holds the team's facts). Session
// start prunes `khala-*` files older than 7 days.
//
// Tolerant: a missing or unreadable file reads as "" (nothing to hand over); a write failure is
// swallowed. A hook can never break because of it.

const fs = require("fs");
const path = require("path");
const { privateTmpDir, ensurePrivateTmpDir } = require("./private-tmp");

/** Only letters, digits, `_` and `-` go in the file name — the id comes from outside. */
function safeId(sessionId) {
    return String(sessionId || "").replace(/[^A-Za-z0-9_-]/g, "_");
}

/** Path of the session's context file; `null` without a session id (nothing to key it on). */
function contextPath(sessionId, dir = privateTmpDir()) {
    const id = safeId(sessionId);
    return id ? path.join(dir, `khala-context-${id}.txt`) : null;
}

/**
 * Records what the model got at session start. An empty text removes the file: the subagents of a
 * session whose start gave the model nothing get nothing either. Never throws.
 * @param {string} sessionId
 * @param {string} text - the `additionalContext` session start printed ("" when it printed none)
 * @param {{ dir?: string }} [opts]
 * @returns {boolean} whether the file now matches `text`
 */
function saveSessionContext(sessionId, text, opts = {}) {
    try {
        const file = contextPath(sessionId, opts.dir);
        if (!file) return false;
        if (!text) {
            fs.rmSync(file, { force: true });
            return true;
        }
        if (!opts.dir) ensurePrivateTmpDir();
        // Atomic (tmp + rename): a subagent starting mid-write never reads half a text.
        const tmp = `${file}.${process.pid}.tmp`;
        fs.writeFileSync(tmp, text, { encoding: "utf8", mode: 0o600 });
        fs.chmodSync(tmp, 0o600);
        fs.renameSync(tmp, file);
        return true;
    } catch {
        return false;
    }
}

/**
 * What the model got at the start of this session; "" when nothing was recorded.
 * @param {string} sessionId
 * @param {{ dir?: string }} [opts]
 * @returns {string}
 */
function loadSessionContext(sessionId, opts = {}) {
    try {
        const file = contextPath(sessionId, opts.dir);
        return file ? fs.readFileSync(file, "utf8") : "";
    } catch {
        return "";
    }
}

module.exports = { saveSessionContext, loadSessionContext, contextPath };
