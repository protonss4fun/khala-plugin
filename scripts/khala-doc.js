#!/usr/bin/env node
"use strict";

// Team document sent from the session (Khala), behind /khala:doc. The session's own AI reads a
// .md or .pdf and writes a reading as JSON; this script gives it what it needs to read and then
// sends the original file with that reading.
//
// Usage:
//   node scripts/khala-doc.js context <file> [--project <id>] [--refresh]
//       prints one JSON: project, file, concepts the project already has, the reading prompt and
//       `readingPath`, a path in a new private folder for the AI to write the reading to
//   node scripts/khala-doc.js send <file> <reading.json> [--project <id>] [--replace]
//       checks the reading, sends it with the file and shows the link. Exit 2 = the project
//       already has a document with this name (nothing was changed; --replace replaces it)
//   node scripts/khala-doc.js compare <file> <reading.json> [--project <id>]
//       sends the same as `send` to the comparison route and prints one JSON with what changes
//       against the version in Khala (`null` when there is none); changes nothing
//
// The project is the one of the current directory, not of the file's folder. Everything that can be
// checked here is checked before any request. Zero external dependencies; the credential resolves as
// in the hooks (`hooks/env-fallback.js`). NEVER prints the api-key or the reading's content, and the
// audit line has no file name. Text for a person comes from `hooks/messages/khala-doc.js`.

const crypto = require("crypto");
const fs = require("fs");
const os = require("os");
const path = require("path");
const audit = require("../hooks/audit-log");
const { clientHeader } = require("../hooks/client-version");
const { DEFAULT_URL } = require("../hooks/default-url");
const docCache = require("../hooks/doc-cache");
const envFallback = require("../hooks/env-fallback");
const { configuredValue } = require("../hooks/env-values");
const { translator } = require("../hooks/i18n");
const { safeProjectDir, writeJson } = require("../hooks/local-store");
const messages = require("../hooks/messages/khala-doc");
const { ensurePrivateTmpDir, privateTmpDir, pruneOld } = require("../hooks/private-tmp");
const { isProjectBlocked, markRestricted, RESTRICTED_CODE } = require("../hooks/project-access");
const { NAME_TAKEN_CODE } = require("../hooks/project-name-conflict");
const { projectIdForPath, learnProjects } = require("../hooks/project-id");
const { cleanBlock, cleanLine, cleanList } = require("../hooks/sanitize");

// The send's deadline: a base, plus the time to upload at the slowest rate we wait for.
const SEND_BASE_TIMEOUT_MS = 70000;
const SEND_FLOOR_BYTES_PER_SECOND = (1024 * 1024) / 8; // 1 Mbit/s: about 230 s in all for 20 MB
const EXIT_EXISTS = 2;
const MEDIA_TYPES = Object.freeze({ ".md": "text/markdown", ".markdown": "text/markdown", ".pdf": "application/pdf" });
const MAX_FILE_BYTES = 20 * 1024 * 1024;
const PDF_SIGNATURE = "%PDF-";
// A proxy's answer to the send: the API may have saved the document behind it.
const GATEWAY_STATUSES = Object.freeze([502, 503, 504]);
// The reading's contract: the API's limits.
const LIMITS = Object.freeze({ sections: 60, title: 160, body: 4000, concepts: 8, concept: 64, summary: 1200, bytes: 900 * 1024 });
// The observations the reading may add: the same types a session records, with the API's limits.
const OBSERVATION_LIMITS = Object.freeze({ observations: 10, subtitle: 240, facts: 8, fact: 300, narrative: 2000, files: 20, file: 512 });
const SECTION_KINDS = Object.freeze(["rule", "decision", "procedure", "fact", "contact", "glossary", "other"]);
const OBSERVATION_TYPES = Object.freeze(["discovery", "feature", "change", "bugfix", "refactor", "decision", "security"]);
const READING_FIELDS = Object.freeze(["promptVersion", "summary", "sections", "observations"]);
const SECTION_FIELDS = Object.freeze(["kind", "title", "body", "concepts", "pages"]);
const OBSERVATION_FIELDS = Object.freeze(["type", "title", "subtitle", "facts", "narrative", "concepts", "files", "pages"]);
const PAGES_FIELDS = Object.freeze(["from", "to"]);
const MAX_PROBLEMS_SHOWN = 10;
// The reading the script asks for: `<private tmp>/doc-reading-XXXXXX/reading.json`, next to the record
// of what was read. Only these two files are ever deleted.
const READING_DIR_PREFIX = "doc-reading-";
const READING_DIR = /^doc-reading-[A-Za-z0-9]{6}$/;
const READING_FILE = "reading.json";
const SOURCE_FILE = "source.json";
// eslint-disable-next-line no-control-regex
const CONTROL_CHARS = /[\u0000-\u001f\u007f-\u009f]/;

