#!/usr/bin/env node
"use strict";

// SECRET ALERT (PostToolUse and PostToolUseFailure of Bash, Read, Grep and MCP tools): a credential
// with a real value showed up in what a tool answered.
//
// The rules run here, on this machine (`secret-rules.js`). What leaves this process is the rule, the
// field name, the file and the line it was seen on with every secret masked: NEVER the value, not to the network, the disk, the audit trail or the
// notice. The person reads the notice at once; the org's admin gets an alert when the org turned the
// session alerts on and this person's findings may be sent (`alert-settings.js`).
//
// Once per session for each (rule, file, field), subagents included. Out of it: an option the org
// turned off, a place the team already marked as wrong, test files and example files.
//
// OFF BY DEFAULT: the org turns it on; `KHALA_SESSION_ALERTS` on the machine wins (`1` or `0`).
// It is no memory, so the memory control group gets it too.
// Silent without a credential, never throws, never blocks.
// Native modules only (the hooks/ directory has no node_modules).

const fs = require("fs");
const os = require("os");
const path = require("path");
const capture = require("./session-capture");
const files = require("./session-files");
const sessionRepos = require("./session-repos");
const sessionSeen = require("./session-seen");
const audit = require("./audit-log");
const { findSecrets, maskSecrets } = require("./secret-rules");
const { readAlertSettings, watchedByProject, alertsOn } = require("./alert-settings");
const { reportAlerts, secretNotice, withInstruction, MAX_FINDINGS } = require("./session-alerts");
const { cleanLine } = require("./sanitize");

