"use strict";

// THE WORK EACH SESSION LEFT, on this machine, and which one the next session is offered.
//
// One entry per session in `~/.khala/projects/<project>/work.json` (local-store.js: 0600, atomic, per
// Khala account). The Khala credential is the machine's, not the Claude account's: a session opened
// with another Claude account finds what the previous one left. Nothing here leaves the machine.
//
// Which one: the newest open work (`isOpen`) of the same folder, left by a session that is not at work
// now and not being looked at by another session that got it.
//
// Until when: the work is `settled` when a session that got it lists steps of its own, or when
// MAX_WORKED of them worked without a list (in the terminal the list is optional, and a question about
// something else must not cost the person the work). Settled work stays in the file, marked: deleted, it
// would come back when its old window is closed. It is open again only if its own session goes on.
//
// Native modules only (hooks/ has no node_modules). Never throws.

const fs = require("fs");
const localStore = require("./local-store");
const { isOpen } = require("./work-state");

const MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
const MAX_SESSIONS = 10;
// A session that wrote this recently is at work in another window.
const LIVE_MS = 2 * 60 * 1000;
// This many sessions that worked without listing steps end the offer.
const MAX_WORKED = 3;

/** Does a kept record have the shape the readers count on? The file may come from another version. */
function isRecord(record) {
    if (!record || !Number.isFinite(record.at)) return false;
    if (![record.steps, record.prs, record.background].every(Array.isArray)) return false;
    return record.steps.every((step) => step && typeof step.text === "string");
}

/** The sessions kept in the entry, as a Map: an id from outside never reaches an object's prototype. */
function sessionsIn(entry) {
    const kept = entry && entry.sessions && typeof entry.sessions === "object" ? entry.sessions : {};
    return new Map(Object.entries(kept).filter(([, record]) => isRecord(record)));
}

const isLeft = (record) => !record.settled && isOpen(record);
const newestFirst = (a, b) => b.at - a.at;
const openFirst = (a, b) => Number(isLeft(b)) - Number(isLeft(a)) || newestFirst(a, b);
const isRecent = (record, now) => now - record.at <= MAX_AGE_MS;
const gotBy = (record) => record.offeredTo || [];

/** Did its own session go on with the work? Then what was decided about it no longer holds. */
function wentOn(before, record) {
    const work = ({ prompt, steps, recap, ask }) => JSON.stringify([prompt, steps, recap, ask]);
    return work(before) !== work(record);
}

/** The record to keep: the new state with the marks (`offeredTo`, `workedBy`, `settled`) that still hold. */
function merged(before, { cleared, offeredTo: _offered, workedBy: _worked, settled: _settled, ...state }) {
    const marks = before && !wentOn(before, state) ? { offeredTo: before.offeredTo, workedBy: before.workedBy, settled: before.settled } : {};
    return { ...state, ...marks, ...(cleared ? { settled: true } : {}) };
}

/** What another session's work becomes when `record`, a session that got it, saves its own. */
function afterOffer(other, record) {
    if (!gotBy(other).includes(record.sessionId)) return other;
    if (record.steps.length > 0) return { ...other, settled: true };
    // It stopped at the limit too, or did nothing yet: the work is still to be done.
    if (!record.prompt || record.end === "limit") return other;
    const workedBy = [...new Set([...(other.workedBy || []), record.sessionId])];
    return { ...other, workedBy, settled: workedBy.length >= MAX_WORKED };
}

/** The entries to keep on disk: the one being saved, then the ones that matter most. */
function trimmed(sessions, record, now) {
    const others = [...sessions.values()].filter((other) => other.sessionId !== record.sessionId && isRecent(other, now));
    const kept = others.map((other) => afterOffer(other, record)).sort(openFirst).slice(0, MAX_SESSIONS - 1);
    return Object.fromEntries([record, ...kept].map((one) => [one.sessionId, one]));
}

/**
 * Keeps where this session's work is. The detached workers may finish out of order: an event older
 * than what is kept changes nothing, except that a limit followed by the end of the session is a limit.
 * @param {{ url: string, apiKey: string }} auth
 * @param {(string|null)} projectId
 * @param {object} record - the state (work-state.js) and the facts work-capture.js adds; `at` is the
 *   time of the event, and `cleared` says the person dropped the work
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
            return { sessions: trimmed(sessions, late ? { ...before, end: "limit" } : merged(before, record), now()) };
        },
        { owner: localStore.ownerOf(auth) }
    );
}

const loadSessions = (auth, projectId, store) => sessionsIn(store.loadWork(projectId, { owner: localStore.ownerOf(auth) }));

/** What is kept of one session, or null. */
function loadSession(auth, projectId, sessionId, { store = localStore } = {}) {
    if (!projectId) return null;
    return loadSessions(auth, projectId, store).get(sessionId) || null;
}

