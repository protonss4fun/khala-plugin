"use strict";

// "SHARP / SPLIT" CONFIDENCE GATE — the same kNN score ruler for every hook that injects memory
// into the turn (`memory-answer.js`, `error-recall.js`).
//
//   score ≥ sharp          → injects the answer (the fact, the fix);
//   split ≤ score < sharp  → injects only the hint: there is possibly related memory, consult the MCP;
//   score < split          → silence.
//
// The hint asserts nothing: it is the model that decides to search, through the MCP. It is the
// middle ground between pushing a doubtful fact into the context and staying quiet about
// something that may matter.
//
// Calibration (2026-11-03, kNN search in the benchmark project, no LLM):
// unrelated questions and the control scored 0.645–0.701; benchmark results WITHOUT the fact
// reached 0.750; those WITH the fact, 0.717–0.820. Hence sharp 0.78 (above every result without
// the fact) and split 0.71 (just above the highest "unrelated"). Small sample: a starting point.
//
// Native modules only (the hooks/ directory has no node_modules).

const SPLIT_HINT = [
    "Khala: there is team memory possibly related to this, but not enough confidence to assert it.",
    "Consult the Khala MCP (search_memory) before exploring the code from scratch.",
].join("\n");

/** A valid threshold from the environment (0 < v ≤ 1), or undefined. */
function thresholdFrom(value) {
    const v = Number.parseFloat(value);
    return Number.isFinite(v) && v > 0 && v <= 1 ? v : undefined;
}

/**
 * The hook's thresholds, read from the environment: `<PREFIX>_SHARP` (or the old name
 * `<PREFIX>_MIN_SCORE`) and `<PREFIX>_SPLIT`. The split never exceeds the sharp — with the two
 * equal, the split band is closed.
 * @param {object} env
 * @param {string} prefix - e.g. "KHALA_MEMORY_ANSWER"
 * @param {{ sharp: number, split: number }} defaults
 * @returns {{ sharp: number, split: number }}
 */
function readThresholds(env, prefix, defaults) {
    const sharp = thresholdFrom(env[`${prefix}_SHARP`]) ?? thresholdFrom(env[`${prefix}_MIN_SCORE`]) ?? defaults.sharp;
    const split = thresholdFrom(env[`${prefix}_SPLIT`]) ?? defaults.split;
    return { sharp, split: Math.min(split, sharp) };
}

/**
 * Which band the score falls in.
 * @param {unknown} score
 * @param {{ sharp: number, split: number }} thresholds
 * @returns {"sharp"|"split"|"silent"}
 */
function classify(score, { sharp, split }) {
    const s = Number(score);
    if (score === null || score === undefined || !Number.isFinite(s)) return "silent";
    if (s >= sharp) return "sharp";
    if (s >= split) return "split";
    return "silent";
}

module.exports = { readThresholds, classify, SPLIT_HINT };
