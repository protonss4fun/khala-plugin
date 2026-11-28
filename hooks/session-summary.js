"use strict";

// The session-start digest as TEXT: the timeline (shared by the model and the person), the
// console summary (terminal) and the two-line summary (desktop app, phone, extensions).
// Every string the person reads comes from `hooks/messages/session-start.js`, in the locale of the
// `env` the caller passes.

const { viewFor, markerFor, groupInOrder, ANSI, painter, PLAIN } = require("./session-view");
const { STALE } = require("./freshness");

// Prefix of the project sub-header (grouping inside each date).
const PROJECT_BULLET = "▸";

// Token estimate of the summary: measured on 2026-10-18, a 2,527-character context cost ~720
// tokens (Portuguese with glyphs yields ~3.5 characters per token, not English's 4).
const CHARS_PER_TOKEN = 3.5;

// Width of the summary's label column ("Carregado" is the longest).
const SUMMARY_LABEL_WIDTH = 9;

// Width of the rule under the console header.
const RULE_WIDTH = 60;

/** One summary line: aligned (dim) label + value. */
const summaryLine = (paint, label, value) => `${paint(ANSI.dim, label.padEnd(SUMMARY_LABEL_WIDTH))}  ${value}`;

/** Projects by observation count, largest first: "khala 10 · my-app 5". */
function formatProjects(observations, view) {
    return groupInOrder(observations, (obs) => obs.projectId || view.t("noProject"))
        .map(([project, items]) => [project, items.length])
        .sort((a, b) => b[1] - a[1])
        .map(([project, count]) => `${project} ${count}`)
        .join(" · ");
}

/** The file that heads the observation ("" without a file) and how many others it cites. */
function fileHead(obs) {
    const files = Array.isArray(obs.files) ? obs.files : [];
    return { head: files[0] || "", more: Math.max(files.length - 1, 0) };
}

/** One observation line: number, time (only when it changes), glyph, label, title and cost. */
function itemLine(obs, ctx) {
    const { view } = ctx;
    const time = view.time(obs.createdAt);
    const shownTime = time === ctx.lastTime ? " ".repeat(time.length) : ctx.paint(ANSI.dim, time);
    ctx.lastTime = time;
    const kind = ctx.paint(ANSI.yellow, `${markerFor(obs.type)} ${view.typeLabel(obs.type).padEnd(ctx.labelWidth)}`);
    const cost = ctx.showTokens && obs.tokens ? `  ${ctx.paint(ANSI.dim, `(~${view.number(obs.tokens)}t)`)}` : "";
    // Discreet marker: a cited file changed later (or is gone) — the model did not get this item.
    const stale = ctx.stale.has(obs) ? `  ${ctx.paint(ANSI.dim, view.t("staleMark"))}` : "";
    return `${ctx.indent}#${String(ctx.index).padEnd(ctx.indexWidth)} ${shownTime}  ${kind}  ${obs.title || view.t("untitled")}${cost}${stale}`;
}

/** Session header (the request) when the session changes — claude-mem's `#S` line. */
function sessionLines(obs, ctx) {
    const key = obs.sessionId || obs.request || "";
    if (!obs.request || key === ctx.lastSession) return [];
    ctx.lastSession = key;
    ctx.lastFile = null;
    return [`    ${ctx.paint(ANSI.yellow, `» ${obs.request}`)}`];
}

/** File header when the file changes (only in a project that has files). */
function fileLines(obs, ctx, withFiles) {
    if (!withFiles) return [];
    const { head, more } = fileHead(obs);
    if (head === ctx.lastFile) return [];
    ctx.lastFile = head;
    const extra = more > 0 ? ` +${more}` : "";
    return [`${ctx.fileIndent}${ctx.paint(ANSI.dim, `${head || ctx.view.t("general")}${extra}`)}`];
}

/** The lines of one project inside a date. */
function projectLines(project, items, ctx) {
    const withFiles = items.some((obs) => fileHead(obs).head);
    const lines = [`  ${ctx.paint(ANSI.bold, `${PROJECT_BULLET} ${project || ctx.view.t("noProject")}`)}`];
    items.forEach((obs) => {
        const inSession = Boolean(obs.request);
        ctx.fileIndent = inSession ? "      " : "    ";
        ctx.indent = ctx.fileIndent + (withFiles ? "  " : "");
        ctx.index += 1;
        lines.push(...sessionLines(obs, ctx), ...fileLines(obs, ctx, withFiles), itemLine(obs, ctx));
    });
    return lines;
}

/**
 * The timeline (legend + date → project → session request → file → items); "" when empty.
 * The same function serves the model (English, no color, no per-item cost) and the person.
 * @param {Array} items
 * @param {{ paint?: Function, showTokens?: boolean, stale?: Set<object>, env?: object }} [options]
 *   `stale`: items to mark as stale; `env`: where the locale comes from (default `process.env`)
 * @returns {string}
 */
