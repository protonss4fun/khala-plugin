"use strict";

// The session's tool errors, for the distillation (error recall, hooks/error-recall.js).
//
// `error-recall.js` counts each failure signature in the session state; the text of each error
// comes from the transcript itself, so the state never stores it. The distiller sees the
// signatures in its prompt and, when the session fixed one, records a "bugfix" observation
// tagged with that signature, which is what the next session that hits the same error searches.
//
// Native modules only (hooks/ has no node_modules).

const sessionSeen = require("./session-seen");
const { ERROR_STATE_KIND, describeFailure, describeOutputFailure } = require("./error-signature");

// Prefix of the error signature in `concepts` (it becomes `tags` in the index). Until 18/11/2026
// it was `erro:`; observations stored before that keep it.
const ERROR_CONCEPT_PREFIX = "error:";

// At most this many errors go to the prompt, the most frequent first, and the sample of each is
// cut: the distiller only needs to recognise the error in the transcript. A single occurrence is
// enough: the next session that hits the same error searches on the first hit, so the fix found
// in this session must be recorded with the signature.
const MAX_SESSION_ERRORS = 5;
// An error ALONE only pays for a `claude -p` when it repeated: with one occurrence, a `grep` with
// no match (exit 1) would trigger a distillation in every session. In a session that is already
// being distilled, an error seen once goes into the prompt.
const ERROR_ALONE_WORTH_AT = 2;
const MAX_ERROR_SAMPLE_CHARS = 300;
const SIGNATURE_PATTERN = /^[0-9a-f]{16}$/;

/** The `message.content` arrays of every readable transcript line. */
function contentBlocks(jsonl) {
    const out = [];
    for (const line of String(jsonl || "").split("\n")) {
        try {
            const content = JSON.parse(line).message.content;
            if (Array.isArray(content)) out.push(content);
        } catch {
            // empty or broken line: skip it
        }
    }
    return out;
}

/**
 * Remembers each `tool_use` and, on a `tool_result`, stores the normalized failure by signature:
 * the error one (with `is_error`) or the one announced in the output of a Bash that exited 0,
 * the two entry points of the recall.
 */
function collectFailure(block, uses, samples) {
    if (!block) return;
    if (block.type === "tool_use" && block.id) uses.set(block.id, block);
    if (block.type !== "tool_result") return;
    const use = uses.get(block.tool_use_id);
    if (!use) return;
    const text = typeof block.content === "string" ? block.content : "";
    const failure =
        block.is_error === true
            ? describeFailure({ tool_name: use.name, tool_input: use.input, error: text })
            : describeOutputFailure({ tool_name: use.name, tool_input: use.input, tool_response: { stdout: text } });
    if (failure && !samples.has(failure.signature)) samples.set(failure.signature, failure.normalized);
}

/**
 * The normalized text of every tool failure in the transcript, by signature. Same computation as
 * `error-recall.js` (`describeFailure` / `describeOutputFailure`), done over the `tool_result`
 * blocks, so the session state does not need to keep the text. Broken lines are ignored.
 * @param {string} jsonl
 * @returns {Map<string, string>} signature → normalized error
 */
function errorSamplesFromTranscript(jsonl) {
    const uses = new Map();
    const samples = new Map();
    for (const content of contentBlocks(jsonl)) {
        for (const block of content) collectFailure(block, uses, samples);
    }
    return samples;
}

/**
 * This session's tool errors, the most frequent first: the signatures come from the state that
 * `error-recall.js` writes; the text, from the transcript itself. Missing or unreadable state → [].
 * Never throws.
 * @param {string} sessionId
 * @param {{ loadErrorCounts?: Function }} [deps]
 * @param {string} [jsonl] - the session transcript
 * @returns {Array<{ signature: string, tool: string, count: number, sample: string }>}
 */
function sessionErrors(sessionId, deps = {}, jsonl = "", { stretchOnly = false } = {}) {
    let counts;
    try {
        counts = (deps.loadErrorCounts || ((id) => sessionSeen.loadCounts(id, ERROR_STATE_KIND)))(sessionId) || {};
    } catch {
        return [];
    }
    const samples = errorSamplesFromTranscript(jsonl);
    // `stretchOnly` (a part of the session): only the errors that show up in this stretch, chosen
    // before the cap, or five older errors would push out the one this stretch is about.
    const seen = Object.entries(counts)
        .filter(([signature, entry]) => SIGNATURE_PATTERN.test(signature) && entry && entry.count >= 1)
        .filter(([signature]) => !stretchOnly || samples.has(signature))
        .sort(([, a], [, b]) => b.count - a.count)
        .slice(0, MAX_SESSION_ERRORS);
    if (seen.length === 0) return [];
    return seen.map(([signature, entry]) => ({
        signature,
        tool: String(entry.tool || "tool"),
        count: Number(entry.count) || 1,
        sample: String(samples.get(signature) || "").slice(0, MAX_ERROR_SAMPLE_CHARS),
    }));
}

/** Did an error repeat enough to be, alone, worth a distillation? */
function errorAloneWorthDistilling(errors) {
    return errors.some((e) => e.count >= ERROR_ALONE_WORTH_AT);
}

/** The prompt block (read by the model) with the session's errors; empty when there were none. */
function errorsPromptBlock(errors) {
    if (errors.length === 0) return "";
    return [
        "",
        "",
        "Tool errors in this session (signature → error without path, line or time):",
        ...errors.map((e) => `- ${ERROR_CONCEPT_PREFIX}${e.signature} (${e.tool})${e.sample ? ` → ${e.sample}` : ""}`),
        'If the session FIXED any of them, record a "bugfix" observation with the cause and the fix,',
        `put the error in "facts" and the signature in "concepts" (e.g. ["${ERROR_CONCEPT_PREFIX}<signature>"]). An error`,
        "that was not fixed does not become an observation.",
    ].join("\n");
}

/**
 * Keeps in `concepts` only the signatures of errors that really happened in this session: the
 * model must not invent one (it would be the wrong key for the next search). With none left, the
 * field is removed.
 * @param {Array<object>} observations
 * @param {Array<{ signature: string }>} errors
 * @returns {Array<object>}
 */
function keepKnownConcepts(observations, errors) {
    const allowed = new Set(errors.map((e) => `${ERROR_CONCEPT_PREFIX}${e.signature}`));
    return (Array.isArray(observations) ? observations : []).map((obs) => {
        const { concepts, ...rest } = obs || {};
        const kept = Array.isArray(concepts) ? concepts.filter((c) => allowed.has(c)) : [];
        return kept.length ? { ...rest, concepts: kept } : rest;
    });
}

module.exports = {
    ERROR_CONCEPT_PREFIX,
    ERROR_ALONE_WORTH_AT,
    MAX_SESSION_ERRORS,
    errorSamplesFromTranscript,
    sessionErrors,
    errorAloneWorthDistilling,
    errorsPromptBlock,
    keepKnownConcepts,
};
