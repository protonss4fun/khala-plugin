"use strict";

// Khala's LOCAL COPY: what survives when the API or OpenSearch goes down.
//
// Without it, Khala went quiet: the session-start digest did not arrive and the end-of-session
// distillation was lost — the only copy of it was the request that failed. Two things are kept
// per project, in `~/.khala/projects/<projectId>/` (a separate subdirectory, so a project
// named `bar`, `tmp` or `credentials` never lands on the plugin's own files):
//
//   digest.json → the latest copy of the digest (with its date), to show something when the API is down;
//   queue.json  → the retry QUEUE of ingests that failed on network/5xx, in order;
//   access.json → the last access the API reported, per account (map by owner), ("open" | "member" | "none"),
//                 so a project RESTRICTED to the person stays blocked while the API is down;
//   concepts.json → the project's concepts, per account (map by owner), for /khala:doc (`doc-cache.js`);
//   alerts.json → the org's alert settings and the notices to show at the next start, per account
//                 (map by owner; `alert-settings.js` and `session-alerts.js`). Never a secret's value;
//   work.json → where the work of the last sessions stopped, per account (map by owner; `work-store.js`).
//
// Rules:
//   · dir 0700, files 0600 — it is engineering memory, not for another user to read;
//   · NEVER stores a secret: the API key and the URL do not go in the file (the retry uses the current ones);
//   · a corrupt file does not bring anything down: it counts as "empty", and a bad queue is set
//     aside (`queue.json.corrupt-<ts>`) instead of deleted, so whatever can be saved is not destroyed;
//   · atomic write (tmp + rename): a process that dies midway never leaves half a JSON;
//   · hooks run concurrently (two sessions ending together): every read-modify-write of the queue
//     runs under a per-project lock, and only one process drains a queue at a time — an entry is
//     never lost nor sent twice. Sent entries are removed by id, not by position.
//
// Native modules only (the hooks/ directory has no node_modules).

const crypto = require("crypto");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { tryLock, unlock, touch, withLock } = require("./file-lock");
const { ACCESS_VALUES, RESTRICTED } = require("./access-values");

const DIR_MODE = 0o700;
const FILE_MODE = 0o600;
const DIGEST_FILE = "digest.json";
const QUEUE_FILE = "queue.json";
const ACCESS_FILE = "access.json";
const ACCESS_LOCK = "access.lock";
const CONCEPTS_FILE = "concepts.json";
const ALERTS_FILE = "alerts.json";
const WORK_FILE = "work.json";
const DAY_MS = 24 * 60 * 60 * 1000;
// Queue cap: a server down for weeks cannot fill the disk. The oldest entry is dropped.
const MAX_QUEUE_ENTRIES = 200;
// The write lock guards a few milliseconds of read-modify-write: wait up to LOCK_WAIT_MS for it,
// and treat one older than LOCK_STALE_MS as left behind by a dead process.
const WRITE_LOCK = "queue.lock";
// The drain lock is held while sending (each POST may take up to its own timeout). A second
// process does not wait for it: it skips the drain and leaves the queue to the first one.
const DRAIN_LOCK = "drain.lock";
const DRAIN_STALE_MS = 10 * 60 * 1000;
// Names the plugin itself uses under ~/.khala: a legacy project dir with one of these names is
// never migrated (it is not a project).
const RESERVED_NAMES = new Set(["bar", "tmp", "projects", "credentials"]);
// Fields that never reach the disk, even if someone passes them in the payload.
const SECRET_KEYS = ["apiKey", "url", "authorization", "headers"];

/** Default directory that holds one folder per project: `~/.khala/projects`. */
function defaultBaseDir() {
    return path.join(os.homedir(), ".khala", "projects");
}

/** Where project folders lived before 0.6.0: directly under `~/.khala`. */
function defaultLegacyDir() {
    return path.join(os.homedir(), ".khala");
}

