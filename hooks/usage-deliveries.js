"use strict";

// WHAT A SESSION DELIVERED — noted while it works, for the cost by branch.
//
// When the org asks for the cost by branch, the usage report says, for each git branch the session
// worked on, how many commits the session made there and the pull request it opened. Both are
// noted around each Bash call, by the hooks that already run before and after it:
//   · before a command that may deliver (it says `commit`, or opens a pull request), the size of
//     the HEAD log of the folder it runs in is marked;
//   · after it, the lines git appended to that log are read (git-head-log.js). A line git wrote for
//     a `git commit` is a commit, on the branch HEAD was on then. So a quiet commit, one made by a
//     script or inside a long command counts, and an amend, a cherry-pick, a revert, a merge or a
//     rebase does not: git records those under another name;
//   · a pull request = the one address `gh pr create` (or `glab mr create`) printed, alone on its
//     line, in a call that did not fail, when it is a pull request of this repository (one of its
//     remotes). Its branch is the one the command names (`--head`, `--source-branch`) or, when it
//     names none, the branch the folder is on after the command.
//
// IN DOUBT, IT DOES NOT COUNT:
//   · a commit made while HEAD was on no branch, or before a rebase in the same command;
//   · a commit in another folder than the one the command started in (a `cd` to a worktree or to
//     another repository): its log was not marked;
//   · a pull request of another repository, opened in the browser (`--web`), as a dry run, with
//     `--repo`, by a command with two openers, with another call to `gh`/`glab` before the opener
//     (`gh auth status` aside: it prints no address)
//     or with another step after it (a filter its output is piped through aside), or whose output
//     shows more than one address or says it already exists;
//     one that names no branch when the command moves out of the working tree it started in, or
//     moves in a way that cannot be followed (anything but a plain `cd` to a path written in full
//     or from where the shell is); one that names a fork's branch that is not the branch the
//     folder is on.
// A commit someone made by hand in the same folder while such a command of the session was running
// is taken for the session's. Commits made outside the session's Bash calls never show.
//
// The notes live in the user's private scratch directory (session-seen.js): the repository's
// folder, the branch, the commit id and the address. Only the count, the branch name and the
// address go in the report: no commit message, no diff, no command.
//
// Native modules only (hooks/ has no node_modules).

const fs = require("fs");
const os = require("os");
const path = require("path");

const { branchOf } = require("./usage-transcript");
const headLog = require("./git-head-log");
const sessionSeen = require("./session-seen");
const capture = require("./session-capture");
const memorySettings = require("./memory-settings");
const { ensurePrivateTmpDir } = require("./private-tmp");

// A command longer than this is not looked at: a real commit or pull request command is short, and
// a long one is a file being written (which may only mention those commands).
const MAX_COMMAND_CHARS = 16 * 1024;
// A tool result is searched only this far: git and gh print a few lines.
const MAX_RESULT_CHARS = 64 * 1024;
// The longest address the server stores.
const MAX_PR_URL_CHARS = 512;
// A pull request opened in another repository, in the browser, or not at all.
// Short flags may come glued together (`-fR other/repo`).
const NOT_OPENED_HERE = /\s(?:--repo|--web|--dry-run)(?=[\s=]|$)|\s-[A-Za-z]*[Rw]/;
// A line continued on the next one is one line: the shell drops the backslash and the line break.
const CONTINUED = /\\\r?\n/g;
// The one here-document that is read: `"$(cat <<'EOF' … EOF)"`, a whole quoted value, the text handed to a commit message
// or a pull request's body. Its delimiter is quoted, so the shell runs nothing of what it holds.
// Any other text that still runs a command is left in the step as `$()`: a branch flag whose
// value is one is not a name.
// It ends at the first line that is the delimiter, as it does for the shell.
const TEXT_HEREDOC = /"\$\(cat[ \t]+<<[ \t]*(['"])([A-Za-z_][\w-]*)\1[ \t]*\n(?:(?!\2(?:\n|$))[^\n]*\n)*\2\n[ \t]*\)"/g;
// In double quotes the shell still runs these.
const RUNS_IN_QUOTES = /\$\(|`/;
// Quoted text with a space or a separator in it is prose (a title, a body): a flag's value has none.
const PLAIN_QUOTED = /^(['"])[^\s;&|'"\\$`()<>]*\1$/;
// `&` alone separates too, but not inside a redirection (`2>&1`, `&>file`).
const SEPARATORS = /&&|\|\||[;\n|]|(?<!>)&(?!>)/;
const SPLIT = new RegExp(`(${SEPARATORS.source})`);
// A comment: from a `#` that starts a word to the end of the line.
const COMMENT = /(^|\s)#[^\n]*/g;
// What is inside quotes is text (a commit message, a title), never a command to count.
// (A quote left open is taken to the end of the command, in one go, and read as unreadable.)
const QUOTED = /"(?:[^"\\]|\\.)*(?:"|$)|'[^']*(?:'|$)/g;
const CLOSED = /^(?:"(?:[^"\\]|\\.)*"|'[^']*')$/;
const WHOLE_TEXT_HEREDOC = new RegExp(`^${TEXT_HEREDOC.source}$`);
const TEXT = new RegExp(`${TEXT_HEREDOC.source}|${QUOTED.source}`, "g");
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

