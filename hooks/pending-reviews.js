"use strict";

// What waits for an admin on the console, as GET /context/session-start says it and as the bar's state file keeps it.
// Native modules only (the hooks/ directory has no node_modules).

const REVIEW_KINDS = Object.freeze(["alerts", "skillSuggestions"]);
// The address opens in the person's browser: only a web page, never `file:` nor an app's scheme.
// No spaces nor control characters: a browser that does not open leaves the address in a message on the terminal.
const WEB_URL = /^https?:\/\/[^\s\p{Cc}]+$/iu;
const MAX_URL_LENGTH = 2_000;

/** One `{ pending, url }`, or null when it is missing, empty or malformed. */
function reviewOf(raw) {
    if (!raw || typeof raw !== "object") return null;
    const { pending, url } = raw;
    if (!Number.isSafeInteger(pending) || pending <= 0) return null;
    if (typeof url !== "string" || url.length > MAX_URL_LENGTH || !WEB_URL.test(url)) return null;
    return { pending, url };
}

/**
 * The valid pending reviews of a body; an older API sends none.
 * @param {object} body
 * @returns {{ alerts?: { pending: number, url: string }, skillSuggestions?: { pending: number, url: string } }}
 */
function reviewsOf(body) {
    const found = REVIEW_KINDS.map((kind) => [kind, reviewOf(body?.[kind])]);
    return Object.fromEntries(found.filter(([, review]) => review));
}

module.exports = { REVIEW_KINDS, reviewsOf };
