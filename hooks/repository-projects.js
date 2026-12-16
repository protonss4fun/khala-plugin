"use strict";

// WHICH PROJECT KEEPS THE MEMORY OF EACH GIT REPOSITORY.
//
// Two repositories may have the same name (`acme/core` and `beta/core`). The API tells them apart by
// their Git address: the first one keeps the name, the other becomes another project. This module
// reads the address, asks the API and keeps the answer in
// `~/.khala/repository-projects-<account>.json`, so the hooks that cannot wait read it from there
// (`project-id.js`).
//
// What leaves the machine: `host/owner/name` of the repositories worked on. Never the user, the
// password, the token, the port or the query of the address, and never a path of this machine.
//
// Up to FRESH_MS the copy answers with no request. With the API down, or too old to know the route,
// it answers up to MAX_AGE_MS, and no new request goes out for RETRY_MS; a repository with no answer
// keeps its own name as the project. A copy that is corrupted or from another account counts as empty.
//
// Native modules only (the hooks/ directory has no node_modules).

const fs = require("fs");
const path = require("path");
const { buildAuthHeaders } = require("./auth-headers");
const { DEFAULT_URL } = require("./default-url");
const { ownerOf, safeProjectDir } = require("./local-store");
const { credentialsPathFor } = require("./machine-credentials");
const { cleanLine } = require("./sanitize");

const DAY_MS = 24 * 60 * 60 * 1000;
// Up to this age the answer is used without asking again.
const FRESH_MS = DAY_MS;
// Up to this age the answer is still used when the API gives none.
const MAX_AGE_MS = 30 * DAY_MS;
// After a failure, how long no request goes out: a session start must not wait for it every time.
const RETRY_MS = 5 * 60 * 1000;
const REQUEST_TIMEOUT_MS = 2000;
// For whoever runs in the background, when the repository never had an answer.
const PATIENT_TIMEOUT_MS = 10 * 1000;
const FILE_MODE = 0o600;
const DIR_MODE = 0o700;
const OWNER_CHARS = 16;
// The API's limits.
const MAX_PER_REQUEST = 20;
// No part made only of dots: `host/../x` would be a path, not a repository.
const ADDRESS = /^(?!(?:.*\/)?\.+(?:\/|$))[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._~+%-]+)+$/;
const ADDRESS_MAX_CHARS = 255;
const PROJECT_MAX_CHARS = 64;
// Repositories kept in the copy, the most recent ones.
const MAX_SAVED = 500;

const REMOTE_URL = /^(?:https?|ssh|git|git\+ssh|ssh\+git):\/\//i;
// `git@host:owner/name`. One letter before the colon is a Windows drive, not a host.
const SCP_LIKE = /^(?:[^@/\s]+@)?([A-Za-z0-9._-]{2,}):(.+)$/;

// This machine, or one known only by its number.
const UNNAMED_HOST = /^(?:localhost|.*\.localhost|\d+(?:\.\d+){3}|\[.*\])$/i;
const SSH_URL = /^(?:ssh|git\+ssh|ssh\+git):/i;

/**
 * Is the path one of a disk, and not `owner/name`? SSH takes an absolute path (`host:/home/ada/core`),
 * and in `ssh://nas/home/ada/core`, with a host of the local network, it is always one.
 */
function isDiskPath(url, { host, pathname }) {
    if (UNNAMED_HOST.test(host) || /^\/?~/.test(pathname)) return true;
    return REMOTE_URL.test(url) ? SSH_URL.test(url) && !host.includes(".") : pathname.startsWith("/");
}

