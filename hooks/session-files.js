"use strict";

// Which files a session READ and MODIFIED, taken from the transcript's `tool_use` blocks (.jsonl).
//
// It is the raw material of the read gate (`read-gate.js`): an observation may only cover a
// file if the session it came from touched it. The distilling model picks, for each
// observation, files from THIS list, and `attachFiles` drops any path outside it, so an
// invented path never makes the memory "cover" the wrong file.
//
// Native modules only (hooks/ has no node_modules).

const path = require("path");

const READ_TOOLS = new Set(["Read"]);
const WRITE_TOOLS = new Set(["Edit", "MultiEdit", "Write", "NotebookEdit"]);
// Cap of the list shown to the model: a long session touches hundreds of files.
const MAX_LISTED = 60;

/**
 * Path relative to the project, with `/`. Outside the project (or empty) → null.
 * @param {unknown} file
 * @param {string} cwd
 * @returns {(string|null)}
 */
function toRelative(file, cwd) {
    if (typeof file !== "string" || !file || typeof cwd !== "string" || !cwd) return null;
    const abs = path.isAbsolute(file) ? file : path.resolve(cwd, file);
    const rel = path.relative(cwd, abs);
    if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) return null;
    return rel.split(path.sep).join("/");
}

/** The `tool_use` blocks of a transcript line ([] when it is not JSON or not an assistant message). */
function toolUsesOf(line) {
    let entry;
    try {
        entry = JSON.parse(line);
    } catch {
        return [];
    }
    const content = entry && entry.message && entry.message.content;
    if (!Array.isArray(content)) return [];
    return content.filter((block) => block && block.type === "tool_use");
}

/**
 * The files read and modified in the session, relative to the project, in order of first appearance.
 * @param {string} jsonl - the raw transcript
 * @param {string} cwd - the project folder
 * @returns {{ read: string[], modified: string[] }}
 */
function touchedFiles(jsonl, cwd) {
    const touched = { read: [], modified: [] };
    if (typeof jsonl !== "string") return touched;
    for (const line of jsonl.split("\n")) {
        if (!line.trim()) continue;
        for (const use of toolUsesOf(line)) addTouched(touched, use, cwd);
    }
    return touched;
}

/** Adds the file of one `tool_use` inside the project, without repeating it. Mutates only the local accumulator. */
function addTouched(touched, use, cwd) {
    const input = use.input || {};
    const rel = toRelative(input.file_path || input.notebook_path, cwd);
    if (!rel) return;
    if (READ_TOOLS.has(use.name) && !touched.read.includes(rel)) touched.read.push(rel);
    if (WRITE_TOOLS.has(use.name) && !touched.modified.includes(rel)) touched.modified.push(rel);
}

// Key of the group of files that are in no repository and not inside the cwd.
// An empty string (not `null`) because an object key becomes a string: `null` would become
// "null", which is a possible folder name. In this group the path stays ABSOLUTE: there is no root.
const NO_REPO = "";

/**
 * The root of the git repository that holds `absPath`: walks up directories until it finds
 * `.git` (a folder, or a file: worktrees and submodules have `.git` as a file). No external
 * process: the hook runs at every session end, and a `git rev-parse` per file would be costly.
 * @param {string} absPath
 * @param {{ existsSync: Function }} [fsImpl]
 * @returns {(string|null)} the root, or null outside any repository
 */
function findRepoRoot(absPath, fsImpl = require("fs")) {
    if (typeof absPath !== "string" || !path.isAbsolute(absPath)) return null;
    let dir = path.dirname(absPath);
    for (;;) {
        if (fsImpl.existsSync(path.join(dir, ".git"))) return dir;
        const parent = path.dirname(dir);
        if (parent === dir) return null;
        dir = parent;
    }
}

/**
 * What the API is told about the folder a project is named after: `"repo"` when a git repository
 * holds it, `"none"` when none does. Undefined when it cannot be known (a folder that is gone) or
 * when `KHALA_PROJECT` names the project: the folder says nothing about that one. The API lets
 * whoever created a project WITHOUT git delete it, so a doubt is never told as `"none"`.
 * @param {string} dir
 * @param {object} env
 * @param {(absPath: string) => (string|null)} [rootOf]
 * @returns {("repo"|"none"|undefined)}
 */
function gitSignal(dir, env, rootOf = findRepoRoot) {
    if (!dir || (env && env.KHALA_PROJECT)) return undefined;
    try {
        // The real path: a symlink into a repository is that repository, as git sees it.
        const real = require("fs").realpathSync(dir);
        // `findRepoRoot` starts from the directory of the path it gets, hence the made-up child.
        return rootOf(path.join(real, "_")) ? "repo" : "none";
    } catch {
        return undefined;
    }
}

/** `abs` relative to `root`, with `/`; null when `abs` is not inside `root`. */
function relativeInside(abs, root) {
    const rel = path.relative(root, abs);
    if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) return null;
    return rel.split(path.sep).join("/");
}

/**
 * Where a file lives: `{ root, rel }`. Order of decision:
 *   1. its repository (`rootOf`), path relative to that root;
 *   2. no repository but inside the cwd → grouped under the cwd (what `touchedFiles` would give);
 *   3. neither → `NO_REPO`, absolute path. Never dropped.
 */
