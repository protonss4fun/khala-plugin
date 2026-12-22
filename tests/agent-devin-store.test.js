"use strict";

// Tests for the Devin capture (rule 05, AAA). The promise: the conversation of a Devin session is
// read from Devin's own store, read-only, on Node's `node:sqlite` or the system's `sqlite3`; only
// what the person typed and the agent answered on the main chain goes into a 0600 local copy, each
// message once; a store of an unknown schema is not read; and no text reaches the audit trail.

const fs = require("fs");
const os = require("os");
const path = require("path");
const { spawnSync } = require("child_process");

const store = require("../hooks/agents/devin-store");
const devin = require("../hooks/agents/devin");
const agentCapture = require("../hooks/agent-capture");
const { MIN_PART_CHARS } = require("../hooks/capture-parts");
const { distilledOffset, recordDistilled } = require("../hooks/distill-transcript");

const SID = "0b7e9c52-6f0a-4d1e-9a51-2f6a1c3d4e5f";
const ENV = { KHALA_API_KEY: "k", KHALA_URL: "https://khala.test", KHALA_PROJECT: "proj" };

// The readers this machine has: `node:sqlite` (Node 22.13+) and the system's `sqlite3`.
const NATIVE = (() => {
    try {
        return require("node:sqlite");
    } catch {
        return null;
    }
})();
const HAS_CLI = !spawnSync("sqlite3", ["-version"], { encoding: "utf8" }).error;
const READERS = [NATIVE && ["node:sqlite", { sqlite: NATIVE }], HAS_CLI && ["sqlite3", { sqlite: null }]].filter(Boolean);

// The tables and columns of a real store (Devin Desktop 3.18.2, schema 21), trimmed to what matters.
const SCHEMA = `
CREATE TABLE refinery_schema_history(version int4 PRIMARY KEY, name VARCHAR(255), applied_on VARCHAR(255), checksum VARCHAR(255));
CREATE TABLE sessions (id TEXT PRIMARY KEY, working_directory TEXT NOT NULL, backend_type TEXT NOT NULL, model TEXT NOT NULL,
  agent_mode TEXT NOT NULL, created_at INTEGER NOT NULL, last_activity_at INTEGER NOT NULL, title TEXT, main_chain_id INTEGER,
  hidden INTEGER NOT NULL DEFAULT 0, metadata TEXT);
CREATE TABLE message_nodes (row_id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT NOT NULL, node_id INTEGER NOT NULL,
  parent_node_id INTEGER, chat_message TEXT NOT NULL, created_at INTEGER NOT NULL, metadata TEXT, UNIQUE(session_id, node_id));
CREATE TABLE subagent_heads (session_id TEXT NOT NULL, agent_id TEXT NOT NULL, chain_node_id INTEGER NOT NULL, updated_at INTEGER NOT NULL,
  PRIMARY KEY (session_id, agent_id));
`;

const q = (value) => (value === null ? "NULL" : typeof value === "number" ? String(value) : `'${String(value).replace(/'/g, "''")}'`);
const user = (content, typed = true) => JSON.stringify({ role: "user", content, metadata: { is_user_input: typed } });
const assistant = (content, extra = {}) => JSON.stringify({ role: "assistant", content, ...extra });

/** Runs SQL on a fixture store with whatever this machine has (the fixture, not the code under test). */
function execSql(file, sql) {
    if (NATIVE) {
        const db = new NATIVE.DatabaseSync(file);
        db.exec(sql);
        db.close();
        return;
    }
    const result = spawnSync("sqlite3", [file], { input: sql, encoding: "utf8" });
    if (result.status !== 0) throw new Error(`fixture sqlite3 failed: ${result.stderr}`);
}

/** A store at `version` holding sessions: `{ id, tip, hidden, nodes: [[node, parent, chat_message]] }`. */
function buildStore(file, { version = 21, sessions = [] } = {}) {
    const lines = [SCHEMA, `INSERT INTO refinery_schema_history (version, name) VALUES (${version}, 'v${version}');`];
    for (const s of sessions) {
        lines.push(`INSERT INTO sessions VALUES (${q(s.id)}, '/w', 'windsurf', 'm', 'agent', 1, 1, 't', ${q(s.tip === undefined ? null : s.tip)}, ${s.hidden ? 1 : 0}, NULL);`);
        for (const [node, parent, message] of s.nodes || []) lines.push(`INSERT INTO message_nodes (session_id, node_id, parent_node_id, chat_message, created_at) VALUES (${q(s.id)}, ${node}, ${q(parent)}, ${q(message)}, ${node});`);
    }
    execSql(file, lines.join("\n"));
}

