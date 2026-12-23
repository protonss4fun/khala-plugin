"use strict";

// THE COMMITS OF A STRETCH OF THE SESSION — what goes with its observations as `commits`.
//
// The Khala API links each commit to the observations of the same send (an edge `commit` in the
// Overmind graph). The commits are read from the HEAD log git itself keeps (git-head-log.js), from
// the first moment of the stretch being distilled until now: no git process, no command text.
// A commit someone else made in the same working folder in that window is in the log too, and goes
// along; one made on no branch, or in doubt about its branch, is left out (`commitsSince`).
//
// The branch goes only when the org turns the cost by branch on (`costByBranch`, off by default):
// the API keeps only the full sha anyway.
//
// Native modules only (hooks/ has no node_modules). Never throws.

const headLog = require("./git-head-log");
const { branchOf } = require("./usage-transcript");

// The API takes at most this many per send (MAX_COMMITS_PER_INGEST); the latest ones stay.
const MAX_COMMITS = 20;
// The API keeps only a full SHA-1 id; a SHA-256 repository's ids would be dropped there.
const FULL_SHA = /^[0-9a-f]{40}$/;

/**
 * The first moment of a stretch of the transcript: the earliest `timestamp` of its lines, in
 * milliseconds. NaN when no line carries one.
 * @param {string} jsonl - the stretch, one JSON object per line
 * @returns {number}
 */
function stretchStart(jsonl) {
    let earliest = NaN;
    for (const line of String(jsonl || "").split("\n")) {
        if (!line.includes('"timestamp"')) continue;
        let entry;
        try {
            entry = JSON.parse(line);
        } catch {
            continue;
        }
        const at = entry && typeof entry.timestamp === "string" ? Date.parse(entry.timestamp) : NaN;
        if (Number.isFinite(at) && !(at >= earliest)) earliest = at;
    }
    return earliest;
}

/**
 * The commits made in a working folder since a moment, oldest first, without repeats, at most
 * MAX_COMMITS (the latest). `[]` when the folder is in no repository or its log cannot be read.
 * @param {string} root - an absolute path inside the repository
 * @param {number} sinceMs - from `stretchStart`
 * @param {{ withBranch?: boolean }} [opts] - `withBranch`: the org asked for the cost by branch
 * @returns {Array<{ sha: string, branch?: string }>}
 */
function commitsOf(root, sinceMs, { withBranch = false } = {}) {
    try {
        const gitDir = headLog.gitDirOf(root);
        if (!gitDir || !Number.isFinite(sinceMs)) return [];
        const offset = headLog.offsetSince(gitDir, sinceMs);
        if (offset < 0) return [];
        const seen = new Set();
        const commits = [];
        for (const { branch, sha } of headLog.commitsSince(gitDir, offset)) {
            if (!FULL_SHA.test(sha) || seen.has(sha)) continue;
            seen.add(sha);
            const named = withBranch ? branchOf({ gitBranch: branch }) : "";
            commits.push(named ? { sha, branch: named } : { sha });
        }
        return commits.slice(-MAX_COMMITS);
    } catch {
        return [];
    }
}

module.exports = { stretchStart, commitsOf, MAX_COMMITS };
