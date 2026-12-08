"use strict";

// The PROJECT MAP — what already exists in the repository, one line per folder, so the model can
// reuse it instead of searching for it or writing it again. Off by default: the org turns it on in
// the console (`projectMap`), and `KHALA_PROJECT_MAP` on the machine wins over the org.
//
// Idea taken from ponytail's `hooks/ponytail-map.js` (MIT): the exported names of the tracked
// source files, inside a character budget. Here it rides on session start's `additionalContext`,
// so the subagents get it too (see `session-context.js`) — and pay for it once each.
//
// It is a line heuristic, not a parser: it lists what a file EXPORTS (ES modules, `module.exports`,
// Python's public top level, Java/Kotlin public types, Go's exported names) and errs on the side of
// showing less. The output only ever carries identifiers and folder names checked against a
// whitelist, so a file can never put arbitrary text into the prompt.
//
// Stable on purpose: the same tree gives the same text (sorted, no timing in it), so the prompt
// cache is not rewritten for nothing. Only a slow disk that hits the read deadline makes it partial.
//
// Native modules only (the hooks/ directory has no node_modules).

const fs = require("fs");
const path = require("path");
const { execFileSync } = require("child_process");
const memorySettings = require("./memory-settings");

const DEFAULT_BUDGET_CHARS = 2000;
// Below this the header and the closing note leave no room for a single folder.
const MIN_BUDGET_CHARS = 300;
const MAX_BUDGET_CHARS = 8000;
// `git ls-files` gets this long and this much output; a repo past it gets no map.
const GIT_TIMEOUT_MS = 2000;
const GIT_MAX_BUFFER = 64 * 1024 * 1024;
// Reading stops here: the map must fit session start's 10 s next to the API call.
const READ_DEADLINE_MS = 1500;
const MAX_FILES = 3000;
// Only the head of a file is read: exports of a large file sit at the top or the bottom, and the
// bottom is read too (`module.exports` usually closes a CommonJS file).
const HEAD_BYTES = 48 * 1024;
const TAIL_BYTES = 8 * 1024;
const MAX_NAMES_PER_FOLDER = 12;
// In a folder with more files than this, each file gives only its first name: what the file IS.
const MANY_FILES = 6;
// Room kept for the closing note ("(N more folders not listed; partial: …)").
const NOTE_RESERVE = 80;
// A name exported from this many folders or more is a convention (a route's `name`, `method`,
// `route`), not something to reuse: it is dropped, and a folder left with nothing is not listed.
const CONVENTION_FOLDERS = 3;

const HEADER = "Project map — what this repository already exports, per folder. Reuse it before writing new code; read a file only for its details:";

const SOURCE = /\.(js|cjs|mjs|jsx|ts|tsx|py|java|kt|go)$/;
const SKIP_DIR = /(^|\/)(node_modules|vendor|dist|build|out|target|coverage|\.next|venv|\.venv|__pycache__|migrations|fixtures|tests?|__tests__|spec|e2e|mocks?|__mocks__)(\/|$)/;
// Tests, stories, generated and minified files, type declarations and tool config (`jest.config.js`).
const SKIP_FILE = /(^|\/)(test_[^/]*|[^/]*(_test|\.test|\.spec|\.stories|\.gen|\.min|\.d|\.config)\.[a-z]+|\.[\w-]+rc\.[a-z]+)$/;
// Folder names allowed into the prompt: plain path characters only.
const SAFE_PATH = /^[\w.@+()[\]/-]+$/;
// Capped: a name or a folder long enough to be a sentence is left out, never sent to the prompt.
const IDENTIFIER = /^[A-Za-z_$][\w$]{0,39}$/;
const MAX_FOLDER_CHARS = 80;
// Shared code first when the budget is tight: it is what gets reused.
const SHARED = /(^|\/)(services?|lib|libs|utils?|helpers?|common|shared|core|components|hooks|models?|connectors?)(\/|$)/i;