// The catalog entry of each refusal: by the API's code first, then by the status.
const KEY_BY_CODE = Object.freeze({
    [RESTRICTED_CODE]: "projectRestricted",
    [NAME_TAKEN_CODE]: "projectNameTaken",
    DOCUMENT_NAME_TAKEN: "nameTaken",
    DOCUMENT_TOO_LARGE: "tooLarge",
    DOCUMENT_QUOTA_EXCEEDED: "quotaExceeded",
    DOCUMENT_UNSUPPORTED_TYPE: "unsupportedType",
    DOCUMENT_NO_TEXT: "noText",
    DOCUMENT_READING_INVALID: "readingRefused",
    ORG_SUSPENDED: "orgSuspended",
    ORG_DEACTIVATED: "orgDeactivated",
    USER_SUSPENDED: "userSuspended",
});
const KEY_BY_STATUS = Object.freeze({
    401: "badKey",
    403: "noWriteAccess",
    404: "projectUnknown",
    413: "tooLarge",
    422: "contentBlocked",
    429: "tooManyRequests",
});

/** An error whose text is a catalog entry. */
function refuse(key, vars, exitCode = 1) {
    return Object.assign(new Error(key), { catalogKey: key, vars, exitCode });
}

// ---------------------------------------------------------------- arguments and file

/**
 * @param {string[]} argv
 * @returns {{ command: string, files: string[], project: (string|undefined), flag: boolean }}
 *   `flag` is the command's own one: --refresh (context) or --replace (send); compare has none
 */
function parseArgs(argv) {
    const [command, ...rest] = argv;
    if (!Object.hasOwn(COMMANDS, command)) throw refuse("usage");
    const spec = COMMANDS[command];
    const args = { command, files: [], project: undefined, flag: false };
    while (rest.length) {
        const arg = rest.shift();
        if (arg === "--project") args.project = rest.shift() || "";
        else if (arg === spec.flag) args.flag = true;
        else if (!arg || arg.startsWith("--")) throw refuse("usage");
        else args.files.push(arg);
    }
    if (args.files.length !== spec.files || args.project === "") throw refuse("usage");
    return args;
}

/** The url and key, or the way to get them. */
function authOf(env) {
    const apiKey = configuredValue(env.KHALA_API_KEY);
    if (!apiKey) throw refuse("noApiKey");
    return { url: (configuredValue(env.KHALA_URL) || DEFAULT_URL).replace(/\/+$/, ""), apiKey };
}

/**
 * An argument as an absolute path. The command quotes its paths, so the shell never expands the
 * person's `~/` (`~\` on Windows): it is done here.
 */
function pathOf(arg, cwd) {
    const home = arg.startsWith("~/") || (process.platform === "win32" && arg.startsWith("~\\"));
    return home ? path.join(os.homedir(), arg.slice(2)) : path.resolve(cwd, arg);
}

/**
 * The project: `--project`, else the one of the session's directory. Refuses a blocked one. An id
 * may have `/`, `:`, spaces and accents (the API has such projects); a control character is never
 * in one, and `.` or `..`, which `safeProjectDir` empties, would change the route.
 */
async function projectOf(chosen, cwd, env, auth, fetchImpl) {
    if (!chosen) await learnProjects({ home: cwd }, { ...env, KHALA_API_KEY: auth.apiKey, KHALA_URL: auth.url }, { fetchImpl });
    const projectId = chosen || projectIdForPath(cwd, { env });
    if (!safeProjectDir(projectId) || CONTROL_CHARS.test(projectId)) throw refuse("noProject");
    if (isProjectBlocked(projectId, auth)) throw refuse("projectRestricted");
    return projectId;
}

/** Is the content what the extension says? The API's own check: the PDF signature, or UTF-8 without NUL. */
function matchesType(mediaType, buffer) {
    if (mediaType === "application/pdf") return buffer.subarray(0, PDF_SIGNATURE.length).toString("latin1") === PDF_SIGNATURE;
    if (buffer.includes(0)) return false;
    try {
        new TextDecoder("utf-8", { fatal: true }).decode(buffer);
        return true;
    } catch {
        return false;
    }
}

