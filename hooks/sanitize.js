"use strict";

/**
 * Text from the Khala API (titles, requests, file paths, observation bodies) is written by other
 * sessions and other people. Before it reaches the model context or the terminal, every field goes
 * through here: control characters and terminal escapes are stripped, invisible direction marks are
 * removed, and the length is capped. A field can then never break the line layout around it, fake a
 * new instruction block, or repaint the user's terminal.
 */

// ANSI/VT escape sequences (CSI, OSC and two-byte escapes) — matched before the bare control chars.
// eslint-disable-next-line no-control-regex
const ESCAPE_SEQUENCE = /\u001b(?:\[[0-?]*[ -/]*[@-~]|\][^\u0007\u001b]*(?:\u0007|\u001b\\)?|[@-Z\\-_])/g;
// C0 controls, DEL and C1 controls.
// eslint-disable-next-line no-control-regex
const CONTROL_CHARS = /[\u0000-\u001f\u007f-\u009f]/g;
// The same set, minus newline and tab (kept by `cleanBlock`).
// eslint-disable-next-line no-control-regex
const CONTROL_CHARS_EXCEPT_LAYOUT = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g;
// Characters that hide, reorder or smuggle text: soft hyphen, Mongolian vowel separator,
// zero-width characters, bidirectional controls, invisible operators, the BOM, variation
// selectors, and the Unicode Tag block (U+E0000–E007F, "ASCII smuggling" of hidden instructions).
// (The class lists variation selectors on purpose, to strip them: not a misleading combination.)
// eslint-disable-next-line no-misleading-character-class
const INVISIBLE_CHARS = /[\u00ad\u180e\u200b-\u200f\u202a-\u202e\u2060-\u2064\u2066-\u206f\ufeff\ufe00-\ufe0f\u{e0000}-\u{e007f}\u{e0100}-\u{e01ef}]/gu;
// Line and paragraph separators: a line break to a terminal or a model, so they count as one.
const LINE_SEPARATORS = /[\u2028\u2029]/g;

const ELLIPSIS = "…";
const DEFAULT_LINE_MAX = 300;
const DEFAULT_BLOCK_MAX = 8000;

/** Coerces any value to a string; null and undefined become "". */
function toText(value) {
    return value === null || value === undefined ? "" : String(value);
}

/** Cuts `text` to at most `max` characters, ending with an ellipsis when it was cut. */
function cap(text, max) {
    if (!Number.isFinite(max) || max <= 0 || text.length <= max) return text;
    let cut = text.slice(0, Math.max(max - 1, 0));
    // Never leave half of a surrogate pair (an emoji cut in two) at the end.
    const last = cut.charCodeAt(cut.length - 1);
    if (last >= 0xd800 && last <= 0xdbff) cut = cut.slice(0, -1);
    return `${cut.trimEnd()}${ELLIPSIS}`;
}

/**
 * One line of API text: no escapes, no control or invisible characters, whitespace collapsed to
 * single spaces, trimmed and capped.
 * @param {unknown} value
 * @param {number} [max=300]
 * @returns {string}
 */
function cleanLine(value, max = DEFAULT_LINE_MAX) {
    const text = toText(value)
        .replace(ESCAPE_SEQUENCE, "")
        .replace(INVISIBLE_CHARS, "")
        .replace(CONTROL_CHARS, " ")
        .replace(/\s+/g, " ")
        .trim();
    return cap(text, max);
}

/**
 * A multi-line block of API text: same cleaning as `cleanLine`, but newlines and tabs survive,
 * runs of blank lines collapse to one, and the whole block is capped.
 * @param {unknown} value
 * @param {number} [max=8000]
 * @returns {string}
 */
function cleanBlock(value, max = DEFAULT_BLOCK_MAX) {
    const text = toText(value)
        .replace(/\r\n?/g, "\n")
        .replace(LINE_SEPARATORS, "\n")
        .replace(ESCAPE_SEQUENCE, "")
        .replace(INVISIBLE_CHARS, "")
        .replace(CONTROL_CHARS_EXCEPT_LAYOUT, " ")
        .replace(/\n{3,}/g, "\n\n")
        .trim();
    return cap(text, max);
}

/**
 * A list of API strings (file paths, tags): each item cleaned with `cleanLine`, empty ones dropped.
 * Anything that is not an array becomes [].
 * @param {unknown} values
 * @param {number} [max=300]
 * @returns {string[]}
 */
function cleanList(values, max = DEFAULT_LINE_MAX) {
    if (!Array.isArray(values)) return [];
    return values.map((value) => cleanLine(value, max)).filter(Boolean);
}

module.exports = { cleanLine, cleanBlock, cleanList, DEFAULT_LINE_MAX, DEFAULT_BLOCK_MAX };
