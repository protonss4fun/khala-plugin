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

const JS_PATTERNS = [
    { kind: "class", re: /^\s*(?:export\s+(?:default\s+)?)?class\s+([A-Za-z_$][\w$]*)/ },
    { kind: "function", re: /^\s*(?:export\s+(?:default\s+)?)?(?:async\s+)?function\s*\*?\s*([A-Za-z_$][\w$]*)\s*\(/ },
    { kind: "function", re: /^\s*(?:export\s+)?(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*(?:async\s*)?(?:\([^)]*\)|[A-Za-z_$][\w$]*)\s*=>/ },
    { kind: "function", re: /^\s*(?:export\s+)?(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*(?:async\s+)?function\b/ },
    { kind: "method", re: /^\s{2,}(?:static\s+)?(?:async\s+)?\*?([A-Za-z_$][\w$]*)\s*\([^)]*\)\s*\{\s*$/ },
    { kind: "method", re: /^\s{2,}(?:static\s+)?(?:async\s+)?\*?([A-Za-z_$][\w$]*)\s*\(\{?[^)]*$/ },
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
    lines.forEach((line, index) => {
        for (const { kind, re } of patterns) {
            const m = line.match(re);
            if (m && !NOT_METHODS.has(m[1])) {
                found.push({ name: m[1], kind, start: index + 1 });
                break;
            }
        }
    });
    // Each symbol ends before the NEXT symbol in the file, computed before the cap: otherwise the
    // last shown symbol would claim every line up to the end of a long file.
    const withEnds = found.map((sym, i) => ({ ...sym, end: i + 1 < found.length ? found[i + 1].start - 1 : lines.length }));
    const shown = withEnds.slice(0, MAX_SYMBOLS);
    // Not enumerable: the list stays a plain list of symbols for every other reader.
    Object.defineProperty(shown, "omitted", { value: withEnds.length - shown.length });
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

module.exports = { outline, formatOutline, MAX_SYMBOLS };