function formatTimeline(items, { paint = PLAIN, showTokens = false, stale = new Set(), env = process.env } = {}) {
    const observations = Array.isArray(items) ? items : [];
    if (observations.length === 0) return "";
    const view = viewFor(env);
    const presentTypes = groupInOrder(observations, (obs) => obs.type).map(([type]) => type);
    const legend = view.legend(presentTypes);
    const lines = legend ? [paint(ANSI.dim, legend)] : [];
    // Type labels align to the widest one present (a "columned" timeline).
    const labelWidth = presentTypes.reduce((max, type) => Math.max(max, view.typeLabel(type).length), 0);
    // Numbers align too: with 18 items, "#1 " gains a space to line up with "#10".
    const indexWidth = String(observations.length).length;
    const ctx = { view, paint, showTokens, stale, labelWidth, indexWidth, index: 0, lastTime: null, lastSession: null, lastFile: null };

    groupInOrder(observations, (obs) => view.dateLong(obs.createdAt)).forEach(([dateLabel, dateItems]) => {
        if (lines.length > 0) lines.push("");
        lines.push(paint(ANSI.bold + ANSI.cyan, dateLabel));
        ctx.lastTime = null;
        groupInOrder(dateItems, (obs) => obs.projectId || "").forEach(([projectId, projItems]) => {
            ctx.lastSession = null;
            ctx.lastFile = null;
            lines.push(...projectLines(projectId, projItems, ctx));
        });
    });
    return lines.join("\n");
}

/** The measured freshness counts for the "Loaded" line; without a classification, nothing. */
function freshnessCounts(freshness, view) {
    if (!freshness || !freshness.counts) return [];
    const { fresh, stale, unverifiable } = freshness.counts;
    const part = (n) => ({ n, formatted: view.number(n) });
    return [view.t("freshCount", part(fresh)), view.t("staleCount", part(stale)), view.t("unverifiableCount", part(unverifiable))];
}

/** The items classified as stale (for the timeline marker). */
function staleSet(freshness) {
    if (!freshness || !freshness.statuses) return new Set();
    return new Set([...freshness.statuses].filter(([, status]) => status === STALE).map(([obs]) => obs));
}

/** The tokens the model context costs, as the summary states them. */
const estimateTokens = (injectedChars) => Math.ceil(injectedChars / CHARS_PER_TOKEN);

/**
 * The summary the PERSON sees in the console — for the PROJECT where the session opened, at
 * claude-mem's level: header, how to search for more, and the whole timeline with each session's
 * request, the files and the cost of reading each observation. Measured facts only.
 *
 * Until 2026-10-19 it said "Your savings: 971,800 tokens (58% reduction from reuse)" and summed
 * the whole team. The saving was a FIXED 600 tokens per returned source, never measured; the
 * "investment" was what Khala DELIVERED (a cost); and the 10/16–10/18 benchmark found no saving at
 * all. A number our own measurement contradicts does not go back on the screen.
 * @param {Array} observations
 * @param {number} injectedChars - size of the context that goes to the model
 * @param {string} [projectId] - the session's project; empty = team memory
 * @param {{ color?: boolean, now?: Date, freshness?: object, offline?: { savedAt?: string }, env?: object }} [options]
 *   `color: false` when the environment asks for NO_COLOR; `freshness` = the `classifyFreshness` result
 *   (measured counts); `offline` = the local copy's date when the API is down
 * @returns {string}
 */
function formatSummary(observations, injectedChars, projectId, { color = true, now = new Date(), freshness, offline, env = process.env } = {}) {
    const view = viewFor(env);
    const { t } = view;
    const paint = painter(color);
    const items = Array.isArray(observations) ? observations : [];
    const scope = projectId ? `[${projectId}]` : `[${t("scopeTeam")}]`;
    const header = [paint(ANSI.bold + ANSI.cyan, t("header", { scope, stamp: view.stamp(now) })), paint(ANSI.gray, "─".repeat(RULE_WIDTH))];
    // API down: the person must know that what they see is the saved copy, and from when.
    if (offline && offline.savedAt) {
        header.push(paint(ANSI.yellow, t("offlineBanner", { date: view.dateLong(offline.savedAt), time: view.time(offline.savedAt) })));
    }
    if (items.length === 0) return [...header, paint(ANSI.dim, t(projectId ? "emptyProject" : "emptyTeam"))].join("\n");
    const count = paint(ANSI.bold, t("observations", { n: items.length, formatted: view.number(items.length) }));
    // Nothing went to the model: say so, instead of estimating tokens of a text that does not exist.
    const cost =
        injectedChars > 0
            ? paint(ANSI.green, t("tokensInContext", { formatted: view.number(estimateTokens(injectedChars)) }))
            : paint(ANSI.dim, t("nothingToModel"));
    const lines = [...header, summaryLine(paint, t("labelLoaded"), [count, ...freshnessCounts(freshness, view), cost].join(" · "))];
    // Without a project (session outside a repo) the list mixes projects — then say which.
    if (!projectId) lines.push(summaryLine(paint, t("labelProjects"), formatProjects(items, view)));
    lines.push(
        summaryLine(paint, t("labelSearch"), paint(ANSI.dim, t("searchHint"))),
        "",
        formatTimeline(items, { paint, showTokens: true, stale: staleSet(freshness), env })
    );
    return lines.join("\n");
}