/** Reads the document after checking its extension and size, and then its content. */
function documentOf(file) {
    const document = readDocument(file);
    if (!matchesType(document.mediaType, document.buffer)) throw refuse("contentMismatch");
    return document;
}

function readDocument(file) {
    const mediaType = MEDIA_TYPES[path.extname(file).toLowerCase()];
    if (!mediaType) throw refuse("unsupportedFile");
    try {
        const stat = fs.statSync(file);
        if (stat.isFile()) {
            if (stat.size > MAX_FILE_BYTES) throw refuse("fileTooLarge");
            return { file, mediaType, buffer: fs.readFileSync(file) };
        }
    } catch (error) {
        if (error.catalogKey) throw error;
    }
    throw refuse("fileUnreadable", { file: cleanLine(file) });
}

/** Pages of a PDF by its `/Type /Page` objects; null when none is in clear (compressed objects). */
function pagesOf({ mediaType, buffer }) {
    if (mediaType !== "application/pdf") return null;
    const pages = buffer.toString("latin1").match(/\/Type\s*\/Page(?![A-Za-z])/g);
    return pages ? pages.length : null;
}

// ---------------------------------------------------------------- the reading

const isObject = (value) => Boolean(value) && typeof value === "object" && !Array.isArray(value);

/** The check of one text field: `[]` or one problem. Never carries the value. */
function textProblems(field, value, max) {
    if (typeof value !== "string" || !/\S/.test(value)) return [{ field, problem: "problemText" }];
    return value.length > max ? [{ field, problem: "problemLong", max }] : [];
}

function integerProblems(field, value) {
    return Number.isSafeInteger(value) && value >= 1 ? [] : [{ field, problem: "problemInteger" }];
}

/** Not an object, or with a field out of `allowed` (which is listed; the stray name is not echoed). */
function shapeProblems(field, value, allowed) {
    if (!isObject(value)) return [{ field, problem: "problemObject" }];
    const stray = Object.keys(value).some((key) => !allowed.includes(key));
    return stray ? [{ field, problem: "problemUnknown", allowed: allowed.join(", ") }] : [];
}

function conceptProblems(concepts) {
    const field = "concepts";
    if (!Array.isArray(concepts) || concepts.length > LIMITS.concepts) return [{ field, problem: "problemCount", min: 0, max: LIMITS.concepts }];
    return concepts.flatMap((concept) => textProblems(field, concept, LIMITS.concept)).slice(0, 1);
}

function pagesProblems(pages) {
    if (pages === undefined) return [];
    const shape = shapeProblems("pages", pages, PAGES_FIELDS);
    if (shape.length) return shape;
    const numbers = PAGES_FIELDS.flatMap((field) => integerProblems(`pages.${field}`, pages[field]));
    if (numbers.length) return numbers;
    return pages.from <= pages.to ? [] : [{ field: "pages", problem: "problemOrder" }];
}

function sectionProblems(section) {
    if (!isObject(section)) return shapeProblems("sections", section, SECTION_FIELDS);
    return [
        ...shapeProblems("sections", section, SECTION_FIELDS),
        ...(SECTION_KINDS.includes(section.kind) ? [] : [{ field: "kind", problem: "problemKind", allowed: SECTION_KINDS.join(", ") }]),
        ...textProblems("title", section.title, LIMITS.title),
        ...textProblems("body", section.body, LIMITS.body),
        ...conceptProblems(section.concepts),
        ...pagesProblems(section.pages),
    ];
}

/** An optional text field: absent is fine. */
const optionalTextProblems = (field, value, max) => (value === undefined ? [] : textProblems(field, value, max));

/** An optional list of texts: absent is fine; at most `maxItems`, each up to `maxChars`. */
function optionalListProblems(field, list, maxItems, maxChars) {
    if (list === undefined) return [];
    if (!Array.isArray(list) || list.length > maxItems) return [{ field, problem: "problemCount", min: 0, max: maxItems }];
    return list.flatMap((item) => textProblems(field, item, maxChars)).slice(0, 1);
}

function observationProblems(observation) {
    const L = OBSERVATION_LIMITS;
    if (!isObject(observation)) return shapeProblems("observations", observation, OBSERVATION_FIELDS);
    return [
        ...shapeProblems("observations", observation, OBSERVATION_FIELDS),
        ...(OBSERVATION_TYPES.includes(observation.type) ? [] : [{ field: "type", problem: "problemKind", allowed: OBSERVATION_TYPES.join(", ") }]),
        ...textProblems("title", observation.title, LIMITS.title),
        ...optionalTextProblems("subtitle", observation.subtitle, L.subtitle),
        ...optionalListProblems("facts", observation.facts, L.facts, L.fact),
        ...optionalTextProblems("narrative", observation.narrative, L.narrative),
        ...optionalListProblems("concepts", observation.concepts, LIMITS.concepts, LIMITS.concept),
        ...optionalListProblems("files", observation.files, L.files, L.file),
        ...pagesProblems(observation.pages),
    ];
}

