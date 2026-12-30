"use strict";

// What became of a write to the API: the same four answers for every hook that sends and queues.
//
// Native modules only (hooks/ has no node_modules).

// - ACCEPTED: it went in.
// - RETRY: the API is down or refused for now; the same body may go in later (it is queued).
// - REJECTED: the body itself was refused; resending changes nothing.
// - NAME_TAKEN: the project is new and its name is not available (project-name-conflict.js).
// - RESTRICTED: the person lost access to the project; what the machine keeps of it is deleted.
const OUTCOME = Object.freeze({ ACCEPTED: "accepted", RETRY: "retry", REJECTED: "rejected", RESTRICTED: "restricted", NAME_TAKEN: "name-taken" });
const RETRYABLE_STATUS = new Set([401, 403, 408, 429]);

/** Outcome of an HTTP status (see OUTCOME; RESTRICTED and NAME_TAKEN need the body). */
function outcomeOfStatus(status) {
    if (status >= 200 && status < 300) return OUTCOME.ACCEPTED;
    if (status >= 500 || RETRYABLE_STATUS.has(status)) return OUTCOME.RETRY;
    return OUTCOME.REJECTED;
}

module.exports = { OUTCOME, outcomeOfStatus };
