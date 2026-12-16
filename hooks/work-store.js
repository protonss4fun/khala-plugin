"use strict";

// THE WORK EACH SESSION LEFT, on this machine, and which one the next session is offered.
//
// One entry per session in `~/.khala/projects/<project>/work.json` (local-store.js: 0600, atomic, per
// Khala account). The Khala credential is the machine's, not the Claude account's: a session opened
// with another Claude account finds what the previous one left. Nothing here leaves the machine.
//
// Which one: the newest open work (`isOpen`) of the same folder, left by another session that is not
// at work right now. Until when: the session that gets the offer takes it away only once it has steps
// or a recap of its own; opened and closed, or stopped by the limit too, the offer stays.
//
// Native modules only (hooks/ has no node_modules). Never throws.

const fs = require("fs");
const localStore = require("./local-store");
const { isOpen } = require("./work-state");

const MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
const MAX_SESSIONS = 10;
// A session whose transcript changed this recently is at work in another window.
const LIVE_MS = 2 * 60 * 1000;

/** The sessions kept in the entry, as a Map: an id from outside never reaches an object's prototype. */
function sessionsIn(entry) {
    const kept = entry && entry.sessions && typeof entry.sessions === "object" ? entry.sessions : {};
    return new Map(Object.entries(kept).filter(([, record]) => record && Array.isArray(record.steps)));
}

const newestFirst = (a, b) => b.at - a.at;
const openFirst = (a, b) => Number(isOpen(b)) - Number(isOpen(a)) || newestFirst(a, b);
const isRecent = (record, now) => now - record.at <= MAX_AGE_MS;

/** Did the session do anything of its own? Without it, what it was offered is still to be done. */
const hasOwnWork = (record) => record.steps.length > 0 || Boolean(record.recap);

/** The entries to keep on disk: recent, without the ones this session took over, the ten that matter most. */
function trimmed(sessions, record, now) {
    const taken = (other) => other.offeredTo === record.sessionId && hasOwnWork(record);
    const kept = [...sessions.values()].filter((other) => isRecent(other, now) && !taken(other));
    return Object.fromEntries(kept.sort(openFirst).slice(0, MAX_SESSIONS).map((other) => [other.sessionId, other]));
}

/**
 * Keeps where this session's work is. The detached workers may finish out of order: an event older
 * than what is kept changes nothing, except that a limit followed by the end of the session is a limit.
 * @param {{ url: string, apiKey: string }} auth
 * @param {(string|null)} projectId
 * @param {object} record - the state (work-state.js) and the facts work-capture.js adds; `at` is the time of the event
 * @param {{ store?: object, now?: Function }} [deps]
 * @returns {boolean} whether it was written
 */
function saveWork(auth, projectId, record, { store = localStore, now = Date.now } = {}) {
    if (!projectId) return false;
    return store.updateWork(
        projectId,
        (entry) => {
            const sessions = sessionsIn(entry);
            const before = sessions.get(record.sessionId);
            const late = Boolean(before) && before.at > record.at;
            if (late && !(record.end === "limit" && before.end === "ended")) return null;
            const offeredTo = before && before.offeredTo;
            const current = late ? { ...before, end: "limit" } : { ...record, ...(offeredTo ? { offeredTo } : {}) };
            sessions.set(record.sessionId, current);
            return { sessions: trimmed(sessions, current, now()) };
        },
        { owner: localStore.ownerOf(auth) }
    );
}

/** What is kept of one session, or null. */
function loadSession(auth, projectId, sessionId, { store = localStore } = {}) {
    if (!projectId) return null;
    return sessionsIn(store.loadWork(projectId, { owner: localStore.ownerOf(auth) })).get(sessionId) || null;
}

/**
 * The kept sessions of this folder that did not say how they stopped and are not at work now.
 * @returns {Array<object>}
 */
function stoppedSessions(auth, projectId, { sessionId, root }, { store = localStore, now = Date.now, stat = fs.statSync } = {}) {
    if (!projectId) return [];
    const at = now();
    return [...sessionsIn(store.loadWork(projectId, { owner: localStore.ownerOf(auth) })).values()].filter(
        (record) => record.sessionId !== sessionId && record.root === root && !record.end && isRecent(record, at) && !isLive(record, { now: at, stat })
    );
}

/** Is it at work in another window? One that ended or hit the limit is not, however recent. */
function isLive(record, { now, stat }) {
    if (record.end) return false;
    try {
        return now - stat(record.transcriptPath).mtimeMs < LIVE_MS;
    } catch {
        return false;
    }
}

/** The work to offer, among the kept ones; undefined when there is none. */
function pick(sessions, { sessionId, root }, { now, stat }) {
    const records = [...sessions.values()];
    const offeredBefore = new Set(records.map((record) => record.offeredTo).filter(Boolean));
    // It only got an offer and stopped: the work is still the one it was offered.
    const onlyGotOffer = (record) => offeredBefore.has(record.sessionId) && !hasOwnWork(record) && !record.ask;
    return records
        .filter((record) => record.sessionId !== sessionId && record.root === root && isRecent(record, now))
        .filter((record) => isOpen(record) && !onlyGotOffer(record))
        .sort(newestFirst)
        .find((record) => !isLive(record, { now, stat }));
}

/**
 * The work this new session can pick up, marked as offered to it; null when there is none.
 * @param {{ url: string, apiKey: string }} auth
 * @param {(string|null)} projectId
 * @param {{ sessionId: string, root: string }} session - the session that is starting
 * @param {{ store?: object, now?: Function, stat?: Function }} [deps]
 * @returns {(object|null)}
 */
function offerWork(auth, projectId, session, { store = localStore, now = Date.now, stat = fs.statSync } = {}) {
    const owner = localStore.ownerOf(auth);
    // No lock and no write in the usual start, with nothing to offer.
    if (!projectId || sessionsIn(store.loadWork(projectId, { owner })).size === 0) return null;
    let offered = null;
    store.updateWork(
        projectId,
        (entry) => {
            const sessions = sessionsIn(entry);
            offered = pick(sessions, session, { now: now(), stat }) || null;
            if (!offered) return null;
            sessions.set(offered.sessionId, { ...offered, offeredTo: session.sessionId });
            return { sessions: Object.fromEntries(sessions) };
        },
        { owner }
    );
    return offered;
}

module.exports = { saveWork, loadSession, stoppedSessions, offerWork };