/** The optional `observations`: a list of up to 10, each checked like a section. */
function observationsProblems(observations) {
    if (observations === undefined) return [];
    if (!Array.isArray(observations) || observations.length > OBSERVATION_LIMITS.observations) {
        return [{ field: "observations", problem: "problemCount", min: 0, max: OBSERVATION_LIMITS.observations }];
    }
    return observations.flatMap((observation, index) => observationProblems(observation).map((problem) => ({ observation: index + 1, ...problem })));
}

/**
 * What the API would refuse in the reading, in order: the section's number (from 1) and the field,
 * never the content.
 * @param {unknown} reading
 * @returns {Array<{ section?: number, field: string, problem: string }>} [] when it is valid
 */
function readingProblems(reading) {
    if (!isObject(reading)) return shapeProblems("reading", reading, READING_FIELDS);
    const { promptVersion, summary, sections } = reading;
    const countOk = Array.isArray(sections) && sections.length >= 1 && sections.length <= LIMITS.sections;
    return [
        ...shapeProblems("reading", reading, READING_FIELDS),
        ...integerProblems("promptVersion", promptVersion),
        ...textProblems("summary", summary, LIMITS.summary),
        ...(countOk
            ? sections.flatMap((section, index) => sectionProblems(section).map((problem) => ({ section: index + 1, ...problem })))
            : [{ field: "sections", problem: "problemCount", min: 1, max: LIMITS.sections }]),
        ...observationsProblems(reading.observations),
    ];
}

const placeOf = (vars) => (vars.section ? "placeSection" : vars.observation ? "placeObservation" : "placeTop");

/** One line per problem, in the person's language. */
function describeProblems(problems, t) {
    return problems
        .slice(0, MAX_PROBLEMS_SHOWN)
        .map(({ problem, ...vars }) => `  - ${t(placeOf(vars), { ...vars, problem: t(problem, vars) })}`)
        .join("\n");
}

/**
 * The reading, checked, with the JSON that is sent: compact, so the limit is measured in the bytes
 * that leave and the multipart encoding (which rewrites line breaks) changes nothing.
 */
function readingOf(file, t) {
    let text;
    try {
        text = fs.readFileSync(file, "utf8");
    } catch {
        throw refuse("readingUnreadable", { file: cleanLine(file) });
    }
    let reading;
    try {
        reading = JSON.parse(text);
    } catch {
        throw refuse("readingNotJson"); // the parser's message quotes the content
    }
    const problems = readingProblems(reading);
    if (problems.length) throw refuse("readingInvalid", { problems: describeProblems(problems, t) });
    // An empty list is left out: a Khala server older than the observations still takes the reading.
    const json = JSON.stringify(Array.isArray(reading.observations) && reading.observations.length === 0 ? { ...reading, observations: undefined } : reading);
    if (Buffer.byteLength(json) > LIMITS.bytes) throw refuse("readingTooLarge");
    return { json, sections: reading.sections, observations: reading.observations || [] };
}

/** What ties a reading to a document: the project and the hash of the file's bytes. */
const sourceOf = ({ projectId, document }) => ({ projectId, sha256: crypto.createHash("sha256").update(document.buffer).digest("hex") });

/**
 * A new private folder (0700) for the reading, with the record of what is being read; the folders
 * left for a week are swept.
 */
function newReadingPath(session) {
    const { env } = session;
    pruneOld(READING_DIR_PREFIX, { env });
    const dir = fs.mkdtempSync(path.join(ensurePrivateTmpDir(env), READING_DIR_PREFIX));
    writeJson(path.join(dir, SOURCE_FILE), sourceOf(session));
    return path.join(dir, READING_FILE);
}

/** The folder of a reading when it is one `newReadingPath` made; null for any other place. */
function ownReadingDir(file, env) {
    try {
        const dir = fs.realpathSync(path.dirname(file));
        return path.dirname(dir) === fs.realpathSync(privateTmpDir(env)) && READING_DIR.test(path.basename(dir)) ? dir : null;
    } catch {
        return null;
    }
}