const BASH = "Bash";
// The session-state kinds (session-seen.js): what was delivered, and the mark of a call under way.
const NOTES_KIND = "deliveries";
const MARK_KIND = "delivery-mark";
const COMMIT_NOTE = "commit";
const PR_NOTE = "pr";
const BEFORE = "PreToolUse";
const AFTER_SUCCESS = "PostToolUse";
const AFTER = new Set([AFTER_SUCCESS, "PostToolUseFailure"]);
// A command that may deliver: it says `commit`, or opens a pull request. Any other is not marked.
const MAY_DELIVER = /\bcommit\b|\b(?:pr|mr)\s+create\b/;
// Variables set for one command (`GH_TOKEN=… gh pr create`): the command is what follows them.
const ENV_PREFIX = /^(?:[A-Za-z_]\w*=\S*\s+)+/;
// A step that moves to another folder, or points git or the forge at one.
const MOVES = /^[({\s]*(?:(?:builtin|command)\s+)?\\?(?:cd|pushd|popd)(?=\s|$)|\s-C(?=\s)|--git-dir|--work-tree|\bGIT_(?:DIR|WORK_TREE)=|\bGH_REPO=/;
// A move the command itself spells out: a plain `cd` to a folder written in full (`/…`, `~/…`) or
// from where the shell is (`./…`, `../…`). A bare name is not one: the shell may look it up in `CDPATH`.
const PLAIN_MOVE = /^cd\s+(~\/[\w.@+/-]*|\.{0,2}\/[\w.@+/-]*|\.{1,2})$/;
// A step that gives the shell another home folder.
const SETS_HOME = /(?:^|\s)HOME\+?=/;
// A call to the forge that only says who is signed in: it prints no address.
const SIGN_IN_CHECK = /^(?:gh|glab)\s+auth\s+status(?:\s+(?:-h|--hostname)\s+[\w.-]+)?(?:\s+(?:[12]?>\s*\/dev\/null|2>&1|&>\s*\/dev\/null))*$/;
// What only shows whole lines of the output piped to it: it reads no file, runs nothing and cuts
// no line short (`head -c` could turn one address into another).
const FILTER = /^(?:(?:tail|head)(?:\s+-n\s*\d+|\s+-\d+)?|grep(?:\s+-[ivnEFwx]+)*\s+[\w.:=][\w.:=-]*|cat)$/;
// The forge's own command line, wherever it is in a step (`time gh …`, `/usr/bin/gh …`, `$(gh …)`).
const FORGE = /(?:^|[\s(/!;&|`])(?:gh|glab)(?=\s|$)/;
// In a value, what the shell still expands.
const EXPANDS = /[$`()]/;
// The repository of a pull request address: what comes between the host and `/pull/N`.
const ADDRESS_PATH = /^https:\/\/[^/]+\/(.+?)\/(?:-\/merge_requests|pull)\/\d+$/;

/** A branch name the server would take, or "". */
const validBranch = (name) => branchOf({ gitBranch: name });

/** The command of a Bash event ("" when it is not one). */
const commandOf = (event) => (event.tool_name === BASH && isObject(event.tool_input) && typeof event.tool_input.command === "string" ? event.tool_input.command : "");

/**
 * The steps of a command, with quoted prose emptied and a plain quoted value read without its
 * quotes (`--head "feat/x"`). Continued lines are joined first; text that still runs a command
 * inside quotes is left as `$()`, which no flag takes for a value.
 * @param {string} command
 * @returns {{ steps: string[], piped: boolean[], fallback: boolean[] }} the steps, whether each reads the one before it through a pipe, and whether it runs only when that one failed
 */
function stepsOf(command) {
    const emptied = (quoted) => {
        if (WHOLE_TEXT_HEREDOC.test(quoted)) return '""';
        return !CLOSED.test(quoted) || (quoted.startsWith('"') && RUNS_IN_QUOTES.test(quoted)) ? "$()" : '""';
    };
    const plain = (quoted) => (PLAIN_QUOTED.test(quoted) ? quoted.slice(1, -1) : emptied(quoted));
    // One pass, left to right: whichever opens first, a quoted text or that here-document, is taken whole.
    // Split with the separators kept: every other part is one.
    // A comment is dropped once the quoted text is out of the way: it is not part of any step.
    const parts = command.replace(CONTINUED, "").replace(TEXT, plain).replace(COMMENT, "$1").split(SPLIT);
    const steps = parts.filter((_part, at) => at % 2 === 0).map((step) => step.trim());
    // Does the step read the output of the one before it (`a | b`)?
    const piped = steps.map((_step, at) => at > 0 && parts[2 * at - 1] === "|");
    // Does the step run only when the one before it failed (`a || b`)?
    const fallback = steps.map((_step, at) => at > 0 && parts[2 * at - 1] === "||");
    return { steps, piped, fallback };
}

/**
 * The one step of a command that opens a pull request here, or null: none, two, one opened
 * elsewhere, or one that is not the last thing the command does. What runs after it may change
 * branch or print an address of its own; only a filter its output is piped through is fine.
 */
function openingStepOf({ steps, piped, fallback }) {
    const opening = steps.flatMap((step, at) => OPENERS.filter(({ starts }) => starts.test(step.replace(ENV_PREFIX, ""))).map((opener) => ({ opener, step, at })));
    // Two that open one: the output would not tell which address is whose.
    if (opening.length !== 1) return null;
    const [{ opener, step, at }] = opening;
    // An opener that runs only when the step before it failed may not have run at all.
    if (fallback[at]) return null;
    const last = steps.every((later, index) => index <= at || !later || (piped[index] && FILTER.test(later)));
    // An earlier call to the forge may print the address of another pull request.
    const alone = steps
        .slice(0, at)
        .map((earlier) => earlier.replace(ENV_PREFIX, ""))
        .every((earlier) => !FORGE.test(earlier) || SIGN_IN_CHECK.test(earlier));
    return !last || !alone || NOT_OPENED_HERE.test(step) || (opener.refuses && opener.refuses.test(step)) ? null : { opener, step };
}

/** The folder as the disk has it, links followed; as written when it cannot be resolved. */
function resolved(folder) {
    try {
        return fs.realpathSync(folder);
    } catch {
        return folder;
    }
}

/** The folder one plain `cd` names, as the shell would read it, or "" when it cannot be followed. */
function moveTargetOf(move, steps) {
    const to = PLAIN_MOVE.exec(move);
    if (!to) return "";
    if (!to[1].startsWith("~/")) return to[1];
    // `~` is the home folder of the shell, which a command that sets `HOME` has changed.
    return steps.some((step) => SETS_HOME.test(step)) ? "" : path.join(os.homedir(), to[1].slice(2));
}

/**
 * Is the command still in the working tree it started in when it is done moving? True when it
 * does not move; when it does, only by one plain `cd` to a folder of the same git directory (the
 * same branch, then), which has to be there. One move either ran, and the shell is in that folder,
 * or did not, and the shell is where it started: both are that working tree. With two, which of them ran cannot be
 * told from the text. A move that cannot be followed is taken for one that leaves.
 * @param {string[]} steps
 * @param {string} [cwd] - the folder the command started in
 * @param {string} gitDir - of that folder
 */
function staysInWorkingTree(steps, cwd, gitDir) {
    // With variables set for it too (`HOME=/tmp cd ~/x`): that is no plain move, so it is refused.
    const moves = steps.filter((step) => MOVES.test(step) || MOVES.test(step.replace(ENV_PREFIX, "")));
    if (moves.length === 0) return true;
    const target = moves.length === 1 ? moveTargetOf(moves[0], steps) : "";
    const from = typeof cwd === "string" && path.isAbsolute(cwd) ? cwd : "";
    if (!target || (!path.isAbsolute(target) && !from)) return false;
    return isOfWorkingTree(path.resolve(from, target), gitDir);
}

/** Is `inner` the folder `outer` or one inside it? */
const isWithin = (inner, outer) => inner === outer || inner.startsWith(outer + path.sep);

/**
 * Is the folder one of the working tree whose git directory is `gitDir`? It has to be there, read
 * with its links followed (a link may lead into another working tree, and the shell itself falls
 * back to the linked path when the written one does not exist), and outside the git directory,
 * where git reads the HEAD of whichever working tree the folder belongs to.
 */
function isOfWorkingTree(folder, gitDir) {
    let at;
    try {
        at = fs.realpathSync(folder);
    } catch {
        return false;
    }
    const ended = headLog.gitDirOf(at);
    const own = resolved(gitDir);
    if (!ended || resolved(ended) !== own) return false;
    return !isWithin(at, own) && !isWithin(at, resolved(headLog.commonDirOf(gitDir)));
}

/**
 * The branch a pull request was opened from: the one the opening step names or, when it names
 * none, the branch the folder is on, unless the command moved somewhere else. "" when it cannot be told.
 */
function pullRequestBranchOf(steps, { opener, step }, gitDir, cwd) {
    const on = validBranch(headLog.branchAt(gitDir));
    // Named twice: which one the forge takes is its business.
    if (step.split(opener.flag).length > 2) return "";
    const named = opener.head.exec(step);
    if (named) {
        // `owner:branch` names a fork's branch, which may only share its name with one of ours: it
        // counts when it is the branch the folder is on.
        // A value the shell still expands (`$BRANCH`, `$(…)`) is not a name.
        if (EXPANDS.test(named[2])) return "";
        const [name, owner] = named[2].split(":").reverse();
        return owner === undefined || name === on ? validBranch(name) : "";
    }
    // It names a branch that cannot be read (a value with a space, a variable): not this one.
    if (opener.flag.test(step)) return "";
    return staysInWorkingTree(steps, cwd, gitDir) ? on : "";
}

/** A text cut to what is searched, without the line the cut fell on (half an address is another address). */
function clipped(text) {
    if (text.length <= MAX_RESULT_CHARS) return text;
    const cut = text.slice(0, MAX_RESULT_CHARS);
    return cut.slice(0, cut.lastIndexOf("\n") + 1);
}

/** What a Bash call printed: its `tool_response`, a text or `{ stdout, stderr }`. */
function outputOf(event) {
    const response = event.tool_response;
    if (typeof response === "string") return clipped(response);
    if (!isObject(response)) return "";
    return clipped([response.stdout, response.stderr].filter((part) => typeof part === "string").join("\n"));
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

/** Is the address a pull request of the repository (of one of its remotes)? */
function isOfRepository(address, commonDir) {
    const at = ADDRESS_PATH.exec(address);
    return Boolean(at) && headLog.remotePathsOf(commonDir).has(at[1].toLowerCase());
}

/**
 * The pull request a Bash call opened, by its command and what it printed, or null.
 * @param {string} command
 * @param {string} output
 * @param {string} gitDir - of the folder the command started in
 * @param {string} [cwd] - that folder; without it, a move from where the shell is cannot be followed
 * @returns {{ branch: string, url: string }|null}
 */
function pullRequestOf(command, output, gitDir, cwd) {
    if (!command || command.length > MAX_COMMAND_CHARS) return null;
    const read = stepsOf(command);
    const opening = openingStepOf(read);
    const url = opening ? prAddressIn(output) : "";
    if (!url || !isOfRepository(url, headLog.commonDirOf(gitDir))) return null;
    const branch = pullRequestBranchOf(read.steps, opening, gitDir, cwd);
    return branch ? { branch, url } : null;
}

/** Where the mark of one call is kept. */
const markPath = (sessionId, callId, dir) => sessionSeen.seenPath(sessionId, `${MARK_KIND}-${callId}`, dir);

/**
 * Before a Bash call that may deliver: marks how long the HEAD log of its folder is.
 * @param {object} event - the PreToolUse event
 * @param {{ dir?: string }} [opts] - the state directory (tests)
 * @returns {boolean} whether a mark was taken
 */
function mark(event, opts = {}) {
    const callId = event.tool_use_id;
    if (typeof callId !== "string" || !callId || !MAY_DELIVER.test(commandOf(event))) return false;
    const gitDir = headLog.gitDirOf(event.cwd);
    if (!gitDir) return false;
    if (!opts.dir) ensurePrivateTmpDir();
    fs.writeFileSync(markPath(event.session_id, callId, opts.dir), JSON.stringify({ gitDir, cwd: event.cwd, offset: headLog.logSizeOf(gitDir) }), { encoding: "utf8", mode: 0o600 });
    return true;
}

/** The mark of a call, taken off the disk: null when there is none, or it is not one. */
function takeMark(event, opts) {
    const callId = event.tool_use_id;
    if (typeof callId !== "string" || !callId) return null;
    const file = markPath(event.session_id, callId, opts.dir);
    try {
        const marked = JSON.parse(fs.readFileSync(file, "utf8"));
        fs.unlinkSync(file);
        const ok = isObject(marked) && typeof marked.gitDir === "string" && path.isAbsolute(marked.gitDir) && Number.isInteger(marked.offset);
        return ok ? marked : null;
    } catch {
        return null;
    }
}

/**
 * After a marked Bash call: notes the commits git recorded since the mark and, when the call did
 * not fail, the pull request it opened.
 * @param {object} event - the PostToolUse or PostToolUseFailure event
 * @param {{ dir?: string }} [opts] - the state directory (tests)
 * @returns {number} how many notes were written
 */
function settle(event, opts = {}) {
    const marked = takeMark(event, opts);
    if (!marked) return 0;
    const { gitDir, cwd, offset } = marked;
    const repository = headLog.commonDirOf(gitDir);
    const notes = headLog
        .commitsSince(gitDir, offset)
        .filter(({ branch }) => validBranch(branch))
        .map(({ branch, sha }) => [COMMIT_NOTE, repository, branch, sha]);
    const opened = event.hook_event_name === AFTER_SUCCESS ? pullRequestOf(commandOf(event), outputOf(event), gitDir, cwd) : null;
    if (opened) notes.push([PR_NOTE, repository, opened.branch, opened.url]);
    if (notes.length === 0) return 0;
    // One write for the whole call: the hook has a few seconds, and every write waits for a lock.
    const written = sessionSeen.markAllSeen(
        event.session_id,
        NOTES_KIND,
        notes.map((entry) => JSON.stringify(entry)),
        { dir: opts.dir }
    );
    return written ? notes.length : 0;
}

/** Is this the event of a Bash call of a session? */
const isBashCall = (event) => isObject(event) && event.tool_name === BASH && typeof event.session_id === "string" && Boolean(event.session_id);

/** Does the org (or this machine) ask for the cost by branch? */
function isWanted(env, deps) {
    if (capture.isInsideDistill(env)) return false;
    const auth = capture.resolveAuth(env);
    return Boolean(auth) && (deps.isOn || memorySettings.isOn)("costByBranch", env, auth);
}

/**
 * The door of the hooks: takes the event of a Bash call as it came on stdin and marks (before) or
 * settles (after). Does nothing unless the cost by branch is asked for; never throws.
 * @param {string} raw - the event JSON
 * @param {object} [env=process.env]
 * @param {{ dir?: string, isOn?: Function }} [deps] - tests
 */
function note(raw, env = process.env, deps = {}) {
    try {
        const event = raw ? JSON.parse(raw) : null;
        if (!isBashCall(event)) return;
        // A call is settled only when it was marked, so only the mark asks whether this is wanted.
        if (event.hook_event_name === BEFORE) {
            if (MAY_DELIVER.test(commandOf(event)) && isWanted(env, deps)) mark(event, deps);
        } else if (AFTER.has(event.hook_event_name)) {
            settle(event, deps);
        }
    } catch {
        // Silence: a tool call never gets worse because of the usage report.
    }
}

/**
 * Runs a hook that shares its Bash events with this module: the event is read once, noted here,
 * and handed to the hook.
 * @param {(env: object, out: object, deps: object) => Promise<void>} run - the hook's own `run`
 * @param {object} [env=process.env]
 */
async function runNoting(run, env = process.env) {
    const raw = await capture.readStdin(process.stdin);
    note(raw, env);
    return run(env, process.stdout, { input: raw });
}

/**
 * What the session delivered in the repository of a folder, per branch: only branches with a
 * commit or a pull request. The pull request of a branch is the last one noted.
 * @param {string} sessionId
 * @param {string} folder - the folder the session was opened in
 * @param {{ dir?: string }} [opts] - the state directory (tests)
 * @returns {Map<string, { commits: number, prUrl: string }>}
 */
function deliveriesOf(sessionId, folder, opts = {}) {
    const delivered = new Map();
    const gitDir = headLog.gitDirOf(folder);
    if (!gitDir) return delivered;
    const repository = headLog.commonDirOf(gitDir);
    const commits = new Set();
    for (const key of sessionSeen.loadSeen(sessionId, NOTES_KIND, { dir: opts.dir })) {
        const [kind, at, branch, value] = parsedNote(key);
        if (at !== repository || !validBranch(branch) || typeof value !== "string") continue;
        if (!delivered.has(branch)) delivered.set(branch, { commits: 0, prUrl: "" });
        const entry = delivered.get(branch);
        if (kind === PR_NOTE) entry.prUrl = value;
        else if (kind === COMMIT_NOTE && !commits.has(value)) {
            commits.add(value);
            entry.commits += 1;
        }
    }
    return delivered;
}

/** A note as it was written (`[kind, repository, branch, value]`), or an empty list. */
function parsedNote(key) {
    try {
        const entry = JSON.parse(key);
        return Array.isArray(entry) ? entry : [];
    } catch {
        return [];
    }
}

/**
 * Finds the folder the session was opened in: the one its first transcript line records. Feed it
 * the session's transcript lines (usage-transcript.js `feed`).
 * @param {string} [sessionId] - when given, a line of another session is not looked at
 */
function createHomeFinder(sessionId) {
    let home = "";
    return {
        add(line) {
            if (home || !line || !line.includes('"cwd"')) return;
            try {
                const entry = JSON.parse(line);
                const ours = isObject(entry) && (!sessionId || entry.sessionId === sessionId);
                if (ours && typeof entry.cwd === "string" && path.isAbsolute(entry.cwd)) home = path.resolve(entry.cwd);
            } catch {
                // Not a line of the transcript.
            }
        },
        /** @returns {string} the folder, or "" when no line told it */
        home: () => home,
    };
}

module.exports = { note, runNoting, mark, settle, deliveriesOf, createHomeFinder, pullRequestOf, prAddressIn, stepsOf, NOTES_KIND, MAX_COMMAND_CHARS };
