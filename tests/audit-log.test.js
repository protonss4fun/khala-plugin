"use strict";

// Tests of the audit trail (rule 05, AAA). The promise: every step of a hook leaves one short line
// a person can read later, in a file only its owner can read, with no content, key or URL in it,
// and a broken audit never breaks the hook.

const fs = require("fs");
const os = require("os");
const path = require("path");
const audit = require("../hooks/audit-log");

let dir;
let env;
let file;

beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "khala-audit-test-"));
    file = path.join(dir, "nested", "audit.log");
    env = { KHALA_AUDIT_FILE: file };
});

afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
});

function withoutSuiteAuditFile(fn) {
    // The default location is only reached without the suite's KHALA_AUDIT_FILE override.
    const saved = process.env.KHALA_AUDIT_FILE;
    delete process.env.KHALA_AUDIT_FILE;
    try {
        return fn();
    } finally {
        if (saved === undefined) delete process.env.KHALA_AUDIT_FILE;
        else process.env.KHALA_AUDIT_FILE = saved;
    }
}

function lines() {
    return fs.readFileSync(file, "utf8").trim().split("\n").map((line) => JSON.parse(line));
}

describe("audit-log — location", () => {
    it("sits next to the machine credential by default", () => {
        // Act
        const where = audit.auditPath({ KHALA_CREDENTIALS_FILE: "/home/x/.khala/credentials" });

        // Assert
        expect(where).toBe("/home/x/.khala/audit.log");
    });

    it("a partial environment still resolves to the process's override, never to the real home", () => {
        // Arrange — what a hook test passes: its own env object, without the suite's overrides
        const partial = { KHALA_API_KEY: "p4f_live_x", KHALA_PROJECT: "khala" };

        // Act
        const where = audit.auditPath(partial);

        // Assert
        expect(where).toBe(process.env.KHALA_AUDIT_FILE);
    });

    it("an environment with its own credential keeps its trail there, even when the process has an audit file", () => {
        // Act
        const where = audit.auditPath({ KHALA_CREDENTIALS_FILE: "/own/credentials" });

        // Assert
        expect(process.env.KHALA_AUDIT_FILE).toBeTruthy();
        expect(where).toBe("/own/audit.log");
    });

    it("a partial environment without any audit override sits next to the process's credential", () => {
        // Act
        const where = withoutSuiteAuditFile(() => audit.auditPath({ KHALA_API_KEY: "p4f_live_x" }));

        // Assert
        expect(where).toBe(path.join(path.dirname(process.env.KHALA_CREDENTIALS_FILE), "audit.log"));
    });

    it("the suite never reaches the real home: os.homedir() points inside the suite's temp dir", () => {
        // Act
        const home = require("os").homedir();

        // Assert
        expect(home).toBe(path.join(process.env.KHALA_BAR_DIR, "home"));
    });

    it("KHALA_AUDIT_FILE overrides the path", () => {
        // Act
        const where = audit.auditPath({ KHALA_AUDIT_FILE: "/tmp/a.log" });

        // Assert
        expect(where).toBe("/tmp/a.log");
    });
});