/**
 * Refuses a reading of another project or of another content: what goes up is what was read and
 * shown. A reading the person wrote somewhere else has no record, and no tie.
 */
function checkSource(readingFile, session) {
    const dir = ownReadingDir(readingFile, session.env);
    if (!dir) return;
    let saved;
    try {
        saved = JSON.parse(fs.readFileSync(path.join(dir, SOURCE_FILE), "utf8"));
    } catch {
        saved = null;
    }
    const now = sourceOf(session);
    if (!saved || typeof saved.projectId !== "string") throw refuse("sourceChanged");
    if (saved.projectId !== now.projectId) throw refuse("sourceProject", { read: cleanLine(saved.projectId), project: cleanLine(now.projectId) });
    if (saved.sha256 !== now.sha256) throw refuse("sourceChanged");
}

/**
 * Marks, in the reading's record, that a send found a document with this name. `compare` runs
 * without a permission prompt, so it needs this mark: a send the person said yes to came first.
 */
function markExists(readingFile, env) {
    const dir = ownReadingDir(readingFile, env);
    if (!dir) return;
    const file = path.join(dir, SOURCE_FILE);
    try {
        writeJson(file, { ...JSON.parse(fs.readFileSync(file, "utf8")), exists: true });
    } catch {
        // no mark: compare refuses, and the command asks without the comparison
    }
}

/** Is it the `reading.json` that `context` made, not a link, and one a send found taken? */
function comparableReading(file, env) {
    const dir = ownReadingDir(file, env);
    if (!dir || path.basename(file) !== READING_FILE) return false;
    try {
        if (fs.lstatSync(file).isSymbolicLink()) return false;
        return JSON.parse(fs.readFileSync(path.join(dir, SOURCE_FILE), "utf8")).exists === true;
    } catch {
        return false;
    }
}

/** Deletes the reading and its record only when `newReadingPath` named it; any other file stays. */
function dropReading(file, env) {
    const dir = ownReadingDir(file, env);
    if (!dir || path.basename(file) !== READING_FILE) return;
    try {
        for (const name of [READING_FILE, SOURCE_FILE]) fs.rmSync(path.join(dir, name), { force: true });
        fs.rmdirSync(dir); // refuses a folder with something else in it
    } catch {
        // the weekly sweep takes what is left
    }
}

// ---------------------------------------------------------------- answers

/** Whole seconds of a Retry-After; undefined for a date or nothing. */
const secondsOf = (retryAfter) => (/^\d{1,5}$/.test(retryAfter || "") ? retryAfter : undefined);

/** The error of a refusal (`docCache.refusalOf`). A restricted project is also blocked here. */
function refusalError(failure, { projectId, auth }) {
    const { status, code, retryAfter } = failure;
    if (code === RESTRICTED_CODE) markRestricted(projectId, auth);
    const byCode = Object.hasOwn(KEY_BY_CODE, code || "") ? KEY_BY_CODE[code] : undefined;
    const key = byCode || KEY_BY_STATUS[status] || (status >= 500 ? "serverError" : "refused");
    return refuse(key, { status, seconds: secondsOf(retryAfter) });
}

/** 409 DOCUMENT_EXISTS: what is there now. The server may not know the author's name. */
function existsError(details, file) {
    const { name, version, uploadedBy } = details || {};
    const vars = {
        name: cleanLine(name) || cleanLine(path.basename(file)),
        version: Number.isInteger(version) ? version : undefined,
        author: cleanLine(uploadedBy && uploadedBy.name),
    };
    return refuse("exists", vars, EXIT_EXISTS);
}

// ---------------------------------------------------------------- context

/** Why the prompt did not come, in a few words. */
function reasonOf({ status, reason }, t) {
    return status ? `HTTP ${status}` : reason || t("unexpectedAnswer");
}

function promptError(failure, session) {
    if (docCache.isRefusal(failure) || failure.status === 429) return refusalError(failure, session);
    if (failure.status === 404) return refuse("promptOldApi");
    return refuse("promptUnavailable", { reason: reasonOf(failure, session.t) });
}

