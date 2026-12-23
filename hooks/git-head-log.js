"use strict";

// WHAT GIT ITSELF RECORDED — the HEAD log of a working folder, read as files.
//
// Git appends one line to `<git dir>/logs/HEAD` every time HEAD moves, with what moved it:
//   <old sha> <new sha> <who> <when>\tcommit: message
//   <old sha> <new sha> <who> <when>\tcheckout: moving from main to feat/x
// A commit made quietly (`git commit -q`), by a script or deep inside a long command is there all
// the same, and an amend, a cherry-pick, a revert, a merge or a rebase is there under another name.
// The usage report counts the commits a session made from these lines (usage-deliveries.js),
// instead of guessing them from the text of the command and of its output.
//
// Nothing here runs git: the files are read directly, a few small reads per call. A folder that is
// not in a repository, a log that was rewritten, or anything that cannot be read gives nothing.
//
// Native modules only (hooks/ has no node_modules).

const fs = require("fs");
const path = require("path");

// How far up a folder is searched for its repository.
const MAX_PARENTS = 64;
// A `.git` file, `HEAD` and `commondir` hold one short line.
const MAX_POINTER_BYTES = 4096;
// What one command may add to the log and still be read: more than this, and nothing counts.
const MAX_LOG_BYTES = 1024 * 1024;
const MAX_CONFIG_BYTES = 256 * 1024;
const NEWLINE = 10;

// A commit id: SHA-1, or SHA-256 in a repository created with it.
const SHA = "[0-9a-f]{40}(?:[0-9a-f]{24})?";
// One line of the log: the id HEAD moved to, and what moved it (the text after the tab).
const LINE = new RegExp(`^(${SHA}) (${SHA}) [^\\t]*\\t(.*)$`);
// The id git writes where there was no commit: HEAD was on a branch without history.
const NO_COMMIT = /^0+$/;
// A commit made by `git commit`. An amend is `commit (amend)`, a merge `commit (merge)`, a
// cherry-pick `cherry-pick`, a commit replayed by a rebase `rebase (pick)`: none of them matches.
const COMMIT = /^commit(?: \(initial\))?: /;
const FIRST_COMMIT = /^commit \(initial\): /;
const CHECKOUT = /^checkout: moving from (\S+) to (\S+)$/;
const RENAME = /^Branch: renamed refs\/heads\/(\S+) to refs\/heads\/(\S+)$/;
// A rebase leaves the branch and returns to it; a pull that rebases (`--rebase`, `-r`,
// `pull.rebase`) records its steps under `pull … (start)`, `(pick)`, `(finish)`.
const REBASE = /^(?:rebase\b|pull\b[^:]*(?:--rebase\b|\((?:start|pick|continue|finish)\)))/;
// Where a checkout came from when HEAD was on no branch: the commit id, in full.
const DETACHED = new RegExp(`^${SHA}$`);
const ON_BRANCH = /^ref: refs\/heads\/(\S+)\s*$/;
const POINTER = /^gitdir: (.+)$/m;
const SECTION = /^\s*\[([^\]]*)\]/;
const REMOTE_SECTION = /^remote\s+"/;
const REMOTE_URL = /^\s*url\s*=\s*(\S+)\s*$/;
const MAX_PACKED_REFS_BYTES = 8 * 1024 * 1024;

/**
 * The text of a small regular file, or "" when it is missing, too large, not a regular file or
 * cannot be read. Never more than `max` bytes are read: a repository is somebody else's folder, and
 * a pipe or a device planted in it must not hold the hook.
 */
function smallFile(file, max) {
    let opened;
    try {
        const stat = fs.statSync(file);
        if (!stat.isFile() || stat.size > max) return "";
        opened = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK);
        const read = Buffer.alloc(stat.size);
        return read.toString("utf8", 0, fs.readSync(opened, read, 0, read.length, 0));
    } catch {
        return "";
    } finally {
        if (opened !== undefined) fs.closeSync(opened);
    }
}

/**
 * The git directory of the working folder `folder` is in: `<root>/.git` of a repository, or the
 * directory a worktree's `.git` file points to. null when the folder is in no repository.
 * @param {string} folder - an absolute path
 * @returns {string|null}
 */
function gitDirOf(folder) {
    if (typeof folder !== "string" || !path.isAbsolute(folder)) return null;
    let at = path.resolve(folder);
    for (let up = 0; up < MAX_PARENTS; up += 1) {
        const dot = path.join(at, ".git");
        try {
            const stat = fs.statSync(dot);
            if (stat.isDirectory()) return dot;
            const pointer = stat.isFile() ? POINTER.exec(smallFile(dot, MAX_POINTER_BYTES)) : null;
            return pointer ? path.resolve(at, pointer[1].trim()) : null;
        } catch {
            // No `.git` here: look in the parent.
        }
        const parent = path.dirname(at);
        if (parent === at) return null;
        at = parent;
    }
    return null;
}

