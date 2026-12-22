"use strict";

// DEVIN'S CONVERSATION, READ FROM ITS OWN SESSION STORE, for the capture (agent-capture.js).
//
// Devin (CLI, and Devin Desktop's local agent, which shares the CLI's harness) passes no transcript
// to its hooks. It keeps every session in one SQLite file, `<data>/devin/cli/sessions.db` (WAL), whose
// format is internal and undocumented. Seen in a real store (Devin Desktop 3.18.2, schema 21):
//   - `refinery_schema_history(version)`: the store's migrations; the highest is its schema;
//   - `sessions(id, main_chain_id, hidden, ...)`: `id` is the hooks' `session_id`;
//   - `message_nodes(row_id, session_id, node_id, parent_node_id, chat_message, ...)`: a forest per
//     session. `chat_message` is JSON with `role`, `content` and `metadata.is_user_input`. A retry or
//     an edit starts a branch; the conversation shown is the chain from `sessions.main_chain_id` up
//     through `parent_node_id`. A subagent's messages are another chain of the same forest
//     (`subagent_heads`), so following the main chain leaves them out;
//   - Devin's own search indexes, as the conversation, the `assistant` messages and the `user`
//     messages with `is_user_input`, whose `content` is text: the same rule is applied here.
//
// The store is opened read-only, through Node's `node:sqlite` or, on a Node without it (or one that
// cannot open a URI), the system's `sqlite3`. A schema outside SCHEMA_RANGE, or without the columns
// read here, is not read at all.
//
// What was read goes first to a local copy (CACHE_PREFIX, 0600, in the private scratch directory):
// one JSON line per message, in the chain's order. The capture then reads that copy as any other
// agent's transcript, by byte offset, so a stretch is never sent twice. The part already sent never
// changes; the rest is written again at each sync from the chain's messages after the last one sent.
// So a retry or an edit continues from where the conversation left what was sent, and an answer it
// dropped before it was sent never goes. The nodes sent are also recorded outside the copy
// (SENT_PREFIX, kept 90 days): a copy and an offset the weekly prune removed send nothing again.
//
// Never written: the store. Never logged: a message's text.
//
// Native modules only (hooks/ has no node_modules).

const fs = require("fs");
const os = require("os");
const path = require("path");
const { spawnSync } = require("child_process");
const { pathToFileURL } = require("url");

const { ensurePrivateTmpDir } = require("../private-tmp");
const { distilledOffset, recordDistilled } = require("../distill-transcript");

// The schemas read: 14 to 17 read by other tools, 21 seen in a real store, and 18 to 20 between
// them, never seen; REQUIRED_COLUMNS guards every one of them.
const SCHEMA_RANGE = { min: 14, max: 21 };
// The columns read here; a store without one of them is not read.
const REQUIRED_COLUMNS = {
    sessions: ["id", "main_chain_id", "hidden"],
    message_nodes: ["row_id", "session_id", "node_id", "parent_node_id", "chat_message"],
};
// A session id Devin hands its hooks (a uuid): never a path nor SQL of its own.
const SESSION_ID = /^[A-Za-z0-9][A-Za-z0-9-]{0,127}$/;
// `khala-`: the weekly prune at session start removes a copy no capture touched for a week.
const CACHE_PREFIX = "khala-devin-chat-";
// Not `khala-`: the record of the nodes sent outlives the weekly prune (session-start.js keeps it 90
// days), so a session resumed after a week sends only what is new. Node ids only, never text.
const SENT_PREFIX = "devin-sent-";
// Devin waits on a store another process is writing; so does this reader, a little.
const BUSY_MS = 2000;
// The system `sqlite3`, per query: the six queries of a sync and the capture's request (45 s at
// most) stay under the session lock's 90 s, so no second worker takes the lock midway.
const CLI_TIMEOUT_MS = 5000;
const CLI_MAX_BUFFER = 256 * 1024 * 1024;

/** A reason the conversation was not read: the capture records it, never the text. */
class StoreSkip extends Error {
    constructor(reason) {
        super(reason);
        this.reason = reason;
    }
}

