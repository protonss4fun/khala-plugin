"use strict";

// ERROR SIGNATURE — what identifies "the same failure" across sessions and machines.
//
// A failure's raw message carries what changes every time: the machine's absolute path, the line
// and column, the time, ids and durations. Strip those and what remains is what the failure IS —
// and two occurrences of the same problem get the same text and the same hash. It is the key of
// the repeated-error recall (`error-recall.js`) and of what the distillation records
// (`session-distill.js`).
//
// BEST-EFFORT, not a guarantee: the normalization and the credential redaction below are
// heuristics over free text. They err on the side of redacting too much, but a secret in a format
// no rule anticipates can still get through, and two spellings of the same failure can still hash
// differently. Treat the output as "probably safe and probably stable", never as proof of either.
//
// No LLM, no network. Native modules only (the hooks/ directory has no node_modules).

const crypto = require("crypto");

// Cap on the normalized text: the start of the error is what identifies it; the rest is stack and noise.
const MAX_NORMALIZED_CHARS = 600;
// Cap on the regex INPUT. Some of them (long token, block key) cost O(n²) on a huge line with no
// break; 8 KB keeps the worst case at tens of ms, well below the hook's 5 s.
const MAX_INPUT_CHARS = 8000;

/** Cuts at `max` without leaving a piece of a word at the end (a cut secret would escape redaction). */
function clip(text, max) {
    return text.length > max ? text.slice(0, max).replace(/\S*$/, "") : text;
}