/** Appends nodes to a session and moves its main chain to `tip`. */
function addNodes(file, id, tip, nodes) {
    const lines = nodes.map(([node, parent, message]) => `INSERT INTO message_nodes (session_id, node_id, parent_node_id, chat_message, created_at) VALUES (${q(id)}, ${node}, ${q(parent)}, ${q(message)}, ${node});`);
    lines.push(`UPDATE sessions SET main_chain_id = ${tip} WHERE id = ${q(id)};`);
    execSql(file, lines.join("\n"));
}

// One turn and the noise around it: the system prompt, a reminder Devin injected as `user`, a tool
// call with no text, the tool's answer, a broken node, a subagent's chain and a retried answer.
const TURN = [
    [1, null, JSON.stringify({ role: "system", content: "SYSTEMPROMPT" })],
    [2, 1, user("fix the rounding of invoices")],
    [3, 2, user("INJECTEDREMINDER", false)],
    [4, 3, assistant("", { tool_calls: [{ id: "t1", name: "exec", arguments: { command: "npm test" } }] })],
    [5, 4, JSON.stringify({ role: "tool", content: "TOOLOUTPUT 3 passed", tool_call_id: "t1" })],
    [6, 5, "not json at all"],
    [7, 6, assistant("ABANDONEDANSWER")],
    [8, 6, assistant("Rounding now uses banker's rounding.")],
    [20, 4, user("SUBAGENTPROMPT")],
    [21, 20, assistant("SUBAGENTANSWER")],
];

let dir;
let file;
beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "khala-devin-store-"));
    file = path.join(dir, "sessions.db");
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

const copyOf = () => fs.readFileSync(store.cachePath(SID, dir), "utf8");
const linesOf = () => copyOf().trim().split("\n").filter(Boolean).map((line) => JSON.parse(line));