const JS_PATTERNS = [
    /^export\s+(?:default\s+)?(?:declare\s+)?(?:abstract\s+)?(?:async\s+)?(?:function\*?|class|const|let|var|interface|type|enum)\s+([A-Za-z_$][\w$]*)/gm,
    /^exports\.([A-Za-z_$][\w$]*)\s*=/gm,
    /^module\.exports\.([A-Za-z_$][\w$]*)\s*=/gm,
    // `[ \t]` and not `\s`: `\s*;?\s*$` backtracks quadratically on a long run of blanks.
    /^module\.exports[ \t]*=[ \t]*([A-Za-z_$][\w$]*)[ \t]*(?:;[ \t]*)?$/gm,
];
// `export { a, b as c }` and `module.exports = { a, b: impl, ...rest }`: a list to split.
const JS_LISTS = [/^export\s*\{([^}]*)\}/gm, /^module\.exports\s*=\s*\{([^}]*)\}/gm];
const BY_LANG = {
    js: { patterns: JS_PATTERNS, lists: JS_LISTS },
    py: { patterns: [/^(?:async\s+)?def\s+([A-Za-z]\w*)/gm, /^class\s+([A-Za-z]\w*)/gm], lists: [] },
    java: { patterns: [/^public\s+(?:(?:final|abstract|sealed|static)\s+)*(?:class|interface|enum|record)\s+([A-Za-z_]\w*)/gm], lists: [] },
    // Kotlin is public by default: a top-level type without `private`/`internal` counts.
    kt: { patterns: [/^(?:public\s+)?(?:(?:final|abstract|sealed|open|data|enum|value|inline|annotation)\s+)*(?:class|interface|object)\s+([A-Za-z_]\w*)/gm], lists: [] },
    go: { patterns: [/^func\s+(?:\([^)]*\)\s*)?([A-Z]\w*)/gm, /^type\s+([A-Z]\w*)/gm], lists: [] },
};
const LANG_OF = { js: "js", cjs: "js", mjs: "js", jsx: "js", ts: "js", tsx: "js", py: "py", java: "java", kt: "kt", go: "go" };

/**
 * Is the map turned on? `KHALA_PROJECT_MAP` on the machine wins (`1`/`true` on, `0`/`false` off);
 * without it, the org's setting saved at session start for this account; then off.
 * @param {object} [env=process.env]
 * @param {({ url: string, apiKey: string }|null)} [auth] - without it, the org's setting is not read
 */
function isEnabled(env = process.env, auth = null) {
    const local = String(env.KHALA_PROJECT_MAP || "").trim().toLowerCase();
    if (local === "1" || local === "true") return true;
    if (local === "0" || local === "false") return false;
    return memorySettings.isOn("projectMap", env, auth);
}

/** The character budget (`KHALA_PROJECT_MAP_CHARS`), kept between 200 and 8,000. */
function budgetOf(env = process.env) {
    const value = Number.parseInt(env.KHALA_PROJECT_MAP_CHARS, 10);
    if (!Number.isFinite(value)) return DEFAULT_BUDGET_CHARS;
    return Math.min(MAX_BUDGET_CHARS, Math.max(MIN_BUDGET_CHARS, value));
}

/** The tracked files of the repository at `root`; `[]` outside git or on any failure. */
function trackedFiles(root, exec = execFileSync) {
    try {
        return exec("git", ["ls-files", "-z"], {
            cwd: root,
            encoding: "utf8",
            stdio: ["ignore", "pipe", "ignore"],
            timeout: GIT_TIMEOUT_MS,
            maxBuffer: GIT_MAX_BUFFER,
        })
            .split("\0")
            .filter(Boolean);
    } catch {
        return [];
    }
}

/** The source files worth mapping, shared folders first, then in path order. */
function candidates(files) {
    return files
        .filter((file) => SAFE_PATH.test(file) && path.dirname(file).length <= MAX_FOLDER_CHARS && SOURCE.test(file) && !SKIP_DIR.test(file) && !SKIP_FILE.test(file))
        // Plain code-unit order, not `localeCompare`: the same tree gives the same map on any machine.
        .sort((a, b) => Number(SHARED.test(path.dirname(b))) - Number(SHARED.test(path.dirname(a))) || (a < b ? -1 : a > b ? 1 : 0))
        .slice(0, MAX_FILES);
}

/** The names a list such as `a, b as c, d: impl, ...rest` exports: `a`, `c`, `d`. */
function namesInList(list) {
    return list
        .split(",")
        .map((part) => part.trim().replace(/^type\s+/, ""))
        .filter((part) => part && !part.startsWith("..."))
        .map((part) => (part.includes(" as ") ? part.split(" as ").pop() : part.split(":")[0]).trim());
}

/**
 * What one file exports, in order of appearance, without duplicates nor private names.
 * @param {string} file - its path (the extension picks the language)
 * @param {string} text - its content
 * @returns {string[]}
 */
function exportedNames(file, text) {
    const lang = BY_LANG[LANG_OF[path.extname(file).slice(1)]];
    if (!lang || typeof text !== "string") return [];
    const found = [];
    for (const re of lang.patterns) for (const m of text.matchAll(re)) found.push([m.index, m[1]]);
    for (const re of lang.lists) for (const m of text.matchAll(re)) for (const name of namesInList(m[1])) found.push([m.index, name]);
    const names = found.sort((a, b) => a[0] - b[0]).map(([, name]) => name);
    return [...new Set(names)].filter((name) => IDENTIFIER.test(name) && !name.startsWith("_") && name !== "default");
}

