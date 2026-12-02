"use strict";

// A file's MAP — symbols and the line range of each — built on the spot from the file on disk.
// It travels with the read gate's denial: instead of "do not read", the agent gets "read only
// `sed -n 225,264p`".
//
// Why here, and not in the index or an MCP like claude-mem's `smart_outline`: the hook runs on
// the machine of whoever is working, with the file right there. Building the map costs
// milliseconds, is never stale and adds no tool to the prompt (the fixed cost Khala already
// pays — ~745 tokens per request, measured 2026-10-16).
//
// It is a line heuristic, not an AST: it errs on the side of SHOWING less. A language with no
// known pattern returns an empty map, and the denial goes ahead with memory alone.
//
// Native modules only (the hooks/ directory has no node_modules).

const path = require("path");

// Words that look like a method call but are flow control.
const NOT_METHODS = new Set(["if", "for", "while", "switch", "catch", "function", "return", "with", "else"]);
// How far a multi-line signature is followed to see whether it opens a body.
const SIGNATURE_LOOKAHEAD = 30;
// Bounds on the work for multi-line signatures, so the map fits the hook's 5 s: a line longer than
// this ends the look (no body found), and at most this many signatures are followed. Past that, the
// map is partial: later multi-line definitions are left out (it errs on the side of showing less).
const MAX_SIGNATURE_LINE = 2000;
const MAX_SIGNATURE_CHECKS = 500;

