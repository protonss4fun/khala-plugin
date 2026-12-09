"use strict";

// Tests of hooks/session-capture.js (rule 05, AAA). Focus: parsing the .jsonl transcript (only
// user/assistant, text blocks), FAILING SILENTLY (no credential, empty stdin, unreadable
// transcript) and the POST /observations/infer with the auth headers.
// fetch and the file reader are injected/mocked: no real network or disk.

const hook = require("../hooks/session-capture");

// The client header names the agent from the environment: a shell that exported one must not change it.
beforeEach(() => {
    delete process.env.KHALA_CLIENT_AGENT;
});

describe("session-capture hook — extractTranscript (.jsonl)", () => {
    it("extracts only user/assistant text (string and text blocks), ignoring other lines", () => {
        // Arrange — mixes real Claude Code transcript line types.
        const jsonl = [
            JSON.stringify({ type: "queue-operation" }),
            JSON.stringify({ type: "user", message: { role: "user", content: "fix the trace" } }),
            JSON.stringify({
                type: "assistant",
                message: {
                    role: "assistant",
                    content: [
                        { type: "text", text: "let me look at RabbitMQ" },
                        { type: "tool_use", id: "t1", name: "Bash" },
                    ],
                },
            }),
            JSON.stringify({ type: "attachment" }),
            "broken line { not json",
        ].join("\n");

        // Act
        const text = hook.extractTranscript(jsonl);

        // Assert
        expect(text).toContain("user: fix the trace");
        expect(text).toContain("assistant: let me look at RabbitMQ");
        expect(text).not.toContain("tool_use");
        expect(text).not.toContain("queue-operation");
    });

    it("keeps the recent tail when the transcript exceeds the cap", () => {
        // Arrange — two messages; a small cap forces the start to be cut.
        const jsonl = [
            JSON.stringify({ type: "user", message: { role: "user", content: "OLD".repeat(50) } }),
            JSON.stringify({ type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "RECENT" }] } }),
        ].join("\n");

        // Act
        const text = hook.extractTranscript(jsonl, 20);

        // Assert
        expect(text.length).toBeLessThanOrEqual(20);
        expect(text).toContain("RECENT");
    });

    it("returns empty string for empty/garbage input", () => {
        // Act / Assert
        expect(hook.extractTranscript("")).toBe("");
        expect(hook.extractTranscript("not\njson\nlines")).toBe("");
    });
});

describe("session-capture hook — resolveProjectId", () => {
    const fs = require("fs");
    const os = require("os");
    const path = require("path");
    const { execFileSync } = require("child_process");
    const { clearProjectIdCache } = require("../hooks/project-id");

    let tmp;
    beforeEach(() => {
        clearProjectIdCache();
        tmp = fs.mkdtempSync(path.join(os.tmpdir(), "khala-resolve-"));
    });
    afterEach(() => fs.rmSync(tmp, { recursive: true, force: true }));

    it("prefers KHALA_PROJECT over everything", () => {
        // Arrange — an exec that throws proves git is never asked.
        const exec = jest.fn(() => {
            throw new Error("git must not be called");
        });

        // Act
        const id = hook.resolveProjectId("/a/b/checkout", { KHALA_PROJECT: "override" }, { exec });

        // Assert
        expect(id).toBe("override");
        expect(exec).not.toHaveBeenCalled();
    });

    it("uses the origin slug of a real git repo when cwd is a subfolder", () => {
        // Arrange — a real git repo, in a folder named differently from the origin slug.
        const repo = path.join(tmp, "some-folder");
        const sub = path.join(repo, "api", "src");
        fs.mkdirSync(sub, { recursive: true });
        execFileSync("git", ["init", "-q", repo]);
        execFileSync("git", ["-C", repo, "remote", "add", "origin", "git@github.com:acme/khala.git"]);

        // Act
        const id = hook.resolveProjectId(sub, {});

        // Assert
        expect(id).toBe("khala");
    });

    it("falls back to the basename of cwd outside git (old behavior)", () => {
        // Arrange — git answers "not a git repository".
        const exec = jest.fn(() => {
            throw new Error("fatal: not a git repository");
        });

        // Act / Assert
        expect(hook.resolveProjectId("/Users/x/apps/checkout", {}, { exec })).toBe("checkout");
        expect(hook.resolveProjectId("", {}, { exec })).toBe("");
    });

    it("never throws when git fails (missing binary, timeout)", () => {
        // Arrange
        const exec = jest.fn(() => {
            const err = new Error("spawnSync git ETIMEDOUT");
            err.code = "ETIMEDOUT";
            throw err;
        });

        // Act / Assert
        expect(() => hook.resolveProjectId(tmp, {}, { exec })).not.toThrow();
        expect(hook.resolveProjectId(tmp, {}, { exec })).toBe(path.basename(tmp));
    });

    it("keeps working when env is omitted", () => {
        // Arrange
        const exec = jest.fn(() => {
            throw new Error("fatal: not a git repository");
        });

        // Act / Assert — without KHALA_PROJECT in the test process.env, it falls to the basename.
        const saved = process.env.KHALA_PROJECT;
        delete process.env.KHALA_PROJECT;
        try {
            expect(hook.resolveProjectId("/x/y/billing", undefined, { exec })).toBe("billing");
        } finally {
            if (saved !== undefined) process.env.KHALA_PROJECT = saved;
        }
    });
});