describe.each(READERS)("devin-store — the main chain, read with %s", (_name, reader) => {
    const seen = () => ({ seenOpts: { dir } });
    const sync = (extra = {}) => store.syncTranscript({ session_id: SID }, {}, { devinStore: file, tmpDir: dir, ...seen(), ...reader, ...extra });
    // What the capture does after the server took a part: the offset moves to the copy's end.
    const markSent = () => recordDistilled(SID, Buffer.byteLength(copyOf()), seen());

    it("copies only what the person typed and the agent answered, on the main chain", () => {
        // Arrange
        buildStore(file, { sessions: [{ id: SID, tip: 8, nodes: TURN }] });

        // Act
        const result = sync();

        // Assert
        expect(result.event.transcript_path).toBe(store.cachePath(SID, dir));
        expect(result.pending).toBe(2);
        expect(linesOf()).toEqual([
            { node: 2, role: "user", text: "fix the rounding of invoices" },
            { node: 8, role: "assistant", text: "Rounding now uses banker's rounding." },
        ]);
        expect(copyOf()).not.toMatch(/SYSTEMPROMPT|INJECTEDREMINDER|TOOLOUTPUT|ABANDONEDANSWER|SUBAGENT|npm test/);
    });

    it("keeps the copy closed to other users (0600)", () => {
        // Arrange
        buildStore(file, { sessions: [{ id: SID, tip: 8, nodes: TURN }] });

        // Act
        sync();

        // Assert
        expect(fs.statSync(store.cachePath(SID, dir)).mode & 0o777).toBe(0o600);
    });

    it("never repeats a message: a sync before a send writes the same copy, after a send only the new turn waits", () => {
        // Arrange
        buildStore(file, { sessions: [{ id: SID, tip: 8, nodes: TURN }] });
        sync();
        const first = copyOf();
        const again = sync();
        const unchanged = copyOf();
        markSent();
        addNodes(file, SID, 10, [
            [9, 8, user("now the tests")],
            [10, 9, assistant("Added two tests.")],
        ]);

        // Act
        const next = sync();

        // Assert
        expect(again.pending).toBe(2);
        expect(unchanged).toBe(first);
        expect(next.pending).toBe(2);
        expect(copyOf().startsWith(first)).toBe(true);
        expect(linesOf().map((line) => line.node)).toEqual([2, 8, 9, 10]);
    });

    it("after a retry of an answer already sent, the new answer waits after it", () => {
        // Arrange
        buildStore(file, { sessions: [{ id: SID, tip: 8, nodes: TURN }] });
        sync();
        markSent();
        addNodes(file, SID, 11, [[11, 6, assistant("A better answer.")]]);

        // Act
        const result = sync();

        // Assert
        expect(result.pending).toBe(1);
        expect(linesOf().map((line) => line.text)).toEqual(["fix the rounding of invoices", "Rounding now uses banker's rounding.", "A better answer."]);
    });

    it("an answer dropped by a retry before it was sent never goes", () => {
        // Arrange — a Stop copied node 8 but was not due; the person then retried it (node 11)
        buildStore(file, { sessions: [{ id: SID, tip: 8, nodes: TURN }] });
        sync();
        addNodes(file, SID, 11, [[11, 6, assistant("A better answer.")]]);

        // Act
        const result = sync();

        // Assert
        expect(result.pending).toBe(2);
        expect(linesOf().map((line) => line.node)).toEqual([2, 11]);
        expect(copyOf()).not.toContain("banker's rounding");
    });

    it("a copy removed by the weekly prune takes the offset back to 0, never the middle of a line", () => {
        // Arrange
        buildStore(file, { sessions: [{ id: SID, tip: 8, nodes: TURN }] });
        sync();
        recordDistilled(SID, Buffer.byteLength(copyOf()) + 40, seen());
        fs.rmSync(store.cachePath(SID, dir));

        // Act
        const result = sync();

        // Assert
        expect(result.pending).toBe(2);
        expect(distilledOffset(SID, seen())).toBe(0);
    });

    it("gives an empty copy for a session with no chain yet", () => {
        // Arrange
        buildStore(file, { sessions: [{ id: SID }] });

        // Act
        const result = sync();

        // Assert
        expect(result.pending).toBe(0);
        expect(copyOf()).toBe("");
    });

    it("stops at a link loop a broken store could hold", () => {
        // Arrange — 2 → 3 → 2: the chain is read once around the loop
        buildStore(file, { sessions: [{ id: SID, tip: 3, nodes: [[2, 3, user("first")], [3, 2, assistant("second")]] }] });

        // Act
        const result = sync();

        // Assert
        expect(result.pending).toBe(2);
        expect(linesOf().map((line) => line.text)).toEqual(["first", "second"]);
    });

    it("does not read a hidden session, nor one the store does not have", () => {
        // Arrange
        buildStore(file, { sessions: [{ id: SID, tip: 8, hidden: true, nodes: TURN }] });

        // Act
        const hidden = sync();
        const unknown = store.syncTranscript({ session_id: "another-session" }, {}, { devinStore: file, tmpDir: dir, ...reader });

        // Assert
        expect(hidden).toEqual({ reason: "hidden" });
        expect(unknown).toEqual({ reason: "unknown session" });
        expect(fs.existsSync(store.cachePath(SID, dir))).toBe(false);
    });

    it.each([13, 22])("does not read a store of schema %i, outside the range it knows", (version) => {
        // Arrange
        buildStore(file, { version, sessions: [{ id: SID, tip: 8, nodes: TURN }] });

        // Act
        const result = sync();

        // Assert
        expect(result).toEqual({ reason: "unknown schema" });
    });

    it("does not read a store without the migrations table, or without a column it reads", () => {
        // Arrange
        const bare = path.join(dir, "bare.db");
        execSql(bare, "CREATE TABLE sessions (id TEXT);");
        buildStore(file, { sessions: [{ id: SID, tip: 8, nodes: TURN }] });
        execSql(file, "ALTER TABLE message_nodes RENAME COLUMN parent_node_id TO parent_id;");

        // Act
        const noTable = store.syncTranscript({ session_id: SID }, {}, { devinStore: bare, tmpDir: dir, ...reader });
        const noColumn = sync();

        // Assert
        expect(noTable).toEqual({ reason: "unknown schema" });
        expect(noColumn).toEqual({ reason: "unknown schema" });
    });

    it("reads a WAL store while Devin holds it open, and never writes to it nor to its WAL", () => {
        // Arrange — the store as Devin keeps it: WAL mode, the last turn still in the WAL file
        buildStore(file, { sessions: [{ id: SID, tip: 2, nodes: TURN.slice(0, 2) }] });
        execSql(file, "PRAGMA journal_mode = WAL;");
        const writer = NATIVE ? new NATIVE.DatabaseSync(file) : null;
        if (writer) {
            writer.exec("PRAGMA wal_autocheckpoint = 0;");
            writer.exec(`INSERT INTO message_nodes (session_id, node_id, parent_node_id, chat_message, created_at) VALUES ('${SID}', 30, 2, ${q(assistant("from the WAL"))}, 30); UPDATE sessions SET main_chain_id = 30;`);
        }
        const before = [file, `${file}-wal`].map((name) => (fs.existsSync(name) ? fs.readFileSync(name) : null));

        // Act
        const result = sync();

        // Assert
        expect(result.pending).toBe(writer ? 2 : 1);
        const after = [file, `${file}-wal`].map((name) => (fs.existsSync(name) ? fs.readFileSync(name) : null));
        expect(after.map((bytes, i) => (bytes && before[i] ? bytes.equals(before[i]) : bytes === before[i]))).toEqual([true, true]);
        if (writer) writer.close();
    });

    it("reads a WAL store no one holds open without leaving a -wal or a -shm beside it", () => {
        // Arrange — Devin closed: SQLite deleted the WAL when its last connection closed
        buildStore(file, { sessions: [{ id: SID, tip: 2, nodes: TURN.slice(0, 2) }] });
        execSql(file, "PRAGMA journal_mode = WAL;");
        const before = fs.readFileSync(file);

        // Act
        const result = sync();

        // Assert
        expect(result.pending).toBe(1);
        expect(fs.readFileSync(file).equals(before)).toBe(true);
        expect([`${file}-wal`, `${file}-shm`].filter((name) => fs.existsSync(name))).toEqual([]);
    });
});