/** A stable id for a queue entry: its own `id`, or a hash of its content (entries before 0.6.0). */
function entryId(entry) {
    if (entry && typeof entry.id === "string" && entry.id) return entry.id;
    return crypto.createHash("sha256").update(JSON.stringify(entry === undefined ? null : entry)).digest("hex");
}

/**
 * A safe directory name for the projectId: only `[A-Za-z0-9._@-]`, and never `.`/`..`.
 * Returns "" when no usable name is left.
 * @param {string} projectId
 * @returns {string}
 */
function safeProjectDir(projectId) {
    const cleaned = String(projectId || "").replace(/[^A-Za-z0-9._@-]/g, "_");
    if (!cleaned || /^\.+$/.test(cleaned)) return "";
    return cleaned;
}

/**
 * Fingerprint of the account that owns a copy: `sha256(url + "\n" + apiKey)`, in hex. Never the key.
 * The copy and the queue are per project; without the fingerprint, switching accounts (another
 * tenant with the same project name) would show the previous tenant's digest, and the queue would
 * write to the wrong tenant.
 * @param {{ url: string, apiKey: string }} auth
 * @returns {string}
 */
function ownerOf({ url, apiKey }) {
    const base = String(url || "").replace(/\/+$/, "");
    return crypto.createHash("sha256").update(`${base}\n${apiKey || ""}`).digest("hex");
}

/**
 * Does this entry (or copy) belong to this account? Strict equality, both ways: whoever passes no
 * `owner` only sees what was also written without an `owner` — never an account's (fail-closed).
 */
function ownedBy(record, owner) {
    return Boolean(record) && record.owner === owner;
}

/** The key of an account in `access.json`; no owner is its own (fail-closed) key. */
function ownerKey(owner) {
    return typeof owner === "string" ? owner : "";
}

/** The per-account map of a file written as `{ owners }`; anything else is an empty one. */
function ownersOf(value) {
    return value && typeof value.owners === "object" && value.owners ? value.owners : {};
}

/** This account's entry when it is of this project (`a/b` and `a_b` share a folder); null otherwise. */
function ownEntry(owners, projectId, owner) {
    const entry = owners[ownerKey(owner)];
    return entry && entry.projectId === projectId ? entry : null;
}

/** Atomic write with 0600. */
function writeJson(file, value) {
    const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(value), { encoding: "utf8", mode: FILE_MODE });
    fs.chmodSync(tmp, FILE_MODE);
    fs.renameSync(tmp, file);
}

/**
 * Sends, in order, the entries of the `owner` account; stops at the first failure.
 * @param {Array<object>} queue
 * @param {Function} send - async (payload) => boolean
 * @param {(string|undefined)} owner
 * @returns {Promise<Set<string>>} the ids of the accepted entries
 */
async function sendInOrder(queue, send, owner, onEach = () => undefined) {
    const sent = new Set();
    for (const entry of queue) {
        if (!ownedBy(entry, owner)) continue;
        onEach();
        let accepted = false;
        try {
            accepted = (await send(entry && entry.payload)) === true;
        } catch {
            accepted = false;
        }
        if (!accepted) break;
        sent.add(entryId(entry));
    }
    return sent;
}

/**
 * Creates the store. `baseDir` and `now` are injectable (tests never write to the real `~/.khala`).
 * @param {object} [options]
 * @param {string} [options.baseDir] - the folder that holds one folder per project
 * @param {(string|null)} [options.legacyDir] - where project folders lived before 0.6.0; one found
 *   there is moved into `baseDir` on first use. `null` turns the migration off.
 * @param {Function} [options.now] - () => number (ms)
 * @returns {object} the store API
 */