describe("audit-log — writing", () => {
    it("keeps how many characters a skipped last stretch left out (lostChars)", () => {
        // Act
        audit.record({ hook: "distill", step: "skip", outcome: "not worth", lostChars: 1234 }, env);

        // Assert
        expect(lines().pop()).toMatchObject({ step: "skip", outcome: "not worth", lostChars: 1234 });
    });

    it("appends one JSON line per step, readable only by its owner, in a private directory", () => {
        // Act
        const first = audit.record({ hook: "distill", step: "start", session: "1a2b3c4d-ffff-0000" }, env);
        const second = audit.record({ hook: "distill", step: "ingest", outcome: "accepted", status: 202, count: 3 }, env);

        // Assert
        expect(first).toBe(true);
        expect(second).toBe(true);
        const [start, ingest] = lines();
        expect(start).toEqual({ ts: expect.any(String), hook: "distill", step: "start", session: "1a2b3c4d" });
        expect(ingest).toMatchObject({ step: "ingest", outcome: "accepted", status: 202, count: 3 });
        expect(fs.statSync(file).mode & 0o777).toBe(0o600);
        expect(fs.statSync(path.dirname(file)).mode & 0o777).toBe(0o700);
    });

    it("keeps only the allowed fields: no transcript, key or url ever reaches the file", () => {
        // Act
        audit.record(
            {
                hook: "distill",
                step: "ingest",
                transcript: "user: my secret plan",
                apiKey: "p4f_live_abc",
                url: "https://console.khala.p4f.app/api/observations/ingest",
                count: "3",
            },
            env,
        );

        // Assert
        const text = fs.readFileSync(file, "utf8");
        expect(text).not.toMatch(/secret plan|p4f_live|console\.khala/);
        expect(lines()[0]).toEqual({ ts: expect.any(String), hook: "distill", step: "ingest" });
    });

    it("redacts a URL or a key that an error message echoes back", () => {
        // Act
        audit.record({ hook: "distill", step: "ingest", reason: "fetch https://console.khala.p4f.app/api/x?k=1 failed for p4f_live_abc123" }, env);

        // Assert
        expect(lines()[0].reason).toBe("fetch <redacted> failed for <redacted>");
    });

    it.each([
        ["token sk-ant-oat01-AbC_123 rejected", "token <redacted> rejected"],
        ["header Bearer abc.def-123 sent", "header <redacted> sent"],
        ["jwt eyJhbGciOi.eyJzdWIi.sig-1 expired", "jwt <redacted> expired"],
        ["POST api.anthropic.com/v1/messages failed", "POST <redacted> failed"],
        ["connect to api.foo.com:8443/v1/x?token=abc123 failed", "connect to <redacted> failed"],
        ["GET 10.0.0.5/idx?apikey=zzz refused", "GET <redacted> refused"],
        ["POST localhost:4000/observations/ingest?key=abc", "POST <redacted>"],
        ["socket ws://host.internal:1/x closed", "socket <redacted> closed"],
        ["ECONNREFUSED 127.0.0.1:443", "ECONNREFUSED <redacted>"],
        ["exit 1: Error: not a git repo", "exit 1: Error: not a git repo"],
        ["POST khala-api:4000/observations/ingest failed", "POST <redacted> failed"],
        ["connect [::1]:4000/observations/ingest", "connect <redacted>"],
        ["fetch user:hunter2@api.foo.com/v1", "fetch <redacted>"],
        ["Authorization: Basic dXNlcjpwdw== sent", "Authorization: <redacted> sent"],
        ["key=abc123 rejected", "<redacted> rejected"],
        ["opensearch:9200 refused", "<redacted> refused"],
        ["AWS_SECRET_ACCESS_KEY=wJalr x", "<redacted> x"],
        ["OPENAI_API_KEY=sk-proj-abc", "<redacted>"],
        ["DB_PASSWORD=hunter2", "<redacted>"],
        ["KEY='abc def' end", "<redacted> end"],
        ["password: hunter2", "<redacted>"],
        ["getaddrinfo ENOTFOUND proxy.corp.internal", "getaddrinfo ENOTFOUND <redacted>"],
        ["connect ECONNREFUSED 10.0.0.5", "connect ECONNREFUSED <redacted>"],
        ["app.js:10 broke", "app.js:10 broke"],
        ["README.md/section", "README.md/section"],
        ["Bearer of bad news", "Bearer of bad news"],
        ["token ghp_abcdefghijklmnop leaked", "token <redacted> leaked"],
        ["id AKIAABCDEFGHIJKLMNOP", "id <redacted>"],
        ["pat github_pat_11ABCDEFG0abcdefghij", "pat <redacted>"],
        ["stripe sk_live_abcdefgh12345678", "stripe <redacted>"],
        ["gitlab glpat-abcdefghij123", "gitlab <redacted>"],
        ["at (/Users/x/app/index.js:10:5)", "at (/Users/x/app/index.js:10:5)"],
        ["claude 2.1.34 on node v20.11.1", "claude 2.1.34 on node v20.11.1"],
    ])("redacts %p", (reason, expected) => {
        // Act
        audit.record({ hook: "distill", step: "local", reason }, env);

        // Assert
        expect(lines()[0].reason).toBe(expected);
    });

    it("tightens the modes of the default trail and its directory when they existed looser", () => {
        // Arrange — the default location: next to the machine credential
        const home = path.join(dir, "khala-home");
        const defaultEnv = { KHALA_CREDENTIALS_FILE: path.join(home, "credentials") };
        const trail = path.join(home, "audit.log");
        fs.mkdirSync(home, { mode: 0o755 });
        fs.chmodSync(home, 0o755);
        fs.writeFileSync(trail, "", { mode: 0o644 });
        fs.chmodSync(trail, 0o644);

        // Act
        audit.record({ hook: "distill", step: "start" }, defaultEnv);

        // Assert
        expect(fs.statSync(trail).mode & 0o777).toBe(0o600);
        expect(fs.statSync(home).mode & 0o777).toBe(0o700);
    });

    it("leaves the folder of the process's KHALA_AUDIT_FILE as it is when a partial environment writes", () => {
        // Arrange — a partial env (no audit file, no credential) falls back to the process's audit file
        const trail = path.join(dir, "process-trail", "audit.log");
        fs.mkdirSync(path.dirname(trail), { recursive: true });
        fs.chmodSync(path.dirname(trail), 0o755);
        const previous = process.env.KHALA_AUDIT_FILE;
        process.env.KHALA_AUDIT_FILE = trail;

        try {
            // Act
            const written = audit.record({ hook: "distill", step: "start" }, {});

            // Assert
            expect(written).toBe(true);
            expect(fs.existsSync(trail)).toBe(true);
            expect(fs.statSync(path.dirname(trail)).mode & 0o777).toBe(0o755);
        } finally {
            if (previous === undefined) delete process.env.KHALA_AUDIT_FILE;
            else process.env.KHALA_AUDIT_FILE = previous;
        }
    });

    it("leaves the folder of a KHALA_AUDIT_FILE elsewhere as it is", () => {
        // Arrange
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.chmodSync(path.dirname(file), 0o755);

        // Act
        audit.record({ hook: "distill", step: "start" }, env);

        // Assert
        expect(fs.statSync(path.dirname(file)).mode & 0o777).toBe(0o755);
        expect(fs.statSync(file).mode & 0o777).toBe(0o600);
    });

    it("still writes when the filesystem refuses chmod", () => {
        // Arrange
        const refusing = {
            ...fs,
            chmodSync: () => {
                throw new Error("EPERM");
            },
            fchmodSync: () => {
                throw new Error("EPERM");
            },
        };

        // Act
        const written = audit.record({ hook: "distill", step: "start" }, env, refusing);

        // Assert
        expect(written).toBe(true);
        expect(lines()).toEqual([expect.objectContaining({ step: "start" })]);
    });

    it("does not follow a symbolic link planted at the trail's path", () => {
        // Arrange
        const target = path.join(dir, "elsewhere.txt");
        fs.writeFileSync(target, "untouched\n");
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.symlinkSync(target, file);

        // Act
        const written = audit.record({ hook: "distill", step: "start" }, env);

        // Assert
        expect(written).toBe(false);
        expect(fs.readFileSync(target, "utf8")).toBe("untouched\n");
    });

    it.each([":", "a:", "a-", "a.", "_"])("redacts a huge one-line reason of %p in bounded time", (unit) => {
        // Arrange — a 1 MB line shaped to make the patterns backtrack
        const reason = unit.repeat(Math.floor((1024 * 1024) / unit.length));
        const started = Date.now();

        // Act
        audit.record({ hook: "distill", step: "local", reason }, env);

        // Assert
        expect(Date.now() - started).toBeLessThan(200);
        expect(lines()[0].reason.length).toBeLessThanOrEqual(audit.TEXT_MAX);
    });

    it("turns a multi-line reason into one short line", () => {
        // Arrange
        const reason = `exit 1: first line\nsecond line\t${"x".repeat(400)}`;

        // Act
        audit.record({ hook: "distill", step: "local", outcome: "failed", reason }, env);

        // Assert
        const written = lines()[0].reason;
        expect(written.startsWith("exit 1: first line second line x")).toBe(true);
        expect(written).not.toMatch(/[\n\t]/);
        expect(written.length).toBe(audit.TEXT_MAX);
        expect(written.endsWith("…")).toBe(true);
    });

    it("drops a session id's odd characters and rounds the numbers", () => {
        // Act
        audit.record({ hook: "distill", step: "local", session: "../../etc", ms: 1234.7, status: Number.NaN }, env);

        // Assert
        expect(lines()[0]).toEqual({ ts: expect.any(String), hook: "distill", step: "local", session: "etc", ms: 1235 });
    });

    it("KHALA_AUDIT=0 writes nothing", () => {
        // Act
        const written = audit.record({ hook: "distill", step: "start" }, { ...env, KHALA_AUDIT: "0" });

        // Assert
        expect(written).toBe(false);
        expect(fs.existsSync(file)).toBe(false);
    });

    it("never throws when the file cannot be written", () => {
        // Arrange
        const broken = {
            ...fs,
            mkdirSync: () => {
                throw new Error("EACCES");
            },
        };

        // Act
        const written = audit.record({ hook: "distill", step: "start" }, env, broken);

        // Assert
        expect(written).toBe(false);
    });

    it("rotates the file to audit.log.1 once it reaches the size cap", () => {
        // Arrange
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, `${JSON.stringify({ step: "old" })}\n`.padEnd(audit.MAX_BYTES, " "));

        // Act
        audit.record({ hook: "distill", step: "new" }, env);

        // Assert
        expect(fs.existsSync(`${file}.1`)).toBe(true);
        expect(fs.existsSync(`${file}.lock`)).toBe(false);
        expect(lines()).toEqual([expect.objectContaining({ step: "new" })]);
    });

    it("leaves the rotation to the worker holding the lock, so the rotated history is not overwritten", () => {
        // Arrange
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(`${file}.1`, "history\n");
        fs.writeFileSync(file, "".padEnd(audit.MAX_BYTES, " "));
        fs.mkdirSync(`${file}.lock`);

        // Act
        audit.record({ hook: "distill", step: "new" }, env);

        // Assert
        expect(fs.readFileSync(`${file}.1`, "utf8")).toBe("history\n");
        expect(fs.readFileSync(file, "utf8").endsWith('"step":"new"}\n')).toBe(true);
    });

    it("clears a lock left by a worker that died mid-rotation", () => {
        // Arrange
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, "".padEnd(audit.MAX_BYTES, " "));
        fs.mkdirSync(`${file}.lock`);
        const old = new Date(Date.now() - 5 * 60 * 1000);
        fs.utimesSync(`${file}.lock`, old, old);

        // Act
        audit.record({ hook: "distill", step: "new" }, env);

        // Assert
        expect(fs.existsSync(`${file}.1`)).toBe(true);
        expect(lines()).toEqual([expect.objectContaining({ step: "new" })]);
    });
});