/**
 * The directory the repository itself lives in, shared by all its worktrees: what tells that two
 * working folders are of the same repository. The path as written when it cannot be resolved.
 * @param {string} gitDir
 * @returns {string}
 */
function commonDirOf(gitDir) {
    const shared = smallFile(path.join(gitDir, "commondir"), MAX_POINTER_BYTES).trim();
    const dir = shared ? path.resolve(gitDir, shared) : gitDir;
    try {
        return fs.realpathSync(dir);
    } catch {
        return dir;
    }
}

/** The branch HEAD is on in a git directory, or "" (on no branch, or it cannot be read). */
function branchAt(gitDir) {
    const on = ON_BRANCH.exec(smallFile(path.join(gitDir, "HEAD"), MAX_POINTER_BYTES));
    return on ? on[1] : "";
}

/** How long the HEAD log is now, in bytes (0 when there is none yet: a repository without a commit). */
function logSizeOf(gitDir) {
    try {
        return fs.statSync(path.join(gitDir, "logs", "HEAD")).size;
    } catch {
        return 0;
    }
}

/** Did a real file grow past `offset`, by no more than is read? A log shorter than it was has been rewritten (expired, repacked). */
const grewWithin = (stat, offset) => stat.isFile() && Number.isInteger(offset) && offset >= 0 && stat.size > offset && stat.size - Math.max(offset - 1, 0) <= MAX_LOG_BYTES;

/** What was appended to the HEAD log after `offset`, or "" when that cannot be told. */
function appendedSince(gitDir, offset) {
    let file;
    try {
        file = fs.openSync(path.join(gitDir, "logs", "HEAD"), fs.constants.O_RDONLY | fs.constants.O_NONBLOCK);
        const stat = fs.fstatSync(file);
        if (!grewWithin(stat, offset)) return "";
        const from = Math.max(offset - 1, 0);
        const read = Buffer.alloc(stat.size - from);
        fs.readSync(file, read, 0, read.length, from);
        if (offset === 0) return read.toString("utf8");
        // The mark was taken at the end of a line: anything else, and the log is not the one marked.
        return read[0] === NEWLINE ? read.toString("utf8", 1) : "";
    } catch {
        return "";
    } finally {
        if (file !== undefined) fs.closeSync(file);
    }
}

// The time git wrote on a line, in seconds: `<who> <seconds> <zone>` right before the tab.
const WHEN = / (\d+) [+-]\d{4}\t/;

/**
 * Where the HEAD log reaches the moves made since a moment: the offset of its first line written at
 * or after `sinceMs`, to hand to `commitsSince`. Only the last MAX_LOG_BYTES are read; when the moment
 * is older than that, the offset of the first whole line read (the moves before it are left out).
 * The size of the log when nothing moved since; -1 when the log cannot be read.
 * @param {string} gitDir - from `gitDirOf`
 * @param {number} sinceMs - a moment, in milliseconds since the epoch
 * @returns {number}
 */
function offsetSince(gitDir, sinceMs) {
    if (!Number.isFinite(sinceMs)) return -1;
    const tail = logTail(gitDir);
    if (!tail) return -1;
    const first = firstLineSince(tail.read, tail.from > 0 ? tail.read.indexOf(NEWLINE) + 1 : 0, Math.floor(sinceMs / 1000));
    if (first < 0) return tail.size;
    return tail.from + first;
}

/** The last MAX_LOG_BYTES of the HEAD log and where they start, or null when it cannot be read. */
function logTail(gitDir) {
    let file;
    try {
        file = fs.openSync(path.join(gitDir, "logs", "HEAD"), fs.constants.O_RDONLY | fs.constants.O_NONBLOCK);
        const stat = fs.fstatSync(file);
        if (!stat.isFile()) return null;
        const from = Math.max(stat.size - MAX_LOG_BYTES, 0);
        const read = Buffer.alloc(stat.size - from);
        fs.readSync(file, read, 0, read.length, from);
        // A read that starts inside the log starts inside a line, and one with no line end cannot be told.
        return from > 0 && read.indexOf(NEWLINE) < 0 ? null : { from, read, size: stat.size };
    } catch {
        return null;
    } finally {
        if (file !== undefined) fs.closeSync(file);
    }
}

/** The position in `read`, from `at`, of the first line written at or after `since` (seconds); -1 when none. */
function firstLineSince(read, at, since) {
    for (let start = at; start < read.length; ) {
        const end = read.indexOf(NEWLINE, start);
        const when = WHEN.exec(read.toString("utf8", start, end < 0 ? read.length : end));
        if (when && Number(when[1]) >= since) return start;
        if (end < 0) return -1;
        start = end + 1;
    }
    return -1;
}

/**
 * Does the branch exist, with a commit of its own? One just created with `git checkout --orphan`
 * does not, and git writes no line in the log for that move.
 */