function createLocalStore({ baseDir = defaultBaseDir(), legacyDir = null, now = () => Date.now() } = {}) {
    /** Moves a project folder written before 0.6.0 (`~/.khala/<name>`) into `baseDir`, once. */
    function migrateLegacy(name, dir) {
        if (!legacyDir || RESERVED_NAMES.has(name) || fs.existsSync(dir)) return;
        const old = path.join(legacyDir, name);
        try {
            if (!fs.existsSync(path.join(old, DIGEST_FILE)) && !fs.existsSync(path.join(old, QUEUE_FILE))) return;
            fs.mkdirSync(baseDir, { recursive: true, mode: DIR_MODE });
            fs.renameSync(old, dir);
        } catch {
            // the old copy stays where it was; the store starts empty
        }
    }

    /** The project directory (created with 0700), or null for an invalid projectId. */
    function projectDir(projectId, { create = false } = {}) {
        const name = safeProjectDir(projectId);
        if (!name) return null;
        const dir = path.join(baseDir, name);
        migrateLegacy(name, dir);
        if (create) {
            fs.mkdirSync(dir, { recursive: true, mode: DIR_MODE });
            // mkdir honors the umask; chmod guarantees 0700 even on a directory that already existed.
            fs.chmodSync(dir, DIR_MODE);
        }
        return dir;
    }

    /** Reads JSON; `{ value }` on success, `{ missing }` without a file, `{ corrupt }` when unreadable. */
    function readJson(file) {
        let text;
        try {
            text = fs.readFileSync(file, "utf8");
        } catch {
            return { missing: true };
        }
        try {
            return { value: JSON.parse(text) };
        } catch {
            return { corrupt: true };
        }
    }

    /**
     * Stores the project's latest digest copy, with its date.
     * @param {string} projectId
     * @param {Array<object>} observations
     * @param {{ owner?: string }} [options] - account fingerprint (`ownerOf`)
     * @returns {boolean} true when it wrote
     */
    function saveDigest(projectId, observations, { owner } = {}) {
        try {
            const dir = projectDir(projectId, { create: true });
            if (!dir) return false;
            const list = Array.isArray(observations) ? observations : [];
            writeJson(path.join(dir, DIGEST_FILE), { savedAt: new Date(now()).toISOString(), owner, observations: list });
            return true;
        } catch {
            return false;
        }
    }

    /**
     * Reads the digest copy if it is at most `maxAgeDays` old. Old, missing or corrupt → null.
     * @param {string} projectId
     * @param {object} [options]
     * @param {number} [options.maxAgeDays=7]
     * @param {string} [options.owner] - only returns the copy written by this account
     * @returns {({ savedAt: string, ageMs: number, observations: Array<object> }|null)}
     */
    function loadDigest(projectId, { maxAgeDays = 7, owner } = {}) {
        try {
            const dir = projectDir(projectId);
            if (!dir) return null;
            const { value } = readJson(path.join(dir, DIGEST_FILE));
            if (!value || !Array.isArray(value.observations) || !ownedBy(value, owner)) return null;
            const savedMs = Date.parse(value.savedAt);
            if (!Number.isFinite(savedMs)) return null;
            const ageMs = now() - savedMs;
            if (ageMs > maxAgeDays * DAY_MS) return null;
            return { savedAt: value.savedAt, ageMs, observations: value.observations };
        } catch {
            return null;
        }
    }

    /**
     * Deletes the digest copy (revoked key: whoever lost access does not keep reading).
     * With an `owner`, only that account's copy goes: a key refused by one server (e.g. a
     * local-stack key sent to the production default) must not wipe another account's copy.
     * @param {string} projectId
     * @param {{ owner?: string }} [opts]
     * @returns {boolean} true when no copy of this account is left
     */
    function clearDigest(projectId, { owner } = {}) {
        try {
            const dir = projectDir(projectId);
            if (!dir) return false;
            const file = path.join(dir, DIGEST_FILE);
            if (owner !== undefined) {
                const { value } = readJson(file);
                if (value && !ownedBy(value, owner)) return true;
            }
            fs.rmSync(file, { force: true });
            return true;
        } catch {
            return false;
        }
    }

    /** The project's queue; a corrupt one is set aside and becomes empty. */
    function readQueue(dir) {
        const file = path.join(dir, QUEUE_FILE);
        const result = readJson(file);
        if (result.corrupt || (result.value !== undefined && !Array.isArray(result.value))) {
            try {
                fs.renameSync(file, `${file}.corrupt-${now()}`);
            } catch {
                // could not move it: the next write overwrites it
            }
            return [];
        }
        return result.value || [];
    }

    /** The payload without any secret field (shallow copy — does not mutate the original). */
    function withoutSecrets(payload) {
        const clean = { ...(payload || {}) };
        for (const key of SECRET_KEYS) delete clean[key];
        return clean;
    }

    /**
     * Puts an ingest at the end of the project's queue.
     * @param {string} projectId
     * @param {object} payload - `{ projectId, observations, sessionId }` (secrets are dropped)
     * @param {{ owner?: string }} [options] - account fingerprint (`ownerOf`)
     * @returns {boolean} true when it enqueued
     */
    function enqueueIngest(projectId, payload, { owner } = {}) {
        try {
            const dir = projectDir(projectId, { create: true });
            if (!dir) return false;
            const entry = { id: crypto.randomUUID(), enqueuedAt: new Date(now()).toISOString(), owner, payload: withoutSecrets(payload) };
            withLock(path.join(dir, WRITE_LOCK), () => {
                const next = [...readQueue(dir), entry];
                writeJson(path.join(dir, QUEUE_FILE), next.slice(-MAX_QUEUE_ENTRIES));
            });
            return true;
        } catch {
            return false;
        }
    }

    /** How many ingests are waiting to be resent. */
    function queueSize(projectId) {
        try {
            const dir = projectDir(projectId);
            return dir ? readQueue(dir).length : 0;
        } catch {
            return 0;
        }
    }

    /**
     * Resends the queue IN ORDER. With `owner`, only this account's entries (the others stay, in
     * the same order, for their account). Removes only what was accepted and STOPS at the first failure.
     * @param {string} projectId
     * @param {Function} send - async (payload) => boolean (true = accepted)
     * @param {{ owner?: string }} [options]
     * @returns {Promise<{ sent: number, remaining: number }>}
     */
    async function drainQueue(projectId, send, { owner } = {}) {
        const dir = projectDir(projectId);
        if (!dir || !fs.existsSync(dir)) return { sent: 0, remaining: 0 };
        const drainLock = path.join(dir, DRAIN_LOCK);
        let queue;
        try {
            // Another process is already draining this queue: leave it to that one.
            if (!tryLock(drainLock, DRAIN_STALE_MS)) return { sent: 0, remaining: readQueue(dir).length };
        } catch {
            return { sent: 0, remaining: 0 };
        }
        try {
            queue = readQueue(dir);
            // Each send renews the drain lock: a long drain never looks abandoned to another process.
            const sent = await sendInOrder(queue, send, owner, () => touch(drainLock));
            if (sent.size === 0) return { sent: 0, remaining: queue.length };
            return removeSent(dir, sent, queue.length);
        } catch {
            return { sent: 0, remaining: queue ? queue.length : 0 };
        } finally {
            unlock(drainLock);
        }
    }

    /**
     * Removes the sent entries by id, re-reading the queue under the write lock: another process
     * may have enqueued (at the end) while this one was sending.
     */
    function removeSent(dir, sent, sizeBefore) {
        try {
            return withLock(path.join(dir, WRITE_LOCK), () => {
                const rest = readQueue(dir).filter((entry) => !sent.has(entryId(entry)));
                if (rest.length === 0) fs.rmSync(path.join(dir, QUEUE_FILE), { force: true });
                else writeJson(path.join(dir, QUEUE_FILE), rest);
                return { sent: sent.size, remaining: rest.length };
            });
        } catch {
            return { sent: sent.size, remaining: sizeBefore - sent.size };
        }
    }

    /**
     * Stores the access the API reported for this account on the project. `access.json` is a map
     * by `owner`: two accounts on the same machine and project never overwrite each other.
     * @param {string} projectId
     * @param {("open"|"member"|"none")} access
     * @param {{ owner?: string }} [options] - account fingerprint (`ownerOf`)
     * @returns {boolean} true when it wrote
     */
    function saveAccess(projectId, access, { owner } = {}) {
        try {
            if (!ACCESS_VALUES.has(access)) return false;
            const dir = projectDir(projectId, { create: true });
            if (!dir) return false;
            const file = path.join(dir, ACCESS_FILE);
            withLock(path.join(dir, ACCESS_LOCK), () => {
                const { value } = readJson(file);
                const owners = value && typeof value.owners === "object" && value.owners ? value.owners : {};
                owners[ownerKey(owner)] = { access, savedAt: new Date(now()).toISOString() };
                writeJson(file, { owners });
            });
            return true;
        } catch {
            return false;
        }
    }

    /**
     * The last access saved for this account on the project. Missing, corrupt, invalid or
     * only known for another account → null (the caller keeps today's behavior).
     * @param {string} projectId
     * @param {{ owner?: string }} [options]
     * @returns {("open"|"member"|"none"|null)}
     */
    function loadAccess(projectId, { owner } = {}) {
        try {
            const dir = projectDir(projectId);
            if (!dir) return null;
            const { value } = readJson(path.join(dir, ACCESS_FILE));
            const entry = value && value.owners ? value.owners[ownerKey(owner)] : null;
            return entry && ACCESS_VALUES.has(entry.access) ? entry.access : null;
        } catch {
            return null;
        }
    }

    /**
     * Deletes this account's entry in `access.json` (the API answered without a known access, so a
     * stale "none" must not keep the project blocked). Other accounts' entries stay; with none
     * left, the file goes.
     * @param {string} projectId
     * @param {{ owner?: string }} [options]
     * @returns {boolean} true when no entry of this account is left
     */
    function clearAccess(projectId, { owner } = {}) {
        try {
            const dir = projectDir(projectId);
            if (!dir) return false;
            const file = path.join(dir, ACCESS_FILE);
            if (!fs.existsSync(file)) return true;
            withLock(path.join(dir, ACCESS_LOCK), () => {
                const { value } = readJson(file);
                const owners = value && typeof value.owners === "object" && value.owners ? value.owners : {};
                if (!(ownerKey(owner) in owners)) return;
                delete owners[ownerKey(owner)];
                if (Object.keys(owners).length === 0) fs.rmSync(file, { force: true });
                else writeJson(file, { owners });
            });
            return true;
        } catch {
            return false;
        }
    }

    /**
     * This account's entry in a file kept as a map by account, as written by `updateEntry`. Missing,
     * corrupt, only known for another account or of another project → null. The reader checks its
     * dates and shape.
     * @param {string} fileName
     * @param {string} projectId
     * @param {{ owner?: string }} [options] - account fingerprint (`ownerOf`)
     * @returns {(object|null)}
     */
    function loadEntry(fileName, projectId, { owner } = {}) {
        try {
            const dir = projectDir(projectId);
            if (!dir) return null;
            return ownEntry(ownersOf(readJson(path.join(dir, fileName)).value), projectId, owner);
        } catch {
            return null;
        }
    }

    /**
     * Read-modify-write of this account's entry in `fileName`; the other accounts' stay.
     * @param {string} fileName
     * @param {string} projectId
     * @param {(entry: (object|null)) => (object|null)} update - the new entry; null writes nothing
     * @param {{ owner?: string }} [options] - account fingerprint (`ownerOf`)
     * @returns {boolean} true when it wrote
     */
    function updateEntry(fileName, projectId, update, { owner } = {}) {
        try {
            const dir = projectDir(projectId, { create: true });
            if (!dir) return false;
            const file = path.join(dir, fileName);
            return withLock(path.join(dir, WRITE_LOCK), () => {
                const owners = ownersOf(readJson(file).value);
                const entry = update(ownEntry(owners, projectId, owner));
                if (!entry) return false;
                writeJson(file, { owners: { ...owners, [ownerKey(owner)]: { ...entry, projectId } } });
                return true;
            });
        } catch {
            return false;
        }
    }

    const loadConcepts = (...args) => loadEntry(CONCEPTS_FILE, ...args);
    const updateConcepts = (...args) => updateEntry(CONCEPTS_FILE, ...args);
    const loadAlerts = (...args) => loadEntry(ALERTS_FILE, ...args);
    const updateAlerts = (...args) => updateEntry(ALERTS_FILE, ...args);
    const loadWork = (...args) => loadEntry(WORK_FILE, ...args);
    const updateWork = (...args) => updateEntry(WORK_FILE, ...args);

    /**
     * Goes over the kept work of every account, in every project: a key that changed or a project never
     * opened again would keep its entries forever. Never throws.
     * @param {(entry: object) => (object|null)} update - the same entry changes nothing; null deletes it
     */
    function sweepWork(update) {
        let names = [];
        try {
            names = fs.readdirSync(baseDir);
        } catch {
            // nothing kept yet
        }
        for (const name of names) {
            const dir = path.join(baseDir, name);
            const file = path.join(dir, WORK_FILE);
            const swept = () => {
                const owners = Object.entries(ownersOf(readJson(file).value));
                const next = owners.map(([key, entry]) => [key, update(entry)]).filter(([, entry]) => entry);
                return { next, changed: next.length !== owners.length || next.some(([, entry], i) => entry !== owners[i][1]) };
            };
            try {
                // Looked at without the lock: in the usual start nothing expired.
                if (!swept().changed) continue;
                withLock(path.join(dir, WRITE_LOCK), () => {
                    const { next } = swept();
                    if (next.length === 0) fs.rmSync(file, { force: true });
                    else writeJson(file, { owners: Object.fromEntries(next) });
                });
            } catch {
                // this one stays for the next start; the others go on
            }
        }
    }

    /**
     * Deletes this account's entry in `fileName`; the file goes when no account is left or it is
     * corrupt. Never throws: what comes after it in the clean-up must still run.
     * @returns {boolean} false when it could not be deleted
     */
    function forgetEntry(dir, fileName, owner) {
        try {
            const file = path.join(dir, fileName);
            const read = readJson(file);
            if (read.missing) return true;
            const { [ownerKey(owner)]: _gone, ...rest } = ownersOf(read.value);
            if (Object.keys(rest).length === 0) fs.rmSync(file, { force: true });
            else writeJson(file, { owners: rest });
            return true;
        } catch {
            return false;
        }
    }

    /**
     * Who may keep data in the project when `owner` forgets it: another account whose entry in
     * `access.json` still grants access (not "none"). An account without an entry (an old key of
     * this machine) is stale, and one blocked too keeps nothing: both go. With `access.json` missing
     * or unreadable there is no list to tell them apart: only `owner` goes.
     * @returns {(recordOwner: *) => boolean} true when the record of that owner stays
     */
    function keeperOf(dir, owner) {
        const { value } = readJson(path.join(dir, ACCESS_FILE));
        const owners = value && typeof value.owners === "object" && value.owners ? value.owners : null;
        if (!owners) return (recordOwner) => recordOwner !== owner;
        return (recordOwner) =>
            recordOwner !== owner &&
            typeof recordOwner === "string" &&
            Object.hasOwn(owners, recordOwner) &&
            Boolean(owners[recordOwner]) &&
            owners[recordOwner].access !== RESTRICTED;
    }

    /** Deletes the digest copy unless it belongs to a keeper; a corrupt or ownerless copy always goes. */
    function forgetDigest(dir, keep) {
        const file = path.join(dir, DIGEST_FILE);
        const read = readJson(file);
        if (read.missing) return;
        const digestOwner = read.value && typeof read.value === "object" ? read.value.owner : undefined;
        const ownerless = typeof digestOwner !== "string" || !digestOwner;
        if (read.corrupt || ownerless || !keep(digestOwner)) fs.rmSync(file, { force: true });
    }

    /**
     * Deletes the `queue.json.corrupt-*` files that name this owner and no keeper (raw payloads of
     * the account). A corrupt file cannot be split: one that also names a keeper stays whole, and
     * one that does not name this owner is not this sweep's to delete.
     */
    function sweepCorruptQueues(dir, owner, keep) {
        if (typeof owner !== "string" || !owner) return;
        for (const name of fs.readdirSync(dir)) {
            if (!name.startsWith(`${QUEUE_FILE}.corrupt-`)) continue;
            try {
                const file = path.join(dir, name);
                const named = [...fs.readFileSync(file, "utf8").matchAll(/"owner":"([^"]*)"/g)].map((match) => match[1]);
                if (named.includes(owner) && !named.some(keep)) fs.rmSync(file, { force: true });
            } catch {
                // unreadable or already gone: nothing to delete
            }
        }
    }

    /**
     * Deletes what the project keeps on this machine FOR THIS ACCOUNT: its digest copy, its
     * concepts and alert settings (only its own entries) and its retry-queue entries. The digest and queue entries of a
     * stale owner (no entry in `access.json`, e.g. an old key) and a corrupt or ownerless digest go too; another account WITH an entry keeps its digest and entries.
     * `access.json` stays: it is what keeps the project blocked. A queue set aside as corrupt
     * (`queue.json.corrupt-*`) goes when it names this account and no account that keeps its data.
     * @param {string} projectId
     * @param {{ owner?: string }} [options] - account fingerprint (`ownerOf`)
     * @returns {boolean} true when nothing of this account's data is left
     */
    function forgetProject(projectId, { owner } = {}) {
        try {
            const dir = projectDir(projectId);
            if (!dir) return false;
            if (!fs.existsSync(dir)) return true;
            return withLock(path.join(dir, WRITE_LOCK), () => {
                const keep = keeperOf(dir, owner);
                forgetDigest(dir, keep);
                const entriesGone = [CONCEPTS_FILE, ALERTS_FILE, WORK_FILE].map((file) => forgetEntry(dir, file, owner)).every(Boolean);
                const queue = readQueue(dir);
                sweepCorruptQueues(dir, owner, keep);
                const rest = queue.filter((entry) => entry && keep(entry.owner));
                if (rest.length === queue.length) return entriesGone;
                if (rest.length === 0) fs.rmSync(path.join(dir, QUEUE_FILE), { force: true });
                else writeJson(path.join(dir, QUEUE_FILE), rest);
                return entriesGone;
            });
        } catch {
            return false;
        }
    }

    return { saveDigest, loadDigest, clearDigest, saveAccess, loadAccess, clearAccess, forgetProject, loadConcepts, updateConcepts, loadAlerts, updateAlerts, loadWork, updateWork, sweepWork, enqueueIngest, drainQueue, queueSize, baseDir };
}

