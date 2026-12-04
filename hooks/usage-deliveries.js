"use strict";

// WHAT A SESSION DELIVERED — read from its transcript, for the cost by branch.
//
// When the org asks for the cost by branch, the usage report says, for each git branch the session
// worked on, how many commits the session made there and the pull request it opened. This module
// reads both from the session's own Bash calls:
//   · a commit = a line git itself printed after a `git commit` the session ran:
//     `[feat/x 1a2b3c4] message`. That line names the branch the commit really went to, so the
//     commit counts there. No such line (a quiet commit, nothing to commit, a hook that refused),
//     no commit;
//   · a pull request = the address `gh pr create` (or `glab mr create`) printed, alone on its line,
//     in a call that did not fail, when it is a github.com pull request or a gitlab.com merge
//     request. Its branch is the one the command names (`--head`, `--source-branch`) or, when it
//     names none, the branch the transcript records on the line that ran the command.
//
// IN DOUBT, IT DOES NOT COUNT, and a delivery on the wrong branch is worse than one that is missed:
//   · only what runs inside the folder the session was opened in counts. Somewhere else (the shell
//     moved there in this command or an earlier one, `git -C`, `GIT_DIR=`, `GH_REPO=`), or in a
//     repository nested in it, may be another repository, where a branch of the same name is not
//     this project's;
//   · a commit git did not confirm does not count; nor more confirmations than `git commit` steps
//     (an amend prints one too), nor a commit beside an amend, a `cherry-pick` or a `revert`, which
//     print the same line;
//   · every step of the command must be known and readable: plain git (`add`, `commit`, `push`,
//     `status`, `diff`, `log`, `fetch`, `show`, `checkout`, `switch`, `branch`, `restore`, `rm`,
//     `mv`, `tag`, `pull`), a `cd` inside the folder, the command that opens the pull request, and
//     `tail`/`head` on their output. A script, a loop, `eval`, another tool, a variable, `$(…)` or a
//     subshell anywhere in it, and nothing in the command counts;
//   · a pull request that names no branch counts only when no step before it could change branch
//     (`checkout`, `switch`, `branch`, `pull`), and one that names a fork's branch only when it is
//     the recorded one;
//   · a pull request opened in another repository (`--repo`), in the browser (`--web`) or as a dry
//     run does not count; nor when any step runs after it (a filter hides a failure), nor a call whose
//     output shows more than one address or says the pull request already exists.
// Commits and pull requests made by hand, outside the session, are not in the transcript and never
// show.
//
// Only the count, the branch name and the address leave this module: no commit message, no diff,
// no command.
//
// Native modules only (hooks/ has no node_modules).

const fs = require("fs");
const path = require("path");

const { branchOf } = require("./usage-transcript");

