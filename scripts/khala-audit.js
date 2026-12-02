#!/usr/bin/env node
"use strict";

// Audit trail reader (Khala), behind /khala:audit. Prints the newest steps of the capture path
// (`hooks/audit-log.js`): when a session's memory did not reach Khala, each line says at which
// step and why — the local `claude -p`, the ingest, or the server fallback — and whether the server
// counted each saving of the read gate.
//
// Usage:
//   node scripts/khala-audit.js        # the last 30 steps
//   node scripts/khala-audit.js 100    # the last 100 (up to MAX_LIMIT)
//
// Reads only `~/.khala/audit.log` (and its rotated copy). No network. The settings files are read
// (like the hooks do) only so `KHALA_AUDIT=0` written there shows as "off".
// Text for a person comes from `hooks/messages/khala-audit.js`.

const audit = require("../hooks/audit-log");
const envFallback = require("../hooks/env-fallback");
const { translator } = require("../hooks/i18n");
const messages = require("../hooks/messages/khala-audit");

const DEFAULT_LIMIT = 30;
const MAX_LIMIT = 200;
// The columns of a line, in order, after the time.
const COLUMNS = ["hook", "step", "outcome", "session", "project", "status", "count", "ms", "reason"];

/** `"30"` → 30; empty → the default; anything else → null. */
function parseLimit(arg) {
    const text = String(arg || "").trim();
    if (!text) return DEFAULT_LIMIT;
    if (!/^\d+$/.test(text)) return null;
    const limit = Number(text);
    return limit >= 1 && limit <= MAX_LIMIT ? limit : null;
}

/** Two digits. */
const pad = (n) => String(n).padStart(2, "0");

/** ISO time → `YYYY-MM-DD HH:MM:SS` in the machine's zone (`TZ`); the raw text when it does not parse. */
function localTime(iso) {
    const date = new Date(iso);
    if (Number.isNaN(date.getTime())) return String(iso || "?");
    const day = `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
    return `${day} ${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}

/** One entry as one line: the time, then the fields it has, `ms` and `status` labelled. */
function formatEntry(entry) {
    const cells = COLUMNS.filter((key) => entry[key] !== undefined && entry[key] !== "").map((key) => {
        if (key === "ms") return `${entry.ms}ms`;
        if (key === "status") return `http ${entry.status}`;
        if (key === "count") return `n=${entry.count}`;
        return String(entry[key]);
    });
    return [localTime(entry.ts), ...cells].join("  ");
}

/**
 * Testable entry point.
 * @param {object} params
 * @param {string} [params.arg] - how many steps to show
 * @param {object} [params.env=process.env]
 * @param {{ write: Function }} [params.out=process.stdout]
 * @returns {number} the exit code
 */
function run({ arg, env = envFallback.loadEnvFallback({ ...process.env }), out = process.stdout } = {}) {
    const t = translator(messages, env);
    const limit = parseLimit(arg);
    if (limit === null) {
        out.write(`${t("invalidArgument", { arg: String(arg), max: MAX_LIMIT })}\n`);
        return 1;
    }
    const file = audit.auditPath(env);
    const entries = audit.readRecent(limit, env);
    const notes = env.KHALA_AUDIT === "0" ? [t("disabled")] : [];
    if (entries.length === 0) {
        out.write(`${[t("empty", { file }), ...notes].join("\n")}\n`);
        return 0;
    }
    out.write(`${[t("header", { count: entries.length, file }), ...entries.map(formatEntry), ...notes].join("\n")}\n`);
    return 0;
}

module.exports = { run, parseLimit, formatEntry, DEFAULT_LIMIT, MAX_LIMIT };

if (require.main === module) {
    process.exitCode = run({ arg: process.argv[2] });
}
