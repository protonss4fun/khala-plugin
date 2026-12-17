#!/usr/bin/env node
"use strict";

// CAPTURE IN PARTS (Stop): distills the session while it runs, not only at PreCompact and SessionEnd.
//
// Why: each distillation reads at most the last 48,000 characters of conversation that were not
// distilled yet (MAX_TRANSCRIPT_CHARS in session-capture.js); anything older in that stretch never
// reaches the distiller. Measured on 07/12/2026 over the 237 interactive sessions of the last 30
// days on one machine, counting the distillation PreCompact already does: 40% of the sessions lost
// text that way, and 34% of all conversation text never reached the distiller.
//
// At the end of each turn (Stop) this hook looks at how much conversation came since the last
// distillation and, when a part is due, dispatches the same detached worker SessionEnd uses
// (`session-distill.js`). A part is due when:
//   · the new conversation text reaches the part size (KHALA_CAPTURE_PART_CHARS, below the cap
//     above, so a part is read whole), or
//   · there is at least MIN_PART_CHARS of it and the interval since the last distillation passed
//     (KHALA_CAPTURE_PART_MINUTES): a session that dies before its SessionEnd loses at most that.
// A part that was tried and did not move the offset waits before it is tried again, never one
// `claude -p` per turn: after a failure (local and server distillation both failed), for the
// interval or another part's worth of text; after a deferral (since 0.19.2 nearly only a session with a
// restricted repository defers a part: a due part long enough goes to the extractor), for
// MIN_PART_CHARS more, since checking again costs no `claude -p`.
// PreCompact and SessionEnd keep distilling what is left, from the same offset: a part is never
// distilled twice (the worker holds a per-session lock and checks again under it).
//
// Off by default (the org turns it on in the console, `captureParts`; KHALA_CAPTURE_PARTS on the
// machine wins over the org): each part is one more `claude -p` under the
// developer's subscription, or one `POST /observations/infer` for whoever has no subscription.
//
// Native modules only (hooks/ has no node_modules).

const fs = require("fs");

const capture = require("./session-capture");
const memorySettings = require("./memory-settings");
const { distilledOffset, distilledAt, readTranscriptFrom } = require("./distill-transcript");
const sessionSeen = require("./session-seen");
const { positiveIntEnv } = require("./env-int");

// Part size (characters of conversation text). The ceiling stays under the API's own cap on
// `/observations/infer` (40,000), so the server fallback also reads a part whole.
const DEFAULT_PART_CHARS = 30000;
const MIN_SETTING_CHARS = 4000;
const MAX_SETTING_CHARS = 40000;
// Interval after which a smaller part is sent anyway.
const DEFAULT_PART_MINUTES = 15;
const MAX_PART_MINUTES = 120;
// Below this, an interval part is not worth a distillation ("ok", "thanks").
const MIN_PART_CHARS = 2000;
const MINUTE_MS = 60 * 1000;
// Session state kind that remembers when this hook first saw the session (the interval of a
// session never distilled counts from there).
const PART_KIND = "capture-part";

/**
 * Is it on? `KHALA_CAPTURE_PARTS` on the machine wins (`1`/`true` on, `0`/`false` off); without it,
 * the org's setting saved at session start for this account; then off.
 * @param {object} [env=process.env]
 * @param {({ url: string, apiKey: string }|null)} [auth]
 */
function isEnabled(env = process.env, auth = capture.resolveAuth(env)) {
    const value = String(env.KHALA_CAPTURE_PARTS || "").trim().toLowerCase();
    if (value === "1" || value === "true") return true;
    if (value === "0" || value === "false") return false;
    return memorySettings.isOn("captureParts", env, auth);
}

/** The part size and interval, each kept inside its range. */
function settingsOf(env = process.env) {
    const chars = positiveIntEnv("KHALA_CAPTURE_PART_CHARS", DEFAULT_PART_CHARS, env);
    const minutes = positiveIntEnv("KHALA_CAPTURE_PART_MINUTES", DEFAULT_PART_MINUTES, env);
    return {
        chars: Math.min(MAX_SETTING_CHARS, Math.max(MIN_SETTING_CHARS, chars)),
        intervalMs: Math.min(MAX_PART_MINUTES, minutes) * MINUTE_MS,
    };
}

/**
 * Why a part is due, or null.
 * @param {{ newChars: number, sinceMs: number, settings: { chars: number, intervalMs: number } }} params
 * @returns {("size"|"interval"|null)}
 */
function dueReason({ newChars, sinceMs, settings }) {
    if (newChars >= settings.chars) return "size";
    if (newChars >= MIN_PART_CHARS && sinceMs >= settings.intervalMs) return "interval";
    return null;
}

/**
 * When the interval of this session started: its last distillation, else the first time this
 * hook saw it (recorded now when it never did).
 */
