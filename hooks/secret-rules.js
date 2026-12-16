"use strict";

// SECRET RULES: where a credential shows up in a text, and the same text without it.
//
// The rules are the API's (`api/constants/content-filter.js` and its classifier), copied because the
// plugin imports nothing from it; `tests/fixtures/secret-cases.json` is the same file in both and
// keeps them in step. What is the plugin's own: the option each finding is reported under, the field
// name, the line, and what is masked but not reported (`secret-noise.js`).
//
// `findSecrets` never returns the value, nor any part of it: what leaves this module may go to a
// screen, to the model and to the network. `error-signature.js` also redacts credentials, but for a
// hash: it drops whole lines and cannot say what was found.
//
// Every quantifier has a ceiling, so the rules run in linear time over a whole tool output.
// Native modules only (the hooks/ directory has no node_modules).

const { isNoise, wordsOf } = require("./secret-noise");

const DOTS = "••••";

// The value that follows a strong name or a phrase, read from the end of that head (sticky): between
// quotes, up to the closing one; without them, up to the space. Any other character is part of it:
// stopping at the first odd one left the rest of the password in sight. `plausibleSecret` decides whether
// it is a secret. Between quotes `\"` belongs to the value, unless the opening quote is escaped too
// (JSON inside a text). What goes past MAX_VALUE is masked through VALUE_REST.
const VALUE_STOP = " \\t\\n\\r\\u00a0\\u1680\\u2000-\\u200a\\u2028\\u2029\\u202f\\u205f\\u3000";
const MAX_VALUE = 256;
const quotedValue = (quote, min) =>
    `(?<=(?<!\\\\)${quote}(?:\\*\\*)?)(?:[^${VALUE_STOP}${quote}\\\\]|\\\\[^${VALUE_STOP}]){${min},${MAX_VALUE}}(?=${quote})|` +
    `(?<=${quote}(?:\\*\\*)?)[^${VALUE_STOP}${quote}]{${min},${MAX_VALUE}}(?=${quote})`;
const secretValue = (min) =>
    new RegExp([...['"', "'", "`"].map((quote) => quotedValue(quote, min)), `[^${VALUE_STOP}"'\`]{${min},${MAX_VALUE}}`].join("|"), "uy");
const VALUE_REST = new RegExp(`[^${VALUE_STOP}"'\`]*`, "uy");
// Markdown around the name and the value is fine (`**senha:** x`), and so is an escaped quote.
const NAME_AND_SEP =
    "(?<![A-Za-z0-9_.-])([A-Za-z0-9_.-]{1,80})((?:\\\\{0,3}[\"'`]|\\*\\*)?[ \\t]{0,8}[:=](?:\\*\\*)?[ \\t]{0,16})((?:\\\\{0,3}[\"'`])?(?:\\*\\*)?)";