describe("devin-store — reaching the store", () => {
    it("opens the store as it is while Devin holds its WAL, and as an immutable file URI when no WAL is there", () => {
        // Arrange
        const odd = "/data/de vin/a?b#c.db";

        // Act
        const held = store.storeTarget(odd, (name) => name === `${odd}-wal`);
        const idle = store.storeTarget(odd, () => false);

        // Assert: `?` and `#` in the folder's name stay part of the path, never the URI's query
        expect(held).toBe(odd);
        expect(idle).toBe("file:///data/de%20vin/a%3Fb%23c.db?immutable=1");
    });

    const sync = (deps) => store.syncTranscript({ session_id: SID }, {}, { tmpDir: dir, ...deps });

    it("skips a session id that is not one Devin gives (a path, SQL), and an event without one", () => {
        // Act
        const results = ["../../etc/passwd", "x' OR '1'='1", undefined].map((id) => store.syncTranscript({ session_id: id }, {}, { devinStore: file, tmpDir: dir }));

        // Assert
        expect(results).toEqual([{ reason: "no session" }, { reason: "no session" }, { reason: "no session" }]);
    });

    it("skips when there is no store", () => {
        // Act
        const result = sync({ home: dir });

        // Assert
        expect(result).toEqual({ reason: "no store" });
    });

    it("says so when this Node has no node:sqlite and the system has no sqlite3", () => {
        // Arrange
        fs.writeFileSync(file, "");
        const spawn = () => ({ error: Object.assign(new Error("spawn sqlite3 ENOENT"), { code: "ENOENT" }) });

        // Act
        const result = sync({ devinStore: file, sqlite: null, spawn });

        // Assert
        expect(result).toEqual({ reason: "no sqlite" });
    });

    it("calls the store unreadable when sqlite3 fails (a lock that outlasts the wait)", () => {
        // Arrange
        fs.writeFileSync(file, "");
        const spawn = () => ({ status: 5, stdout: "", stderr: "database is locked" });

        // Act
        const result = sync({ devinStore: file, sqlite: null, spawn });

        // Assert
        expect(result).toEqual({ reason: "store unreadable" });
    });

    it("calls the store unreadable when node:sqlite cannot open it", () => {
        // Arrange
        const sqlite = {
            DatabaseSync: function DatabaseSync() {
                throw new Error("unable to open database file");
            },
        };

        // Act
        const result = sync({ devinStore: file, sqlite });

        // Assert
        expect(result).toEqual({ reason: "store unreadable" });
    });

    it("calls the store unreadable when a query fails after the schema check", () => {
        // Arrange — the schema check passes, the chain query fails (a store being migrated)
        const answers = [[{ name: "refinery_schema_history" }], [{ version: 21 }], [{ name: "id" }, { name: "main_chain_id" }, { name: "hidden" }], ["row_id", "session_id", "node_id", "parent_node_id", "chat_message"].map((name) => ({ name }))];
        const sqlite = {
            DatabaseSync: function DatabaseSync() {
                return {
                    exec: () => undefined,
                    close: () => undefined,
                    prepare: () => ({
                        all: () => {
                            if (!answers.length) throw new Error("no such table: sessions");
                            return answers.shift();
                        },
                    }),
                };
            },
        };

        // Act
        const result = sync({ devinStore: file, sqlite });

        // Assert
        expect(result).toEqual({ reason: "store unreadable" });
    });

    it("opens node:sqlite read-only, immutable when Devin holds no WAL", () => {
        // Arrange
        const opened = [];
        const sqlite = {
            DatabaseSync: function DatabaseSync(target, options) {
                opened.push({ target, options });
                return { exec: () => undefined, close: () => undefined, prepare: () => ({ all: () => [] }) };
            },
        };

        // Act
        sync({ devinStore: file, sqlite });

        // Assert: no WAL beside this store, so it opens immutable
        expect(opened).toEqual([{ target: `${require("url").pathToFileURL(file).href}?immutable=1`, options: { readOnly: true } }]);
    });

    (HAS_CLI ? it : it.skip)("binds a uuid made of digits as text in the real sqlite3, never as a subtraction", () => {
        // Act
        const rows = store.openCli(":memory:").all("SELECT typeof(?1) AS type, ?1 AS value", ["12345678-1234-1234-1234-123456789012"]);

        // Assert
        expect(rows).toEqual([{ type: "text", value: "12345678-1234-1234-1234-123456789012" }]);
    });

    it("never hands sqlite3 a value its dot-command reader would take as its own", () => {
        // Arrange
        const spawn = jest.fn(() => ({ status: 0, stdout: "" }));

        // Act / Assert
        for (const value of ['a"b', "a\\b", "a\nb"]) expect(() => store.openCli(file, spawn).all("SELECT ?1", [value])).toThrow("store unreadable");
        expect(spawn).not.toHaveBeenCalled();
    });

    it("runs sqlite3 read-only, with the session id as a bound parameter, never inside the SQL", () => {
        // Arrange
        const calls = [];
        const spawn = (command, args, options) => {
            calls.push({ command, args, input: options.input });
            return { status: 0, stdout: "" };
        };

        // Act
        store.openCli(file, spawn).all("SELECT 1 FROM sessions WHERE id = ?1", ["it's-1"]);

        // Assert
        expect(calls[0].command).toBe("sqlite3");
        expect(calls[0].args).toEqual(["-readonly", "-bail", file]);
        expect(calls[0].input).toContain(`.parameter set ?1 "'it''s-1'"`);
        expect(calls[0].input).toContain("SELECT 1 FROM sessions WHERE id = ?1;");
    });
});