function intervalStart(sessionId, deps, now) {
    const last = distilledAt(sessionId, deps);
    if (last !== undefined) return last;
    const opts = deps.seenOpts || {};
    const seen = sessionSeen.loadCounts(sessionId, PART_KIND, opts).first;
    if (seen && Number.isFinite(seen.at)) return seen.at;
    sessionSeen.bumpCount(sessionId, PART_KIND, "first", { at: now }, opts);
    return now;
}

/**
 * True when the last part tried from this same offset is too recent to try again: less than the
 * interval ago, and less new text since than a part (MIN_PART_CHARS for a deferred part: trying it
 * costs no `claude -p`, and waiting a whole part would push its start past the 48,000 cap).
 */
function backingOff(attempt, { offset, newChars, now, settings }) {
    if (!attempt || attempt.offset !== offset || !Number.isFinite(attempt.at)) return false;
    const more = attempt.deferred ? MIN_PART_CHARS : settings.chars;
    return now - attempt.at < settings.intervalMs && newChars < (Number(attempt.chars) || 0) + more;
}

/**
 * Records the part the worker is about to distill, or that it deferred (see `backingOff`).
 * Never throws.
 */
function recordAttempt(sessionId, { offset, newChars, deferred = false }, deps = {}) {
    if (!Number.isInteger(offset)) return;
    const now = (deps.now || Date.now)();
    sessionSeen.bumpCount(sessionId, PART_KIND, "attempt", { offset, chars: newChars, at: now, deferred }, deps.seenOpts || {});
}

/**
 * Is a part of this session due? Cheap first: the byte count alone rules out most turns, and the
 * new stretch is read and turned into conversation text only when it could be due.
 * @param {{ session_id?: string, transcript_path?: string }} event
 * @param {object} env
 * @param {{ stat?: Function, seenOpts?: object, now?: Function, fsImpl?: object }} [deps]
 * @returns {{ due: boolean, reason: string, offset?: number, newChars?: number }}
 */
function partDue(event, env, deps = {}) {
    if (!event || !event.session_id || !event.transcript_path) return { due: false, reason: "no transcript" };
    const settings = settingsOf(env);
    const now = (deps.now || Date.now)();
    const sinceMs = now - intervalStart(event.session_id, deps, now);
    const offset = distilledOffset(event.session_id, deps);
    const newChars = newConversationChars(event.transcript_path, offset, { sinceMs, settings, deps });
    const reason = dueReason({ newChars, sinceMs, settings });
    if (!reason) return { due: false, reason: "too little" };
    const attempt = sessionSeen.loadCounts(event.session_id, PART_KIND, deps.seenOpts || {}).attempt;
    if (backingOff(attempt, { offset, newChars, now, settings })) return { due: false, reason: "tried recently" };
    return { due: true, reason, offset, newChars };
}

/**
 * Characters of conversation after `offset`. Returns the byte count instead when even that could
 * not make a part: conversation text is a subset of the JSONL bytes, so the file is not read.
 */
function newConversationChars(file, offset, { sinceMs, settings, deps }) {
    const size = (deps.stat || fs.statSync)(file).size;
    // A file shorter than the offset was replaced: the whole file is new.
    const newBytes = offset <= size ? size - offset : size;
    if (dueReason({ newChars: newBytes, sinceMs, settings }) === null) return newBytes;
    const { text } = readTranscriptFrom(file, offset, deps.fsImpl ? { fsImpl: deps.fsImpl } : {});
    return capture.extractTranscript(text, Infinity).length;
}

/** A Stop event to look at. One that fires again after a Stop hook blocked the turn is skipped. */
function isFreshStop(raw) {
    const event = JSON.parse(raw || "null");
    return Boolean(event) && !event.stop_hook_active;
}

/**
 * The Stop hook: dispatches the distillation worker when a part is due. Never throws, never blocks
 * the turn: the worker runs detached.
 * @param {object} [env=process.env]
 * @param {{ input?: string, dispatch?: Function }} [deps] - tests inject both
 * @returns {Promise<boolean>} whether a worker was dispatched
 */
async function run(env = process.env, deps = {}) {
    // No credential, nothing to send to: like every other hook, stay silent.
    if (capture.isInsideDistill(env) || !isEnabled(env) || !capture.resolveAuth(env)) return false;
    try {
        const raw = typeof deps.input === "string" ? deps.input : await capture.readStdin(process.stdin);
        if (!isFreshStop(raw) || !partDue(JSON.parse(raw), env, deps).due) return false;
        // Required here, not at the top: session-distill requires this module back.
        const dispatch = deps.dispatch || require("./session-distill").dispatch;
        return Boolean(dispatch(raw));
    } catch {
        // Unreadable transcript or event: the next turn, PreCompact or SessionEnd will try again.
        return false;
    }
}

module.exports = {
    isEnabled,
    settingsOf,
    dueReason,
    partDue,
    recordAttempt,
    run,
    DEFAULT_PART_CHARS,
    DEFAULT_PART_MINUTES,
    MIN_PART_CHARS,
};

if (require.main === module) {
    // Same .env fallback as the other hooks: Claude Code does not pass the repository's environment.
    capture.loadEnvFallback(process.env);
    run(process.env).catch(() => undefined);
}
