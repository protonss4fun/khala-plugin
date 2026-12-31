"use strict";

// WHICH ACCOUNT PAID FOR EACH REQUEST — for the usage split by role (usage-roles.js).
//
// Someone with two Claude accounts may switch between them in the middle of a session, and the
// transcript does not say which one answered. So, with the smart quota on (`smartQuota`), the hooks
// note the account of the moment at each prompt and at the end of each turn (a limit reached included). Two notes in a row with
// the same account tell the account of everything in between; anything else stays "not known".
//
// THE ACCOUNT NEVER LEAVES THE MACHINE:
//   · of the account, only its opaque id is read (never the name, the e-mail or a token), and the
//     note keeps a fingerprint of it, in `~/.khala/tmp` (0600);
//   · the report carries a code made of that fingerprint and the organization's id: the same account
//     has one code on every machine of the person, and another one in another organization;
//   · a session paid by an API key, a gateway token or a cloud provider has no account: no code.
//
// Native modules only (hooks/ has no node_modules).

const crypto = require("crypto");
const fs = require("fs");
const os = require("os");
const path = require("path");

const { credentialsPathFor } = require("./machine-credentials");
const { ownerOf, writeJson } = require("./local-store");
const { buildAuthHeaders } = require("./session-capture");
const { privateTmpDir, ensurePrivateTmpDir } = require("./private-tmp");
const { withLock } = require("./file-lock");
const memorySettings = require("./memory-settings");

// Not `khala-…`, whose files go after a week idle: a session resumed later would report its earlier
// requests without the account. These last longer than Claude Code keeps a transcript (30 days).
const NOTES_PREFIX = "account-notes-";
const NOTES_MAX_AGE_MS = 35 * 24 * 60 * 60 * 1000;
// A key belongs to one organization for as long as it exists: asking again is only a safety net.
const ORGANIZATION_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;
const MAX_SPANS = 200;
const REQUEST_TIMEOUT_MS = 3000;
const OWNER_CHARS = 16;
const CODE_CHARS = 32;
const ID_PATTERN = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
// With one of these, the requests are not paid by the signed-in account.
const OTHER_PAYER = ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "CLAUDE_CODE_USE_BEDROCK", "CLAUDE_CODE_USE_VERTEX", "CLAUDE_CODE_USE_FOUNDRY"];

const sha256 = (text) => crypto.createHash("sha256").update(text).digest("hex");
const notesPath = (sessionId, dir) => path.join(dir, `${NOTES_PREFIX}${String(sessionId).replace(/[^A-Za-z0-9_-]/g, "_")}.json`);
const isId = (value) => typeof value === "string" && ID_PATTERN.test(value);

/** The id in Claude Code's own file, or "". Nothing else of that file is kept. */
function signedInId(env, fsImpl) {
    try {
        const file = path.join(env.CLAUDE_CONFIG_DIR || os.homedir(), ".claude.json");
        const { oauthAccount } = JSON.parse(fsImpl.readFileSync(file, "utf8"));
        return oauthAccount && isId(oauthAccount.accountUuid) ? oauthAccount.accountUuid : "";
    } catch {
        return "";
    }
}

/**
 * The fingerprint of the account that pays for this session now, or "" when it cannot be told.
 * @param {object} [env=process.env]
 * @param {typeof fs} [fsImpl=fs]
 * @returns {string}
 */
function currentAccount(env = process.env, fsImpl = fs) {
    if (OTHER_PAYER.some((name) => env[name] && env[name] !== "0")) return "";
    // The app that opened the session says which account it uses; a token given by hand does not.
    let id = isId(env.CLAUDE_CODE_ACCOUNT_UUID) ? env.CLAUDE_CODE_ACCOUNT_UUID : "";
    if (!id && !env.CLAUDE_CODE_OAUTH_TOKEN) id = signedInId(env, fsImpl);
    return id ? sha256(`account\n${id.toLowerCase()}`) : "";
}

const isSpan = (span) => Boolean(span) && Number.isFinite(span.from) && Number.isFinite(span.to) && typeof span.account === "string";

/** The stretches of the session with a known account, oldest first; `[]` on any problem. */
function readSpans(sessionId, dir = privateTmpDir()) {
    try {
        const spans = JSON.parse(fs.readFileSync(notesPath(sessionId, dir), "utf8"));
        return Array.isArray(spans) ? spans.filter(isSpan) : [];
    } catch {
        return [];
    }
}

