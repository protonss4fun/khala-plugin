"use strict";

// WHICH REPOSITORIES A SESSION WORKS IN.
//
// A session may be opened in a folder that only HOLDS repositories (`~/apps/acme`, with `core`
// and `payment` inside, and no git of its own). The memory belongs to the repository worked on,
// not to the folder: this module reads that from the tool calls of the transcript. Each line
// carries the directory the call ran in (`cwd`), and a command names paths (`cd core`,
// `git -C core`, `core/pom.xml`). Most of a session's work is Bash, which leaves no touched file.
//
// The lookups change ONLY in such a folder session. Opened inside a repository, or with
// `KHALA_PROJECT` set, the session has a project of its own (`resolveProjectId`) and every lookup
// stays with it, submodules included.
//
// Native modules only (hooks/ has no node_modules).

const fs = require("fs");
const os = require("os");
const path = require("path");

const files = require("./session-files");
const projectIds = require("./project-id");
const capture = require("./session-capture");
const { readTail } = require("./distill-transcript");

// The tools whose input names one file or folder.
const PATH_TOOLS = new Set(["Read", "Edit", "MultiEdit", "Write", "NotebookEdit", "Grep", "Glob"]);
// Claude Code keeps git clones of the plugins it installs: reading one is not working in it.
const INSTALLED_PLUGIN = /[\\/]\.claude[\\/]plugins[\\/]/;
// A longer command is a pasted script or data: only the folder it ran in counts.
const MAX_COMMAND_CHARS = 64 * 1024;
// The lookups of a prompt wait for the person: only the end of the transcript is read.
const RECENT_BYTES = 1024 * 1024;
// How many repositories, besides home, a lookup covers. Each one is a request.
const MAX_LOOKUP_REPOS = 2;
// Repositories in folders of another name that `rootsOfProjects` asks git about: the person waits.
const MAX_UNNAMED_REPOS = 20;

// The words of a command: a quoted text is one word, and shell operators are left out. Not a shell
// parser: a word that is no path leads to no repository, and is dropped there. A miss only means
// the memory stays with the session's project.
const WORD = /"([^"]*)"|'([^']*)'|[^\s"'`;|&<>()=]+/g;
const ENTERS_FOLDER = new Set(["cd", "pushd"]);
const MAX_PATTERN_FILES = 20;

const expandHome = (word) => (word === "~" || word.startsWith("~/") ? path.join(os.homedir(), word.slice(1)) : word);

/** Is the path inside the folder (or the folder itself)? */
const isInside = (target, folder) => target === folder || files.toRelative(target, folder) !== null;

/**
 * The paths a command works on: the folders it enters (the last one first), the folder it started
 * in, then the other paths it names inside `folder`. A relative path follows the `cd` before it.
 * A path named outside the folder is left out: `/opt/homebrew/bin/jq` is a tool, and Homebrew's
 * folder is a git clone.
 */
function commandPaths(command, cwd, folder) {
    if (typeof command !== "string" || command.length > MAX_COMMAND_CHARS) return [cwd];
    const entered = [];
    const named = [];
    let dir = cwd;
    let previous = "";
    for (const [whole, double, single] of command.matchAll(WORD)) {
        const word = double ?? single ?? whole;
        if (ENTERS_FOLDER.has(previous)) {
            dir = path.resolve(dir, expandHome(word));
            entered.unshift(dir);
        } else if (previous === "-C") {
            entered.push(path.resolve(dir, expandHome(word)));
        } else if (word.includes("/")) {
            named.push(path.resolve(dir, expandHome(word)));
        }
        previous = word;
    }
    return [...entered, cwd, ...named.filter((target) => folder && isInside(target, folder))];
}

/**
 * The existing files a command names, without repeats. A relative path follows the `cd` before it.
 * @param {string} command
 * @param {string} cwd
 * @returns {string[]} absolute paths
 */