/** Is it at work in another window? One that ended or hit the limit is not, however recent. */
function isLive(record, { now, stat }) {
    if (record.end) return false;
    let wroteAt = 0;
    try {
        wroteAt = stat(record.transcriptPath).mtimeMs;
    } catch {
        // a session that just opened has no transcript yet, and an old one may have lost it
    }
    return now - Math.max(record.at, wroteAt) < LIVE_MS;
}

/** The other sessions of this folder: the ones that could be offered to the one that is starting. */
const othersIn = (sessions, { sessionId, root }, now) => [...sessions.values()].filter((record) => record.sessionId !== sessionId && record.root === root && isRecent(record, now));

/**
 * The other kept sessions of this folder that are not at work now.
 * @param {{ url: string, apiKey: string }} auth
 * @param {(string|null)} projectId
 * @param {{ sessionId: string, root: string }} starting - the session that is starting
 * @param {{ store?: object, now?: Function, stat?: Function }} [deps]
 * @returns {Array<object>}
 */
function stoppedSessions(auth, projectId, starting, { store = localStore, now = Date.now, stat = fs.statSync } = {}) {
    if (!projectId) return [];
    const at = now();
    return othersIn(loadSessions(auth, projectId, store), starting, at).filter((record) => !isLive(record, { now: at, stat }));
}

/** The work to offer, among the kept ones; undefined when there is none. */
function pick(sessions, starting, clock) {
    const records = othersIn(sessions, starting, clock.now);
    const gotOffer = new Set([...sessions.values()].flatMap(gotBy));
    // It only got an offer and stopped: the work is still the one it was offered.
    const onlyGotOffer = (record) => gotOffer.has(record.sessionId) && record.steps.length === 0 && !record.recap && !record.ask;
    const isHeld = (record) => gotBy(record).some((id) => id !== starting.sessionId && sessions.has(id) && isLive(sessions.get(id), clock));
    return records
        .filter((record) => isLeft(record) && !onlyGotOffer(record))
        .sort(newestFirst)
        .find((record) => !isLive(record, clock) && !isHeld(record));
}

/**
 * The work this new session can pick up, marked as offered to it; null when there is none.
 * @param {{ url: string, apiKey: string }} auth
 * @param {(string|null)} projectId
 * @param {{ sessionId: string, root: string }} starting - the session that is starting
 * @param {{ store?: object, now?: Function, stat?: Function }} [deps]
 * @returns {(object|null)}
 */
function offerWork(auth, projectId, starting, { store = localStore, now = Date.now, stat = fs.statSync } = {}) {
    // No lock and no write in the usual start, with nothing to offer.
    if (!projectId || !pick(loadSessions(auth, projectId, store), starting, { now: now(), stat })) return null;
    let offered = null;
    store.updateWork(
        projectId,
        (entry) => {
            const sessions = sessionsIn(entry);
            offered = pick(sessions, starting, { now: now(), stat }) || null;
            if (!offered) return null;
            sessions.set(offered.sessionId, { ...offered, offeredTo: [...new Set([...gotBy(offered), starting.sessionId])] });
            return { sessions: Object.fromEntries(sessions) };
        },
        { owner: localStore.ownerOf(auth) }
    );
    return offered;
}

/**
 * Deletes what is older than 7 days, of every account and project on this machine.
 * @param {{ store?: object, now?: Function }} [deps]
 */
function dropExpired({ store = localStore, now = Date.now } = {}) {
    const at = now();
    store.sweepWork((entry) => {
        const sessions = Object.entries((entry && entry.sessions) || {});
        const recent = sessions.filter(([, record]) => isRecord(record) && isRecent(record, at));
        if (recent.length === 0) return null;
        return recent.length === sessions.length ? entry : { ...entry, sessions: Object.fromEntries(recent) };
    });
}

module.exports = { saveWork, loadSession, stoppedSessions, offerWork, dropExpired };