/** The host and the path of a remote URL, or null for a local path and anything else. */
function hostAndPath(url) {
    if (REMOTE_URL.test(url)) {
        try {
            const { hostname, pathname } = new URL(url);
            return { host: hostname, pathname };
        } catch {
            return null;
        }
    }
    if (url.includes("://")) return null;
    const [, host, rest] = SCP_LIKE.exec(url) || [];
    return host ? { host, pathname: rest.replace(/[?#].*$/, "") } : null;
}

/**
 * `host/owner/name` of a remote URL, without credential, port, query or `.git`.
 * @param {string} url
 * @returns {string} "" for a path of a disk or an address the API does not take
 */
function addressFromRemoteUrl(url) {
    const remote = typeof url === "string" ? url.trim() : "";
    const found = hostAndPath(remote);
    if (!found || isDiskPath(remote, found)) return "";
    const name = found.pathname.split("/").filter(Boolean).join("/").replace(/\.git$/i, "");
    const address = `${found.host.toLowerCase()}/${name}`;
    return address.length <= ADDRESS_MAX_CHARS && ADDRESS.test(address) ? address : "";
}

const lastName = (address) => address.split("/").pop().toLowerCase();

/**
 * The address that identifies a repository. A fork (its `upstream` has the same name) is the project
 * of the repository it came from: whoever works in a fork shares the memory of the original.
 * @param {string} origin - the URL of `origin`
 * @param {() => (string|null)} readUpstream - the URL of `upstream`, read only when it matters
 * @returns {string}
 */
function addressOf(origin, readUpstream) {
    const address = addressFromRemoteUrl(origin);
    if (!address) return "";
    const upstream = addressFromRemoteUrl(readUpstream());
    return upstream && lastName(upstream) === lastName(address) ? upstream : address;
}

/** The account of the environment, or null without a credential. */
const authOf = (env) => (env && env.KHALA_API_KEY ? { apiKey: env.KHALA_API_KEY, url: env.KHALA_URL || DEFAULT_URL } : null);

/** Where the copy of this account lives: next to the machine credential, one file per account. */
function copyPath(auth, env) {
    return path.join(path.dirname(credentialsPathFor(env)), `repository-projects-${ownerOf(auth).slice(0, OWNER_CHARS)}.json`);
}

const isObject = (value) => Boolean(value) && typeof value === "object" && !Array.isArray(value);

/** Is it a project name the hooks can use? */
function isProjectId(value) {
    return typeof value === "string" && value.length <= PROJECT_MAX_CHARS && Boolean(safeProjectDir(value)) && cleanLine(value) === value;
}

/** The copy of this account; empty when there is none, it is corrupted or of another account. */
function readCopy(auth, env) {
    try {
        const saved = JSON.parse(fs.readFileSync(copyPath(auth, env), "utf8"));
        if (!isObject(saved) || saved.owner !== ownerOf(auth) || !isObject(saved.projects)) return { projects: {} };
        const projects = Object.fromEntries(Object.entries(saved.projects).filter(([, answer]) => isObject(answer)));
        return { projects, failedAt: saved.failedAt };
    } catch {
        return { projects: {} };
    }
}

/** Writes the copy, atomically. A copy that cannot be written only means asking again. */
function writeCopy(auth, env, { projects, failedAt }) {
    const file = copyPath(auth, env);
    const tmp = `${file}.${process.pid}.tmp`;
    const recent = Object.entries(projects).sort(([, a], [, b]) => b.savedAt - a.savedAt).slice(0, MAX_SAVED);
    const body = { owner: ownerOf(auth), projects: Object.fromEntries(recent), ...(failedAt ? { failedAt } : {}) };
    try {
        fs.mkdirSync(path.dirname(file), { recursive: true, mode: DIR_MODE });
        fs.rmSync(tmp, { force: true }); // a leftover from a dead process may be more open
        fs.writeFileSync(tmp, `${JSON.stringify(body)}\n`, { mode: FILE_MODE, flag: "wx" });
        fs.renameSync(tmp, file);
    } catch {
        try {
            fs.rmSync(tmp, { force: true });
        } catch {
            // nothing left to clean
        }
    }
}

/** Was it saved less than `maxAge` ago? A time in the future does not count. */
function isWithin(savedAt, maxAge, now) {
    const age = now - savedAt;
    return Number.isFinite(age) && age >= 0 && age < maxAge;
}

const answerOf = (projects, address) => (Object.hasOwn(projects, address) ? projects[address] : {});

/**
 * Reads this account's copy once, for lookups that cannot wait.
 * @param {object} env
 * @param {number} [now]
 * @returns {(((address: string) => string)|null)} the project of an address ("" when not known);
 *   null when the copy has nothing, so the caller need not read the address
 */
function savedProjects(env, now = Date.now()) {
    const auth = authOf(env);
    if (!auth) return null;
    const { projects } = readCopy(auth, env);
    if (Object.keys(projects).length === 0) return null;
    return (address) => {
        const { projectId, savedAt } = answerOf(projects, address);
        return isProjectId(projectId) && isWithin(savedAt, MAX_AGE_MS, now) ? projectId : "";
    };
}

/** `POST /projects/resolve`: the project of each address, or null on any failure. */
async function fetchProjects(auth, repositories, { fetchImpl, timeoutMs }) {
    try {
        const response = await (fetchImpl || fetch)(`${auth.url.replace(/\/+$/, "")}/projects/resolve`, {
            method: "POST",
            headers: { "Content-Type": "application/json", ...buildAuthHeaders({ apiKey: auth.apiKey }) },
            body: JSON.stringify({ repositories }),
            signal: AbortSignal.timeout(timeoutMs),
        });
        if (!response.ok) return null;
        const { data } = await response.json();
        const known = data.filter((item) => repositories.includes(item.repository) && isProjectId(item.projectId));
        return known.length > 0 ? known : null;
    } catch {
        return null;
    }
}

/**
 * Asks the API for the project of each address the copy has no fresh answer for, and saves it.
 * Never throws.
 * @param {string[]} addresses - from `addressOf`, the ones that matter most first
 * @param {object} env
 * @param {{ fetchImpl?: Function, now?: number, patient?: boolean }} [deps] - `patient`: nobody is
 *   waiting, and what is named now is saved for good. A repository that never had an answer is asked
 *   about even right after a failure, with a longer limit
 * @returns {Promise<void>}
 */
async function askProjects(addresses, env, { fetchImpl, now = Date.now(), patient = false } = {}) {
    const auth = authOf(env);
    if (!auth) return;
    const copy = readCopy(auth, env);
    const missing = [...new Set(addresses)].filter((address) => address && !isWithin(answerOf(copy.projects, address).savedAt, FRESH_MS, now));
    if (missing.length === 0) return;
    const insists = patient && missing.some((address) => !isWithin(answerOf(copy.projects, address).savedAt, MAX_AGE_MS, now));
    if (!insists && isWithin(copy.failedAt, RETRY_MS, now)) return;
    const timeoutMs = insists ? PATIENT_TIMEOUT_MS : REQUEST_TIMEOUT_MS;
    const answers = await fetchProjects(auth, missing.slice(0, MAX_PER_REQUEST), { fetchImpl, timeoutMs });
    // Read again: another session may have saved its own answers meanwhile.
    const { projects } = readCopy(auth, env);
    if (!answers) return writeCopy(auth, env, { projects, failedAt: now });
    for (const { repository, projectId } of answers) projects[repository] = { projectId, savedAt: now };
    writeCopy(auth, env, { projects });
}

module.exports = { addressFromRemoteUrl, addressOf, savedProjects, askProjects, copyPath, FRESH_MS, MAX_AGE_MS, RETRY_MS };