/** Prints what the session's AI needs to read the document. */
async function context(session) {
    const { projectId, document, auth, env, flag: refresh, fetchImpl, now, t, out, errOut } = session;
    let failure;
    const source = { auth, refresh, fetchImpl, now, onFailure: (why) => (failure = why) };

    const prompt = await docCache.prompt({ ...source, env });
    if (!prompt) throw promptError(failure, session);
    if (failure) errOut.write(`\n${t("usingCopy", { reason: reasonOf(failure, t), version: prompt.version })}\n`);

    failure = undefined;
    const concepts = await docCache.concepts({ ...source, projectId });
    // The send would be refused too: say it before the AI spends tokens on the document.
    if (failure && docCache.isRefusal(failure)) throw refusalError(failure, session);

    const { file, mediaType, buffer } = document;
    const result = { projectId, file, mediaType, bytes: buffer.length, pages: pagesOf(document), concepts, prompt, readingPath: newReadingPath(session) };
    out.write(`${JSON.stringify(result)}\n`);
}

// ---------------------------------------------------------------- send

/** How long to wait for the send of this many bytes. */
const sendTimeoutMs = (bytes) => SEND_BASE_TIMEOUT_MS + Math.ceil((bytes / SEND_FLOOR_BYTES_PER_SECOND) * 1000);

/** POST of the original file and the reading to `route`. Rejects only on a network error or timeout. */
function post({ projectId, document, auth, fetchImpl }, route, json) {
    const { file, mediaType, buffer } = document;
    const form = new FormData();
    form.append("file", new Blob([buffer], { type: mediaType }), path.basename(file));
    form.append("reading", json);
    return fetchImpl(`${auth.url}/projects/${encodeURIComponent(projectId)}${route}`, {
        method: "POST",
        headers: { "x-api-key": auth.apiKey, accept: "application/json", ...clientHeader() },
        body: form,
        signal: AbortSignal.timeout(sendTimeoutMs(buffer.length + Buffer.byteLength(json))),
    });
}

/** The document in a 2xx answer, or null when the body is not one (a proxy page, for example). */
async function documentIn(response) {
    try {
        const view = await response.json();
        return view && typeof view.id === "string" && view.id && Number.isInteger(view.version) ? view : null;
    } catch {
        return null;
    }
}

/** The catalog entry of an accepted document: indexed, or held by the content filter. */
function acceptedKey({ status, pendingStatus }) {
    if (status === "blocked") return "blocked";
    return pendingStatus === "blocked" ? "blockedVersion" : "sent";
}

/** The document's page: the portal is the API's URL without the final `/api`. */
function documentLink({ url }, projectId, id) {
    return `${url.replace(/\/api$/, "")}/projects/${encodeURIComponent(projectId)}?doc=${encodeURIComponent(id)}`;
}

/** The error of a refused send. A name taken is marked in the reading's record, for `compare`. */
function sendError(failure, session, readingFile) {
    const { status, code, details } = failure;
    if (code === "DOCUMENT_EXISTS") {
        markExists(readingFile, session.env);
        return existsError(details, session.document.file);
    }
    return GATEWAY_STATUSES.includes(status) ? refuse("gatewayError", { status }) : refusalError(failure, session);
}

/** Sends the document with the reading, shows the result and leaves one line in the audit trail. */
async function send(session) {
    const { args, cwd, projectId, auth, env, t, out } = session;
    const readingFile = pathOf(args.files[1], cwd);
    checkSource(readingFile, session);
    const { json, sections, observations } = readingOf(readingFile, t);

    const startedAt = Date.now();
    const record = (entry) =>
        audit.record({ hook: "doc", step: "send", project: projectId, count: sections.length, ms: Date.now() - startedAt, ...entry }, env);

    let response;
    try {
        response = await post(session, `/documents/reading${session.flag ? "?replace=true" : ""}`, json);
    } catch (error) {
        const reason = audit.errorLabel(error);
        record({ outcome: "failed", reason });
        throw refuse(reason === "TimeoutError" ? "timeout" : "unreachable", { reason });
    }
    const { status } = response;
    if (!response.ok) {
        const failure = await docCache.refusalOf(response);
        // Only a code goes to the trail, never free text from the server.
        record({ outcome: "rejected", status, reason: /^[A-Z_]{1,60}$/.test(failure.code || "") ? failure.code : undefined });
        throw sendError(failure, session, readingFile);
    }
    const view = await documentIn(response);
    if (!view) {
        record({ outcome: "unknown", status });
        throw refuse("notConfirmed");
    }

    const key = acceptedKey(view);
    record({ outcome: key === "sent" ? "accepted" : "blocked", status });
    if (key === "sent") {
        const concepts = [...sections, ...observations].flatMap((part) => part.concepts || []);
        docCache.addConcepts({ auth, projectId, concepts });
    }
    dropReading(readingFile, env);
    out.write(`\n✓ ${t(key, { project: cleanLine(projectId), version: view.version, sections: sections.length, observations: recordedObservations(view, observations) })}\n  ${documentLink(auth, projectId, view.id)}\n`);
}