const STATE_KIND = "secret-alert";
// What is read of one answer (characters), and how deep its JSON is followed.
const MAX_TEXT = 512 * 1024;
const MAX_DEPTH = 8;
// Secrets of one answer whose place is looked up.
const MAX_SECRETS = 500;
// A command may name many files: how many are looked into for the line, and how large.
const MAX_NAMED_FILES = 20;
const MAX_FILE_BYTES = 1024 * 1024;
const DIFF_FILE = /^\+\+\+ (?:b\/)?([^\t\n]+)/;
// The API's limits for the two names a finding carries.
const FIELD_MAX = 80;
const FILE_MAX = 300;
const SEEN_MAX = 300;
// What of a long line is cleaned before the mask: well past SEEN_MAX, so no secret is cut there.
const SEEN_READ = 4096;
// The person's home folder names them: `/Users/<name>`, `/home/<name>`, `C:\Users\<name>`.
const HOME_FOLDER = /(?<![\w.~-])(?:\/(?:Users|home)\/|[A-Za-z]:[\\/]Users[\\/])[^\\/\s"'`:]+/gi;

// A test or example file holds made-up values (the API's own pattern, plus the example files).
const TEST_FILE = /(?:^|[\\/])(?:tests?|__tests__|fixtures?|__fixtures__|mocks?|__mocks__)[\\/]|\.(?:test|spec)\.[a-z0-9]+$/i;
const EXAMPLE_FILE = /\.(?:example|sample|template|dist)(?:\.[a-z0-9]+)?$/i;
// `path:12:` of grep -n, `path-12-` of a context line, `path:` of grep without -n.
const LINE_PREFIXES = [/^([^\n:]{1,400}):\d{1,7}:/, /^([^\n]{1,400}?)-\d{1,7}-/, /^([^\s:]{1,400}):/];

const JVM_TEST_FILE = /(?:Tests?|IT)\.(?:java|kt)$/;

const isMadeUp = (file) => Boolean(file) && [TEST_FILE, JVM_TEST_FILE, EXAMPLE_FILE].some((re) => re.test(file));

// Code of a test, when the output does not say the file: what test frameworks write around a value.
const TEST_CODE =
    /@(?:Test|ParameterizedTest|BeforeEach|Mock|InjectMocks)\b|(?<![.\w])(?:describe|it|test)\(\s*["'`]|\b(?:beforeEach|afterEach|beforeAll)\(|\.mock(?:Resolved|Rejected|Return)|\b(?:jest|vi)\.(?:fn|mock|clearAllMocks)\b|\bassert(?:Equals|That)\(|\bdef test_\w/;
// A file that keeps an output says as little of where the line came from.
const OUTPUT_FILE = /\.(?:txt|log|out)$/i;
// Where another file or another command's output starts.
const OTHER_OUTPUT = /^\s*(?:={2,}|-{3,}|#{3,}|diff |\+\+\+ |["']use strict["']|import |package |(?:const|let|var) .*\brequire\()/;
// `NAME=value` is of an env or properties file, whatever is near it.
const ENV_LINE = /^\s*(?:export\s+)?[\w.-]+=/;
const NEAR_LINES = 10;

/** The lines from `start` on, in one direction, up to where another output starts. */
function nearLines(lines, start, step) {
    const near = [];
    for (let at = start + step; lines[at] !== undefined && near.length < NEAR_LINES && !OTHER_OUTPUT.test(lines[at]); at += step) near.push(lines[at]);
    return near;
}

const saysNoSource = (file) => !file || OUTPUT_FILE.test(file);

/** Is the line a text in the code of a test? */
function isInTestCode(lines, number) {
    const line = lines[number - 1] || "";
    if (ENV_LINE.test(line) || !/["'`]/.test(line)) return false;
    return [...nearLines(lines, number - 1, -1), line, ...nearLines(lines, number - 1, 1)].some((near) => TEST_CODE.test(near));
}

/** The parts of a tool's answer that may hold text: an image travels as base64. */
function childrenOf(node) {
    return Object.entries(node)
        .filter(([key]) => key !== "base64" && !(key === "data" && node.type))
        .map(([, child]) => child);
}

// eslint-disable-next-line no-control-regex -- what binary content has and text does not
const BINARY = /[\u0001-\u0008\u000e-\u001a\u001c-\u001f\ufffd]/;

/** The text as it is; one with NUL (`env -0`, a binary file in the middle of a `cat`) without its binary lines. */
function readable(text) {
    if (!text.includes("\0")) return text;
    return text
        .split(/[\0\n]/)
        .filter((line) => !BINARY.test(line))
        .join("\n");
}

/** Every text of a tool's answer, up to MAX_TEXT characters. Binary content is left out. */
function textOf(value) {
    const texts = [];
    let left = MAX_TEXT;
    const visit = (node, depth) => {
        if (left <= 0 || depth > MAX_DEPTH) return;
        if (typeof node === "string") {
            texts.push(readable(node.slice(0, left)));
            left -= node.length;
        }
        if (node && typeof node === "object") childrenOf(node).forEach((child) => visit(child, depth + 1));
    };
    visit(value, 0);
    return texts.join("\n");
}

/** The file a line of grep output names, when it exists in one of the folders; null otherwise. */
function fileOfLine(line, folders) {
    for (const prefix of LINE_PREFIXES) {
        const match = prefix.exec(line);
        const file = match && folders.map((folder) => path.resolve(folder, match[1])).find(sessionRepos.isFile);
        if (file) return file;
    }
    return null;
}

/** The text of a file; "" for one that is too large or gone. */
function contentOf(file) {
    try {
        return fs.statSync(file).size <= MAX_FILE_BYTES ? fs.readFileSync(file, "utf8") : "";
    } catch {
        return "";
    }
}

// `cat -n`, `nl` and Read number the lines.
const unnumbered = (line) => line.replace(/^\s*\d+\t/, "");
const bare = (line) => unnumbered(line).trim();

/** Which of the files holds each line. A line in a test and in the code is the code's. */
function holdersOf(named) {
    const read = named.slice(0, MAX_NAMED_FILES).sort((a, b) => Number(isMadeUp(b)) - Number(isMadeUp(a)));
    return new Map(read.flatMap((file) => contentOf(file).split("\n").map((line) => [bare(line), file])));
}

/**
 * Which file each line of a command's output came from: of the ones the command names, the one
 * that holds the line; else the only one named, unless its secrets are made up: the output may be
 * of something else (`cat a.test.js; printenv`).
 */
function outputFiles(command, cwd) {
    const named = sessionRepos.filesOfCommand(command, cwd);
    const only = named.length === 1 && !isMadeUp(named[0]) ? named[0] : null;
    const holders = holdersOf(named);
    return (line) => holders.get(bare(line)) || only;
}

/** The files of a diff, each with the line it starts at: `+++ b/src/a.js`. */
function diffFilesOf(lines, cwd) {
    return lines.flatMap((line, i) => {
        const header = DIFF_FILE.exec(unnumbered(line));
        return header ? [{ from: i + 1, file: path.resolve(cwd, header[1]) }] : [];
    });
}

/** The file of the diff that a line belongs to; null outside one. */
function fileOfDiff(line, number, diffFiles) {
    if (diffFiles.length === 0 || !/^[-+ ]/.test(unnumbered(line))) return null;
    const last = diffFiles.filter(({ from }) => from < number).pop();
    return last ? last.file : null;
}

/** The file the call itself names: the one Read opened, the one Grep searched. */
function fileOfCall({ tool_name: tool, tool_input: input }, cwd) {
    const { file_path: file, path: searched } = input || {};
    const given = { Read: file, Grep: searched }[tool];
    const target = typeof given === "string" && given ? path.resolve(cwd, given) : null;
    // What Grep searched may be a folder.
    return target && (tool === "Read" || sessionRepos.isFile(target)) ? target : null;
}

/**
 * The name of a file and its project. A file outside the session's folder gives only its name: the
 * rest of the path is the person's machine.
 */
function placeOf(abs, root, env) {
    if (!abs || !files.toRelative(abs, root)) return { file: abs && path.basename(abs), projectId: capture.resolveProjectId(root, env) };
    const { projectId, rel } = sessionRepos.projectOfFile(abs, root, env);
    return { file: rel, projectId };
}

/**
 * Where each line of a tool's answer comes from. The answer may hold thousands of secrets, so each
 * file is looked up once.
 * @param {object} event
 * @param {string} text - what `textOf` read of the answer
 * @param {string} root - the session's folder
 * @param {object} [env=process.env]
 * @returns {(line: number) => { file: (string|null), projectId: string, path: (string|null) }}
 */
function locator(event, text, root, env = process.env) {
    const cwd = event.cwd || root;
    const lines = text.split("\n");
    const isCommand = event.tool_name === "Bash";
    const called = fileOfCall(event, cwd);
    // `cd core && grep -rn x src`: the paths follow the cd.
    const folders = isCommand ? sessionRepos.commandPaths((event.tool_input || {}).command, cwd) : [cwd];
    const fileOfOutput = isCommand ? outputFiles((event.tool_input || {}).command, cwd) : () => called;
    // A diff is also read from a file that holds it.
    const diffFiles = isCommand || /\.(?:diff|patch)$/.test(called || "") ? diffFilesOf(lines, cwd) : [];
    const places = new Map();
    const fileOf = (text, number) => {
        if (event.tool_name === "Read") return fileOfDiff(text, number, diffFiles) || called;
        return fileOfLine(text, folders) || fileOfDiff(text, number, diffFiles) || fileOfOutput(text);
    };
    return (line) => {
        const abs = fileOf(lines[line - 1] || "", line);
        if (!places.has(abs)) places.set(abs, { ...placeOf(abs, root, env), path: abs });
        return places.get(abs);
    };
}

/** A name that goes out: masked (it may hold a secret itself), in one line and within the limit. */
function safeName(value, max) {
    return value ? cleanLine(maskSecrets(value), max) || null : null;
}

/**
 * The line as it is in the file, every secret masked: without the numbers of `cat -n` and Read, and
 * without the `path:12:` of grep when that path is the file (`file` already says where).
 */
function seenOf(text, abs) {
    // Color codes and invisible characters go before the mask: one in the middle of a secret would hide it.
    const line = cleanLine(unnumbered(text), SEEN_READ);
    const name = abs && path.basename(abs);
    const prefix = name && LINE_PREFIXES.map((re) => re.exec(line)).find((match) => match && path.basename(match[1]) === name);
    const home = os.homedir();
    const rest = prefix ? line.slice(prefix[0].length) : line;
    const bare = (home.length > 1 ? rest.split(home).join("~") : rest).replace(HOME_FOLDER, "~");
    return safeName(bare.trim(), SEEN_MAX);
}

/** The text of the answer and the secrets in it. */
function secretsIn(event) {
    // Some agents hand over a failed command's stderr as the error and its stdout as the answer.
    const text = textOf([event.error, event.tool_response]);
    return { text, secrets: findSecrets(text).slice(0, MAX_SECRETS) };
}

/** The secrets of the answer, each with its place, without repeats. */
function findingsOf(event, root, env, { text, secrets } = secretsIn(event)) {
    if (secrets.length === 0) return [];
    const placeOfLine = locator(event, text, root, env);
    const lines = text.split("\n");
    const source = event.tool_name === "Bash" ? "command" : "tool";
    const found = new Map();
    for (const { rule, option, field, line } of secrets) {
        const { file, projectId, path: abs } = placeOfLine(line);
        const names = { field: safeName(field, FIELD_MAX), file: safeName(file, FILE_MAX), seen: seenOf(lines[line - 1] || "", abs) };
        const finding = { origin: "rule", category: "secret", severity: "high", option, ruleId: rule, ...names, projectId, source, path: abs };
        // A file outside the session's folder has only its name in `file`: its folders count here.
        if (!isMadeUp(abs ? path.relative(root, abs) : file) && !(saysNoSource(file) && isInTestCode(lines, line))) found.set(keyOf(finding), finding);
    }
    return [...found.values()];
}

const keyOf = ({ ruleId, file, field, projectId }) => JSON.stringify([ruleId, file, field, projectId]);

/** Without what this session already told: it asks nothing of the API again, nor takes the place of a new one. */
function notTold(findings, sessionId, stateOpts) {
    const told = sessionSeen.loadCounts(sessionId, STATE_KIND, stateOpts);
    return findings.filter((finding) => !Object.hasOwn(told, keyOf(finding)));
}

/** Only the findings this session has not told yet. The file is kept for the distillation (distill-alerts.js), on this machine only. The count is atomic: of two hooks in parallel, one tells. */
function firstTime(findings, sessionId, stateOpts) {
    return findings.filter((finding) => sessionSeen.bumpCount(sessionId, STATE_KIND, keyOf(finding), { path: finding.path }, stateOpts) === 1);
}

/** What goes in this notice. Over the limit, the rest is not marked as told: the next answer that shows it tells it. */
function toTellNow(groups, sessionId, stateOpts) {
    let left = MAX_FINDINGS;
    const fresh = [];
    for (const group of groups) {
        const findings = firstTime(group.findings.slice(0, left), sessionId, stateOpts);
        left -= findings.length;
        if (findings.length > 0) fresh.push({ ...group, findings });
    }
    return fresh;
}

/** Sends what may be sent and answers with the notice. */
async function tell(groups, { event, auth, env, out, deps }) {
    const trail = (fields) => (deps.audit || ((entry) => audit.record(entry, env)))({ hook: "secret-alert", session: event.session_id, ...fields });
    const told = await Promise.all(
        groups.map(({ projectId, settings, findings }) =>
            reportAlerts({ auth, projectId, sessionId: event.session_id, findings, settings }, { send: deps.send, store: deps.store, trail: (fields) => trail({ step: "send", ...fields }) })
        )
    );
    const findings = groups.flatMap((group) => group.findings);
    const notice = secretNotice(findings, { notified: told.every(Boolean), env });
    trail({ step: "notice", outcome: "shown", count: findings.length });
    const hookSpecificOutput = { hookEventName: event.hook_event_name || "PostToolUse", additionalContext: withInstruction(notice) };
    out.write(`${JSON.stringify({ systemMessage: notice, hookSpecificOutput })}\n`);
}

/**
 * Entry point. Never throws.
 * @param {object} [env=process.env]
 * @param {{ write: Function }} [out=process.stdout]
 * @param {object} [deps] - `input`, `settings`, `refreshAlertSettings`, `send`, `store`, `audit`, `stateDir` (tests)
 * @returns {Promise<void>}
 */
async function run(env = process.env, out = process.stdout, deps = {}) {
    if (capture.isInsideDistill(env) || env.KHALA_SESSION_ALERTS === "0") return;
    const auth = capture.resolveAuth(env);
    if (!auth) return;
    try {
        const event = JSON.parse(typeof deps.input === "string" ? deps.input : await capture.readStdin(process.stdin));
        // Almost every answer has none: they end here, before git is asked which project this is.
        const answer = secretsIn(event);
        if (answer.secrets.length === 0) return;
        const root = path.resolve(files.projectRoot(event, env) || ".");
        const projectId = capture.resolveProjectId(root, env);
        const settings = readAlertSettings(auth, projectId, env, { store: deps.store });
        if (!alertsOn(settings, env)) return;
        const stateOpts = { dir: deps.stateDir };
        const found = notTold(findingsOf(event, root, env, answer), event.session_id, stateOpts);
        const groups = await watchedByProject(found, { auth, env, home: { projectId, settings }, refresh: deps.refreshAlertSettings, store: deps.store });
        const fresh = toTellNow(groups, event.session_id, stateOpts);
        if (fresh.length > 0) await tell(fresh, { event, auth, env, out, deps });
    } catch {
        // Silence: the tool's answer never gets worse because of an alert.
    }
}

module.exports = { run, textOf, locator, findingsOf, placeOf, safeName, STATE_KIND, FILE_MAX, SEEN_MAX };

if (require.main === module) {
    capture.loadEnvFallback(process.env);
    run().catch(() => undefined);
}