describe("session-capture hook — buildAuthHeaders", () => {
    it("marks the hook as the source and names the plugin build (headless auth is the api-key)", () => {
        // Act / Assert
        const version = require("../.claude-plugin/plugin.json").version;
        expect(hook.buildAuthHeaders({ apiKey: "p4f_live_x" })).toEqual({
            "x-api-key": "p4f_live_x",
            "x-khala-source": "hook",
            "x-khala-client": `khala-plugin/${version} (claude-code)`,
        });
    });
});

describe("session-capture hook — run (fails silently + POST)", () => {
    const OLD_ENV = process.env;

    beforeEach(() => {
        process.env = { ...OLD_ENV };
        delete process.env.KHALA_API_KEY;
    });

    afterEach(() => {
        process.env = OLD_ENV;
        delete global.fetch;
    });

    it("does nothing when no credential is configured", async () => {
        // Arrange
        global.fetch = jest.fn();
        const event = JSON.stringify({ transcript_path: "/t.jsonl", cwd: "/a/checkout", session_id: "s1" });

        // Act
        await hook.run(process.env, { input: event, readFile: () => "" });

        // Assert
        expect(global.fetch).not.toHaveBeenCalled();
    });

    it("does not throw when the transcript file is unreadable", async () => {
        // Arrange
        process.env.KHALA_API_KEY = "p4f_live_x";
        global.fetch = jest.fn();
        const event = JSON.stringify({ transcript_path: "/missing.jsonl", cwd: "/a/checkout", session_id: "s1" });
        const readFile = () => {
            throw new Error("ENOENT");
        };

        // Act + Assert (does not throw, does not post)
        await expect(hook.run(process.env, { input: event, readFile })).resolves.toBe(false);
        expect(global.fetch).not.toHaveBeenCalled();
    });

    it("posts the extracted transcript to /observations/infer with the api-key header", async () => {
        // Arrange
        process.env.KHALA_API_KEY = "p4f_live_x";
        process.env.KHALA_URL = "http://localhost:5001";
        global.fetch = jest.fn().mockResolvedValue({ ok: true, status: 200, json: async () => ({ inferred: 2 }) });
        const event = JSON.stringify({ transcript_path: "/t.jsonl", cwd: "/Users/x/apps/checkout", session_id: "s1" });
        const jsonl = JSON.stringify({ type: "user", message: { role: "user", content: "fix the trace" } });

        // Act
        const delivered = await hook.run(process.env, { input: event, readFile: () => jsonl });

        // Assert
        expect(delivered).toBe(true);
        expect(global.fetch).toHaveBeenCalledTimes(1);
        const [url, options] = global.fetch.mock.calls[0];
        expect(url).toBe("http://localhost:5001/observations/infer");
        expect(options.method).toBe("POST");
        expect(options.headers["x-api-key"]).toBe("p4f_live_x");
        const body = JSON.parse(options.body);
        expect(body.projectId).toBe("checkout"); // basename of the cwd
        expect(body.sessionId).toBe("s1");
        expect(body.transcript).toContain("user: fix the trace");
    });

    it("does not post when the transcript has no readable messages", async () => {
        // Arrange
        process.env.KHALA_API_KEY = "p4f_live_x";
        global.fetch = jest.fn();
        const event = JSON.stringify({ transcript_path: "/t.jsonl", cwd: "/a/checkout", session_id: "s1" });

        // Act — a transcript with only ignored line types.
        await hook.run(process.env, { input: event, readFile: () => JSON.stringify({ type: "queue-operation" }) });

        // Assert
        expect(global.fetch).not.toHaveBeenCalled();
    });

    it("does not throw on a non-2xx response from the backend", async () => {
        // Arrange
        process.env.KHALA_API_KEY = "p4f_live_x";
        global.fetch = jest.fn().mockResolvedValue({ ok: false, status: 500, json: async () => ({}) });
        const event = JSON.stringify({ transcript_path: "/t.jsonl", cwd: "/a/checkout", session_id: "s1" });
        const jsonl = JSON.stringify({ type: "user", message: { role: "user", content: "hi" } });

        // Act + Assert
        await expect(hook.run(process.env, { input: event, readFile: () => jsonl })).resolves.toBe(false);
    });
});