// Outside the terminal (desktop app, a phone mirroring the session, extensions) every line of the
// `systemMessage` becomes a "SessionStart says:" balloon — the rule, columns and timeline turn
// into noise. There the summary fits in two lines. Only `cli` (or nothing: hook run by hand) is a
// terminal.
const TERMINAL_ENTRYPOINTS = new Set(["", "cli"]);

// How many recent titles the app summary shows, and the length cap of each.
const APP_RECENT_ITEMS = 3;
const APP_TITLE_MAX = 60;

/** Does the session run in a terminal? Decided by the session process's `CLAUDE_CODE_ENTRYPOINT`. */
function isTerminal(env) {
    return TERMINAL_ENTRYPOINTS.has(String((env && env.CLAUDE_CODE_ENTRYPOINT) || "").trim());
}

/** Short title for the app: cut at `APP_TITLE_MAX` with an ellipsis. */
function shortTitle(obs, view) {
    // A line break in the title (the distillation is an LLM) would become an extra balloon in the app: it becomes a space.
    const title = String(obs.title || view.t("untitled")).replace(/\s+/g, " ").trim();
    return title.length > APP_TITLE_MAX ? `${title.slice(0, APP_TITLE_MAX - 1).trimEnd()}…` : title;
}

/** Most recent first (a tie keeps the server's order). */
function mostRecent(items, max) {
    return items
        .map((obs, i) => ({ obs, i, t: new Date(obs.createdAt).getTime() || 0 }))
        .sort((a, b) => b.t - a.t || a.i - b.i)
        .slice(0, max)
        .map(({ obs }) => obs);
}

/** "offline, local copy from 2026-10-19 12:00"; an unreadable date loses only the date, never the output. */
function offlineNote(savedAt, view) {
    const date = new Date(savedAt);
    return Number.isNaN(date.getTime()) ? view.t("appOfflineNoDate") : view.t("appOffline", { stamp: view.stamp(date) });
}

/** Count, stale ones (only when there are any) and what went to the model — line 1 of the app summary. */
function appCounts(count, injectedChars, freshness, view) {
    const parts = [view.t("observations", { n: count, formatted: view.number(count) })];
    const stale = freshness && freshness.counts ? freshness.counts.stale : 0;
    if (stale > 0) parts.push(view.t("staleCount", { n: stale, formatted: view.number(stale) }));
    parts.push(injectedChars > 0 ? view.t("tokensInContext", { formatted: view.number(estimateTokens(injectedChars)) }) : view.t("nothingShort"));
    return parts;
}

/**
 * The person's summary OUTSIDE the terminal: two lines at most, plain text, no rule or columns.
 * Line 1: scope, count, the stale ones (only when there are any), what went to the model and,
 * with the API down, the local copy's date. Line 2: the most recent titles.
 * @param {Array} observations
 * @param {number} injectedChars
 * @param {string} [projectId]
 * @param {{ freshness?: object, offline?: { savedAt?: string }, env?: object }} [options]
 * @returns {string}
 */
function formatAppSummary(observations, injectedChars, projectId, { freshness, offline, env = process.env } = {}) {
    const view = viewFor(env);
    const items = Array.isArray(observations) ? observations : [];
    const parts = [`Khala · ${projectId || view.t("scopeTeam")}`];
    if (offline && offline.savedAt) parts.push(offlineNote(offline.savedAt, view));
    if (items.length === 0) {
        parts.push(view.t(projectId ? "appEmptyProject" : "appEmptyTeam"));
        return parts.join(" · ");
    }
    parts.push(...appCounts(items.length, injectedChars, freshness, view));
    const titles = mostRecent(items, APP_RECENT_ITEMS).map((obs) => shortTitle(obs, view));
    return [parts.join(" · "), view.t("recent", { titles: titles.join(" · ") })].join("\n");
}

module.exports = { formatTimeline, formatSummary, formatAppSummary, isTerminal, mostRecent, CHARS_PER_TOKEN };
