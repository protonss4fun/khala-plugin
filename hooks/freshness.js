"use strict";

// Per-file freshness of an observation — the core of Khala's thesis: the model only receives a
// fact from the memory if EVERY file it cites is still the same as when the fact was born. A file
// that changed later, or vanished, makes the fact stale; a fact that cites no file at all cannot
// be checked.
//
// No external dependency and no network: only `stat` on disk (injectable for tests).
// The idea is the same as `isFresh` in `hooks/memory-answer.js`; this module is the shared
// version, so the hooks use a single yardstick.

const fs = require("node:fs");
const path = require("node:path");

const FRESH = "fresh";
const STALE = "stale";
const UNVERIFIABLE = "unverifiable";

/**
 * The files the observation cites, without repeats or blanks. Accepts the format of the
 * `SessionStart` digest (`files`) and of raw observations (`files`, `filesRead`,
 * `filesModified`).
 * @param {object} observation
 * @returns {string[]}
 */
function citedFiles(observation) {
    if (!observation || typeof observation !== "object") return [];
    const lists = [observation.files, observation.filesRead, observation.filesModified];
    const all = lists.filter(Array.isArray).flat();
    return [...new Set(all.filter((file) => typeof file === "string" && file.trim() !== ""))];
}

/** Absolute path of the file under the root; `null` if it escapes it (`../outside`). */
function resolveUnder(root, file, base = root) {
    const abs = path.resolve(root, file);
    return abs === base || abs.startsWith(base + path.sep) ? abs : null;
}

/**
 * The freshness of ONE observation.
 *   - `fresh`: cites files, all exist under `root` and none has an `mtime` after `createdAt`.
 *   - `stale`: some file changed later, vanished, could not be read or lies outside `root`.
 *   - `unverifiable`: cites no file (or lacks a valid `root`/`createdAt` to check against).
 * @param {object} observation - a digest item (`files`, `createdAt`); `repoRoot` when its files live in another
 *   repository than `root` (they still resolve against `root`, and must lie under `repoRoot`)
 * @param {{ root?: string, stat?: Function }} [options] - `stat` defaults to `fs.statSync`
 * @returns {"fresh"|"stale"|"unverifiable"}
 */
function checkFreshness(observation, { root, stat = fs.statSync } = {}) {
    const files = citedFiles(observation);
    const created = Date.parse(observation && observation.createdAt);
    if (files.length === 0 || !root || !Number.isFinite(created)) return UNVERIFIABLE;
    const base = path.resolve(root);
    for (const file of files) {
        const abs = resolveUnder(base, file, observation.repoRoot);
        if (!abs) return STALE;
        try {
            if (!(stat(abs).mtimeMs <= created)) return STALE;
        } catch {
            return STALE; // the file vanished (or is unreadable) → the fact no longer holds
        }
    }
    return FRESH;
}

/**
 * Classifies a whole list and counts each state — the counts the summary shows.
 * @param {Array} observations
 * @param {{ root?: string, stat?: Function }} [options]
 * @returns {{ statuses: Map<object, string>, counts: { fresh: number, stale: number, unverifiable: number } }}
 */
function classifyFreshness(observations, options = {}) {
    const items = Array.isArray(observations) ? observations : [];
    const statuses = new Map(items.map((obs) => [obs, checkFreshness(obs, options)]));
    const counts = { fresh: 0, stale: 0, unverifiable: 0 };
    statuses.forEach((status) => {
        counts[status] += 1;
    });
    return { statuses, counts };
}

module.exports = { FRESH, STALE, UNVERIFIABLE, citedFiles, checkFreshness, classifyFreshness };