describe("audit-log — error labels", () => {
    it.each([
        [Object.assign(new Error("connect ECONNREFUSED 10.0.0.1:443"), { code: "ECONNREFUSED" }), "ECONNREFUSED"],
        [Object.assign(new TypeError("fetch failed"), { cause: { code: "ENOTFOUND" } }), "ENOTFOUND"],
        [Object.assign(new Error("aborted https://x/y"), { name: "TimeoutError" }), "TimeoutError"],
        [new DOMException("The operation timed out", "TimeoutError"), "TimeoutError"],
        [Object.assign(new Error("x"), { code: 23 }), "Error"],
        ["a string", "unknown"],
        [null, "unknown"],
    ])("labels %p as %p, never by its message", (error, label) => {
        // Act / Assert
        expect(audit.errorLabel(error)).toBe(label);
    });
});

describe("audit-log — reading", () => {
    it("returns the newest entries, oldest first, across the rotated file and skips torn lines", () => {
        // Arrange
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(`${file}.1`, `${JSON.stringify({ step: "a" })}\n${JSON.stringify({ step: "b" })}\n`);
        fs.writeFileSync(file, `{"step":"c"\nnull\n42\n${JSON.stringify({ step: "d" })}\n${JSON.stringify({ step: "e" })}\n`);

        // Act
        const recent = audit.readRecent(3, env);

        // Assert
        expect(recent.map((entry) => entry.step)).toEqual(["b", "d", "e"]);
    });

    it("returns nothing when there is no trail yet", () => {
        // Act
        const recent = audit.readRecent(10, env);

        // Assert
        expect(recent).toEqual([]);
    });
});