// A guard against parsing a pathological line (the same as usage-transcript.js).
const MAX_LINE_CHARS = 32 * 1024 * 1024;
// A command longer than this is not looked at: a real commit or pull request command is short, and
// a long one is a file being written (which may only mention those commands).
const MAX_COMMAND_CHARS = 16 * 1024;
// A tool result is searched only this far: git and gh print a few lines.
const MAX_RESULT_CHARS = 64 * 1024;
// The longest address the server stores.
const MAX_PR_URL_CHARS = 512;
// Calls waiting for a result that never came (a session cut short) are dropped past this many.
const MAX_PENDING = 500;
const BASH = "Bash";
// The steps a command may run before opening a pull request and still be on the recorded branch.
// (A `cd` is checked apart: it must stay inside the session's folder.)
const STAYS = /^(?:git\s+(?:add|commit|push|status|diff|log|fetch|show|restore|rm|mv|tag)|cd)(?=\s|$)/;
// Steps that print text of the repository's (a commit's body, a file): an address may be in it.
const PRINTS = /^git\s+(?:log|show|diff)(?=\s|$)|^git\s.*\s--(?:form[a-z]*|pret[a-z]*)(?=[\s=]|$)/;
// Left in a step once its quoted text is emptied: an escape, a comment or a quote without its pair
// may hide where the step really ends.
const STRAY = /['"\\#]/;
// A filter the output is piped to: it reads no file of its own (`tail -3`, `head -n 5`).
const FILTER = /^(?:tail|head)(?:\s+-\w+|\s+\d+)*$/;
// The only steps a command may have for anything in it to count: plain git, a `cd`, the command
// that opens a pull request, a filter. Anything else (a script, a loop, `eval`, another tool) may
// move the shell or print a confirmation or an address of its own.
const KNOWN =
    /^(?:git\s+(?:add|commit|push|status|diff|log|fetch|show|checkout|switch|branch|restore|rm|mv|tag|pull)|cd|gh\s+pr\s+create|glab\s+mr\s+create)(?=\s|$)/;
const CD_STEP = /^cd(?=\s|$)/;
// `cd <one folder>`, the only form that is followed.
const CD = /^cd\s+(?:--\s+)?(\S+)$/;
// A folder that cannot be told from the text: home, the one before, a variable, a pattern.
const NO_FOLDER = /^[-~]|[$`*?'"\\]/;
// A pull request opened in another repository, in the browser, or not at all.
// Short flags may come glued together (`-fR other/repo`).
const NOT_OPENED_HERE = /\s(?:--repo|--web|--dry-run)(?=[\s=]|$)|\s-[A-Za-z]*[Rw]/;
// What a step cannot hold and still be read: a variable, a command inside a command, a subshell,
// a group, a here-document left open.
const UNREADABLE = /[$`(){}]|<</;
// A line continued on the next one is one line: the shell drops the backslash and the line break.
const CONTINUED = /\\\r?\n/g;
// The one here-document that is read: `"$(cat <<'EOF' … EOF)"`, a whole quoted value, the text handed to a commit message
// or a pull request's body. Its delimiter is quoted, so the shell runs nothing of what it holds.
// Any other `<<`, `$(` or backtick left in the command makes it unreadable.
// It ends at the first line that is the delimiter, as it does for the shell.
const TEXT_HEREDOC = /"\$\(cat[ \t]+<<[ \t]*(['"])([A-Za-z_][\w-]*)\1[ \t]*\n(?:(?!\2(?:\n|$))[^\n]*\n)*\2\n[ \t]*\)"/g;
// In double quotes the shell still runs these.
const RUNS_IN_QUOTES = /\$\(|`/;
// These print git's commit confirmation too, for what is no new commit of the command's.
// (Git takes a long option cut short: `--am`, `--cont`.)
const ALSO_CONFIRMS = /^git\s(?:.*\s)?(?:cherry-pick|revert|--am[a-z]*|--cont[a-z]*)(?=\s|$)/;
// These print text of the repository's that may look like a confirmation.
const PRINTS_FREELY = /^git\s+(?:show|diff)(?=\s|$)|^git\s.*\s--(?:form[a-z]*|pret[a-z]*)(?=[\s=]|$)/;
// The only `git log` that prints no more than one line per commit, in git's own words.
const SHORT_LOG = /^git\s+log(?:\s+(?:--oneline|--decorate|--graph|-\d+|-n\s*\d+|(?!-)[\w./~^@-]+))*$/;
const LOG = /^git\s+log(?=\s|$)/;
// Quoted text with a space or a separator in it is prose (a title, a body): a flag's value has none.
const PLAIN_QUOTED = /^(['"])[^\s;&|'"\\$`()<>]*\1$/;
// `&` alone separates too, but not inside a redirection (`2>&1`, `&>file`).
const SEPARATORS = /&&|\|\||[;\n|]|(?<!>)&(?!>)/;
// What is inside quotes is text (a commit message, a title), never a command to count.
// (A quote left open is taken to the end of the command, in one go, and read as unreadable.)
const QUOTED = /"(?:[^"\\]|\\.)*(?:"|$)|'[^']*(?:'|$)/g;
const CLOSED = /^(?:"(?:[^"\\]|\\.)*"|'[^']*')$/;
const WHOLE_TEXT_HEREDOC = new RegExp(`^${TEXT_HEREDOC.source}$`);
const TEXT = new RegExp(`${TEXT_HEREDOC.source}|${QUOTED.source}`, "g");
const COMMIT = /^git\s+commit(?=\s|$)/;
const NOT_A_COMMIT = /\s(?:--am[a-z]*|--dr[a-z-]*|--he[a-z]*|-h)(?=\s|$)/;
// The command that opens a pull request, and the flag that names the branch it is opened from.
const OPENERS = Object.freeze([
    {
        starts: /^gh\s+pr\s+create(?=\s|$)/,
        flag: /\s(?:--head|-[A-Za-z]*H)/,
        head: /\s(?:--head|-H)(?:=|\s+)(['"]?)([^\s'"]+)\1(?=\s|$)/,
    },
    {
        starts: /^glab\s+mr\s+create(?=\s|$)/,
        flag: /\s(?:--source-branch|-[A-Za-z]*s)/,
        head: /\s(?:--source-branch|-s)(?:=|\s+)(['"]?)([^\s'"]+)\1(?=\s|$)/,
        // For glab, `--head` names the repository the branch is in (another one), and an issue
        // may give the merge request a branch of its own.
        refuses: /\s(?:--head|--related-issue|--create-source-branch)(?=[\s=]|$)|\s-[A-Za-z]*[Hi]/,
    },
]);
// What git prints after a commit: `[branch 1a2b3c4] message` (`(root-commit)` on the first one).
// A detached checkout prints `[detached HEAD 1a2b3c4]`, which is no branch and does not match.
const CONFIRMATION = /^\[(\S+)(?: \(root-commit\))? [0-9a-f]{7,40}\] /gm;
// A path segment (owner, group, repository), as the server accepts it.
const SEGMENT = "(?:[A-Za-z0-9_]|\\.(?=[A-Za-z0-9_]))[\\w.-]*";
const NUMBER = "[1-9]\\d{0,8}";
// The address is not followed by more of a path, so `…/pull/12/files` is not taken for `…/pull/12`
// (a full stop that ends a sentence is fine).
const END = "(?![\\w/-]|\\.\\w)";
const PR_ADDRESS = new RegExp(
    `https://github\\.com/${SEGMENT}/${SEGMENT}/pull/${NUMBER}${END}|https://gitlab\\.com/${SEGMENT}(?:/${SEGMENT})+/-/merge_requests/${NUMBER}${END}`,
    "g"
);

// What the forge says instead of opening one.
const ALREADY_EXISTS = /already exists/i;

const isObject = (value) => Boolean(value) && typeof value === "object";
/** A branch name the server would take, or "". */
const validBranch = (name) => branchOf({ gitBranch: name });

/** Is `folder` the session's folder, or inside it? */
const isInside = (folder, home) => folder === home || folder.startsWith(home + path.sep);

/** The folder a path really is (a link followed), or the path as written when it cannot be asked. */
function realOf(folder) {
    try {
        return fs.realpathSync(folder);
    } catch {
        return folder;
    }
}

/**
 * Is there a repository of its own between the session's folder and a folder inside it (a
 * submodule, a clone, a worktree)? A folder that is gone cannot be asked: it is taken for one.
 */
function hasOwnRepository(folder, home) {
    if (folder !== home && !fs.existsSync(folder)) return true;
    for (let at = folder; at !== home && isInside(at, home); at = path.dirname(at)) {
        try {
            if (fs.existsSync(path.join(at, ".git"))) return true;
        } catch {
            return true;
        }
    }
    return false;
}

/** Is `folder` in the session's folder and in its repository? */
function isOurs(folder, home) {
    // By its name first: the disk is never asked about a folder that is plainly somewhere else.
    if (!isInside(folder, home)) return false;
    const [real, realHome] = [realOf(folder), realOf(home)];
    return isInside(real, realHome) && !hasOwnRepository(real, realHome);
}

/** The folder the shell is in after a step; "" when it leaves the session's, or cannot be followed. */
function folderAfter(step, folder, home) {
    if (!CD_STEP.test(step)) return folder;
    const to = CD.exec(step);
    const target = to ? to[1] : "";
    if (!target || NO_FOLDER.test(target)) return "";
    const next = path.resolve(folder, target);
    return isOurs(next, home) ? next : "";
}

/**
 * Does the command run, from start to end, inside the folder the session was opened in? The branch
 * a line records is that folder's; in another folder (a `cd` in this command or in an earlier one,
 * `git -C`, `GIT_DIR=`) git and the forge may be acting on another repository, where a branch of
 * the same name is not ours. A folder that is not known, or cannot be followed, is not home.
 * @param {string[]} steps - the command's steps, quoted prose already emptied
 * @param {{ cwd?: string, home?: string }} where - the folder the line records, and the session's
 */
function staysHome(steps, { cwd, home } = {}) {
    if (typeof cwd !== "string" || typeof home !== "string" || !isOurs(cwd, home)) return false;
    return Boolean(steps.reduce((folder, step) => folder && folderAfter(step, folder, home), cwd));
}

/**
 * The one step of a command that opens a pull request, when what it does can be read: null when
 * none opens one, two do, it is opened somewhere else, or the output may hold another address.
 * @param {string[]} steps - the command's steps, quoted prose already emptied
 * @returns {{ opener: object, step: string, before: string[] } | null}
 */
function openingStepOf(steps) {
    const opening = steps.flatMap((step, at) => OPENERS.filter(({ starts }) => starts.test(step)).map((opener) => ({ opener, at })));
    // Two that open one: the output would not tell which address is whose.
    if (opening.length !== 1) return null;
    const [{ opener, at }] = opening;
    const step = steps[at];
    const before = steps.slice(0, at).filter(Boolean);
    const here = !NOT_OPENED_HERE.test(step) && !(opener.refuses && opener.refuses.test(step)) && !before.some((prior) => PRINTS.test(prior));
    // Nothing runs after it: a later step could print another address, and a filter on its output
    // hides that it failed or that the pull request was already there.
    const last = steps.slice(at + 1).every((later) => !later);
    return here && last ? { opener, step, before } : null;
}

/**
 * The branch a pull request is opened from, by the steps of the command that opens it ("" when it
 * opens none, or none that can be told).
 * @param {string[]} steps - the command's steps, quoted prose already emptied
 * @param {string} branch - the branch the transcript records for the command
 */
function pullRequestBranchOf(steps, branch) {
    const opening = openingStepOf(steps);
    if (!opening) return "";
    const { opener, step, before } = opening;
    // The flag is read in the step that opens the pull request, and nowhere else.
    const named = opener.head.exec(step);
    // Named twice: which one the forge takes is its business.
    if (step.split(opener.flag).length > 2) return "";
    if (named) {
        // `owner:branch` names a fork's branch, which may only share its name with one of ours: it
        // counts when it is the branch the line records.
        const [name, owner] = named[2].split(":").reverse();
        return owner === undefined || name === branch ? validBranch(name) : "";
    }
    // It names a branch that cannot be read (a value with a space, a variable): not this one.
    if (opener.flag.test(step)) return "";
    // It names none: the recorded branch, when nothing before it could have left that branch.
    return before.every((prior) => STAYS.test(prior) || FILTER.test(prior)) ? branch : "";
}

/**
 * The steps of a command, read twice: with all quoted text emptied (`steps`), and with a plain
 * quoted value read without its quotes (`told`: `--head "feat/x"`, `cd "/repo"`). Continued lines are joined
 * and here-documents dropped first; both lists have the same steps.
 * @param {string} command
 * @returns {{ steps: string[], told: string[] }}
 */
function stepsOf(command) {
    const written = command.replace(CONTINUED, "");
    const split = (text) => text.split(SEPARATORS).map((step) => step.trim());
    // Quoted text is emptied; in double quotes, text that still runs a command is left as something
    // unreadable, unless all of it is the here-document that is read.
    const emptied = (quoted) => {
        if (WHOLE_TEXT_HEREDOC.test(quoted)) return '""';
        return !CLOSED.test(quoted) || (quoted.startsWith('"') && RUNS_IN_QUOTES.test(quoted)) ? "$()" : '""';
    };
    // A plain quoted value is read as the shell reads it, without its quotes (`'--amend'`).
    const plain = (quoted) => (PLAIN_QUOTED.test(quoted) ? quoted.slice(1, -1) : emptied(quoted));
    // One pass, left to right: whichever opens first, a quoted text or that here-document, is taken whole.
    return { steps: split(written.replace(TEXT, emptied)), told: split(written.replace(TEXT, plain)) };
}

/**
 * What one Bash command may do that counts: how many commits it tries to make, and the branch it
 * opens a pull request from ("" when it opens none, or none that can be told).
 * @param {string} command
 * @param {string} branch - the branch the transcript records for the command ("" when none)
 * @param {{ cwd?: string, home?: string }} [where] - the folder the line records, and the session's
 * @returns {{ commits: number, prBranch: string }}
 */
function planOf(command, branch, where) {
    if (typeof command !== "string" || !command || command.length > MAX_COMMAND_CHARS) return { commits: 0, prBranch: "" };
    const { steps, told } = stepsOf(command);
    // A step that is not known, or cannot be read, may do anything: nothing in the command counts.
    const known = told.every((step, at) => !step || ((KNOWN.test(step) || FILTER.test(step)) && isReadable(step, steps[at])));
    // Outside the session's folder nothing counts either: it may be another repository.
    if (!known || !staysHome(told, where)) return { commits: 0, prBranch: "" };
    // A cherry-pick, a revert or an amend in the command prints the same line, and a `show` or a `diff`
    // may print one that looks like it: which is whose cannot be told.
    const muddled = told.some((step) => ALSO_CONFIRMS.test(step) || PRINTS_FREELY.test(step) || (LOG.test(step) && !SHORT_LOG.test(step)));
    const commits = muddled ? 0 : told.filter((step) => COMMIT.test(step) && !NOT_A_COMMIT.test(step)).length;
    return { commits, prBranch: pullRequestBranchOf(told, branch) };
}

/** Can a step be read: nothing in it that runs or hides something else? (`bare` is the step with its quoted text emptied.) */
const isReadable = (step, bare) => !UNREADABLE.test(step) && !STRAY.test(bare.replace(/""/g, ""));

/**
 * Is a command quiet: does every step of it leave the shell's folder and the branch as they are,
 * as far as the text tells? Anything else (a `cd`, a checkout, a script, another tool) is not.
 */
function isQuiet(command) {
    if (typeof command !== "string" || command.length > MAX_COMMAND_CHARS) return false;
    const { steps, told } = stepsOf(command);
    return told.every((step, at) => !step || (((STAYS.test(step) && !CD_STEP.test(step)) || FILTER.test(step)) && isReadable(step, steps[at])));
}

/** A text cut to what is searched, without the line the cut fell on (half an address is another address). */
function clipped(text) {
    if (text.length <= MAX_RESULT_CHARS) return text;
    const cut = text.slice(0, MAX_RESULT_CHARS);
    return cut.slice(0, cut.lastIndexOf("\n") + 1);
}

/** The text of a tool result block: a string, or the text parts of a list. */
function textOf(content) {
    if (typeof content === "string") return clipped(content);
    if (!Array.isArray(content)) return "";
    return clipped(content.map((part) => (isObject(part) && typeof part.text === "string" ? part.text : "")).join("\n"));
}

/** The branches of the commits git confirmed in a text, in order (one entry per commit). */
function confirmedCommitsIn(text) {
    return [...String(text || "").matchAll(CONFIRMATION)].map((match) => validBranch(match[1])).filter(Boolean);
}

/**
 * The branches of the commits that count in a command's output. Git's own confirmation is the
 * proof, whatever became of the rest of the command; never more commits than the command tried to
 * make. More confirmations than that, on more than one branch (a cherry-pick elsewhere prints one
 * too), do not tell which is whose: none counts.
 */
function countedCommitsIn(text, planned) {
    const confirmed = confirmedCommitsIn(text);
    const telling = confirmed.length <= planned || new Set(confirmed).size === 1;
    return telling ? confirmed.slice(0, planned) : [];
}

/**
 * The pull request address a text shows as opened, or "": the one address in it the server would
 * store, alone on its line (as `gh` and `glab` print it). More than one address, or a pull request
 * that already existed, tells nothing about what this call opened.
 */
function prAddressIn(text) {
    const output = String(text || "");
    if (ALREADY_EXISTS.test(output)) return "";
    const found = new Set(output.match(PR_ADDRESS) || []);
    if (found.size !== 1) return "";
    const [address] = found;
    if (address.length > MAX_PR_URL_CHARS) return "";
    return output.split("\n").some((line) => line.trim() === address) ? address : "";
}

/** Is this content block a Bash call with an id to wait for? */
const isBashCall = (block) => isObject(block) && block.type === "tool_use" && block.name === BASH && typeof block.id === "string";

/** The command of a Bash call ("" when it is not text). */
const commandOf = (block) => (isObject(block.input) && typeof block.input.command === "string" ? block.input.command : "");

const blocksOf = (entry) => (isObject(entry) && isObject(entry.message) && Array.isArray(entry.message.content) ? entry.message.content : []);

/** Cheap filter before parsing: a Bash call that could count, or the result of one that waits. */
function mayMatter(line, pending) {
    if (!line || line.length > MAX_LINE_CHARS) return false;
    if (line.includes('"tool_result"')) {
        for (const id of pending.keys()) if (line.includes(id)) return true;
    }
    // Every Bash call is looked at: one that counts nothing may still move the shell or change
    // branch under the calls that follow it in its message.
    return line.includes('"tool_use"') && line.includes('"Bash"');
}

/** The entry of a transcript line, when it parses and belongs to the session. */
function entryOf(line, sessionId) {
    try {
        const entry = JSON.parse(line);
        return isObject(entry) && (!sessionId || entry.sessionId === sessionId) ? entry : null;
    } catch {
        return null;
    }
}

/**
 * Collects what the session delivered per branch. Feed it every line of the session's transcripts
 * (usage-transcript.js `feed`).
 * @param {string} [sessionId] - when given, a line of another session counts for nothing
 */
function createDeliveryCollector(sessionId) {
    // Calls that may count, waiting for their result: tool use id → { commits, prBranch }.
    const pending = new Map();
    // A call counts once, however many times its lines show up (a resumed transcript repeats them).
    const settled = new Set();
    const delivered = new Map();
    // The folder the session was opened in: the one its first line records.
    let home;
    // The messages in which a call may have moved the shell or changed branch.
    const stirred = new Set();
    const findHome = (line) => {
        if (!line || line.length > MAX_LINE_CHARS || !line.includes('"cwd"')) return;
        const entry = entryOf(line, sessionId);
        if (entry && typeof entry.cwd === "string" && path.isAbsolute(entry.cwd)) home = path.resolve(entry.cwd);
    };
    const of = (branch) => {
        if (!delivered.has(branch)) delivered.set(branch, { commits: 0, prUrl: "" });
        return delivered.get(branch);
    };

    // Calls of one message all record the folder and the branch it started with: after one that
    // may have moved the shell or changed branch, where the next ones run is not known.
    function followsStir(message, command) {
        if (!message) return false;
        if (stirred.has(message)) return true;
        if (!isQuiet(command)) stirred.add(message);
        return false;
    }

    function plan(entry) {
        const branch = branchOf(entry);
        for (const block of blocksOf(entry).filter(isBashCall)) {
            const command = commandOf(block);
            if (followsStir(entry.message.id, command) || settled.has(block.id) || pending.has(block.id)) continue;
            const planned = planOf(command, branch, { cwd: entry.cwd, home });
            if (planned.commits > 0 || planned.prBranch) pending.set(block.id, planned);
            if (pending.size > MAX_PENDING) pending.delete(pending.keys().next().value);
        }
    }

    function settle(entry) {
        for (const block of blocksOf(entry)) {
            if (!isObject(block) || block.type !== "tool_result" || !pending.has(block.tool_use_id)) continue;
            const planned = pending.get(block.tool_use_id);
            pending.delete(block.tool_use_id);
            settled.add(block.tool_use_id);
            const text = textOf(block.content);
            const commits = countedCommitsIn(text, planned.commits);
            for (const branch of commits) of(branch).commits += 1;
            // A call that failed opened nothing; nor is the pull request told when git, in the same
            // call, confirmed a commit on another branch than the one it would count on.
            const told = block.is_error !== true && confirmedCommitsIn(text).every((branch) => branch === planned.prBranch);
            const address = planned.prBranch && told ? prAddressIn(text) : "";
            if (address) of(planned.prBranch).prUrl = address;
        }
    }

    return {
        add(line) {
            if (home === undefined) findHome(line);
            const entry = mayMatter(line, pending) ? entryOf(line, sessionId) : null;
            if (!entry) return;
            if (entry.type === "assistant") plan(entry);
            else if (entry.type === "user") settle(entry);
        },
        /**
         * What was delivered on each branch: only branches with a commit or a pull request.
         * @returns {Map<string, { commits: number, prUrl: string }>}
         */
        deliveries() {
            return new Map([...delivered.entries()].filter(([, entry]) => entry.commits > 0 || entry.prUrl));
        },
    };
}

module.exports = { createDeliveryCollector, planOf, confirmedCommitsIn, prAddressIn, textOf, MAX_COMMAND_CHARS };