// Plugin portability: when the hook runs from an INSTALLED PLUGIN, `__dirname` is the cached
// copy, which has no `.env`. The api-key lives in the `.env` of the PROJECT the session is open
// in (that is where /khala:login wrote it). Reading only the hook's own directory left the memory
// mute in every project other than the Khala repository.
describe("loadEnvFallback — where the api-key comes from", () => {
    const fs = require("fs");
    const path = require("path");
    const os = require("os");

    /** Creates a temp directory with a `.env` inside and makes it the cwd. */
    function withProjectEnv(content) {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), "khala-hook-"));
        fs.writeFileSync(path.join(dir, ".env"), content);
        const previous = process.cwd();
        process.chdir(dir);
        return () => {
            process.chdir(previous);
            fs.rmSync(dir, { recursive: true, force: true });
        };
    }

    it("reads KHALA_API_KEY from the .env of the project the session is in, with KHALA_PROJECT_ENV=1", () => {
        // Arrange
        const restore = withProjectEnv("KHALA_API_KEY=p4f_live_fromproject\nKHALA_URL=http://localhost:5001\n");
        const env = { KHALA_PROJECT_ENV: "1" };

        try {
            // Act
            hook.loadEnvFallback(env);

            // Assert
            expect(env.KHALA_API_KEY).toBe("p4f_live_fromproject");
            expect(env.KHALA_URL).toBe("http://localhost:5001");
        } finally {
            restore();
        }
    });

    it("does not touch the environment when the key is already set", () => {
        // Arrange
        const restore = withProjectEnv("KHALA_API_KEY=p4f_live_fromfile\n");
        const env = { KHALA_API_KEY: "p4f_live_fromenv" };

        try {
            // Act
            hook.loadEnvFallback(env);

            // Assert — process.env wins over the file
            expect(env.KHALA_API_KEY).toBe("p4f_live_fromenv");
        } finally {
            restore();
        }
    });

    it("never throws when the project has no .env (falls back to the hook's own repo, then gives up)", () => {
        // Arrange
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), "khala-noenv-"));
        const previous = process.cwd();
        process.chdir(dir);
        const env = {};
        // The hook repo's REAL .env must not decide the test: after a /khala:login on this machine
        // it holds a key, and the case failed (and printed the key in the Jest report).
        const realRead = fs.readFileSync;
        const hookRepoEnv = path.join(__dirname, "..", ".env");
        const spy = jest.spyOn(fs, "readFileSync").mockImplementation((file, ...rest) => {
            if (path.resolve(String(file)) === path.resolve(hookRepoEnv)) {
                throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
            }
            return realRead(file, ...rest);
        });

        try {
            // Act + Assert — never throws
            expect(() => hook.loadEnvFallback(env)).not.toThrow();
            // Without a usable key `run()` leaves silently: the hook does nothing for whoever did not
            // set up the memory (empty or missing is the same).
            expect(Boolean(env.KHALA_API_KEY)).toBe(false);
        } finally {
            spy.mockRestore();
            process.chdir(previous);
            fs.rmSync(dir, { recursive: true, force: true });
        }
    });
});