// Order matters: the more specific goes first (a path contains numbers; an ISO time contains
// digits that the id rule would catch).
// Credentials go BEFORE everything: the normalized text goes to the session state (disk), to the
// Khala search and to the distiller prompt. A `git`/`curl` that echoes the credential must not
// carry it to any of those places.
//
// STRUCTURAL rule, not a list of formats: a list of prefixes always misses one. So (1) after a
// sensitive name followed by `:`/`=` the REST OF THE LINE goes; (2) a credential header goes
// whole; (3) any long token with letters AND digits goes, whether or not the format is known.
// It errs on the side of redacting too much — the signature stays stable, just less readable.
// The Portuguese names (`senha`, `CPF`, `CNPJ`) stay on purpose: error output from Brazilian
// projects echoes them, and a rule must keep redacting them.
const REDACTED = "<redacted>";
const SENSITIVE_NAME = "[A-Za-z0-9_.-]*(?:pass(?:word|wd)?|pwd|senha|secret|token|api[_-]?key|access[_-]?key|private[_-]?key|credential)[A-Za-z0-9_.-]*";
const SECRET_RULES = [
    // user:password@host in a URL (the user may be empty: redis://:senha@host)
    [/([a-z][a-z0-9+.-]*:\/\/)[^\s/@:]*:[^\s/@]+@/gi, `$1${REDACTED}@`],
    // …and without a scheme (`app:senha@db.internal`, common in a connection message)
    [/(?<=^|[\s'"(=])[^\s'"/@:]+:[^\s/@]+@(?=[A-Za-z0-9])/g, `${REDACTED}@`],
    // password/token flag with a space or `=` (--password x, --token=x) and -p<password> glued on (mysql)
    [/(--?(?:password|passwd|pass|token|secret|api-?key|apikey|auth)\b)(?:\s+|=)\S+/gi, `$1 ${REDACTED}`],
    [/(\s-p)(?=\S)\S+/g, `$1${REDACTED}`],
    // credential header: the whole value, to the end of the line
    [/\b(proxy-authorization|authorization|x-api-key|api-key|cookie|set-cookie)\b\s*[:=]?[^\S\n]*[^\n]*/gi, `$1: ${REDACTED}`],
    // SENSITIVE_NAME = value (quoted or not, several words) → to the end of the line
    // (the value may start on the next line: `password:\n<password>`)
    // (a quoted key, as in JSON `{"password":"x"}`, may close its quote before the separator)
    [new RegExp(`\\b(${SENSITIVE_NAME})["']?\\s*[:=][^\\S\\n]*(?:\\n[^\\n]*|[^\\n]*)`, "gi"), `$1=${REDACTED}`],
    // signed-URL and query-string credentials (?sig=…, &signature=…, X-Amz-Signature=…, &key=…)
    [/([?&](?:sig|signature|x-amz-signature|x-amz-credential|key|access_token|code)=)[^&\s#]+/gi, `$1${REDACTED}`],
    // password/key name followed by the value with only a space (`password hunter2`): the next word.
    // Exact names — `pass` alone would match `passed`/`passing` in test summaries.
    [/\b(pass(?:word|wd|phrase)|senha|secret|api[_-]?key|access[_-]?key|private[_-]?key)\b[^\S\n]+\S+/gi, `$1 ${REDACTED}`],
    // Bearer/Basic/Token <value> outside a header
    [/\b(Bearer|Basic|Token)\s+[A-Za-z0-9._~+/=-]+/gi, `$1 ${REDACTED}`],
    // keys with a known prefix, even short ones (Khala, Heimdall, Anthropic/OpenAI, GitHub, AWS, Slack)
    [/\b(?:p4f_(?:live|test)|hk_(?:live|test))_[A-Za-z0-9_]+/g, REDACTED],
    [/\bsk-[A-Za-z0-9_/+=-]{3,}/g, REDACTED],
    [/\b(?:sk|rk|pk)_(?:live|test)_[A-Za-z0-9]+/g, REDACTED],
    // JWT, even a short one (three base64url segments starting with eyJ)
    [/\beyJ[A-Za-z0-9_-]*\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]*/g, REDACTED],
    [/\bgh[pousr]_[A-Za-z0-9]{6,}/g, REDACTED],
    [/\bAKIA[0-9A-Z]{12,}/g, REDACTED],
    [/\bxox[abprs]-[A-Za-z0-9-]+/g, REDACTED],
    // personal data that error output often echoes: e-mail, CPF and CNPJ
    [/\b[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}\b/g, REDACTED],
    [/\b\d{3}\.\d{3}\.\d{3}-\d{2}\b/g, REDACTED],
    // an unformatted CPF (11 digits) named as one; a bare 11-digit number is too common to redact
    [/\b(cpf)\b([^\S\n]*[:=#]?[^\S\n]*)\d{11}\b/gi, `$1$2${REDACTED}`],
    [/\b\d{2}\.\d{3}\.\d{3}\/\d{4}-\d{2}\b/g, REDACTED],
    // any long token (24+) with letters and digits: base64, JWT, a key of unknown format
    [/\b(?=[A-Za-z0-9_+/=]*\d)(?=[A-Za-z0-9_+/=]*[A-Za-z])[A-Za-z0-9_+/=]{24,}/g, REDACTED],
];

const RULES = [
    ...SECRET_RULES,
    // ISO-8601 time and a bare time (21:37:06, 21:37:06.123)
    [/\b\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?/g, "<ts>"],
    [/\b\d{2}:\d{2}:\d{2}(?:\.\d+)?\b/g, "<ts>"],
    // absolute path (Unix or Windows) → only the file name, without line/column
    // (only at the start of a "token": after a space, quote, parenthesis or `=` — never inside a
    // URL such as `https://host/a/b`, which is not a machine path)
    [/(?<=^|[\s'"`(=])(?:[A-Za-z]:\\|\/)(?:[^\s'"`():,\\/]+[\\/]+)+([^\s'"`():,\\/]+?)(?::\d+)+(?=[\s'"`),]|$)/g, "$1"],
    [/(?<=^|[\s'"`(=])(?:[A-Za-z]:\\|\/)(?:[^\s'"`():,\\/]+[\\/]+)+([^\s'"`():,\\/]+)/g, "$1"],
    // line:column left over on a relative name (x.js:42:7)
    [/(\.[A-Za-z0-9]+)(?::\d+)+\b/g, "$1"],
    // uuid and long hexadecimal id (commit, hash, request id)
    [/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, "<id>"],
    [/\b[0-9a-f]{12,}\b/gi, "<id>"],
    // hyphenated block key (after the uuid, which has the same format and becomes <id>) (ABCD-1234-EFGH-5678): 3+ blocks, letters and digits
    [/\b(?=[A-Za-z0-9-]*\d)(?=[A-Za-z0-9-]*[A-Za-z])[A-Za-z0-9]{4,}(?:-[A-Za-z0-9]{4,}){2,}\b/g, REDACTED],
    // duration (1203 ms, 4.2s)
    [/\b\d+(?:\.\d+)?\s?(?:ms|s|sec|seconds)\b/g, "<dur>"],
];

/**
 * The error without what changes on every occurrence, on a single line, up to `MAX_NORMALIZED_CHARS`.
 * @param {unknown} text - the raw message (`error` of the PostToolUseFailure)
 * @returns {string} "" when there is no usable text
 */
function normalizeError(text) {
    if (typeof text !== "string") return "";
    let out = clip(text, MAX_INPUT_CHARS);
    for (const [pattern, replacement] of RULES) out = out.replace(pattern, replacement);
    return out.replace(/\s+/g, " ").trim().slice(0, MAX_NORMALIZED_CHARS);
}

/**
 * Short hash (16 hex) of the tool + normalized error. Stable across machines.
 * @param {string} tool - e.g. "Bash:npm", "Edit"
 * @param {string} normalized
 * @returns {string}
 */
function errorSignature(tool, normalized) {
    return crypto.createHash("sha256").update(`${tool}\n${normalized}`).digest("hex").slice(0, 16);
}

// The program name only enters the signature if it is a plain name. Anything with quotes, `=` or
// a symbol (a piece of `VAR="a b"`, a secret) falls back to the tool name.
const PLAIN_PROGRAM = /^[A-Za-z0-9._-]+$/;

/** The program of a Bash command (`npm test` → "npm"), to keep failures of different tools apart. */
function programOf(command) {
    // `TOKEN=xyz npm test`: leading assignments are environment (sometimes a secret), not the program.
    const tokens = String(command || "").trim().split(/\s+/);
    const first = tokens.find((t) => t && !/^[A-Za-z_][A-Za-z0-9_]*=/.test(t)) || "";
    const name = first.replace(/^.*[\\/]/, "");
    return PLAIN_PROGRAM.test(name) ? name : "";
}

/**
 * The failure described by a PostToolUseFailure event. An interruption, an event without an error
 * or malformed input → null (not a failure to remember).
 * @param {unknown} event
 * @returns {({ tool: string, normalized: string, signature: string }|null)}
 */
function describeFailure(event) {
    if (!event || typeof event !== "object" || event.is_interrupt === true) return null;
    const normalized = normalizeError(event.error);
    if (!normalized) return null;
    const name = typeof event.tool_name === "string" && event.tool_name ? event.tool_name : "tool";
    const program = name === "Bash" ? programOf((event.tool_input || {}).command) : "";
    const tool = program ? `${name}:${program}` : name;
    return { tool, normalized, signature: errorSignature(tool, normalized) };
}

// FAILURE HIDDEN IN A SUCCESS OUTPUT — `npm test 2>&1 | tail -40` exits with the `tail` code (0):
// Claude Code calls PostToolUse, not PostToolUseFailure, and the failure would go unnoticed.
// Agents run tests like this all the time. So, in a Bash that called a build/test runner, the
// output lines that announce a failure become the "error" — with the same normalization and the
// same signature.

// Programs whose failing output is a project failure (not a `grep error` or a `cat log`).
// A shell script counts too (`sh x.sh`, `./scripts/test.sh`, `bash -c 'npm test'`).
const RUNNERS = new Set([
    "npm", "npx", "yarn", "pnpm", "bun", "deno", "node", "jest", "vitest", "mocha", "tsc", "eslint", "ng", "nx",
    "turbo", "make", "mvn", "mvnw", "gradle", "gradlew", "ant", "sbt", "go", "cargo", "pytest", "python",
    "python3", "uv", "poetry", "pipenv", "tox", "ruby", "rspec", "rake", "bundle", "php", "phpunit",
    "composer", "dotnet", "java", "kotlin", "swift", "xcodebuild", "dart", "flutter", "sh", "bash", "zsh",
]);
const SHELL_SCRIPT = /\.sh$/;
// A line announces a failure when it STARTS with a failure marker — looking for "error" anywhere
// in the line matches test names (`--- PASS: TestValidationError`), crate names
// (`Compiling error-chain`) and paths. A log prefix (time, `[app]`) may come before the marker.
// Each marker is what a common runner writes when it fails:
const FAILURE_START = new RegExp(
    [
        "npm (?:ERR!|error\\b)", // npm
        "(?:FAIL(?:ED|URE)?|ERRO|FALHOU|FALHA)(?![\\w-])", // jest, pytest, go, gradle, pt-BR scripts
        "(?:error|Error|ERROR)(?:\\[[\\w-]+\\])?(?::|\\s+TS\\d+|\\s+-)", // `Error: x`, `error[E0425]:` (cargo), `error TS2304`
        "[A-Za-z][A-Za-z0-9_.$]*(?:Error|Exception)(?::|$)", // `TypeError: x`, `java.lang.NullPointerException`
        "Exception in thread\\b", // java
        "Caused by:", // java
        "Traceback \\(most recent call last\\)", // python
        "E\\s+[A-Za-z_.]*(?:Error|Exception)\\b", // pytest
        "(?:panic|fatal):", // go, git
        "--- FAIL\\b", // go test
        "\\[(?:ERROR|FATAL)\\]", // maven
        "\\d+:\\d+\\s+error\\b", // eslint (line:column error …)
        "[✕✗✖×]", // jest/mocha/eslint
        "Tests?(?: Suites)?:.*\\b[1-9]\\d*\\s+failed\\b", // jest/vitest summary
        "[1-9]\\d*\\s+(?:failing|failed)\\b", // mocha/pytest summary
        "BUILD FAILED\\b", // gradle
        "make(?:\\[\\d+\\])?: \\*\\*\\*", // make
        "ERROR in\\b", // webpack
        "failures:$", // cargo test
    ]
        .map((marker) => `^(?:${marker})`)
        .join("|"),
);
// The log prefix that may come before the marker: a time and `[label]` (except `[ERROR]`/`[FATAL]`).
const LOG_PREFIX = /^\s*(?:(?:\[(?!ERROR\]|FATAL\])[^\]\n]*\]|\d[\d:.,T+Z/-]*)\s+)*/;
// `[✕✗✖×]` and tsc come after a file name: `src/a.ts(3,1): error TS2304`.
// So do gcc/clang and short pytest: `a.c:12:5: error:`, `test_x.py:12: AssertionError`.
const MID_LINE_MARKER = /:\s*error\s+TS\d+|\(\d+,\d+\):\s*error\b|:\d+(?::\d+)?:\s*(?:fatal )?error:|:\d+:\s*[A-Za-z_.]*(?:Error|Exception)\b/;
// …and the ones that only LOOK like it: a zero count ("✖ 2 problems (0 errors, 2 warnings)", "no failures").
// (`sem`, `nenhuma`, `erros`, `falhas`, `aprovados` stay: Portuguese runner output.)
const NOT_FAILURE_LINE = /\b(?:0|no|zero|sem|nenhuma?)\s+(?:errors?|fail(?:ed|ures?|ing)?|erros?|falhas?)\b/i;
// Summary count (`Tests: 1 failed, 1264 passed`): one more test does not change the failure. And
// the position left over (eslint's `3:5 error`, tsc's `(3,1)`): editing the file does not change the failure.
const POSITION = /\(\d+,\d+\)|\b\d+:\d+\b/g;
const SUMMARY_COUNT = /\b\d+(?=\s+(?:passed|failed|failing|passing|total|skipped|pending|todo|errors?|warnings?|problems?|tests?|suites?|erros?|falhas?|aprovad[oa]s?)\b)/gi;
// Green run summary (jest/vitest/pytest/mocha): "N passed"/"N passing" with no "N failed".
// Then what looks like a failure is the test's own log (`console.error`, stderr of an expected
// error case), and the whole run counts as a success. A precision choice: a crash with no count
// after "2 passing" is left out — missing a recall costs less than injecting noise into a green run.
// Maven/Gradle do not write "N passed": green is `Tests run: N, Failures: 0, Errors: 0` and `BUILD SUCCESS`.
const PASSED_SUMMARY = /\b\d+\s+(?:passed|passing)\b|\bTests run: \d+, Failures: 0, Errors: 0\b|\bBUILD SUCCESS(?:FUL)?\b/i;
const FAILED_SUMMARY = /\b[1-9]\d*\s+(?:failed|failing|errors?)\b|^\s*FAIL(?![\w-])|\b(?:Failures|Errors): [1-9]|\bBUILD FAIL(?:ED|URE)\b/im;
// The start of the failure identifies it; the whole output can have thousands of lines.
const MAX_FAILURE_LINES = 5;
const MAX_OUTPUT_CHARS = 200000;

// It only reads the output when the command HIDES the runner's exit code: a pipe (`| tail`), `|| …`
// (`|| true`, `|| echo x`) or the runner before a `;`. Without that, the 0 is the runner's own and
// stands — a real failure already arrives through PostToolUseFailure, and a script that logs
// `Error: …, retrying` and ends fine is not a failure.
function masksExitCode(command, runner) {
    const text = String(command || "");
    if (/\|/.test(text)) return true; // pipe or `|| …`
    const steps = text.split(/;|\n/).map(programOf);
    return steps.indexOf(runner) !== -1 && steps.indexOf(runner) < steps.length - 1;
}

/** The first build/test runner in the command (`ls && npm test | tail` → "npm"), or "". */
function runnerOf(command) {
    return (
        String(command || "")
            .split(/\|\||&&|[|;&\n]/)
            .map(programOf)
            .find((name) => RUNNERS.has(name) || SHELL_SCRIPT.test(name)) || ""
    );
}

/** Does the line announce a failure? Only by its start (after the log prefix) or by the tsc marker. */
function announcesFailure(line) {
    // Tests with and without the prefix: `3:5 error` (eslint) and `1 failing` (mocha) start with a number.
    const starts = FAILURE_START.test(line.trimStart()) || FAILURE_START.test(line.replace(LOG_PREFIX, ""));
    return (starts || MID_LINE_MARKER.test(line)) && !NOT_FAILURE_LINE.test(line);
}

/** The first lines that announce a failure. A green run → []. */
function failureLines(text) {
    const output = String(text || "").slice(0, MAX_OUTPUT_CHARS);
    const green = PASSED_SUMMARY.test(output) && !FAILED_SUMMARY.test(output);
    return output
        .split("\n")
        .map((line) => clip(line, MAX_INPUT_CHARS))
        .filter((line) => !green && announcesFailure(line))
        .slice(0, MAX_FAILURE_LINES);
}

/** The response and command of a Bash that finished (not interrupted), or null. */
function finishedBash(event) {
    if (!event || typeof event !== "object" || event.tool_name !== "Bash") return null;
    const response = event.tool_response && typeof event.tool_response === "object" ? event.tool_response : {};
    if (response.interrupted === true) return null;
    return { response, command: (event.tool_input || {}).command };
}

/** The failure lines of stdout + stderr, normalized. The count goes AFTER the normalization, which
 * has already replaced the time with <ts> (21:37:06 is not a count). "" when there is no failure. */
function normalizeOutput(streams) {
    const output = streams.filter((s) => typeof s === "string").join("\n");
    return normalizeError(failureLines(output).join("\n"))
        .replace(POSITION, "<pos>")
        .replace(SUMMARY_COUNT, "<n>");
}

/**
 * The failure announced in the output of a Bash that FINISHED successfully (PostToolUse event). A
 * tool that is not Bash, a command without a build/test runner, an interruption or an output with
 * no failure line → null. The input text is the whole output (stdout and stderr); `tool_response`
 * is the hook's format.
 * @param {unknown} event - `{ tool_name, tool_input, tool_response: { stdout, stderr, interrupted } }`
 * @returns {({ tool: string, normalized: string, signature: string }|null)}
 */
function describeOutputFailure(event) {
    const run = finishedBash(event);
    if (!run) return null;
    const { response, command } = run;
    const runner = runnerOf(command);
    if (!runner || !masksExitCode(command, runner)) return null;
    const normalized = normalizeOutput([response.stdout, response.stderr]);
    if (!normalized) return null;
    const tool = `Bash:${runner}`;
    return { tool, normalized, signature: errorSignature(tool, normalized) };
}

// Kind of the per-session state where the recall counts failures and the distillation reads them.
const ERROR_STATE_KIND = "error-recall";

module.exports = {
    normalizeError,
    errorSignature,
    describeFailure,
    describeOutputFailure,
    MAX_NORMALIZED_CHARS,
    MAX_FAILURE_LINES,
    ERROR_STATE_KIND,
};