// Strong names: they take a short value, a UUID and hyphenated words. `token` and `key` are weak.
const PASSWORD_NAME = /password|passwd|senha|pwd/i;
const CREDENTIAL_NAME = /secret|api[_-]?key|access[_-]?key|private[_-]?key|credential/i;
const NON_CREDENTIAL_NAME = /public|cache|sort|partition|primary|foreign/i;
// A word that says the value is the digest, when it comes after the strong name (`password_hash`).
const DIGEST_WORD = /^(?:hash|hashes|hashing|hasher|digest|checksum|fingerprint|signature|sha\d*)$/i;
// These say it anywhere in the name (`hashed_password`, `passwordless_login`).
const HASHED_WORD = /^(?:hashed|passwordless)$/i;
// In a password name only: `hash_password` holds a digest, `hash_secret` the key that makes one.
const HASHED_PASSWORD_WORD = /^(?:hash|hashes|hashing|hasher|hashed|passwordless)$/i;
const SENSITIVE_NAME = /pass(?:word|wd)?|senha|secret|token|api[_-]?key|access[_-]?key|private[_-]?key|credential|(?:^|[_.-])key(?:$|[_.-])|[a-z0-9]key$/i;
const NON_SECRET_NAME = /hash|sha\d*|digest|checksum|fingerprint|signature|public|cache|sort|partition|primary|foreign/i;
// A name that only identifies or describes (`secretName`, `private_key_id`, `password_min`).
const NON_SECRET_SUFFIX_SNAKE = /[_.-](?:id|name|arn|type|ttl|length|url|path|file|version|count|age|at|header|field|min|max|in|seconds|ms|days|timeout|attempts|iterations|expiry)$/i;
const NON_SECRET_SUFFIX_CAMEL = /[a-z0-9](?:Id|Name|Arn|Type|Ttl|Length|Url|Path|File|Version|Count|Age|At|Header|Field|Min|Max|In|Seconds|Ms|Days|Timeout|Attempts|Iterations|Expiry)$/;
const FILE_NAME = /\.(?:js|mjs|cjs|ts|tsx|jsx|json|md|ya?ml|java|py|sh|sql|xml|html|css|properties)$/i;
const PLACEHOLDER_PASSWORD = /^(?:password|passwd|pass|senha|secret|changeme|change_me|example|xxx+|\*+|[<$%{].*)$/i;
const PLACEHOLDER_WORD = /your|example|placeholder|dummy|sample|changeme|change[_-]me|redacted|xxx|fake|insert|replace/i;

// What follows `-----BEGIN … PRIVATE KEY-----` when there is a key there, and not only the header
// quoted in a sentence. All bounded, so many BEGIN in a row cost linear time.
const LINE_BREAK = "(?:\\r?\\n|(?:\\\\{1,4}r)?\\\\{1,4}n)";
const LINE_START = "[ \\t\"'`>#*|]{0,12}";
const PEM_HEADERS = `(?:${LINE_BREAK}${LINE_START}(?:Proc-Type|DEK-Info): ?[^\\n\\\\]{1,100}){0,2}`;
const BASE64 = "[A-Za-z0-9+/]";
const KEY_GAP = "(?:(?!-----BEGIN)[\\s\\S]){0,200}?";
const KEY_START = [
    "MII[A-P]", // RSA, PKCS8 and long encrypted keys
    `MI[GH]${BASE64}(?:AgE|M[A-H]${BASE64}G)`, // EC P-384 and P-521, EC in PKCS8, short encrypted keys
    "M[A-H][AEIMQUYcgkosw048]CAQ", // Ed25519, X25519, Ed448 and EC P-256
    "b3Bl", // OpenSSH
    "DEK-Info: ?[A-Z0-9-]{3,20},[0-9A-F]{16}", // old encrypted format
].join("|");
const KEY_BODY = [
    `${KEY_GAP}(?:${KEY_START})`,
    `[ \\t"'\`+,]{0,6}${PEM_HEADERS}(?:${LINE_BREAK}${LINE_START}){1,3}(?=${BASE64}[a-z]{0,80}[A-Z0-9+/])${BASE64}{6,200}={0,2}(?:\\.{3}|\u2026)?["'\`,;]{0,3}[ \\t]{0,8}(?:$|${LINE_BREAK})`,
    `[\\s"'\`>|]{1,12}(?=(?:[a-z0-9+/]{0,15}[A-Z]){3})(?=[A-Za-z+/]{0,15}[0-9])${BASE64}{12}`,
    `${KEY_GAP}(?=(?:[a-z0-9+/]{0,15}[A-Z]){4})(?=[A-Za-z+/]{0,39}[0-9])(?=[A-Z0-9+/]{0,39}[a-z])${BASE64}{40}`,
].join("|");

// A block with a key in it, not only the header and the footer in a message or a test.
const HOLDS_KEY = new RegExp(`PRIVATE KEY-----(?=${KEY_BODY})`);

// The password of an address goes up to the LAST `@` before the slash, the space or a quote.
const URL_WITH_PASSWORD = new RegExp(
    `\\b([a-z][a-z0-9+.-]{1,20}:\\/\\/[^\\s/@:]{0,64}:)([^${VALUE_STOP}/@]{1,128}(?:@[^${VALUE_STOP}/@"'\`]{0,64}){0,16})@`,
    "gi"
);

// ── Is it a secret? ─────────────────────────────────────────────────────────────────────────────

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DOTTED_REFERENCE = /^[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)+$/; // process.env.X, a.b.c
const HYPHEN_WORDS = /^[A-Za-z]+(?:-[A-Za-z]+){2,}$/; // two parts are prose (same-origin)
const SHELL_REFERENCE = /^\$(?:[{(]|[A-Za-z_]\w*$)/; // $VAR, ${VAR}, $(cmd)
const TRAILING_PUNCTUATION = /[!?&=.*]+$/;
const DIGIT_OR_SYMBOL = /\d|[@#$%^*+~]/;
const TRUNCATED_KEY_PREFIX = /^(?:(?:p4f|hk|sk|rk|pk)_(?:live|test)_|whsec_)$/;
const LOCATION = /^(?:[a-z][a-z0-9+.-]{1,20}:\/\/|[A-Za-z]:[\\/])/i; // an address or a Windows folder
const NOT_A_VALUE = [
    /^(?:sha|aes|utf|rsa|hmac|md)-\d+$/i, // SHA-256, UTF-8
    DOTTED_REFERENCE,
    /^[^@\s]+@[^@\s]+\.[A-Za-z]{2,}$/, // e-mail
    /^\d{4}-\d{2}-\d{2}/, // date
    /^v?\d+(?:\.\d+){1,3}(?:[-+][\w.]+)?$/i, // version
    /^(?=[0-9]*[a-f])[0-9a-f]{7,12}$/, // short commit hash
    /^[\w./-]+\.[A-Za-z]{1,5}$/, // file name
    LOCATION,
    /^[a-z]+(?:[/_-][a-z]+)+:(?:latest|\d{1,3})$/, // name and version in a vault
    /^[A-Z][A-Z0-9]*_[A-Z0-9_]*(?:[,;|/][A-Z][A-Z0-9]*_[A-Z0-9_]*)+$/, // DB_PASSWORD,API_KEY_2
    /^(?:required|nullable|string|min|max|minlength|maxlength|length|between)[|:,=]/i, // required|min:8
];
const FILE_LINE = /^([\w./-]+):\d+(?:[:-]\d+)?$/; // src/app1.ts:12
const ARN = /^arn:aws[\w-]*:/i;
const PLACEHOLDER_SHAPE = /^(?:<.*>|%[sdvq]|%\w+%|%\(\w+\)s|[{[(].*)$/s; // <senha>, %s, %VAR%, {…, […
const BRACKETED_NAME = /^[[(][\p{L}_-]*[\])]?$/u; // [REDACTED], (optional)
// A call: closed (`z.string().min(8)`), or cut at the space when the name is code (`getPassword(user1,`).
const CLOSED_CALL = /^[A-Za-z_$][\w$]*(?:\??\.[\w$]+)*\(.*\)$/s;
const CUT_CALL = /^(?=\w*(?:[a-z][A-Z]|[_.]))[A-Za-z_$][\w$]*(?:\??\.[\w$]+)*\(/;
const TEMPLATE_PART = /\$\{[^}]*\}/g;

/** Letters and digits, or three of the four classes; a constant name, a slug and a UUID are out. */
function hasHighEntropy(value) {
    if (value.includes(DOTS) || UUID.test(value) || DOTTED_REFERENCE.test(value)) return false;
    if (/^[A-Z][A-Z0-9_]*$/.test(value) || /^[a-z]+(?:[_-][a-z0-9]+)+$/.test(value)) return false;
    const letter = /[A-Za-z]/.test(value);
    const digit = /\d/.test(value);
    return (letter && digit) || [/[a-z]/, /[A-Z]/, /\d/, /[^A-Za-z0-9]/].filter((re) => re.test(value)).length >= 3;
}

function hasNonSecretSuffix(name) {
    return NON_SECRET_SUFFIX_SNAKE.test(name) || NON_SECRET_SUFFIX_CAMEL.test(name) || FILE_NAME.test(name);
}

/** Does the name say the value is the digest of the password, and not the password? */
function namesDigest(name, { name: strongName, digest }) {
    if (wordsOf(name).some((word) => digest.test(word))) return true;
    const strong = strongName.exec(name);
    return wordsOf(name.slice(strong.index + strong[0].length)).some((word) => DIGEST_WORD.test(word));
}

/**
 * A marker in the place of the password: `<senha>`, `$VAR`, `%s`, `changeme`; `<Merch4nt!` is a password.
 * `(` and `[` open code only after a `name=` without quotes (`code`).
 */
function isPlaceholder(value, code = false) {
    if (!code && /^[[(]/.test(value)) return BRACKETED_NAME.test(value);
    if (/^[$<%{[(]/.test(value)) return SHELL_REFERENCE.test(value) || PLACEHOLDER_SHAPE.test(value);
    return PLACEHOLDER_PASSWORD.test(value);
}

/** A placeholder, path, reference, date, version, short hash, file, validation rule or e-mail. */
function isNotSecretValue(value, code) {
    if (isPlaceholder(value, code) || PLACEHOLDER_WORD.test(value) || /^[/~.]/.test(value) || TRUNCATED_KEY_PREFIX.test(value)) return true;
    const core = value.replace(TRAILING_PUNCTUATION, "");
    const file = FILE_LINE.exec(core);
    return Boolean(file && FILE_NAME.test(file[1])) || NOT_A_VALUE.some((re) => re.test(core));
}

/** Eight characters or more, of three of the four classes. */
function hasMixedClasses(value) {
    return value.length >= 8 && [/[a-z]/, /[A-Z]/, /\d/, /[^A-Za-z0-9_-]/].filter((re) => re.test(value)).length >= 3;
}

/**
 * Does the value look like a secret? A common word alone never does: it needs a digit or a symbol,
 * except `hyphenWords` (a strong name), `mix` (an e-mail and password pair) and `anyWord`
 * (`curl -u`, where the context already says it is a password).
 */
function plausibleSecret(value, { hyphenWords = false, mix = false, anyWord = false, code = false } = {}) {
    if (isNotSecretValue(value, code)) return false;
    // What comes from a variable (`root-${SECRET}`) is no value: only what is written counts.
    const literal = value.replace(TEMPLATE_PART, "");
    if (!/[\p{L}\d]/u.test(literal)) return false;
    if (anyWord) return true;
    const core = literal.replace(TRAILING_PUNCTUATION, "").replace(/^\*/, "");
    if (mix && !hasMixedClasses(core)) return false;
    return DIGIT_OR_SYMBOL.test(core) || (hyphenWords && HYPHEN_WORDS.test(core));
}

// ── The value after a head ─────────────────────────────────────────────────────────────────────

// Where a value ends without a space: a written line break (`\n` in JSON) before another field, another
// break or the end; and a comma before another variable (`DB_PASSWORD=x,API_KEY=y`).
const ESCAPED_BREAK = /\\[nrt](?=$|\\[nrt]|#|[A-Za-z_][\w.-]{0,80}[=:])/;
const NEXT_VARIABLE = /,(?=[A-Z][A-Z0-9]*_[A-Z0-9_]*=)/;
const VARIABLE_START = /^[A-Z][A-Z0-9]*_[A-Z0-9_]*=/;
const MIN_VALUE = 4; // the shortest password taken (`curl -u`); the other rules ask for 6
const CLOSERS = { ")": "(", "]": "[", "}": "{", ">": "<" };
const ALREADY_MASKED = new RegExp(`^[\\w-]*${DOTS}$`);

const cutAt = (value, re) => {
    const at = value.search(re);
    return at < 0 ? value : value.slice(0, at);
};

/**
 * Takes from the end of a value without quotes the punctuation of the sentence or of the code, and
 * the bracket that did not open inside it. Each character is counted once, so the cost is linear.
 */
function withoutSentenceEnd(value) {
    let end = value.length;
    const counts = {};
    const countOf = (ch) => (counts[ch] ??= value.split(ch).length - 1);
    while (end > 0) {
        const last = value[end - 1];
        const loose = last in CLOSERS && countOf(CLOSERS[last]) < countOf(last);
        if (!loose && !".,;:|\\…".includes(last)) break;
        if (loose) counts[last] -= 1;
        end -= 1;
    }
    return value.slice(0, end);
}

/** The quotes around the value read: `""` for none, `"plain"` or `"escaped"` (JSON inside a text). */
function quotesAround(text, at, end) {
    if (!/["'`]/.test(text[end] ?? "")) return "";
    const opening = /(\\?)["'`]\**$/.exec(text.slice(Math.max(0, at - 4), at));
    if (!opening) return "";
    return opening[1] ? "escaped" : "plain";
}

const TRIMMED = { "": withoutSentenceEnd, plain: (value) => value, escaped: (value) => value.replace(/\\+$/, "") };

/** The value that starts at `at`; null when there is none. `cut`: it goes on past the ceiling of the read. */
function readValue(text, at, valueRe) {
    valueRe.lastIndex = at;
    const match = valueRe.exec(text);
    if (!match) return null;
    const read = match[0];
    const quotes = quotesAround(text, at, at + read.length);
    const broken = cutAt(read, ESCAPED_BREAK);
    const raw = quotes ? broken : cutAt(broken, NEXT_VARIABLE);
    const value = TRIMMED[quotes](raw);
    if (value.length < MIN_VALUE || VARIABLE_START.test(value) || /^\\[nrt]/.test(value)) return null;
    const cut = !quotes && read.length >= MAX_VALUE && raw.length === read.length;
    return { value, raw, quoted: Boolean(quotes), cut };
}

/** Where a secret ends. Read only for a secret: over every refused value it would be quadratic. */
function endOfValue(text, at, { value, raw, cut }) {
    if (!cut) return at + value.length;
    VALUE_REST.lastIndex = at + raw.length;
    VALUE_REST.exec(text);
    return VALUE_REST.lastIndex;
}

const isCall = ({ value, raw }) => CLOSED_CALL.test(value) || (CUT_CALL.test(value) && /[,(]$/.test(raw));

/** `"secret"`; `"rest"` when an earlier rule masked only its start; null when it is no secret. */
function verdictOf(found, options) {
    const { value, quoted } = found;
    if (LOCATION.test(value) || ALREADY_MASKED.test(value)) return null;
    if (value.includes(DOTS)) return "rest";
    const code = Boolean(options.code) && !quoted;
    if (code && isCall(found)) return null;
    return plausibleSecret(value, { ...options, code }) ? "secret" : null;
}

// ── What each kind of rule accepts ──────────────────────────────────────────────────────────────
//
// A reader gets the match's groups and answers `{ masked, field?, scheme?, value? }`, or null when the
// match is no secret. `value` is only looked at here, to tell an example from a real key.

const KINDS = {
    // The line breaks stay after the block, so the line of what comes next does not change.
    pem: ([match, label]) => ({ masked: `-----BEGIN ${label}-----${DOTS}-----END ${label}-----${match.replace(/[^\n]/g, "")}`, empty: !HOLDS_KEY.test(match) }),
    pemOpen: ([, label]) => ({ masked: `-----BEGIN ${label}-----${DOTS}` }),
    number: () => ({ masked: DOTS }),
    prefix: ([match, prefix], rule) => (rule.needsDigit && !/\d/.test(match) ? null : { masked: `${prefix}${DOTS}`, value: match, named: true }),
    bearer: ([, lead, value]) => (hasHighEntropy(value) ? { masked: `${lead}${DOTS}`, value, named: true } : null),
    url: ([, head, value]) => (isPlaceholder(value) ? null : { masked: `${head}${DOTS}@`, value, scheme: head.slice(0, head.indexOf(":")).toLowerCase() }),
    weak: ([, name, sep, quote, value]) => {
        if (hasNonSecretSuffix(name) || !SENSITIVE_NAME.test(name) || NON_SECRET_NAME.test(name) || !hasHighEntropy(value)) return null;
        return { masked: `${name}${sep}${quote}${DOTS}`, value, field: name, quoted: Boolean(quote) };
    },
};

// The rules that match only a head and read the value from there: a value refused does not hide the
// `name=value` inside it. Each answers how to judge the value, or null when the head is no name of a secret.
const HEADS = {
    strong: ([, name], rule) => {
        if (!rule.name.test(name) || (rule.skipName && rule.skipName.test(name))) return null;
        return hasNonSecretSuffix(name) || namesDigest(name, rule) ? null : { hyphenWords: true, code: true, field: name };
    },
    lead: (_head, rule) => rule,
};

// `maskOnly`: masked and never reported (a key cut short, personal data: the instruction of the org
// decides about those, not a local rule). Order matters: the first rule to mask a value reports it.
const RULES = [
    { id: "private_key", kind: "pem", option: "certificate", re: /-----BEGIN ((?:[A-Z0-9]+ )*PRIVATE KEY)-----[\s\S]{0,8000}?-----END \1-----/g },
    { id: "private_key_open", kind: "pemOpen", maskOnly: true, re: new RegExp(`-----BEGIN ((?:[A-Z0-9]+ )*PRIVATE KEY)-----(?!\u2022{4}-----END )(?=${KEY_BODY})[\\s\\S]*`, "g") },
    { id: "p4f_key", kind: "prefix", re: /\b((?:p4f|hk)_(?:live|test)_)[A-Za-z0-9_]{6,}/g },
    { id: "stripe_key", kind: "prefix", re: /\b((?:sk|rk|pk)_(?:live|test)_)[A-Za-z0-9]{6,}/g },
    { id: "stripe_webhook", kind: "prefix", re: /\b(whsec_)[A-Za-z0-9]{16,}/g },
    { id: "sk_key", kind: "prefix", re: /\b(sk-)[A-Za-z0-9_-]{20,}/g, needsDigit: true },
    { id: "resend_key", kind: "prefix", re: /\b(re_)[A-Za-z0-9_]{20,}/g, needsDigit: true },
    { id: "jwt", kind: "prefix", re: /\b(eyJ)[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}/g },
    { id: "github_pat", kind: "prefix", re: /\b(github_pat_)[A-Za-z0-9_]{20,}/g },
    { id: "github_token", kind: "prefix", re: /\b(gh[pousr]_)[A-Za-z0-9]{20,}/g },
    { id: "aws_key", kind: "prefix", option: "cloud", re: /\b(A[KS]IA)[0-9A-Z]{16}\b/g },
    { id: "google_api_key", kind: "prefix", option: "cloud", re: /\b(AIza)[A-Za-z0-9_-]{30,}/g },
    { id: "slack_token", kind: "prefix", re: /\b(xox[abprs]-)[A-Za-z0-9-]{10,}/g },
    { id: "bearer", kind: "bearer", re: /\b(Bearer\s+)([A-Za-z0-9._~+/=-]{16,})/g },
    { id: "basic_auth", kind: "bearer", re: /\b(Basic\s+)([A-Za-z0-9+/]{8,}={0,2})/g },
    { id: "url_credentials", kind: "url", option: "credential_link", re: URL_WITH_PASSWORD },
    { id: "named_value", kind: "weak", re: /(?<![A-Za-z0-9_.-])([A-Za-z0-9_.-]{1,80})(["']?[ \t]*[:=][ \t]*)(["']?)([A-Za-z0-9_\-+/=!@#$%^&*~.]{15,}[A-Za-z0-9_\-+/=!@#$%^&*~])(?![\w([]|\.\w)/g },
    { id: "password_value", kind: "strong", name: PASSWORD_NAME, digest: HASHED_PASSWORD_WORD, re: new RegExp(NAME_AND_SEP, "gu"), valueRe: secretValue(6) },
    { id: "credential_value", kind: "strong", name: CREDENTIAL_NAME, skipName: NON_CREDENTIAL_NAME, digest: HASHED_WORD, re: new RegExp(NAME_AND_SEP, "gu"), valueRe: secretValue(6) },
    {
        id: "password_phrase",
        kind: "lead",
        option: "login",
        re: new RegExp(
            `(\\b(?:senha|password|passwd)(?: (?:do|da|de|of|for|para|to)(?: (?!(?:é|e|is)(?![A-Za-z0-9_.@-]))[A-Za-z0-9_.@-]{1,40}){1,4})? (?:é|e|is):?(?:\\*\\*)?[ \\t]{1,8}(?:["'\`]|\\*\\*)?)`,
            "giu"
        ),
        valueRe: secretValue(6),
    },
    {
        id: "login_pair",
        kind: "lead",
        option: "login",
        mix: true,
        re: new RegExp(`((?<![A-Za-z0-9._%+-])[A-Za-z0-9._%+-]{1,64}@[A-Za-z0-9.-]{1,255}\\.[A-Za-z]{2,24}[ \\t]{1,3}[/|][ \\t]{1,3}(?:["'\`]|\\*\\*)?)`, "gu"),
        valueRe: secretValue(6),
    },
    {
        id: "curl_user",
        kind: "lead",
        option: "login",
        anyWord: true,
        re: new RegExp(`([ \\t](?:-u|--user)(?<=\\bcurl\\b[^\\n]{0,200})(?:[ \\t]{1,3}|=)["']?[^\\s:="']{1,64}:(?:\\*\\*)?)`, "giu"),
        valueRe: secretValue(4),
    },
    // Card and CPF numbers: the API checks their digits; a mask may err on the side of hiding more.
    { id: "card_pan", kind: "number", maskOnly: true, re: /(?<![A-Za-z0-9_.-])(?:\d{4}[ -]\d{6}[ -]\d{5}|\d{4}(?:[ -]\d{4}){2,3}(?:[ -]\d{1,3})?)(?![A-Za-z0-9_])/g },
    { id: "cpf", kind: "number", maskOnly: true, re: /(?<![A-Za-z0-9_.-])\d{3}\.\d{3}\.\d{3}-\d{2}(?![A-Za-z0-9_])/g },
];
const REPORTED_RULES = RULES.filter((rule) => !rule.maskOnly);

// ── What is reported ────────────────────────────────────────────────────────────────────────────

const DATABASE_SCHEMES = new Set(["mysql", "postgres", "postgresql", "mongodb", "mongodb+srv", "redis", "amqp", "sqlserver"]);
const CLOUD_NAME = /aws|azure|gcp/i;
// A test or publishable key is no exposure: it is masked and not reported.
const HARMLESS_KEY = /^(?:(?:p4f|hk|sk|rk)_test|pk_(?:test|live))_/;
// The name right before a key of a known format: `"stripeKey": "sk_…`, `Authorization: eyJ…`.
const NAME_BEFORE = /(?<![A-Za-z0-9_.-])([A-Za-z0-9_.-]{1,80})["'`]?[ \t]{0,8}[:=][ \t]{0,16}["'`]?$/;
const NAME_BEFORE_CHARS = 110;
// What isNoise reads around a match: the keyword or the ARN before a name, and a whole address after it.
const NOISE_CHARS = 100;
const ADDRESS_CHARS = 400;
// `grep -n -C` writes `path-line-` before a context line, and it sticks to the name.
const GREP_CONTEXT = /^.*\.[A-Za-z0-9]{1,10}-\d+-/;

/** The option (`login`, `api_key`, `database`…) a finding is classified under. */
function optionOf(rule, { scheme, field }) {
    if (DATABASE_SCHEMES.has(scheme)) return "database";
    if (rule.option) return rule.option;
    if (field && PASSWORD_NAME.test(field)) return "login";
    return field && CLOUD_NAME.test(field) ? "cloud" : "api_key";
}

/** The name the value is stored under, or null. */
function fieldOf(hit, text, offset) {
    const before = hit.named ? NAME_BEFORE.exec(text.slice(Math.max(0, offset - NAME_BEFORE_CHARS), offset)) : null;
    const name = hit.field || (before && before[1]);
    return name ? name.replace(GREP_CONTEXT, "") || null : null;
}

/** Masks the whole value after each head the rule matches. */
function applyHeadRule(text, rule, report) {
    let masked = "";
    let copied = 0;
    rule.re.lastIndex = 0;
    for (let head = rule.re.exec(text); head; head = rule.re.exec(text)) {
        const at = rule.re.lastIndex;
        const options = HEADS[rule.kind](head, rule);
        const found = options && readValue(text, at, rule.valueRe);
        const verdict = found && verdictOf(found, options);
        // An ARN carries `secret:` in its middle: it is skipped whole.
        if (found && ARN.test(found.value)) rule.re.lastIndex = at + found.value.length;
        else if (verdict) {
            if (verdict === "secret") report({ value: found.value, field: options.field, quoted: found.quoted }, head.index);
            masked += text.slice(copied, at) + DOTS;
            copied = endOfValue(text, at, found);
            rule.re.lastIndex = copied;
        }
    }
    return masked + text.slice(copied);
}

/**
 * Masks what one rule finds. `report` gets each hit with its offset in `text`.
 * @returns {string}
 */
function applyRule(text, rule, report) {
    if (rule.valueRe) return applyHeadRule(text, rule, report);
    return text.replace(rule.re, (...args) => {
        const at = args.findIndex((arg) => typeof arg === "number");
        const hit = KINDS[rule.kind](args.slice(0, at), rule);
        if (!hit) return args[0];
        report(hit, args[at]);
        return hit.masked;
    });
}

/**
 * The secrets of a text, in the order of its lines. NEVER the value.
 * @param {unknown} text
 * @returns {Array<{ rule: string, option: string, field: (string|null), line: number }>}
 */
function findSecrets(text) {
    if (typeof text !== "string" || !text) return [];
    const found = [];
    let current = text;
    for (const rule of REPORTED_RULES) {
        const source = current;
        let line = 1;
        // Looked up once per line, not per secret: thousands of them may share one line.
        let lineEnd = source.indexOf("\n");
        current = applyRule(source, rule, (hit, offset) => {
            for (; lineEnd >= 0 && lineEnd < offset; lineEnd = source.indexOf("\n", lineEnd + 1)) line += 1;
            if (hit.value && (HARMLESS_KEY.test(hit.value) || PLACEHOLDER_WORD.test(hit.value))) return;
            const field = fieldOf(hit, source, offset);
            const around = { before: source.slice(Math.max(0, offset - NOISE_CHARS), offset), after: source.slice(offset, offset + ADDRESS_CHARS) };
            if (hit.empty || isNoise({ ...hit, field }, around)) return;
            found.push({ rule: rule.id, option: optionOf(rule, { ...hit, field }), field, line });
        });
    }
    return found.sort((a, b) => a.line - b.line);
}

/**
 * The text with every secret, card and CPF number replaced by `••••`.
 * @param {unknown} text
 * @returns {string} "" for anything that is not a string
 */
function maskSecrets(text) {
    if (typeof text !== "string") return "";
    return RULES.reduce((current, rule) => applyRule(current, rule, () => undefined), text);
}

module.exports = { findSecrets, maskSecrets };