/**
 * Where Devin keeps its store: `DEVIN_SESSIONS_DIR`, else `$XDG_DATA_HOME/devin/cli`, else
 * `~/.local/share/devin/cli` (and `%APPDATA%\devin\cli` on Windows). The first that holds a regular
 * `sessions.db` owned by this user, not a link; null when none does.
 * @param {object} [env=process.env]
 * @param {{ home?: string, lstat?: Function }} [deps]
 * @returns {(string|null)}
 */
function storePath(env = process.env, deps = {}) {
    const lstat = deps.lstat || fs.lstatSync;
    const files = storeDirs(env, deps.home || os.homedir()).map((dir) => path.join(dir, "sessions.db"));
    return files.find((file) => isOwnFile(file, lstat)) || null;
}

/** The folders that may hold the store, in the order Devin itself looks. */
function storeDirs(env, home) {
    const dirs = [env.DEVIN_SESSIONS_DIR, env.XDG_DATA_HOME && path.join(env.XDG_DATA_HOME, "devin", "cli"), path.join(home, ".local", "share", "devin", "cli"), env.APPDATA && path.join(env.APPDATA, "devin", "cli")];
    // A relative folder is Devin's to resolve, against a folder the hook does not know (and the XDG
    // spec ignores a relative XDG_DATA_HOME): skipped, never read against the hook's own folder.
    return dirs.filter((value) => typeof value === "string" && path.isAbsolute(value));
}

/** A regular file (not a link) owned by this user; false when it is not there. */
function isOwnFile(file, lstat) {
    const owner = typeof process.getuid === "function" ? process.getuid() : null;
    try {
        const stat = lstat(file);
        return stat.isFile() && (owner === null || stat.uid === owner);
    } catch {
        return false;
    }
}

/** The store through `node:sqlite`, read-only. Throws when this Node has no `node:sqlite`. */
function openNative(file, sqlite = require("node:sqlite")) {
    const db = new sqlite.DatabaseSync(file, { readOnly: true });
    db.exec(`PRAGMA busy_timeout = ${BUSY_MS}`);
    return {
        all: (sql, params = []) => db.prepare(sql).all(...params),
        close: () => db.close(),
    };
}

/**
 * A value for `.parameter set`, which evaluates it as SQL: a number as it is, text as a quoted SQL
 * string inside double quotes. Without the double quotes the shell drops the single ones, and a
 * uuid made of digits (`12345678-1234-…`) is evaluated as a subtraction.
 */
