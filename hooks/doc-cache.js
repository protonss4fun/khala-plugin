"use strict";

// LOCAL COPIES BEHIND /khala:doc: the reading prompt and the project's concepts.
//
// Both change rarely, so the API is asked at most once a day per account:
//
//   ~/.khala/reading-prompt-<account>.json    → the platform's reading prompt (text for the session's AI);
//   ~/.khala/projects/<project>/concepts.json → the project's concepts, a map by account.
//
// Up to FRESH_MS the copy answers with no request; `refresh` skips that. With the API down, the
// copy answers up to MAX_AGE_MS. A refusal (bad key, no access) is not an outage: no copy is served.
// A copy that is corrupted, out of shape or from another account counts as empty. Text from the API
// is data: its shape and size are checked, and it is cleaned, before it is saved or returned.
//
// Files are 0600, written atomically, with the account's fingerprint and never the key or the URL.
// Native modules only (the hooks/ directory has no node_modules).

const fs = require("fs");
const path = require("path");
const { errorLabel } = require("./audit-log");
const { clientHeader } = require("./client-version");
const localStore = require("./local-store");
const { credentialsPathFor } = require("./machine-credentials");
const { RESTRICTED_CODE } = require("./project-access");
const { cleanBlock, cleanList } = require("./sanitize");

const DAY_MS = 24 * 60 * 60 * 1000;
// Up to this age the copy is used without asking the API.
const FRESH_MS = DAY_MS;
// Up to this age the copy is still used when the API is down.
const MAX_AGE_MS = 7 * DAY_MS;
const REQUEST_TIMEOUT_MS = 10000;
const DIR_MODE = 0o700;
// Characters of the account fingerprint in the file name, as in memory-settings.js.
const OWNER_CHARS = 16;
// The API's limits.
const PROMPT_MIN_CHARS = 50;
const PROMPT_MAX_CHARS = 8000;
const MAX_CONCEPTS = 100;
const CONCEPT_MAX_CHARS = 64;
// Tags of error reminders, which the API does not count as concepts.
const NON_CONCEPT = /^(?:error|erro):/i;

/** The prompt, checked and cleaned; null when the shape or the size is not the contract's. */
function cleanPrompt(value) {
    if (!value || !Number.isInteger(value.version) || value.version < 1) return null;
    if (typeof value.instructions !== "string") return null;
    // Cleaned without a cap: a text over the limit is refused, never cut in half.
    const instructions = cleanBlock(value.instructions, Infinity);
    if (instructions.length < PROMPT_MIN_CHARS || instructions.length > PROMPT_MAX_CHARS) return null;
    return { version: value.version, instructions };
}

/** The usable concepts of a list, without repeats; null when it is not a list. */
function cleanConcepts(values) {
    if (!Array.isArray(values)) return null;
    const texts = cleanList(values.filter((value) => typeof value === "string"));
    return [...new Set(texts.filter((text) => text.length <= CONCEPT_MAX_CHARS))].slice(0, MAX_CONCEPTS);
}

/** A concept as the API names it (lower case, no accents, spaces and `_` as `-`); null for a tag it drops. */
function slugOf(concept) {
    const text = String(concept).trim();
    if (NON_CONCEPT.test(text)) return null;
    return text.normalize("NFKD").replace(/\p{M}/gu, "").toLowerCase().replace(/[\s_]+/g, "-").slice(0, CONCEPT_MAX_CHARS);
}

/**
 * What a non-2xx answer says: its status, the code and details of its first error, Retry-After.
 * @param {Response} response
 * @returns {Promise<{ status: number, code?: string, details?: object, retryAfter?: string }>}
 */
async function refusalOf(response) {
    const failure = { status: response.status, retryAfter: response.headers.get("retry-after") || undefined };
    try {
        const body = await response.json();
        const errors = [(body.cause && body.cause.errors) || body.errors].flat();
        const first = errors.find((item) => item && typeof item.error === "string");
        return first ? { ...failure, code: first.error, details: first.details } : failure;
    } catch {
        return failure; // a proxy page, or no body: the status says it
    }
}

/**
 * Did the API refuse this account (instead of being down)?
 * @param {{ status?: number, code?: string }} failure - as `onFailure` or `refusalOf` give it
 * @returns {boolean}
 */
function isRefusal({ status, code }) {
    return status === 401 || status === 403 || code === RESTRICTED_CODE;
}

/** GET with the key. `{ body }`, or `{ failure }` with the refusal or the network error's label. */
async function getJson({ url, apiKey }, route, fetchImpl) {
    try {
        const response = await fetchImpl(`${String(url).replace(/\/+$/, "")}${route}`, {
            method: "GET",
            headers: { "x-api-key": apiKey, accept: "application/json", ...clientHeader() },
            signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
        });
        if (!response.ok) return { failure: await refusalOf(response) };
        return { body: await response.json() };
    } catch (error) {
        return { failure: { reason: errorLabel(error) } };
    }
}

