"use strict";

// How the SessionStart output is presented in one locale: translated text, number and date
// formats, type glyphs and labels, ANSI colors. `viewFor(env)` builds it from the environment the
// caller received (never once at module load: hooks and tests pass their own env).
//
// The model always gets the English view (`viewFor({ KHALA_LANG: "en" })`); the person gets the
// view of their own locale.

const { translator } = require("./i18n");
const messages = require("./messages/session-start");

/**
 * The time zone dates and times are shown in (the backend stores UTC): the IANA zone in `TZ` when
 * it is valid (the given env's, else the process's), else the machine's own zone. A team spread
 * over several countries sees each person's local time.
 * @param {object} env
 * @returns {(string|undefined)} undefined means the system zone
 */
function timeZoneOf(env) {
    // An env copy without TZ (a test's, or a hook's own object) resolves like the process.
    const raw = env && typeof env.TZ === "string" ? env.TZ : process.env.TZ;
    const zone = typeof raw === "string" ? raw.trim() : "";
    if (!zone) return undefined;
    try {
        new Intl.DateTimeFormat("en-US", { timeZone: zone });
        return zone;
    } catch {
        return undefined;
    }
}

// Presentation metadata per REAL observation type (1:1 with the API's OBSERVATION_TYPES).
// The glyph gives a quick visual read of the timeline; the label comes from the catalog
// (`type_<name>`). The API only stores the raw `type`. The ORDER of the keys is the canonical
// legend order.
const TYPE_GLYPHS = Object.freeze({
    feature: "◆",
    bugfix: "●",
    refactor: "↻",
    change: "✓",
    security: "⚠",
    decision: "⚖",
    discovery: "○",
});

// Glyph for a `type` the backend starts producing before the hook knows it (the label is the
// raw value: it never invents one). Keeps the digest robust.
const DEFAULT_GLYPH = "•";

// ANSI colors of the person's summary — the Claude Code console paints them in `systemMessage`.
// Only the person's summary is colored: `additionalContext` goes to the model and stays clean.
const ANSI = {
    reset: "\x1b[0m",
    bold: "\x1b[1m",
    dim: "\x1b[2m",
    cyan: "\x1b[36m",
    green: "\x1b[32m",
    yellow: "\x1b[33m",
    gray: "\x1b[90m",
};

/** Summary painter; without color (NO_COLOR, or the model's text) it returns the text untouched. */
const painter = (color) => (codes, text) => (color ? `${codes}${text}${ANSI.reset}` : text);
const PLAIN = painter(false);

const INTL_LOCALES = Object.freeze({ en: "en-US", "pt-BR": "pt-BR", es: "es" });
const formatterCache = new Map();

/** The Intl formatters of a locale, built once per process. */
function formattersFor(locale, timeZone) {
    const key = `${locale}|${timeZone || ""}`;
    if (!formatterCache.has(key)) {
        const tag = INTL_LOCALES[locale];
        formatterCache.set(key, {
            number: new Intl.NumberFormat(tag),
            date: new Intl.DateTimeFormat(tag, { day: "numeric", month: "long", year: "numeric", timeZone }),
            time: new Intl.DateTimeFormat(tag, { hour: "2-digit", minute: "2-digit", hourCycle: "h23", timeZone }),
            shortDate: new Intl.DateTimeFormat(tag, { day: "2-digit", month: "2-digit", year: "numeric", timeZone }),
            parts: new Intl.DateTimeFormat("en-US", { day: "2-digit", month: "2-digit", year: "numeric", timeZone }),
        });
    }
    return formatterCache.get(key);
}

/** A valid Date, or null. */
function toDate(value) {
    const date = new Date(value);
    return Number.isNaN(date.getTime()) ? null : date;
}

/**
 * The presentation of one locale.
 * @param {object} [env=process.env]
 * @returns {{ locale: string, t: Function, number: Function, dateLong: Function, time: Function,
 *   stamp: Function, typeLabel: Function, legend: Function }}
 */
function viewFor(env = process.env) {
    const t = translator(messages, env);
    const fmt = formattersFor(t.locale, timeZoneOf(env));

    const number = (value) => {
        const n = Number(value);
        return fmt.number.format(Number.isFinite(n) ? n : 0);
    };
    const dateLong = (iso) => {
        const date = toDate(iso);
        return date ? fmt.date.format(date) : "";
    };
    const time = (iso) => {
        const date = toDate(iso);
        return date ? fmt.time.format(date) : "";
    };
    // "19/10/2026 16:18" in pt-BR and Spanish, "2026-10-19 16:18" in English (in the person's time zone).
    const stamp = (date) => {
        if (t.locale !== "en") return `${fmt.shortDate.format(date)} ${fmt.time.format(date)}`;
        const part = Object.fromEntries(fmt.parts.formatToParts(date).map(({ type, value }) => [type, value]));
        return `${part.year}-${part.month}-${part.day} ${fmt.time.format(date)}`;
    };
    const typeLabel = (type) => {
        if (Object.prototype.hasOwnProperty.call(TYPE_GLYPHS, type)) return t(`type_${type}`);
        return type ? String(type) : t("type_other");
    };
    const legend = (presentTypes) => {
        const known = Object.keys(TYPE_GLYPHS).filter((type) => presentTypes.includes(type));
        const unknown = presentTypes.filter((type) => !Object.prototype.hasOwnProperty.call(TYPE_GLYPHS, type));
        const ordered = [...known, ...unknown];
        if (ordered.length === 0) return "";
        return t("legend", { entries: ordered.map((type) => `${markerFor(type)} ${typeLabel(type)}`).join(" · ") });
    };
    return { locale: t.locale, t, number, dateLong, time, stamp, typeLabel, legend };
}

/** Glyph of the observation's REAL type (◆ feature, ● bugfix, ⚠ security, …). */
function markerFor(type) {
    return Object.prototype.hasOwnProperty.call(TYPE_GLYPHS, type) ? TYPE_GLYPHS[type] : DEFAULT_GLYPH;
}

/**
 * Groups items by a key, PRESERVING the order in which keys first appear and the order of the
 * items inside each group (stable). Returns `[[key, items], …]`.
 */
function groupInOrder(items, keyOf) {
    const groups = new Map();
    items.forEach((item) => {
        const key = keyOf(item);
        if (!groups.has(key)) groups.set(key, []);
        groups.get(key).push(item);
    });
    return [...groups.entries()];
}

module.exports = { timeZoneOf, viewFor, markerFor, groupInOrder, ANSI, painter, PLAIN, TYPE_GLYPHS };
