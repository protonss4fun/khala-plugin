"use strict";

// A NEW project whose name differs from a restricted one only in letter case (`Shop` next to `shop`).
// It would be born open to the whole team, so the API refuses every write to it (409
// PROJECT_NAME_TAKEN) and says so at session start. The session then stops distilling and sending.
//
// Kept per session, never in `~/.khala/projects/<project>/` as a restricted project is: on a
// case-insensitive disk (macOS, Windows) the two names are the same folder, and blocking one would
// block the other and delete its queue. The next session asks again.
//
// Never throws: a doubt means "no conflict", because the API still refuses the write.

const fs = require("fs");
const localStore = require("./local-store");
const sessionSeen = require("./session-seen");
const { cleanLine } = require("./sanitize");
const { translator } = require("./i18n");
const messages = require("./messages/project-name-conflict");

const NAME_TAKEN_CODE = "PROJECT_NAME_TAKEN";
const KIND = "name-conflict";
const CONFLICT_STATUS = 409;

/**
 * Is the response the refusal of such a write? The code comes in `cause.errors[].error`.
 * @param {{ status?: number, json?: Function }} response
 * @returns {Promise<boolean>}
 */
async function isNameConflictResponse(response) {
    if (!response || response.status !== CONFLICT_STATUS || typeof response.json !== "function") return false;
    try {
        const errors = (await response.json())?.cause?.errors;
        return Array.isArray(errors) && errors.some((item) => item && item.error === NAME_TAKEN_CODE);
    } catch {
        return false;
    }
}

/**
 * The conflicts of one session, for one account.
 * @param {string} sessionId - without one nothing is kept: every such session would share the file
 * @param {{ url: string, apiKey: string }} auth
 * @param {{ dir?: string }} [opts] - tests
 * @returns {{ has: (projectId: string) => boolean, add: (projectId: string) => void, clear: () => void }}
 */
function sessionConflicts(sessionId, auth, opts = {}) {
    // The exact name: `Shop` in conflict says nothing of `shop`.
    const keyOf = (projectId) => `${localStore.ownerOf(auth)} ${projectId}`;
    return {
        has: (projectId) => Boolean(sessionId && projectId) && sessionSeen.hasSeen(sessionId, KIND, keyOf(projectId), opts),
        add: (projectId) => {
            if (sessionId && projectId) sessionSeen.markSeen(sessionId, KIND, keyOf(projectId), opts);
        },
        clear: () => {
            try {
                if (sessionId) fs.rmSync(sessionSeen.seenPath(sessionId, KIND, opts.dir), { force: true });
            } catch {
                // the session keeps what it had; the next one asks again
            }
        },
    };
}

/**
 * The conflict of a session start's answer, or null.
 * @param {object} body
 * @returns {{ use: string }|null} `use`: the project to write to; "" when the person may not see it
 */
function nameConflictOf(body) {
    const conflict = body && body.projectNameConflict;
    if (!conflict || typeof conflict !== "object") return null;
    return { use: typeof conflict.projectId === "string" ? cleanLine(conflict.projectId) : "" };
}

/**
 * The line the person sees at session start.
 * @param {{ projectId: string, use: string }} conflict
 * @param {object} env
 * @returns {string}
 */
function nameConflictNotice({ projectId, use }, env) {
    return translator(messages, env)(use ? "useOther" : "unavailable", { project: cleanLine(projectId), use });
}

module.exports = { isNameConflictResponse, sessionConflicts, nameConflictOf, nameConflictNotice, NAME_TAKEN_CODE };