describe("devin-store — storePath", () => {
    const own = { isFile: () => true, uid: typeof process.getuid === "function" ? process.getuid() : 0 };

    it("looks in DEVIN_SESSIONS_DIR, then XDG_DATA_HOME, then ~/.local/share", () => {
        // Arrange
        const seen = [];
        const lstat = (target) => {
            seen.push(target);
            throw Object.assign(new Error("missing"), { code: "ENOENT" });
        };

        // Act
        const found = store.storePath({ DEVIN_SESSIONS_DIR: "/d", XDG_DATA_HOME: "/x" }, { home: "/h", lstat });

        // Assert
        expect(found).toBeNull();
        expect(seen).toEqual([path.join("/d", "sessions.db"), path.join("/x", "devin", "cli", "sessions.db"), path.join("/h", ".local", "share", "devin", "cli", "sessions.db")]);
    });

    it("takes the first regular file owned by this user", () => {
        // Arrange
        const lstat = (target) => (target.startsWith("/h") ? own : { isFile: () => false, uid: own.uid });

        // Act
        const found = store.storePath({ XDG_DATA_HOME: "/x" }, { home: "/h", lstat });

        // Assert
        expect(found).toBe(path.join("/h", ".local", "share", "devin", "cli", "sessions.db"));
    });

    it("refuses a link and a file of another user", () => {
        // Arrange
        const link = path.join(dir, "devin", "cli");
        fs.mkdirSync(link, { recursive: true });
        fs.writeFileSync(path.join(dir, "elsewhere.db"), "");
        fs.symlinkSync(path.join(dir, "elsewhere.db"), path.join(link, "sessions.db"));
        const foreign = () => ({ isFile: () => true, uid: own.uid + 1 });

        // Act
        const viaLink = store.storePath({ XDG_DATA_HOME: dir }, { home: path.join(dir, "nohome") });
        const viaForeign = store.storePath({}, { home: "/h", lstat: foreign });

        // Assert
        expect(viaLink).toBeNull();
        expect(viaForeign).toBeNull();
    });
});