/**
 * Notes the account in use now. Reads and writes nothing with the smart quota or the usage report off. Never throws: a note that is
 * lost only leaves that stretch without an account.
 * @param {string} sessionId
 * @param {object} env
 * @param {({ url: string, apiKey: string }|null)} auth
 * @param {object} [deps] - `isOn`, `account`, `now`, `dir` (tests)
 */
function noteAccount(sessionId, env, auth, deps = {}) {
    try {
        if (!sessionId || !auth || env.KHALA_SESSION_USAGE === "0" || !(deps.isOn || memorySettings.isOn)("smartQuota", env, auth)) return;
        const account = (deps.account || currentAccount)(env);
        const dir = deps.dir || ensurePrivateTmpDir();
        const now = deps.now || Date.now();
        const file = notesPath(sessionId, dir);
        withLock(`${file}.lock`, () => {
            const spans = readSpans(sessionId, dir);
            const last = spans[spans.length - 1];
            if (last && last.account === account) last.to = Math.max(last.to, now);
            else spans.push({ from: now, to: now, account });
            writeJson(file, spans.slice(-MAX_SPANS));
        });
    } catch {
        // that stretch stays without an account
    }
}

/** The fingerprint noted around a moment (ms), or "". */
function accountAt(spans, ms) {
    const span = spans.find(({ from, to }) => ms >= from && ms <= to);
    return span ? span.account : "";
}

/** This credential's copy of its organization, or null. */
function savedOrganization(file, owner) {
    try {
        const saved = JSON.parse(fs.readFileSync(file, "utf8"));
        return saved.owner === owner && isId(saved.organizationId) ? saved : null;
    } catch {
        return null;
    }
}

/** What the API says is the organization of this credential, or "". Never throws. */
async function askOrganization(auth, fetchImpl) {
    try {
        const response = await fetchImpl(`${String(auth.url).replace(/\/+$/, "")}/me`, {
            headers: { ...buildAuthHeaders({ apiKey: auth.apiKey }), accept: "application/json" },
            signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
        });
        if (!response.ok) return "";
        const body = await response.json();
        const { tenantId } = (body && body.data) || body || {};
        return isId(tenantId) ? tenantId : "";
    } catch {
        return "";
    }
}

/**
 * The organization of this credential: the copy while it is fresh, else what the API says; with the
 * API out, the old copy. "" when not known. Deleting the file asks again.
 */
async function organizationOf(auth, env, fetchImpl) {
    const owner = ownerOf(auth);
    const file = path.join(path.dirname(credentialsPathFor(env)), `organization-${owner.slice(0, OWNER_CHARS)}.json`);
    const saved = savedOrganization(file, owner);
    const age = saved ? Date.now() - saved.savedAt : NaN;
    if (age >= 0 && age < ORGANIZATION_MAX_AGE_MS) return saved.organizationId;
    const organizationId = await askOrganization(auth, fetchImpl);
    if (!organizationId) return saved ? saved.organizationId : "";
    try {
        fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
        writeJson(file, { owner, savedAt: Date.now(), organizationId });
    } catch {
        // asked again at the next report
    }
    return organizationId;
}

/**
 * Tells the code of the account that paid at a moment of the session, for the report. Never throws:
 * without the notes or the organization, every moment is "".
 * @param {string} sessionId
 * @param {object} env
 * @param {{ url: string, apiKey: string }} auth
 * @param {object} [deps] - `fetchImpl`, `dir` (tests)
 * @returns {Promise<(ms: number) => string>}
 */
async function accountCodes(sessionId, env, auth, deps = {}) {
    const unknown = () => "";
    try {
        const spans = readSpans(sessionId, deps.dir);
        if (!spans.some((span) => span.account)) return unknown;
        const organizationId = await organizationOf(auth, env, deps.fetchImpl || fetch);
        if (!organizationId) return unknown;
        return (ms) => {
            const account = accountAt(spans, ms);
            return account ? sha256(`${organizationId.toLowerCase()}\n${account}`).slice(0, CODE_CHARS) : "";
        };
    } catch {
        return unknown;
    }
}

module.exports = { currentAccount, noteAccount, readSpans, accountCodes, NOTES_PREFIX, NOTES_MAX_AGE_MS };