function filesOfCommand(command, cwd) {
    if (typeof command !== "string" || command.length > MAX_COMMAND_CHARS) return [];
    const found = new Set();
    let dir = cwd;
    let previous = "";
    for (const [whole, double, single] of command.matchAll(WORD)) {
        const word = double ?? single ?? whole;
        if (ENTERS_FOLDER.has(previous)) dir = path.resolve(dir, expandHome(word));
        else filesOfWord(word, dir, word !== whole).forEach((file) => found.add(file));
        previous = whole;
    }
    return [...found];
}

/** The files of `config/*.js`: one `*`, in the name, as the shell expands it, up to MAX_PATTERN_FILES. */
function filesOfPattern(target) {
    const { dir, base } = path.parse(target);
    const [start, end, more] = base.split("*");
    if (end === undefined || more !== undefined) return [];
    const matches = (name) => name.length >= start.length + end.length && name.startsWith(start) && name.endsWith(end) && (start || !name.startsWith("."));
    try {
        return fs.readdirSync(dir).filter(matches).slice(0, MAX_PATTERN_FILES).map((name) => path.join(dir, name)).filter(isFile);
    } catch {
        return [];
    }
}

/** The files a word of a command names: a path, `main:src/a.js` of git show, or a pattern out of quotes. */
function filesOfWord(word, dir, quoted) {
    const target = path.resolve(dir, expandHome(word));
    if (isFile(target)) return [target];
    const inTree = path.resolve(dir, word.slice(word.indexOf(":") + 1));
    if (isFile(inTree)) return [inTree];
    return quoted ? [] : filesOfPattern(target);
}

/** Is it an existing file? False for anything that is no path (a name too long, a null byte). */
function isFile(target) {
    try {
        return fs.statSync(target).isFile();
    } catch {
        return false;
    }
}

/** The root of the repository that holds a file or folder, or null. */
function repoRootOf(target, rootOf = files.findRepoRoot) {
    // `findRepoRoot` starts from the directory of the path it gets, hence the made-up child.
    const root = target ? rootOf(path.join(target, "_")) : null;
    return root && !INSTALLED_PLUGIN.test(`${root}${path.sep}`) ? root : null;
}

/**
 * The repositories one tool call works in, the main one first.
 * @param {{ name: string, input?: object }} use - the `tool_use` block (or a hook event's tool)
 * @param {string} cwd - the folder the call ran in
 * @param {{ folder?: string, rootOf?: (absPath: string) => (string|null) }} [options] - `folder`: the
 *   one a folder session was opened in, where a path the command only names counts too
 * @returns {string[]} repository roots
 */
function reposOfCall({ name, input }, cwd, { folder: home, rootOf = files.findRepoRoot } = {}) {
    if (typeof cwd !== "string" || !cwd) return [];
    const { command, file_path: file, notebook_path: notebook, path: folder } = input || {};
    let targets = [];
    if (name === "Bash") targets = commandPaths(command, cwd, home);
    else if (PATH_TOOLS.has(name)) targets = [file, notebook, folder].filter((value) => typeof value === "string" && value).map((value) => path.resolve(cwd, value));
    return [...new Set(targets.map((target) => repoRootOf(target, rootOf)).filter(Boolean))];
}

/**
 * The tool calls of a transcript line, and the folder they ran in. A command the person ran with `!`
 * (a user message that starts with `<bash-input>`) is a `Bash` call too: it works in a repository the
 * same way, for the count of commands and for which repositories the session touched.
 */
function callsOf(line, cwd) {
    // Cheap filter before parsing: tool results can be megabytes.
    if (!line.includes('"tool_use"') && !line.includes("<bash-input>")) return { calls: [], cwd };
    try {
        const entry = JSON.parse(line);
        const content = entry && entry.message && entry.message.content;
        const calls = Array.isArray(content) ? content.filter((block) => block && block.type === "tool_use") : [];
        const typed = entry && entry.type === "user" ? personCommand(entry.message) : null;
        return { calls: typed === null ? calls : [...calls, { type: "tool_use", name: "Bash", input: { command: typed } }], cwd: typeof entry.cwd === "string" && entry.cwd ? entry.cwd : cwd };
    } catch {
        return { calls: [], cwd };
    }
}