/** The observations Khala says it recorded, when it says it; else the ones sent. */
const recordedObservations = (view, sent) => (Number.isSafeInteger(view.observations) && view.observations >= 0 ? view.observations : sent.length);

// ---------------------------------------------------------------- compare

// The 404s that are the API's own answer. Any other 404 comes from a server without the route: one
// older than the comparison has no POST under `/documents/reading/`, so its router answers 404.
const API_NOT_FOUND_CODES = Object.freeze([RESTRICTED_CODE, "DOCUMENT_UNKNOWN_PROJECT"]);
const COMPARISON_SECTIONS = Object.freeze(["added", "removed", "changed"]);
// What enters the session's context however much the server sends: the server cuts at 2,000 lines.
const MAX_HUNKS_CHARS = 200000;

const isCount = (value) => Number.isSafeInteger(value) && value >= 0;
const isTextList = (value) => Array.isArray(value) && value.every((item) => typeof item === "string");
const isTextOrNull = (value) => value === null || typeof value === "string";

/** Is the body in the shape of the API's `Comparison`? */
function isComparison(body) {
    if (!isObject(body)) return false;
    const { lines, sections, summaries, hunks, truncated } = body;
    const checks = [
        () => isObject(lines) && isCount(lines.added) && isCount(lines.removed),
        () => isObject(sections) && COMPARISON_SECTIONS.every((key) => isTextList(sections[key])),
        () => isObject(summaries) && isTextOrNull(summaries.from) && isTextOrNull(summaries.to),
        () => typeof hunks === "string" && typeof truncated === "boolean",
    ];
    return checks.every((check) => check());
}

/**
 * The comparison the API answered, with only the fields the command uses and its text cleaned, plus
 * `base`: false when Khala had no version to compare with, and `countsOnly`: true when Khala gave
 * only the line counts (the platform's team, connected in an organization that is not its own: no
 * hunks, no sections, no summary of the current version). Null when the body is not one. The text
 * came from documents and other people: it is data.
 */
function comparisonOf(body) {
    if (!isComparison(body)) return null;
    const { lines, sections, summaries, truncated } = body;
    const summary = (text) => (text === null ? null : cleanBlock(text, LIMITS.summary));
    // Cut before cleaning, so the cleaning never runs over more than twice the cap.
    const raw = body.hunks.slice(0, 2 * MAX_HUNKS_CHARS);
    const hunks = cleanBlock(raw, Infinity);
    const cut = raw.length < body.hunks.length || hunks.length > MAX_HUNKS_CHARS || COMPARISON_SECTIONS.some((key) => sections[key].length > LIMITS.sections);
    // The API's comparison "without a base" (a legacy PDF without a stored reading, a Markdown object
    // that is gone): no summary of the current version, zero counts, no hunks, and truncated. A
    // Markdown without a stored reading also has no summary, but its hunks and counts are real.
    const noBase = summaries.from === null && body.hunks === "" && lines.added === 0 && lines.removed === 0 && truncated;
    return {
        lines: { added: lines.added, removed: lines.removed },
        sections: Object.fromEntries(COMPARISON_SECTIONS.map((key) => [key, cleanList(sections[key].slice(0, LIMITS.sections), LIMITS.title)])),
        summaries: { from: summary(summaries.from), to: summary(summaries.to) },
        hunks: cleanBlock(hunks, MAX_HUNKS_CHARS),
        truncated: truncated || cut,
        base: !noBase,
        countsOnly: body.countsOnly === true,
    };
}

/** The error of a refused comparison; null for a server without the route. */
function compareError(failure, session) {
    const { status, code } = failure;
    if (status === 404 && !API_NOT_FOUND_CODES.includes(code)) return null;
    if (status >= 500) return refuse("compareUnavailable", { reason: `HTTP ${status}` });
    return refusalError(failure, session);
}

/** The body of an accepted comparison: null for no body (204, or a 200 the server left empty). */
function comparisonBody(text) {
    if (!text.trim()) return null;
    try {
        return JSON.parse(text);
    } catch {
        throw refuse("compareUnexpected"); // the parser's message quotes the content
    }
}