// Default instance (`~/.khala/projects`, migrating folders left in `~/.khala` by older versions).
const defaultStore = createLocalStore({ legacyDir: defaultLegacyDir() });

module.exports = {
    createLocalStore,
    safeProjectDir,
    saveDigest: (...args) => defaultStore.saveDigest(...args),
    loadDigest: (...args) => defaultStore.loadDigest(...args),
    clearDigest: (...args) => defaultStore.clearDigest(...args),
    saveAccess: (...args) => defaultStore.saveAccess(...args),
    loadAccess: (...args) => defaultStore.loadAccess(...args),
    clearAccess: (...args) => defaultStore.clearAccess(...args),
    forgetProject: (...args) => defaultStore.forgetProject(...args),
    loadConcepts: (...args) => defaultStore.loadConcepts(...args),
    updateConcepts: (...args) => defaultStore.updateConcepts(...args),
    loadAlerts: (...args) => defaultStore.loadAlerts(...args),
    updateAlerts: (...args) => defaultStore.updateAlerts(...args),
    loadWork: (...args) => defaultStore.loadWork(...args),
    updateWork: (...args) => defaultStore.updateWork(...args),
    sweepWork: (...args) => defaultStore.sweepWork(...args),
    ownerOf,
    writeJson,
    enqueueIngest: (...args) => defaultStore.enqueueIngest(...args),
    drainQueue: (...args) => defaultStore.drainQueue(...args),
    queueSize: (...args) => defaultStore.queueSize(...args),
    MAX_QUEUE_ENTRIES,
};