/** A saved copy within MAX_AGE_MS and in shape, with its age; null otherwise (also one dated ahead). */
function usableCopy(saved, clean, now) {
    const value = saved && clean(saved.value);
    const age = saved ? now() - saved.savedAt : NaN;
    return value && age >= 0 && age <= MAX_AGE_MS ? { value, age } : null;
}

/**
 * The copy while it is fresh; else the API's answer, saved; else the copy up to MAX_AGE_MS.
 * @param {{ load: Function, save: Function, get: Function, clean: Function, refresh?: boolean, now: Function, onFailure: Function }} source
 *   `load` → `{ value, savedAt }` or null; `get` → `{ body }` or `{ failure }`
 * @returns {Promise<*>} null when there is neither an answer nor a copy that may be used
 */
async function cached({ load, save, get, clean, refresh, now, onFailure }) {
    const copy = usableCopy(load(), clean, now);
    if (copy && !refresh && copy.age <= FRESH_MS) return copy.value;

    const { body, failure } = await get();
    const fetched = failure ? null : clean(body);
    if (fetched) {
        save({ value: fetched, savedAt: now() });
        return fetched;
    }
    const why = failure || { malformed: true };
    onFailure(why);
    return copy && !isRefusal(why) ? copy.value : null;
}

/** Where this account's copy of the prompt lives: next to the machine credential. */
function promptPath(auth, env) {
    return path.join(path.dirname(credentialsPathFor(env)), `reading-prompt-${localStore.ownerOf(auth).slice(0, OWNER_CHARS)}.json`);
}

function loadPrompt(auth, env) {
    try {
        const saved = JSON.parse(fs.readFileSync(promptPath(auth, env), "utf8"));
        return saved && saved.owner === localStore.ownerOf(auth) ? saved : null;
    } catch {
        return null;
    }
}

function savePrompt(auth, env, entry) {
    try {
        const file = promptPath(auth, env);
        fs.mkdirSync(path.dirname(file), { recursive: true, mode: DIR_MODE });
        localStore.writeJson(file, { owner: localStore.ownerOf(auth), ...entry });
    } catch {
        // without the copy, the next call asks the API again
    }
}

/**
 * The platform's reading prompt.
 * @param {object} params
 * @param {{ url: string, apiKey: string }} params.auth
 * @param {boolean} [params.refresh] - ask the API even with a fresh copy
 * @param {Function} [params.fetchImpl]
 * @param {() => number} [params.now]
 * @param {object} [params.env=process.env] - where `~/.khala` is
 * @param {(failure: object) => void} [params.onFailure] - why the API did not answer: `{ status, code }`,
 *   `{ reason }` (network) or `{ malformed: true }`; called even when the copy is returned
 * @returns {Promise<({ version: number, instructions: string }|null)>}
 */
async function prompt({ auth, refresh, fetchImpl = fetch, now = Date.now, env = process.env, onFailure = () => undefined }) {
    return cached({
        load: () => loadPrompt(auth, env),
        save: (entry) => savePrompt(auth, env, entry),
        get: () => getJson(auth, "/documents/reading-prompt", fetchImpl),
        clean: cleanPrompt,
        refresh,
        now,
        onFailure,
    });
}

/**
 * The project's concepts, most used first (up to 100).
 * @param {object} params - as in `prompt`, plus `projectId`
 * @returns {Promise<string[]>} [] when there is neither an answer nor a copy that may be used
 */
async function concepts({ auth, projectId, refresh, fetchImpl = fetch, now = Date.now, onFailure = () => undefined }) {
    const owner = localStore.ownerOf(auth);
    const route = `/projects/${encodeURIComponent(projectId)}/concepts?limit=${MAX_CONCEPTS}`;
    const list = await cached({
        load: () => localStore.loadConcepts(projectId, { owner }),
        save: (entry) => localStore.updateConcepts(projectId, () => entry, { owner }),
        get: async () => {
            const { body, failure } = await getJson(auth, route, fetchImpl);
            if (failure) return { failure };
            return { body: body && Array.isArray(body.data) ? body.data.map((item) => item && item.slug) : null };
        },
        clean: cleanConcepts,
        refresh,
        now,
        onFailure,
    });
    return list || [];
}

/**
 * Puts the concepts of an accepted reading first in this account's copy, with no request and
 * without renewing its date. Without a copy it does nothing: a list with only these would hide the
 * API's for a day.
 * @param {{ auth: { url: string, apiKey: string }, projectId: string, concepts: string[] }} params
 * @returns {void}
 */
function addConcepts({ auth, projectId, concepts: added }) {
    const merge = (entry) => {
        const known = entry && cleanConcepts(entry.value);
        return known ? { ...entry, value: cleanConcepts([...added.map(slugOf), ...known]) } : null;
    };
    localStore.updateConcepts(projectId, merge, { owner: localStore.ownerOf(auth) });
}

module.exports = { FRESH_MS, MAX_AGE_MS, prompt, concepts, addConcepts, refusalOf, isRefusal };