/**
 * Compares the document and its reading with the version in Khala, without changing anything: the
 * same checks and multipart as `send`. Prints the comparison, or `null` when the project has no
 * document with this name. A server without the route gets a notice and exit 0, so the command
 * goes on as before the comparison existed. It runs without a permission prompt, so it takes only the
 * reading that `context` made, tied to this file and project, after a send (which asks) found the name
 * taken, and leaves its line in the audit trail.
 */
async function compare(session) {
    const { args, cwd, projectId, env, t } = session;
    const readingFile = pathOf(args.files[1], cwd);
    if (!comparableReading(readingFile, env)) throw refuse("compareNeedsContext");
    checkSource(readingFile, session);
    const { json } = readingOf(readingFile, t);

    const startedAt = Date.now();
    const record = (entry) => audit.record({ hook: "doc", step: "compare", project: projectId, ms: Date.now() - startedAt, ...entry }, env);
    let response;
    try {
        response = await post(session, "/documents/reading/compare", json);
    } catch (error) {
        const reason = audit.errorLabel(error);
        record({ outcome: "failed", reason });
        throw refuse("compareUnavailable", { reason });
    }
    await (response.ok ? printComparison : refusedComparison)(response, session, record);
}

/** A refused comparison: its error, or the notice of a server without the route (exit 0). */
async function refusedComparison(response, session, record) {
    const failure = await docCache.refusalOf(response);
    const error = compareError(failure, session);
    record({ outcome: error ? "rejected" : "unavailable", status: response.status, reason: /^[A-Z_]{1,60}$/.test(failure.code || "") ? failure.code : undefined });
    if (error) throw error;
    session.errOut.write(`\n! ${session.t("compareOldApi")}\n`);
}

/** Prints the comparison of an accepted answer, or `null`; refuses a body that is not one. */
async function printComparison(response, session, record) {
    const { status } = response;
    let text = "";
    try {
        if (status !== 204) text = await response.text();
    } catch (error) {
        // The connection fell or the deadline passed mid-body: a network failure, not a strange answer.
        const reason = audit.errorLabel(error);
        record({ outcome: "failed", status, reason });
        throw refuse("compareUnavailable", { reason });
    }
    let body;
    try {
        body = comparisonBody(text);
    } catch (error) {
        record({ outcome: "unknown", status });
        throw error;
    }
    const comparison = body === null ? null : comparisonOf(body);
    record({ outcome: body === null ? "none" : comparison ? "compared" : "unknown", status });
    if (body !== null && !comparison) throw refuse("compareUnexpected");
    session.out.write(`${JSON.stringify(comparison)}\n`);
}

const COMMANDS = Object.freeze({
    context: Object.freeze({ files: 1, flag: "--refresh", handler: context }),
    send: Object.freeze({ files: 2, flag: "--replace", handler: send }),
    compare: Object.freeze({ files: 2, flag: null, handler: compare }),
});

/**
 * CLI entry point. `deps` lets the tests mock the network, the directory and the clock.
 * @param {string[]} [argv=process.argv.slice(2)]
 * @param {object} [env=process.env]
 * @param {{ write: Function }} [out=process.stdout]
 * @param {{ write: Function }} [errOut=process.stderr]
 * @param {{ fetchImpl?: Function, cwd?: string, now?: () => number }} [deps={}]
 * @returns {Promise<number>} 0 = done (also a server that cannot compare yet); 1 = refused or failed;
 *   2 = a document with this name exists
 */
async function run(argv = process.argv.slice(2), env = process.env, out = process.stdout, errOut = process.stderr, deps = {}) {
    const { fetchImpl = fetch, cwd = process.cwd(), now = Date.now } = deps;
    const t = translator(messages, env);
    try {
        const args = parseArgs(argv);
        const auth = authOf(env);
        const projectId = await projectOf(args.project, cwd, env, auth, fetchImpl);
        const document = documentOf(pathOf(args.files[0], cwd));
        await COMMANDS[args.command].handler({ args, flag: args.flag, auth, projectId, document, env, cwd, now, fetchImpl, t, out, errOut });
        return 0;
    } catch (error) {
        const text = error.catalogKey ? t(error.catalogKey, error.vars) : t("unexpected", { reason: audit.errorLabel(error) });
        errOut.write(`\n✗ ${text}\n`);
        return error.exitCode || 1;
    }
}

module.exports = { run, readingProblems };

// Direct execution (the slash command runs `node scripts/khala-doc.js context|send|compare …`).
if (require.main === module) {
    envFallback.loadEnvFallback(process.env);
    // Not `process.exit`: on Windows it can cut the JSON that `context` writes to a pipe.
    run().then((code) => {
        process.exitCode = code;
    });
}
