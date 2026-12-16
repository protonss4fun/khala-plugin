#!/usr/bin/env node
"use strict";

// HOW OFTEN IS THE SECRET ALERT RIGHT? Runs its rules over what the tools answered in this
// machine's own Claude Code sessions and writes a sample for a person to judge.
//
// What is written is the rule, the field, the file and the line with every secret masked: NEVER
// the value. The report stays on the machine (0600) and must not be committed: it names the
// files of whoever runs it.
//
// Usage: node scripts/measure-secret-rules.js <report.md> [--days 30] [--max 100] [--root <folder>] [--skip <regex>]
//   --skip: leaves out the transcripts that match, like the sessions that wrote the rules themselves
//   (their tests and docs are full of made-up secrets)
// Dev script (English only). Native modules only.

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const readline = require("node:readline");
const { findingsOf, locator, textOf } = require("../hooks/secret-alert");
const { findSecrets, maskSecrets } = require("../hooks/secret-rules");
const { DEFAULT_SECRET_OPTIONS } = require("../hooks/alert-settings");

const DAY_MS = 24 * 60 * 60 * 1000;
// The tools whose answers the hook reads (hooks/hooks.json).
const WATCHED = /^(?:Bash|Read|Grep|mcp__.*)$/;
const LINE_MAX = 160;

/** The transcripts under `root` changed since `since`, subagents' included. */
function transcriptsIn(root, since) {
    return fs
        .readdirSync(root, { recursive: true })
        .filter((name) => String(name).endsWith(".jsonl"))
        .map((name) => path.join(root, String(name)))
        .filter((file) => fs.statSync(file).mtimeMs >= since);
}

function parsed(line) {
    try {
        return JSON.parse(line);
    } catch {
        return null;
    }
}

/** The blocks of a transcript line, or []. */
function blocksOf(entry) {
    const content = entry && entry.message && entry.message.content;
    return Array.isArray(content) ? content.filter(Boolean) : [];
}

/**
 * The tool calls of one transcript, as the hook receives them.
 * @param {AsyncIterable<string>} lines
 * @returns {AsyncGenerator<{ tool_name: string, tool_input: object, tool_response: unknown, cwd: string }>}
 */
async function* callsOf(lines) {
    const open = new Map();
    for await (const line of lines) {
        if (!line.includes('"tool_use"') && !line.includes('"tool_result"')) continue;
        const entry = parsed(line);
        for (const block of blocksOf(entry)) {
            if (block.type === "tool_use" && WATCHED.test(block.name)) open.set(block.id, block);
            const call = block.type === "tool_result" && open.get(block.tool_use_id);
            if (!call) continue;
            open.delete(block.tool_use_id);
            yield { tool_name: call.name, tool_input: call.input, tool_response: block.content, cwd: entry.cwd || os.homedir() };
        }
    }
}

/** The line of the answer that holds the finding, masked. The same field may be in many files. */
function maskedLine(event, { ruleId, field, path: abs }, env) {
    const text = textOf([event.error, event.tool_response]);
    const placeOfLine = locator(event, text, event.cwd, env);
    const secret = findSecrets(text).find(({ rule, field: name, line: at }) => rule === ruleId && (!field || name === field) && placeOfLine(at).path === abs);
    const line = secret ? maskSecrets(text).split("\n")[secret.line - 1] || "" : "";
    const at = Math.max(0, line.indexOf("••••") - LINE_MAX / 2);
    return line.slice(at, at + LINE_MAX).trim();
}

/** Adds the findings of one call: the same line counts once, with how many calls showed it. */
function collect(found, event, env = {}) {
    for (const finding of findingsOf(event, event.cwd, env)) {
        if (!DEFAULT_SECRET_OPTIONS.includes(finding.option)) continue;
        const line = maskedLine(event, finding, env);
        const key = JSON.stringify([finding.ruleId, finding.field, finding.file, line]);
        const seen = found.get(key);
        if (seen) seen.times += 1;
        else found.set(key, { ...finding, times: 1, line });
    }
}

/** At most `max` findings, taking one of each rule in turn: a noisy rule does not hide the others. */
function sampleOf(findings, max) {
    const byRule = new Map();
    for (const finding of findings) byRule.set(finding.ruleId, [...(byRule.get(finding.ruleId) || []), finding]);
    const picked = [];
    for (let turn = 0; picked.length < Math.min(max, findings.length); turn += 1) {
        for (const own of byRule.values()) if (own[turn] && picked.length < max) picked.push(own[turn]);
    }
    return picked.sort((a, b) => a.ruleId.localeCompare(b.ruleId));
}

const cell = (value) => String(value || "").replace(/\|/g, "\\|").replace(/\s+/g, " ");

/** The report: one line per finding, with a column for whoever judges it. */
function reportOf(sample, { total, calls, sessions }) {
    return [
        `${sample.length} of ${total} findings, from ${calls} tool calls in ${sessions} transcripts.`,
        "",
        "| # | right? | rule | field | file | project | times | line, masked |",
        "|---|---|---|---|---|---|---|---|",
        ...sample.map((f, i) => `| ${i + 1} |  | ${[f.ruleId, f.field, f.file, f.projectId, f.times, f.line].map(cell).join(" | ")} |`),
        "",
    ].join("\n");
}

/**
 * Measures the transcripts of a folder.
 * @param {{ root: string, days: number, max: number, skip?: RegExp, now?: number }} options
 * @returns {Promise<string>} the report
 */
async function measure({ root, days, max, skip, now = Date.now() }) {
    const found = new Map();
    const transcripts = transcriptsIn(root, now - days * DAY_MS).filter((file) => !skip || !skip.test(fs.readFileSync(file, "utf8")));
    let calls = 0;
    for (const file of transcripts) {
        for await (const event of callsOf(readline.createInterface({ input: fs.createReadStream(file), crlfDelay: Infinity }))) {
            calls += 1;
            collect(found, event);
        }
    }
    const findings = [...found.values()];
    return reportOf(sampleOf(findings, max), { total: findings.length, calls, sessions: transcripts.length });
}

/** `--name value` of the command line, or the default. */
function optionOf(argv, name, fallback) {
    const at = argv.indexOf(`--${name}`);
    return at >= 0 && argv[at + 1] ? argv[at + 1] : fallback;
}

if (require.main === module) {
    const [target, ...argv] = process.argv.slice(2);
    if (!target || target.startsWith("--")) {
        process.stderr.write("usage: measure-secret-rules.js <report.md> [--days 30] [--max 100] [--root <folder>] [--skip <regex>]\n");
        process.exit(2);
    }
    const root = optionOf(argv, "root", path.join(os.homedir(), ".claude", "projects"));
    const skip = optionOf(argv, "skip", "");
    measure({ root, skip: skip ? new RegExp(skip) : undefined, days: Number(optionOf(argv, "days", 30)), max: Number(optionOf(argv, "max", 100)) }).then((report) => {
        fs.writeFileSync(target, report, { mode: 0o600 });
        process.stdout.write(`${report.split("\n")[0]}\n`);
    });
}

module.exports = { measure, callsOf, sampleOf };