/**
 * The head and the tail of a regular file inside the repository. A symlink, a folder, or a path
 * that leaves the repository through a linked folder (`realpath` outside `rootReal`) → null.
 */
function readEdges(abs, rootReal, fsImpl = fs) {
    const stat = fsImpl.lstatSync(abs);
    if (!stat.isFile() || !fsImpl.realpathSync(abs).startsWith(rootReal + path.sep)) return null;
    if (stat.size <= HEAD_BYTES + TAIL_BYTES) return fsImpl.readFileSync(abs, "utf8");
    const fd = fsImpl.openSync(abs, "r");
    try {
        const head = Buffer.alloc(HEAD_BYTES);
        const tail = Buffer.alloc(TAIL_BYTES);
        fsImpl.readSync(fd, head, 0, HEAD_BYTES, 0);
        fsImpl.readSync(fd, tail, 0, TAIL_BYTES, stat.size - TAIL_BYTES);
        return `${head.toString("utf8")}\n${tail.toString("utf8")}`;
    } finally {
        fsImpl.closeSync(fd);
    }
}

/** The exported names of each file, per folder, in the order the folders were first met. */
function namesByFolder(root, files, { fsImpl = fs, now = Date.now } = {}) {
    const deadline = now() + READ_DEADLINE_MS;
    const rootReal = fsImpl.realpathSync(root);
    const folders = new Map();
    let partial = false;
    for (const file of files) {
        if (now() > deadline) {
            partial = true;
            break;
        }
        let names = [];
        try {
            names = exportedNames(file, readEdges(path.join(root, file), rootReal, fsImpl));
        } catch {
            continue; // unreadable file: left out
        }
        if (names.length === 0) continue;
        const folder = path.dirname(file) === "." ? "." : path.dirname(file);
        folders.set(folder, [...(folders.get(folder) || []), names]);
    }
    return { folders, partial };
}

/**
 * The map as text, within `budget` characters (the closing note included). A folder that does not
 * fit is left out whole and counted on a last line. "" when nothing is exported.
 * @param {Map<string, string[][]>} folders - per folder, the names of each of its files
 */
/** The names exported from `CONVENTION_FOLDERS` folders or more. */
function conventionNames(folders) {
    const count = new Map();
    for (const perFile of folders.values()) {
        for (const name of new Set(perFile.flat())) count.set(name, (count.get(name) || 0) + 1);
    }
    return new Set([...count].filter(([, n]) => n >= CONVENTION_FOLDERS).map(([name]) => name));
}

function formatMap(folders, budget, partial = false) {
    const lines = [];
    const convention = conventionNames(folders);
    let used = HEADER.length + NOTE_RESERVE;
    let left = 0;
    for (const [folder, all] of folders) {
        const perFile = all.map((n) => n.filter((name) => !convention.has(name))).filter((n) => n.length > 0);
        const names = [...new Set(perFile.flatMap((n) => (perFile.length > MANY_FILES ? n.slice(0, 1) : n)))];
        if (names.length === 0) continue;
        const shown = names.slice(0, MAX_NAMES_PER_FOLDER).join(", ");
        const line = `${folder}/: ${shown}${names.length > MAX_NAMES_PER_FOLDER ? `, +${names.length - MAX_NAMES_PER_FOLDER}` : ""}`;
        if (used + line.length + 1 > budget) {
            left += 1;
            continue;
        }
        lines.push(line);
        used += line.length + 1;
    }
    if (lines.length === 0) return "";
    const notes = [];
    if (left > 0) notes.push(`${left} more ${left === 1 ? "folder" : "folders"} not listed`);
    if (partial) notes.push("partial: the read deadline was hit");
    return [HEADER, ...lines, ...(notes.length ? [`(${notes.join("; ")})`] : [])].join("\n");
}

/**
 * The project map of the repository at `root`; "" when off, outside git, or nothing is exported.
 * Never throws.
 * @param {string} root - the session's project root
 * @param {{ env?: object, auth?: object, exec?: Function, fsImpl?: object, now?: Function }} [deps]
 *   `auth`: the session's account, to read the org's setting
 * @returns {string}
 */
function buildProjectMap(root, deps = {}) {
    const env = deps.env || process.env;
    if (!root || !isEnabled(env, deps.auth || null)) return "";
    try {
        const files = candidates(trackedFiles(root, deps.exec));
        const { folders, partial } = namesByFolder(root, files, deps);
        return formatMap(folders, budgetOf(env), partial);
    } catch {
        return "";
    }
}

module.exports = { buildProjectMap, exportedNames, formatMap, candidates, budgetOf, isEnabled, HEADER };