describe("devin-store — transcriptText", () => {
    it("turns the copy into role: text blocks, skipping a broken line", () => {
        // Arrange
        const jsonl = [JSON.stringify({ node: 1, role: "user", text: " hi " }), "{broken", JSON.stringify({ node: 2, role: "assistant", text: "hello" }), JSON.stringify({ node: 3, role: "tool", text: "x" }), ""].join("\n");

        // Act
        const text = devin.transcriptText(jsonl);

        // Assert
        expect(text).toBe("user: hi\n\nassistant: hello");
    });
});

describe.each(READERS)("devin capture end to end, read with %s", (_name, reader) => {
    const long = "x".repeat(MIN_PART_CHARS);
    const deps = (extra = {}) => ({ tmpDir: dir, seenOpts: { dir }, lockWaitMs: 0, devinStore: file, ...reader, ...extra });
    const posting = () => {
        const sent = [];
        const post = async (args) => {
            sent.push(args);
            args.onResult({ status: 200, count: 1 });
            return true;
        };
        return { sent, post };
    };

    it("sends a Devin session's conversation once, and only the new turn after it", async () => {
        // Arrange
        buildStore(file, { sessions: [{ id: SID, tip: 2, nodes: [[1, null, user(`question ${long}`)], [2, 1, assistant("answer")]] }] });
        const { sent, post } = posting();
        const event = { hook_event_name: "SessionEnd", session_id: SID, cwd: dir };

        // Act
        await agentCapture.run(event, devin, ENV, deps({ postInference: post }));
        await agentCapture.run(event, devin, ENV, deps({ postInference: post }));
        addNodes(file, SID, 4, [
            [3, 2, user(`more ${long}`)],
            [4, 3, assistant("done")],
        ]);
        await agentCapture.run(event, devin, ENV, deps({ postInference: post }));

        // Assert
        expect(sent).toHaveLength(2);
        expect(sent[0].transcript).toBe(`user: question ${long}\n\nassistant: answer`);
        expect(sent[0].sessionId).toBe(SID);
        expect(sent[1].transcript).toBe(`user: more ${long}\n\nassistant: done`);
    });

    it("records why it skipped, never a word of the conversation", async () => {
        // Arrange
        buildStore(file, { sessions: [{ id: SID, tip: 2, nodes: [[1, null, user("SECRETWORD ask")], [2, 1, assistant("SECRETWORD reply")]] }] });
        const trail = [];
        const event = { hook_event_name: "SessionEnd", session_id: SID, cwd: dir };

        // Act
        await agentCapture.run(event, devin, ENV, deps({ audit: (entry) => trail.push(entry), postInference: posting().post }));
        await agentCapture.run({ ...event, session_id: "missing-one" }, devin, ENV, deps({ audit: (entry) => trail.push(entry) }));

        // Assert
        expect(trail).toEqual([
            expect.objectContaining({ hook: "agent-capture", agent: "devin", outcome: "skipped", reason: "not due" }),
            expect.objectContaining({ agent: "devin", outcome: "skipped", reason: "unknown session" }),
        ]);
        expect(JSON.stringify(trail)).not.toContain("SECRETWORD");
    });
});