const BASH_INPUT = /^\s*<bash-input>([\s\S]*?)<\/bash-input>/;

/** The command of a `!` message, or null for any other user message (a tool result included). */
function personCommand(message) {
    const match = BASH_INPUT.exec(capture.textFromMessage(message));
    return match ? match[1] : null;
}

/** One directory walk per path, not per mention. */
function cached(rootOf) {
    const known = new Map();
    return (target) => {
        if (!known.has(target)) known.set(target, rootOf(target));
        return known.get(target);
    };
}

/**
 * The repositories the tool calls of a transcript worked in, the most recent first.
 * @param {string} jsonl
 * @param {string} cwd - for lines that do not say where they ran
 * @param {{ folder?: string, rootOf?: (absPath: string) => (string|null) }} [options] - see `reposOfCall`
 * @returns {string[]} repository roots
 */
function workedRepos(jsonl, cwd, { folder, rootOf = files.findRepoRoot } = {}) {
    if (typeof jsonl !== "string") return [];
    const options = { folder, rootOf: cached(rootOf) };
    const seen = new Set();
    for (const line of jsonl.split("\n")) {
        const ran = callsOf(line, cwd);
        for (const call of ran.calls) {
            // The main repository of a call goes in last: it is the most recent one.
            for (const root of reposOfCall(call, ran.cwd, options).reverse()) {
                seen.delete(root);
                seen.add(root);
            }
        }
    }
    return [...seen].reverse();
}

/**
 * How many commands of a transcript worked in a repository (any of them).
 * @param {string} jsonl
 * @param {string} cwd - for lines that do not say where they ran
 * @param {{ folder?: string, rootOf?: (absPath: string) => (string|null) }} [options] - see `reposOfCall`
 * @returns {number}
 */
function countRepoCommands(jsonl, cwd, { folder, rootOf = files.findRepoRoot } = {}) {
    if (typeof jsonl !== "string") return 0;
    const options = { folder, rootOf: cached(rootOf) };
    let count = 0;
    for (const line of jsonl.split("\n")) {
        const ran = callsOf(line, cwd);
        count += ran.calls.filter((call) => call.name === "Bash" && reposOfCall(call, ran.cwd, options).length > 0).length;
    }
    return count;
}

/**
 * projectId of a repository that is not home. `KHALA_PROJECT` does NOT apply: the override names
 * the session's project, and would send the other repository to the wrong one.
 * @param {string} root
 * @param {object} env
 * @param {{ projectIdOf?: Function, gitExec?: Function }} [deps]
 */
function foreignProjectId(root, env, deps = {}) {
    if (deps.projectIdOf) return deps.projectIdOf(root);
    const { KHALA_PROJECT: _ignored, ...withoutOverride } = env || {};
    return projectIds.projectIdForPath(root, { env: withoutOverride, exec: deps.gitExec });
}

/**
 * Was the session opened in a folder that is no repository, with no project named for it? Then its
 * project is only the folder's name, and the repositories inside it are the real ones.
 * @param {string} root - the folder the session was opened in
 * @param {object} env
 * @param {(absPath: string) => (string|null)} [rootOf]
 */
function isFolderSession(root, env, rootOf = files.findRepoRoot) {
    return Boolean(root) && !(env && env.KHALA_PROJECT) && !rootOf(path.join(root, "_"));
}

/** The end of the session's transcript; "" when it cannot be read. */
function recentTranscript(event) {
    try {
        return event.transcript_path ? readTail(event.transcript_path, RECENT_BYTES) : "";
    } catch {
        return ""; // a session that just started has none yet
    }
}

/**
 * The roots of the repositories inside the folder the session worked in lately, the most recent
 * first. None when the session has a project of its own.
 * @param {object} event - the hook event (`transcript_path`, `cwd`)
 * @param {object} env
 * @returns {string[]}
 */
function recentRoots(event, env) {
    const folder = files.projectRoot(event, env);
    if (!isFolderSession(folder, env)) return [];
    // The folder the session is in now counts too: a `cd` may be older than the tail read.
    const roots = [...workedRepos(recentTranscript(event), folder, { folder }), repoRootOf(event.cwd)];
    return [...new Set(roots)].filter((root) => root && isInside(root, folder));
}