function locate(abs, cwd, rootOf) {
    const root = rootOf(abs);
    if (root) {
        const rel = relativeInside(abs, root);
        if (rel) return { root, rel };
    }
    const inCwd = relativeInside(abs, cwd);
    if (inCwd) return { root: cwd, rel: inCwd };
    return { root: NO_REPO, rel: abs.split(path.sep).join("/") };
}

/**
 * The files read and modified, GROUPED BY REPOSITORY, without dropping what lies outside the
 * cwd. `touchedFiles` throws away everything not under the cwd: work in repo B done with the
 * session opened in repo A becomes an observation with no file at all. Here each file goes to
 * the group of its root, with a path relative to it.
 *
 * Additive: `touchedFiles` keeps the same contract for whoever already uses it.
 * @param {string} jsonl - the raw transcript
 * @param {string} cwd - the project folder (resolves relative paths and groups what has no repo)
 * @param {{ rootOf?: (absPath: string) => (string|null) }} [options] - `rootOf` injectable in tests
 * @returns {Object<string, { read: string[], modified: string[] }>} root → files; `NO_REPO` ("") for what has no root
 */
function touchedFilesByRepo(jsonl, cwd, { rootOf = findRepoRoot } = {}) {
    const groups = {};
    if (typeof jsonl !== "string" || typeof cwd !== "string" || !cwd) return groups;
    const cachedRootOf = cachePerDirectory(rootOf);
    for (const line of jsonl.split("\n")) {
        if (!line.trim()) continue;
        for (const use of toolUsesOf(line)) addToGroups(groups, fileTouch(use, cwd), cwd, cachedRootOf);
    }
    return groups;
}

/** One directory walk per folder, not per file: a long session touches hundreds. */
function cachePerDirectory(rootOf) {
    const cache = new Map();
    return (abs) => {
        const dir = path.dirname(abs);
        if (!cache.has(dir)) cache.set(dir, rootOf(abs) || null);
        return cache.get(dir);
    };
}

/** `{ abs, isRead, isWrite }` of a tool_use that reads or writes a file; null for the rest. */
function fileTouch(use, cwd) {
    const isRead = READ_TOOLS.has(use.name);
    const isWrite = WRITE_TOOLS.has(use.name);
    if (!isRead && !isWrite) return null;
    const input = use.input || {};
    const file = input.file_path || input.notebook_path;
    if (typeof file !== "string" || !file) return null;
    const abs = path.isAbsolute(file) ? path.normalize(file) : path.resolve(cwd, file);
    return { abs, isRead, isWrite };
}

/** Puts the file in the group of its root, without repeating it. Mutates only the local accumulator. */
function addToGroups(groups, touch, cwd, rootOf) {
    if (!touch) return;
    const { root, rel } = locate(touch.abs, cwd, rootOf);
    const group = groups[root] || (groups[root] = { read: [], modified: [] });
    if (touch.isRead && !group.read.includes(rel)) group.read.push(rel);
    if (touch.isWrite && !group.modified.includes(rel)) group.modified.push(rel);
}

/** The block of the distillation prompt (read by the model) listing the touched files ("" when none). */
function filesPromptBlock(touched) {
    const all = [...new Set([...touched.modified, ...touched.read])].slice(0, MAX_LISTED);
    if (all.length === 0) return "";
    return ["", 'Files touched in this session (in "files", use ONLY paths from this list):', ...all.map((f) => `- ${f}`)].join("\n");
}

/**
 * Replaces the `files` the model returned with `filesRead`/`filesModified`, keeping only the
 * paths the session really touched. Does not mutate the input.
 * @param {Array<object>} observations
 * @param {{ read: string[], modified: string[] }} touched
 * @returns {Array<object>}
 */
function attachFiles(observations, touched) {
    return observations.map((obs) => {
        const { files, ...rest } = obs || {};
        const wanted = Array.isArray(files) ? files.map((f) => String(f).trim().replace(/^\.\//, "")) : [];
        const filesRead = wanted.filter((f) => touched.read.includes(f));
        const filesModified = wanted.filter((f) => touched.modified.includes(f));
        return {
            ...rest,
            ...(filesRead.length ? { filesRead } : {}),
            ...(filesModified.length ? { filesModified } : {}),
        };
    });
}

/**
 * The project root used to compute relative paths. The event's `cwd` is the folder the agent
 * IS IN, and it changes with a `cd` in Bash: measured on 16/10/2026, an observation stored
 * `services/opensearch/…` without the `api/`, and the read gate would never find it. Claude Code
 * gives the root in `CLAUDE_PROJECT_DIR`; the `cwd` is the fallback.
 * @param {object} event
 * @param {object} env
 * @returns {string}
 */
function projectRoot(event, env) {
    return (env && env.CLAUDE_PROJECT_DIR) || (event && event.cwd) || "";
}

/** Did the session read or edit any file of the project? Only then is distilling worth it. */
function touchedAny(touched) {
    return touched.read.length + touched.modified.length > 0;
}

module.exports = {
    toRelative,
    touchedFiles,
    touchedFilesByRepo,
    findRepoRoot,
    gitSignal,
    NO_REPO,
    touchedAny,
    projectRoot,
    filesPromptBlock,
    attachFiles,
    MAX_LISTED,
};