function isBorn(gitDir, branch) {
    const common = commonDirOf(gitDir);
    try {
        if (fs.statSync(path.join(common, "refs", "heads", branch)).isFile()) return true;
    } catch {
        // Not a loose ref: it may be a packed one.
    }
    return smallFile(path.join(common, "packed-refs"), MAX_PACKED_REFS_BYTES)
        .split("\n")
        .some((line) => line.endsWith(` refs/heads/${branch}`));
}

/**
 * The commits `git commit` made in a working folder since a mark, each with the branch it went
 * to, oldest first. The log does not name the branch of a commit, so it is read backwards from
 * the branch HEAD is on now: a checkout says which branch it left and which it went to. In doubt,
 * a commit is left out: one made on no branch (detached HEAD), before a rebase (which leaves and
 * returns), before the first commit of a branch without history (`git checkout --orphan` writes no
 * line), or in a stretch that ends in a checkout to another branch than the one read so far.
 * @param {string} gitDir - from `gitDirOf`
 * @param {number} offset - the size of the log when the mark was taken (`logSizeOf`)
 * @returns {Array<{ branch: string, sha: string }>}
 */
function commitsSince(gitDir, offset) {
    const now = branchAt(gitDir);
    // `stretch` holds the commits read since the last move met: the ones made after it.
    const walk = { branch: now && isBorn(gitDir, now) ? now : "", stretch: [], commits: [] };
    const lines = appendedSince(gitDir, offset).split("\n");
    for (let at = lines.length - 1; at >= 0; at -= 1) {
        const line = LINE.exec(lines[at]);
        if (line) stepBack(walk, { from: line[1], sha: line[2], what: line[3] });
        // A line that is not one of git's, or that says nothing of what moved HEAD: the branch
        // before it is not told.
        else if (lines[at]) closeStretch(walk, true, "");
    }
    return [...walk.commits, ...walk.stretch].reverse();
}

/** One line of the log, read backwards: a commit joins the stretch, a move or a rebase closes it. */
function stepBack(walk, { from, sha, what }) {
    if (COMMIT.test(what)) return commitBack(walk, sha, what);
    const move = CHECKOUT.exec(what) || RENAME.exec(what);
    // The branch a move left is no branch when HEAD was on none, or on one without a commit yet
    // (`git checkout --orphan`, which wrote no line when it got there).
    const left = move && !DETACHED.test(move[1]) && !NO_COMMIT.test(from) ? move[1] : "";
    if (move) return closeStretch(walk, !walk.branch || move[2] === walk.branch, left);
    return REBASE.test(what) ? closeStretch(walk, true, "") : undefined;
}

/** A commit: on the branch read so far, when there is one. */
function commitBack(walk, sha, what) {
    if (walk.branch) walk.stretch.push({ branch: walk.branch, sha });
    // What came before the first commit of a branch was made somewhere else.
    if (FIRST_COMMIT.test(what)) walk.branch = "";
}

/**
 * Ends the stretch at a move. Its commits are kept when the move agrees with the branch they were
 * read on: one that went to another branch tells nothing of them.
 */
function closeStretch(walk, agrees, before) {
    if (agrees) walk.commits.push(...walk.stretch);
    walk.stretch = [];
    walk.branch = before;
}

/** `owner/repository` (or `group/…/repository`) of a remote's address, lower case; "" when it has none. */
function remotePathOf(url) {
    const written = String(url || "");
    const hasScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(written);
    // Without the scheme and without who signs in (`user@`, `user:token@`).
    const address = written.replace(/^[a-z][a-z0-9+.-]*:\/\//i, "").replace(/^[^/@]*@/, "");
    // After the host: `host/owner/repo` or `host:port/owner/repo` with a scheme; without one,
    // `host:owner/repo` (scp-like, an ssh alias too), where what follows the colon is never a port.
    const split = (hasScheme ? /^[^/:]+(?::\d+)?\/(.+)$/ : /^[^/:]+:(.+)$/).exec(address);
    if (!split) return "";
    return split[1]
        .replace(/\.git\/?$/i, "")
        .replace(/^\/+|\/+$/g, "")
        .toLowerCase();
}

/**
 * The repositories a repository's remotes point to, as `owner/repository` paths in lower case.
 * The host is left out on purpose: a remote may name it by an ssh alias.
 * @param {string} commonDir - from `commonDirOf`
 * @returns {Set<string>}
 */
function remotePathsOf(commonDir) {
    const paths = new Set();
    let inRemote = false;
    for (const line of smallFile(path.join(commonDir, "config"), MAX_CONFIG_BYTES).split("\n")) {
        const section = SECTION.exec(line);
        const url = section ? null : REMOTE_URL.exec(line);
        // Only a `[remote "…"]` section names a remote: a submodule has a `url` too.
        if (section) inRemote = REMOTE_SECTION.test(section[1].trim());
        else if (inRemote && url && remotePathOf(url[1])) paths.add(remotePathOf(url[1]));
    }
    return paths;
}

module.exports = { gitDirOf, commonDirOf, branchAt, logSizeOf, offsetSince, commitsSince, remotePathOf, remotePathsOf, MAX_LOG_BYTES };