/**
 * The repositories of `recentRoots` with their projects: what a lookup must cover besides the
 * folder's name.
 * @param {object} event - the hook event (`transcript_path`, `cwd`)
 * @param {object} env
 * @returns {Array<{ root: string, projectId: string }>} at most MAX_LOOKUP_REPOS
 */
function recentRepos(event, env) {
    const found = new Map();
    for (const root of recentRoots(event, env)) {
        const projectId = foreignProjectId(root, env);
        // Two worktrees of one repository are one project.
        if (projectId && !found.has(projectId)) found.set(projectId, { root, projectId });
        if (found.size === MAX_LOOKUP_REPOS) break;
    }
    return [...found.values()];
}

/** The folders right inside a folder, hidden ones and `node_modules` out; [] when it cannot be read. */
function foldersIn(folder) {
    try {
        return fs
            .readdirSync(folder, { withFileTypes: true })
            .filter((entry) => entry.isDirectory() && !entry.name.startsWith(".") && entry.name !== "node_modules")
            .map((entry) => path.join(folder, entry.name));
    } catch {
        return [];
    }
}

/**
 * Where the repositories of some projects are, inside a folder that holds repositories: directly in
 * it or one folder below. Two repositories that answer by the same name (the API has not told them
 * apart yet) are nobody's: a fact would be checked against the files of the wrong one.
 * @param {string} folder
 * @param {string[]} wanted
 * @param {object} env
 * @returns {Map<string, string>} projectId → root; a project with no repository there is left out
 */
function rootsOfProjects(folder, wanted, env) {
    const isRepo = (dir) => fs.existsSync(path.join(dir, ".git"));
    const near = foldersIn(folder);
    const roots = near.flatMap((dir) => (isRepo(dir) ? [dir] : foldersIn(dir).filter(isRepo)));
    // The folder usually has the repository's name: looked at first, the others need no git call.
    const named = new Set(wanted.map((id) => id.split("@")[0]));
    const isNamed = (root) => named.has(path.basename(root));
    const found = new Map();
    const ambiguous = new Set();
    for (const root of [...roots.filter(isNamed), ...roots.filter((dir) => !isNamed(dir)).slice(0, MAX_UNNAMED_REPOS)]) {
        if (found.size === wanted.length && !isNamed(root)) break;
        const projectId = foreignProjectId(root, env);
        if (!wanted.includes(projectId)) continue;
        if (!found.has(projectId)) found.set(projectId, root);
        else if (projectIds.repositoryAddress(root) !== projectIds.repositoryAddress(found.get(projectId))) ambiguous.add(projectId);
    }
    ambiguous.forEach((projectId) => found.delete(projectId));
    return found;
}

/**
 * The project a file belongs to, and its path there: in a folder session, the file's repository;
 * else the session's project, with the path relative to the session's root.
 * @param {string} file - absolute path inside `sessionRoot`
 * @param {string} sessionRoot
 * @param {object} env
 * @returns {{ projectId: string, rel: string }}
 */
function projectOfFile(file, sessionRoot, env) {
    const root = isFolderSession(sessionRoot, env) ? repoRootOf(path.dirname(file)) : null;
    if (!root) return { projectId: capture.resolveProjectId(sessionRoot, env), rel: files.toRelative(file, sessionRoot) };
    return { projectId: foreignProjectId(root, env), rel: files.toRelative(file, root) };
}

/** A repository's file as the model should see it: relative to the session's root, absolute outside it. */
function shownPath(sessionRoot, repoRoot, rel) {
    const abs = path.resolve(repoRoot, rel);
    return files.toRelative(abs, sessionRoot) || abs.split(path.sep).join("/");
}

module.exports = { commandPaths, filesOfCommand, isFile, repoRootOf, isFolderSession, reposOfCall, workedRepos, countRepoCommands, foreignProjectId, recentRoots, recentRepos, rootsOfProjects, projectOfFile, shownPath, MAX_LOOKUP_REPOS };
