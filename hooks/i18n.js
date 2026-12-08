"use strict";

/**
 * User-facing text in English, Brazilian Portuguese and Spanish.
 *
 * Every message the plugin shows a person (hook output, script output, the text it hands the
 * model) lives in a catalog under `hooks/messages/`, with one entry per locale. Code calls
 * `translator(catalog, env)` once and then `t("key", { name: value })`.
 *
 * Locale: `KHALA_LANG` when set (`en`, `pt`, `pt-BR`, `es`…), else the POSIX locale (`LC_ALL`, then
 * `LC_MESSAGES`, then `LANG`) when it names Portuguese, English or Spanish, else English. `C` and `POSIX`
 * name no language and are skipped.
 *
 * Native modules only (hooks/ has no node_modules).
 */

const DEFAULT_LOCALE = "en";
const LOCALES = Object.freeze(["en", "pt-BR", "es"]);
const LOCALE_VARIABLES = Object.freeze(["LC_ALL", "LC_MESSAGES", "LANG"]);

/**
 * The supported locale a value names, or null when it names none (`fr_FR`, `C`, empty).
 * @param {unknown} value - `pt_BR.UTF-8`, `pt-BR`, `en_US`, `en`, `es_MX.UTF-8`, `es`…
 * @returns {("en"|"pt-BR"|"es"|null)}
 */
function localeOf(value) {
    const text = String(value || "").trim().toLowerCase();
    if (!text || text === "c" || text === "posix" || text.startsWith("c.")) return null;
    if (/^pt(?:[-_.@]|$)/.test(text)) return "pt-BR";
    if (/^en(?:[-_.@]|$)/.test(text)) return "en";
    if (/^es(?:[-_.@]|$)/.test(text)) return "es";
    return null;
}

/**
 * The locale for this process.
 * @param {object} [env=process.env]
 * @returns {("en"|"pt-BR"|"es")}
 */
function resolveLocale(env = process.env) {
    const explicit = localeOf(env.KHALA_LANG);
    if (explicit) return explicit;
    for (const name of LOCALE_VARIABLES) {
        const locale = localeOf(env[name]);
        if (locale) return locale;
    }
    return DEFAULT_LOCALE;
}

/** Replaces each `{name}` with `vars[name]`; a placeholder without a value stays as written. */
function interpolate(template, vars) {
    return template.replace(/\{([A-Za-z0-9_]+)\}/g, (match, name) =>
        Object.prototype.hasOwnProperty.call(vars, name) && vars[name] !== undefined && vars[name] !== null ? String(vars[name]) : match
    );
}

/**
 * One message in the given locale, falling back to English. A message is a string with
 * `{name}` placeholders or a function of the variables (for plurals).
 * @param {object} catalog - `{ en: { key: message }, "pt-BR": { key: message }, es: { key: message } }`
 * @param {string} locale
 * @param {string} key
 * @param {object} [vars]
 * @returns {string} the key itself when no locale has it (a missing entry is visible, not silent)
 */
function format(catalog, locale, key, vars = {}) {
    const entries = (catalog && catalog[locale]) || {};
    const fallback = (catalog && catalog[DEFAULT_LOCALE]) || {};
    const message = Object.prototype.hasOwnProperty.call(entries, key) ? entries[key] : fallback[key];
    if (typeof message === "function") return String(message(vars));
    if (typeof message === "string") return interpolate(message, vars);
    return key;
}

/**
 * A `t(key, vars)` bound to one catalog and the locale of `env`.
 * @param {object} catalog
 * @param {object} [env=process.env]
 * @returns {((key: string, vars?: object) => string) & { locale: string }}
 */
function translator(catalog, env = process.env) {
    const locale = resolveLocale(env);
    const t = (key, vars) => format(catalog, locale, key, vars);
    t.locale = locale;
    return t;
}

module.exports = { resolveLocale, localeOf, format, translator, interpolate, LOCALES, DEFAULT_LOCALE };