function literal(value) {
    if (typeof value === "number" && Number.isFinite(value)) return String(value);
    const text = String(value);
    // The dot-command reader takes `"` and `\` as its own: such a value is never sent.
    if (/["\\\r\n]/.test(text)) throw new StoreSkip("store unreadable");
    return `"'${text.replace(/'/g, "''")}'"`;
}

/**
 * The store through the system's `sqlite3`, read-only (`-readonly`), one process per query. The
 * values go as bound parameters (`.parameter set ?1 …`), never inside the SQL.
 */
function openCli(file, run = spawnSync, missing = "no sqlite") {
    return {
        all(sql, params = []) {
            const lines = [`.timeout ${BUSY_MS}`, ".mode json", ...params.map((value, i) => `.parameter set ?${i + 1} ${literal(value)}`), `${sql};`];
            const result = run("sqlite3", ["-readonly", "-bail", file], { input: `${lines.join("\n")}\n`, encoding: "utf8", timeout: CLI_TIMEOUT_MS, maxBuffer: CLI_MAX_BUFFER });
            if (result.error && result.error.code === "ENOENT") throw new StoreSkip(missing);
            if (result.error || result.status !== 0) throw new StoreSkip("store unreadable");
            const out = String(result.stdout || "").trim();
            return out ? JSON.parse(out) : [];
        },
        close: () => undefined,
    };
}

/**
 * Is the file a store in WAL mode? Bytes 18 and 19 of an SQLite header are its write and read
 * versions: 2 and 2 in WAL mode, 1 and 1 in rollback-journal mode. False when it cannot be read.
 * @param {string} file
 */
function isWalStore(file) {
    let fd;
    try {
        fd = fs.openSync(file, "r");
        const header = Buffer.alloc(20);
        return fs.readSync(fd, header, 0, 20, 0) === 20 && header[18] === 2 && header[19] === 2;
    } catch {
        return false;
    } finally {
        if (fd !== undefined) fs.closeSync(fd);
    }
}

/**
 * What the readers open. A read-only connection to a WAL store with no `-wal` beside it creates an
 * empty `-wal` and a `-shm` in Devin's folder and leaves them there (both readers, seen with SQLite
 * 3.40, 3.45 and 3.54). With no `-wal`, no connection holds a WAL store (SQLite deletes it when the
 * last one closes), so it opens as `immutable`, which creates nothing. Should Devin open it
 * meanwhile, its writes go to its new WAL, not to the file read here. With a `-wal`, Devin is
 * running and the read takes the usual locks. A store in rollback-journal mode always takes them:
 * there Devin writes into the file itself, which `immutable` would read with no lock at all.
 * @param {string} file
 * @param {{ exists?: (file: string) => boolean, isWal?: (file: string) => boolean }} [deps]
 */
function storeTarget(file, { exists = fs.existsSync, isWal = isWalStore } = {}) {
    return !exists(`${file}-wal`) && isWal(file) ? `${pathToFileURL(file).href}?immutable=1` : file;
}

/** Does this Node's `node:sqlite` take a URI as a file name? Before 22.15, and 23.x before 23.10. */
function lacksUri(version) {
    const [major, minor] = String(version).split(".").map(Number);
    return major < 22 || (major === 22 && minor < 15) || (major === 23 && minor < 10);
}

/**
 * Opens the store read-only: `node:sqlite` when this Node has it, else the system's `sqlite3`.
 * @param {string} file
 * @param {{ sqlite?: object|null, spawn?: Function, nodeVersion?: string }} [deps] - `sqlite: null`
 *   stands for a Node without it; `nodeVersion` (tests) for `process.versions.node`
 */
function openStore(file, deps = {}) {
    let sqlite = deps.sqlite;
    if (sqlite === undefined) {
        try {
            sqlite = require("node:sqlite");
        } catch {
            sqlite = null;
        }
    }
    const target = storeTarget(file);
    if (!sqlite) return openCli(target, deps.spawn);
    try {
        return openNative(target, sqlite);
    } catch {
        // node:sqlite before 22.15 and 23.10 takes a URI as a file name and cannot open it: the
        // system's sqlite3 can. A store opened by its path failed on its own: no second try.
        if (target !== file) return openCli(target, deps.spawn, lacksUri(deps.nodeVersion || process.versions.node) ? "sqlite without uri" : "store unreadable");
        throw new StoreSkip("store unreadable");
    }
}

/** The store's schema: the highest migration applied. Throws StoreSkip when it is not one known here. */
function checkSchema(db) {
    // Asked first, so a store without the table reads as an unknown schema on both readers, and a
    // query that fails afterwards as an unreadable store.
    if (!db.all("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'refinery_schema_history'").length) throw new StoreSkip("unknown schema");
    const version = Number(db.all("SELECT MAX(version) AS version FROM refinery_schema_history")[0].version);
    if (!Number.isInteger(version) || version < SCHEMA_RANGE.min || version > SCHEMA_RANGE.max) throw new StoreSkip("unknown schema");
    for (const [table, columns] of Object.entries(REQUIRED_COLUMNS)) {
        const names = new Set(db.all(`SELECT name FROM pragma_table_info('${table}')`).map((row) => row.name));
        if (!columns.every((column) => names.has(column))) throw new StoreSkip("unknown schema");
    }
    return version;
}

// The conversation's rule, as Devin's own search applies it: an assistant message, or a user
// message the person typed, whose content is text. The other nodes come with their links only.
const CONVERSATIONAL = `json_valid(n.chat_message)
    AND json_type(n.chat_message, '$.content') = 'text'
    AND (json_extract(n.chat_message, '$.role') = 'assistant'
        OR (json_extract(n.chat_message, '$.role') = 'user' AND json_extract(n.chat_message, '$.metadata.is_user_input') = 1))`;
// Longest chain followed: a link loop in a broken store ends here instead of running forever.
const MAX_CHAIN = 50000;
// Only the main chain is read, from its tip up to its root: the other branches, the subagents'
// chains and the tools' output never leave the store. The walk carries only the links; each node's
// message is joined once at the end, so a loop costs small rows, never its text again and again.
const CHAIN_SQL = `WITH RECURSIVE chain(node, parent, depth) AS (
        SELECT node_id, parent_node_id, 0 FROM message_nodes
            WHERE session_id = ?1 AND node_id = (SELECT main_chain_id FROM sessions WHERE id = ?1)
        UNION ALL
        SELECT m.node_id, m.parent_node_id, chain.depth + 1
            FROM message_nodes m JOIN chain ON m.session_id = ?1 AND m.node_id = chain.parent
            WHERE chain.depth < ${MAX_CHAIN}
    )
    SELECT c.node AS node,
        CASE WHEN ${CONVERSATIONAL} THEN json_extract(n.chat_message, '$.role') END AS role,
        CASE WHEN ${CONVERSATIONAL} THEN json_extract(n.chat_message, '$.content') END AS text
    FROM (SELECT node, MIN(depth) AS depth FROM chain GROUP BY node) c
    JOIN message_nodes n ON n.session_id = ?1 AND n.node_id = c.node
    ORDER BY c.depth`;

/**
 * The session's main chain, root first: `{ node, role, text }` per node, `role`/`text` null for a
 * node that is not conversation. Empty when the session has no chain yet.
 * @throws {StoreSkip} "unknown session" when the store has no such session, "hidden" for a hidden one
 */
function mainChain(db, sessionId) {
    const session = db.all("SELECT hidden FROM sessions WHERE id = ?1", [sessionId])[0];
    if (!session) throw new StoreSkip("unknown session");
    if (Number(session.hidden) !== 0) throw new StoreSkip("hidden");
    // CHAIN_SQL gives each node once, from the tip up (a loop's nodes too): root first here.
    return db
        .all(CHAIN_SQL, [sessionId])
        .map(({ node, role, text }) => ({ node, role: role || null, text: typeof text === "string" ? text : null }))
        .reverse();
}

/** The local copy of this session's conversation. */
function cachePath(sessionId, dir) {
    return path.join(dir, `${CACHE_PREFIX}${sessionId}.jsonl`);
}

/** The record of the nodes this session already sent, beside its copy. */
function sentPath(sessionId, dir) {
    return path.join(dir, `${SENT_PREFIX}${sessionId}.json`);
}

/** The nodes recorded as sent; none when the record is missing or broken. */
function recordedNodes(sessionId, dir) {
    try {
        const value = JSON.parse(fs.readFileSync(sentPath(sessionId, dir), "utf8"));
        return new Set(Array.isArray(value.nodes) ? value.nodes.filter(Number.isInteger) : []);
    } catch {
        return new Set();
    }
}

/**
 * Records the nodes in the first `bytes` of the copy as sent: agent-capture.js calls it when the
 * offset moves (a part delivered, or skipped for a restricted project), under the session's lock.
 * Never throws: without the record, the copy and the offset still say what went.
 * @param {object} event - with `session_id` and `transcript_path` (the copy)
 * @param {number} bytes - the new offset
 */
function recordSent(event, bytes) {
    try {
        const copy = event.transcript_path;
        const dir = path.dirname(copy);
        const sent = nodesIn(fs.readFileSync(copy).subarray(0, bytes).toString("utf8"));
        const nodes = new Set([...recordedNodes(event.session_id, dir), ...sent]);
        writeCopy(sentPath(event.session_id, dir), JSON.stringify({ nodes: [...nodes] }));
    } catch {
        // no record: the copy and the offset still hold what went
    }
}

/** The nodes named in a stretch of the copy; a broken line names none. */
function nodesIn(text) {
    const nodes = new Set();
    for (const line of text.split("\n")) {
        try {
            const entry = JSON.parse(line);
            if (entry && Number.isInteger(entry.node)) nodes.add(entry.node);
        } catch {
            // a broken line names no node
        }
    }
    return nodes;
}

/**
 * The chain's messages after the last chain node already sent (all of them when none is). Nodes
 * that are not conversation are left out.
 * @param {Array<{ node: number, role: (string|null), text: (string|null) }>} chain
 * @param {Set<number>} sent
 */
function newMessages(chain, sent) {
    let last = -1;
    chain.forEach((entry, i) => {
        if (sent.has(entry.node)) last = i;
    });
    return chain.slice(last + 1).filter((entry) => entry.role && entry.text && entry.text.trim());
}

/**
 * The part of the copy the capture already sent: its first `offset` bytes. A copy shorter than the
 * offset was removed (the weekly prune) or cut: the offset goes back to 0 with it, so the capture
 * never reads from the middle of a line.
 */
function sentPart(copy, sessionId, deps) {
    let bytes;
    try {
        bytes = fs.readFileSync(copy);
    } catch {
        bytes = Buffer.alloc(0);
    }
    const offset = distilledOffset(sessionId, deps);
    if (offset <= bytes.length) return { sent: bytes.subarray(0, offset).toString("utf8"), whole: bytes.toString("utf8") };
    recordDistilled(sessionId, 0, deps);
    return { sent: "", whole: bytes.toString("utf8") };
}

/** Writes a file, 0600, whole and at once (tmp + rename): a reader never sees half of it. */
function writeCopy(file, text) {
    const tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, text, { encoding: "utf8", mode: 0o600 });
    fs.chmodSync(tmp, 0o600);
    fs.renameSync(tmp, file);
}

/** The session's main chain from the store; `{ reason }` when it cannot be read. */
function readChain(file, sessionId, deps) {
    try {
        const db = openStore(file, deps);
        try {
            checkSchema(db);
            return mainChain(db, sessionId);
        } finally {
            db.close();
        }
    } catch (error) {
        return { reason: error instanceof StoreSkip ? error.reason : "store unreadable" };
    }
}

/**
 * Brings the local copy of the session's conversation up to date from Devin's store, and points the
 * event at it. Called by agent-capture.js in its worker, under the session's lock.
 * @param {object} event - the normalized event, with `session_id`
 * @param {object} [env=process.env]
 * @param {{ tmpDir?: string, seenOpts?: object, devinStore?: string, sqlite?: object|null, spawn?: Function, home?: string }} [deps] -
 *   `devinStore`: the store's file (tests); else storePath. `seenOpts`: where the capture keeps its offset
 * @returns {{ event: object, pending: number } | { reason: string }} the event with `transcript_path`
 *   set to the copy and how many messages wait to be sent, or why nothing was read (no text in it)
 */
function syncTranscript(event, env = process.env, deps = {}) {
    const sessionId = event && event.session_id;
    if (typeof sessionId !== "string" || !SESSION_ID.test(sessionId)) return { reason: "no session" };
    const file = deps.devinStore || storePath(env, deps);
    if (!file) return { reason: "no store" };
    const chain = readChain(file, sessionId, deps);
    if (!Array.isArray(chain)) return chain;
    const copy = cachePath(sessionId, deps.tmpDir || ensurePrivateTmpDir(env));
    // What was sent stays as it is (the capture's offset points into it). What was not is written
    // again from the chain as it is now: an answer dropped by a retry before it was sent never goes.
    const { sent, whole } = sentPart(copy, sessionId, deps);
    // The nodes recorded too: the copy, or its offset, may have gone to the weekly prune.
    const pending = newMessages(chain, new Set([...nodesIn(sent), ...recordedNodes(sessionId, path.dirname(copy))]));
    const text = sent + pending.map(({ node, role, text: message }) => `${JSON.stringify({ node, role, text: message })}\n`).join("");
    if (text !== whole || !fs.existsSync(copy)) writeCopy(copy, text);
    return { event: { ...event, transcript_path: copy }, pending: pending.length };
}

/**
 * A stretch of the local copy as `role: text` blocks (agent-capture.js).
 * @param {string} jsonl
 * @returns {string}
 */
function transcriptText(jsonl) {
    return String(jsonl || "")
        .split("\n")
        .map((line) => {
            try {
                const entry = JSON.parse(line);
                const text = entry && typeof entry.text === "string" ? entry.text.trim() : "";
                return text && (entry.role === "user" || entry.role === "assistant") ? `${entry.role}: ${text}` : "";
            } catch {
                return ""; // a line still being written, or one that is not this copy's
            }
        })
        .filter(Boolean)
        .join("\n\n");
}

module.exports = { syncTranscript, recordSent, transcriptText, storePath, openStore, openCli, storeTarget, isWalStore, checkSchema, mainChain, newMessages, cachePath, sentPath, SCHEMA_RANGE, CACHE_PREFIX, SENT_PREFIX, StoreSkip };