const JS_PATTERNS = [
    { kind: "class", re: /^\s*(?:export\s+(?:default\s+)?)?class\s+([A-Za-z_$][\w$]*)/ },
    { kind: "function", re: /^\s*(?:export\s+(?:default\s+)?)?(?:async\s+)?function\s*\*?\s*([A-Za-z_$][\w$]*)\s*\(/ },
    { kind: "function", re: /^\s*(?:export\s+)?(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*(?:async\s*)?(?:\([^)]*\)|[A-Za-z_$][\w$]*)\s*=>/ },
    { kind: "function", re: /^\s*(?:export\s+)?(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*(?:async\s+)?function\b/ },
    // A definition never starts its parameters with a string nor passes a callback:
    // `describe("x", function () {` and `setTimeout(function () {` are calls, `run(mode = "x") {` is not.
    { kind: "method", re: /^\s{2,}(?:static\s+)?(?:async\s+)?\*?([A-Za-z_$][\w$]*)\s*\((?!\s*['"`])(?![^)]*\bfunction\b)[^)]*\)\s*(?::[^;]*)?\{\s*$/ },
    // Broken over lines: a definition only when the line that closes it opens a body (`emitAudit({`
    // followed by `});` is a call). See `opensBody`.
    { kind: "method", re: /^\s{2,}(?:static\s+)?(?:async\s+)?\*?([A-Za-z_$][\w$]*)\s*\((?!\s*['"`])\{?[^)]*$/, multiline: true },
];
const PY_PATTERNS = [
    { kind: "class", re: /^\s*class\s+([A-Za-z_]\w*)/ },
    { kind: "function", re: /^\s*(?:async\s+)?def\s+([A-Za-z_]\w*)\s*\(/ },
];
const BY_EXT = {
    ".js": JS_PATTERNS, ".cjs": JS_PATTERNS, ".mjs": JS_PATTERNS, ".jsx": JS_PATTERNS,
    ".ts": JS_PATTERNS, ".tsx": JS_PATTERNS, ".py": PY_PATTERNS,
};
// Cap on the map: the deny reason has to fit.
const MAX_SYMBOLS = 40;

const QUOTES = new Set(['"', "'", "`"]);
const PAREN_STEP = { "(": 1, ")": -1 };

/**
 * One linear pass over a line of a signature, outside its strings and its `//` comment (a regex
 * here backtracked: 55 KB took 9 s). A backslash outside a string escapes the next character too,
 * so a regex literal such as `/\(/` does not count.
 * @param {string} line
 * @param {number} depth - open parentheses before this line
 * @returns {{ depth: number, closedAt: number, codeEnd: number }} the depth after the line, the
 *   index of the `)` where it first fell to 0 or below (-1 if it did not), and where the code ends
 *   (the `//` comment, or the line's length)
 */
function scanSignatureLine(line, depth) {
    // Local scratch state of this one pass; nothing outside sees it until it is returned.
    const state = { depth, closedAt: -1, quote: null };
    for (let i = 0; i < line.length; i += 1) {
        const ch = line[i];
        if (ch === "\\") {
            i += 1; // the escaped character never closes a string nor counts as a parenthesis
        } else if (state.quote) {
            if (ch === state.quote) state.quote = null;
        } else if (ch === "/" && line[i + 1] === "/") {
            return { depth: state.depth, closedAt: state.closedAt, codeEnd: i };
        } else {
            countCode(state, ch, i);
        }
    }
    return { depth: state.depth, closedAt: state.closedAt, codeEnd: line.length };
}

/** One character of code: opens a string, or moves the depth (and marks where it first closed). */
function countCode(state, ch, i) {
    if (QUOTES.has(ch)) {
        state.quote = ch;
        return;
    }
    state.depth += PAREN_STEP[ch] || 0;
    if (ch === ")" && state.depth <= 0 && state.closedAt < 0) state.closedAt = i;
}

/** After the closing `)`: a body opens there (`{`, or a TypeScript return type ending in `{`). */
function bodyFollows(rest) {
    const tail = rest.trim();
    return tail === "{" || (tail.startsWith(":") && tail.endsWith("{") && !tail.includes(";"));
}

/**
 * Does the signature that starts at `index` (and spans lines) open a body? It follows the lines to
 * the one where the parentheses close: a definition ends there with `{` (after an optional
 * TypeScript return type, which may hold braces), a call with `)`, `);` or `),`. Linear in the
 * lines it reads.
 * @param {string[]} lines
 * @param {number} index
 * @returns {boolean}
 */
function opensBody(lines, index) {
    let depth = 0;
    for (let i = index; i < Math.min(lines.length, index + SIGNATURE_LOOKAHEAD); i += 1) {
        if (lines[i].length > MAX_SIGNATURE_LINE) return false;
        const scan = scanSignatureLine(lines[i], depth);
        if (scan.closedAt >= 0) return bodyFollows(lines[i].slice(scan.closedAt + 1, scan.codeEnd));
        depth = scan.depth;
    }
    return false;
}

/**
 * A file's symbols, each with the line where it starts and where it ends (the line before the
 * next symbol, or the end of the file).
 * @param {string} text - file content
 * @param {string} file - name (the extension picks the patterns)
 * @returns {Array<{ name: string, kind: string, start: number, end: number }>}
 */
function outline(text, file) {
    const patterns = BY_EXT[path.extname(String(file)).toLowerCase()];
    if (!patterns || typeof text !== "string") return [];
    const lines = text.split("\n");
    const found = [];
    let checks = 0;
    // A multi-line signature counts only while the budget of checks lasts.
    const isDefinition = (index) => checks++ < MAX_SIGNATURE_CHECKS && opensBody(lines, index);
    lines.forEach((line, index) => {
        for (const { kind, re, multiline } of patterns) {
            const m = line.match(re);
            if (m && !NOT_METHODS.has(m[1]) && (!multiline || isDefinition(index))) {
                found.push({ name: m[1], kind, start: index + 1 });
                break;
            }
        }
    });
    // Each symbol ends before the NEXT symbol in the file, computed before the cap: otherwise the
    // last shown symbol would claim every line up to the end of a long file.
    const withEnds = found.map((sym, i) => ({ ...sym, end: i + 1 < found.length ? found[i + 1].start - 1 : lines.length }));
    const shown = withEnds.slice(0, MAX_SYMBOLS);
    // Not enumerable: the list stays a plain list of symbols for every other reader. `widest` is
    // measured over EVERY symbol, the omitted ones too: a giant one past the cap still counts.
    Object.defineProperty(shown, "omitted", { value: withEnds.length - shown.length });
    Object.defineProperty(shown, "widest", { value: withEnds.reduce((max, s) => Math.max(max, s.end - s.start + 1), 0) });
    return shown;
}

/**
 * The map as text, one line per symbol: `  225–264  listDocuments`. "" when empty. When the
 * outline was capped, a last line says how many symbols were left out.
 */
function formatOutline(symbols) {
    if (!symbols.length) return "";
    const lines = symbols.map((s) => `  ${String(s.start).padStart(4)}–${s.end}  ${s.name}`);
    if (symbols.omitted > 0) lines.push(`  +${symbols.omitted} ${symbols.omitted === 1 ? "symbol" : "symbols"}`);
    return lines.join("\n");
}

/** Does this file's language have a map? Decided by the name alone, before reading anything. */
function hasOutline(file) {
    return Object.prototype.hasOwnProperty.call(BY_EXT, path.extname(String(file)).toLowerCase());
}

module.exports = { outline, formatOutline, hasOutline, MAX_SYMBOLS };
