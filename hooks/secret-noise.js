"use strict";

// WHAT IS MASKED AND NOT WORTH A WARNING. The rules of secret-rules.js mask when in doubt, as the
// API does: a wrong mask costs a word. A wrong warning costs the person's trust, so a finding that is
// plainly no exposed credential is not reported. Each case here came from measuring the rules over
// real sessions (scripts/measure-secret-rules.js).
//
// Native modules only (the hooks/ directory has no node_modules).

// The last word of a name that points to a credential, or talks about one: `credential_source`,
// `SIGNING_KEY_REF`, `tokenHint`, the `secretsmanager` of an ARN, `@aws-sdk/client-secrets-manager`.
const POINTS_TO_ONE = /^(?:refs?|hint|source|schema|manager|secretsmanager|provider|masked|secrets|found|reason|error|message|label)$/i;
// A name this long is a sentence: a test's name in a report.
const MAX_NAME_WORDS = 7;
// `"client-secrets": "^3.1.0"`
const VERSION_RANGE = /^[\^~]\d+\.\d+/;
const MADE_UP = /fict[ií]ci|exemplo|mock|s3cr3t|(?:^|[-_.])teste?(?:$|[-_.])/i;
// The payload of a real JWT is base64 of a JSON, never only lowercase words: `eyJ….payload.signature`.
const UNSIGNED_JWT = /^eyJ[\w-]+\.[a-z]+\.[a-z]+$/;
const ASSERTION = /\bAssertionError(?: \[\w+\])?: $/;
// `sk_live_abc123`, only for the formats of a provider: as a password it may be someone's.
const SEQUENCE = /abc123|abcdef|123456/i;
// A password before `...` is one at the end of a sentence; a key there was cut short.
const CUTTABLE = /token|key/i;
// The default login of a local database: `postgres://postgres:postgres@`.
const SAME_USER_AND_PASSWORD = /^[a-z][a-z0-9+.-]*:\/\/([^\s/@:]+):\1@/i;
// `https://usuario:senha@`: the address shows where the user goes.
const USER_PLACEHOLDER = /^[a-z][a-z0-9+.-]*:\/\/(?:usuario|username):/i;
// What an ARN says before `secret:`, and what a path or a branch says before a name.
const ARN_HEAD = /\barn:aws[\w-]*:[\w-]*:[\w-]*:\d*:$/;
const HYPHEN_NAME = /^[a-z0-9]+(?:-[a-z0-9]+){2,}$/;
// A pattern that looks for credentials, and not one: `"password|secret|token"`, `"^(?=.*[A-Z]).{8,}$"`.
const PATTERN = /^\^.*\$$|\(\?[=:!]|^\w+(?:\|\w+){2,}/;
// `dictKey`, `limitKey`: what finds a record, not what opens a door.
const LOOKUP_KEY = /^(?:dict|limit|credential|cache|redis|lock|idempotency|s3|object)?_?key$/i;
const NO_VALUE = /^no_/i; // NO_CREDENTIAL = -1
// An expression given to a variable: `let clientSecret = generate()`. A text in code has quotes.
const METHOD_CALL = /^[A-Za-z_$][\w$]*(?:\.[\w$]+)+\(/;
const DECLARES = /\b(?:const|let|var)[ \t]+$/;

/** The words of a name: `passwordSHA256` and `password_sha256` both give `password` and `sha256`. */
function wordsOf(name) {
    return name
        .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
        .replace(/([A-Z])([A-Z][a-z])/g, "$1_$2")
        .split(/[^A-Za-z0-9]+/)
        .filter(Boolean);
}

const flat = (text) => text.replace(/[^A-Za-z0-9]/g, "").toLowerCase();

/** Does the name say the value is something else? `key` alone names a row, a cache entry or a file. */
function namesAnotherThing(field, value) {
    const words = wordsOf(field);
    if (words.length > MAX_NAME_WORDS || LOOKUP_KEY.test(field) || NO_VALUE.test(field) || POINTS_TO_ONE.test(words[words.length - 1] || "")) return true;
    // `X_PARTNER_SECRET = "X-Partner-Secret"`: the value is the name of a header or of a reason.
    return flat(value).length > 0 && flat(field).includes(flat(value));
}

const isMadeUpValue = (value) => [MADE_UP, VERSION_RANGE, PATTERN, UNSIGNED_JWT].some((re) => re.test(value));
const isSampleAddress = (after) => [SAME_USER_AND_PASSWORD, USER_PLACEHOLDER].some((re) => re.test(after));
const isExpression = (value, before) => DECLARES.test(before) || METHOD_CALL.test(value);
// `AssertionError [ERR_ASSERTION]: showCredential: x-actor-name`
const isAssertion = (value, before) => ASSERTION.test(before) && !/\d/.test(value);
const isPartOfPath = (field, before) => before.endsWith("/") && HYPHEN_NAME.test(field);
// `sk_live_9f3a...`: a key cut short in a text.
const isCutShort = ({ named, field, value }, after) => (named || CUTTABLE.test(field)) && after.includes(`${value}...`);

const isOtherText = ({ value, field, quoted }, before) => isPartOfPath(field, before) || (!quoted && (isExpression(value, before) || isAssertion(value, before)));

/**
 * Is this finding plainly no exposed credential?
 * @param {{ value?: string, field?: (string|null), quoted?: boolean, named?: boolean }} hit - `named`:
 *   the value has a provider's own format
 * @param {{ before: string, after: string }} around - the text right before the match, and from it on
 * @returns {boolean}
 */
function isNoise({ value = "", field, quoted, named }, { before, after }) {
    if (isMadeUpValue(value) || isSampleAddress(after) || ARN_HEAD.test(before)) return true;
    if (isCutShort({ named, field, value }, after)) return true;
    if (named) return SEQUENCE.test(value);
    return Boolean(field) && (namesAnotherThing(field, value) || isOtherText({ value, field, quoted }, before));
}

module.exports = { isNoise, wordsOf };
