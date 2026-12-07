"use strict";

// Reading the transcripts the distillation works on: the main one from where the previous
// distillation of the session stopped (PreCompact, then SessionEnd), capped to its tail, and the
// subagents' ones for the list of touched files.
//
// Native modules only (hooks/ has no node_modules).

const fs = require("fs");
const path = require("path");

const sessionSeen = require("./session-seen");

// Where Claude Code keeps the subagents' transcripts: `<session>/subagents/agent-*.jsonl`, next
// to the main agent's `<session>.jsonl`.
const SUBAGENT_DIR = "subagents";
const SUBAGENT_FILE = /^agent-.*\.jsonl$/;
// Cap per subagent transcript: above it, reading the file list would cost more than it is worth.
const MAX_SUBAGENT_BYTES = 8 * 1024 * 1024;
// The main transcript is read up to its last 32 MB: a long session must not load a file of
// hundreds of megabytes into the hook. The distillation itself uses far less (see
// MAX_TRANSCRIPT_CHARS in session-capture.js); the rest feeds the touched-file list.
const MAX_TRANSCRIPT_BYTES = 32 * 1024 * 1024;

// Session state kind that remembers how far each session's transcript was already distilled.
const DISTILLED_KIND = "distilled";

/**
 * The transcript from byte `fromByte` on (where the previous distillation of this session
 * stopped), at most its last `maxBytes`, starting at a whole line. A file shorter than
 * `fromByte` was replaced: it is read from the start.
 * @param {string} file
 * @param {number} fromByte
 * @param {{ maxBytes?: number, fsImpl?: typeof fs }} [opts]
 * @returns {{ text: string, size: number }} `size` is the file size this read covers up to
 */
function readTranscriptFrom(file, fromByte, { maxBytes = MAX_TRANSCRIPT_BYTES, fsImpl = fs } = {}) {
    const size = fsImpl.statSync(file).size;
    const from = Number.isInteger(fromByte) && fromByte > 0 && fromByte <= size ? fromByte : 0;
    const start = Math.max(from, size - maxBytes);
    if (start === 0) {
        // The file may grow between the stat and the read: the offset is what was actually read.
        const whole = fsImpl.readFileSync(file);
        return { text: whole.toString("utf8"), size: whole.length };
    }
    const length = size - start;
    const fd = fsImpl.openSync(file, "r");
    try {
        const buffer = Buffer.alloc(length);
        const read = fsImpl.readSync(fd, buffer, 0, length, start);
        const text = buffer.subarray(0, read).toString("utf8");
        const end = start + read;
        // Starting where the last distillation stopped is a line boundary; a cut for size is not.
        if (start === from) return { text, size: end };
        const firstBreak = text.indexOf("\n");
        return { text: firstBreak === -1 ? "" : text.slice(firstBreak + 1), size: end };
    } finally {
        fsImpl.closeSync(fd);
    }
}

/**
 * The last `maxBytes` of a JSONL file, starting at a whole line. A smaller file is read whole.
 * @param {string} file
 * @param {number} [maxBytes=MAX_TRANSCRIPT_BYTES]
 * @param {typeof fs} [fsImpl=fs]
 * @returns {string}
 */
function readTail(file, maxBytes = MAX_TRANSCRIPT_BYTES, fsImpl = fs) {
    return readTranscriptFrom(file, 0, { maxBytes, fsImpl }).text;
}

/** The byte offset this session was already distilled up to (0 when never). */
function distilledOffset(sessionId, deps = {}) {
    const offset = sessionSeen.loadCounts(sessionId, DISTILLED_KIND, deps.seenOpts || {}).transcript;
    return offset && Number.isInteger(offset.bytes) ? offset.bytes : 0;
}

/** When this session was last distilled (epoch ms), or undefined when never. */
function distilledAt(sessionId, deps = {}) {
    const offset = sessionSeen.loadCounts(sessionId, DISTILLED_KIND, deps.seenOpts || {}).transcript;
    return offset && Number.isFinite(offset.at) ? offset.at : undefined;
}

/** Records that this session's transcript was distilled up to `bytes`, and when. Never throws. */
function recordDistilled(sessionId, bytes, deps = {}) {
    if (!sessionId || !Number.isInteger(bytes)) return;
    const now = deps.now || Date.now;
    sessionSeen.bumpCount(sessionId, DISTILLED_KIND, "transcript", { bytes, at: now() }, deps.seenOpts || {});
}

/**
 * The transcripts of this session's subagents. They only feed the LIST of touched files: the
 * exploration subagent is the one that reads the most files, and without this the memory never
 * covered what it read (the read gate had nothing to offer). The distilled conversation is still
 * the main agent's: what the subagent concluded reaches it through the subagent's answer.
 * Missing folder or unreadable file → skipped; never throws.
 * @param {string} transcriptPath - the main agent's `.jsonl`
 * @param {{ readdir?: Function, readFile?: Function, stat?: Function }} [deps]
 * @returns {string[]} the content of each subagent transcript
 */
function subagentTranscripts(transcriptPath, deps = {}) {
    const readdir = deps.readdir || fs.readdirSync;
    const readFile = deps.readFile || ((p) => fs.readFileSync(p, "utf8"));
    const stat = deps.stat || fs.statSync;
    const dir = path.join(path.dirname(transcriptPath), path.basename(transcriptPath, ".jsonl"), SUBAGENT_DIR);
    let names;
    try {
        names = readdir(dir);
    } catch {
        return [];
    }
    const contents = [];
    for (const name of names.filter((n) => SUBAGENT_FILE.test(n))) {
        try {
            const file = path.join(dir, name);
            if (stat(file).size > MAX_SUBAGENT_BYTES) continue;
            contents.push(readFile(file));
        } catch {
            // unreadable file: carry on with the others
        }
    }
    return contents;
}

module.exports = {
    MAX_SUBAGENT_BYTES,
    MAX_TRANSCRIPT_BYTES,
    readTail,
    readTranscriptFrom,
    distilledOffset,
    distilledAt,
    recordDistilled,
    subagentTranscripts,
};
