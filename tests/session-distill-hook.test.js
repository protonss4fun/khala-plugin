"use strict";

// Tests of the session-distill hook's building blocks (rule 05, AAA). The hook distills the
// transcript LOCALLY, under the Claude Code subscription, and sends the finished observation,
// which takes the LLM cost off the SaaS. What this file pins down:
//   · environment hygiene (the parent session must not leak into the nested call);
//   · tolerant parsing of the model's output;
//   · the prompt rules, including the language of the observations;
//   · dispatching to a detached worker, and the ingest outcome per status.
// The `run` flow lives in session-distill-run.test.js, session-distill-repos.test.js and
// session-distill-queue.test.js.
//
// `execFileSync` and the network are injected; nothing is really executed or sent.

const hook = require("../hooks/session-distill");

describe("buildChildEnv", () => {
    it("drops the parent CLAUDE_CODE_* but keeps the OAuth token (the subscription access)", () => {
        // Arrange — the environment as the hook gets it: full of the running session
        const env = {
            CLAUDE_CODE_SESSION_ID: "parent-session",
            CLAUDE_CODE_ENTRYPOINT: "cli",
            CLAUDE_CODE_OAUTH_TOKEN: "subscription-token",
            PATH: "/usr/bin",
        };

        // Act
        const child = hook.buildChildEnv(env);

        // Assert — without this the nested call would inherit the developer's session context
        expect(child.CLAUDE_CODE_SESSION_ID).toBeUndefined();
        expect(child.CLAUDE_CODE_ENTRYPOINT).toBeUndefined();
        expect(child.CLAUDE_CODE_OAUTH_TOKEN).toBe("subscription-token");
        expect(child.PATH).toBe("/usr/bin");
    });

    it("passes no Khala credential, setting or worker role to the child", () => {
        // Arrange
        const env = { KHALA_API_KEY: "p4f_live_x", KHALA_URL: "https://k.example", KHALA_DISTILL_WORKER: "1", KHALA_DISTILL_EVENT_FILE: "/tmp/e", PATH: "/usr/bin" };

        // Act
        const child = hook.buildChildEnv(env);

        // Assert
        expect(Object.keys(child).filter((k) => k.startsWith("KHALA_"))).toEqual(["KHALA_DISTILLING"]);
        expect(child.PATH).toBe("/usr/bin");
    });
});

describe("PROMPT", () => {
    it("forbids turning an answer or an unchecked conclusion into fact", () => {
        // Arrange / Act
        const prompt = hook.PROMPT;

        // Assert
        expect(prompt).toMatch(/ONLY what the session VERIFIED/);
        expect(prompt).toMatch(/answer to a question is NOT a fact/);
    });

    it("keeps what the session only read in Khala's memory out of the observations", () => {
        // Arrange / Act
        const prompt = hook.PROMPT;

        // Assert
        expect(prompt).toMatch(/what the agent says it read there \([^)]*\) is already recorded/);
        expect(prompt).toMatch(/nor one that only says that Khala answered or that a search worked/);
        expect(prompt).toMatch(/Everything else the session found[^.]*still becomes an observation, also when it is about Khala itself/);
    });

    it("asks for the request and insists on files", () => {
        // Arrange / Act
        const prompt = hook.PROMPT;

        // Assert
        expect(prompt).toMatch(/"request"/);
        expect(prompt).not.toMatch(/"pedido"|"observacoes"/);
        expect(prompt).toMatch(/Always fill it in/);
    });

    it("accepts conversation-only observations with empty files", () => {
        // Arrange / Act
        const prompt = hook.PROMPT;

        // Assert
        expect(prompt).toMatch(/ONLY IN THE CONVERSATION/);
        expect(prompt).toMatch(/"files": \[\]/);
    });

    it("asks for observations in the language the conversation was held in (Portuguese stays Portuguese)", () => {
        // Arrange / Act
        const prompt = hook.PROMPT;

        // Assert
        expect(prompt).toMatch(/in the language the\s+conversation was held in/);
        expect(prompt).toMatch(/a session in Portuguese gets observations in Portuguese/);
        expect(prompt).toMatch(/Keep the JSON keys, the "type" values/);
    });

    it("is written in English (the model reads it, no catalog)", () => {
        // Arrange / Act
        const prompt = hook.PROMPT;

        // Assert
        expect(prompt).not.toMatch(/[ãõçáéíóúâêôà]/);
    });
});

describe("parseObservations", () => {
    it("reads a plain JSON array", () => {
        // Arrange
        const output = '[{"type":"decision","title":"X"}]';

        // Act
        const observations = hook.parseObservations(output);

        // Assert
        expect(observations).toEqual([{ type: "decision", title: "X" }]);
    });

    it("survives code fences and chatter around the array (models do that)", () => {
        // Arrange
        const noisy = 'Sure! Here it is:\n```json\n[{"type":"bugfix","title":"Y"}]\n```\nHope that helps.';

        // Act
        const observations = hook.parseObservations(noisy);

        // Assert
        expect(observations).toEqual([{ type: "bugfix", title: "Y" }]);
    });

    it("returns [] for empty, malformed or non-array output (never throws)", () => {
        // Act / Assert
        expect(hook.parseObservations("")).toEqual([]);
        expect(hook.parseObservations("sorry, I could not do it")).toEqual([]);
        expect(hook.parseObservations("[{broken")).toEqual([]);
        expect(hook.parseObservations('{"type":"decision"}')).toEqual([]);
    });
});

describe("parseDistillation — the session request (claude-mem's #S line)", () => {
    it("reads the object format: the request plus the observations", () => {
        // Arrange
        const out = 'Done:\n{"request":"Make the summary relative to the project, delivered in PR #30","observations":[{"type":"change","title":"Z"}]}';

        // Act
        const parsed = hook.parseDistillation(out);

        // Assert
        expect(parsed).toEqual({
            request: "Make the summary relative to the project, delivered in PR #30",
            observations: [{ type: "change", title: "Z" }],
            alerts: [],
        });
    });

    it("still reads the Portuguese keys a model may repeat (until 18/11/2026)", () => {
        // Arrange — the old output shape, keys in Portuguese
        const out = '{"pedido":"Cores no resumo","observacoes":[{"type":"feature","title":"A"}]}';

        // Act
        const parsed = hook.parseDistillation(out);

        // Assert
        expect(parsed).toEqual({ request: "Cores no resumo", observations: [{ type: "feature", title: "A" }], alerts: [] });
    });

    it("still reads the old plain array, with no request", () => {
        // Act
        const parsed = hook.parseDistillation('[{"type":"bugfix","title":"Y"}]');

        // Assert
        expect(parsed).toEqual({ request: "", observations: [{ type: "bugfix", title: "Y" }], alerts: [] });
    });

    it("caps the request at one line's worth (240 chars)", () => {
        // Arrange
        const long = "a".repeat(500);

        // Act
        const parsed = hook.parseDistillation(`{"request":"${long}","observations":[]}`);

        // Assert
        expect(parsed.request).toHaveLength(240);
    });
});

describe("distillLocally", () => {
    it("carries the session request on every observation it returns", () => {
        // Arrange
        const exec = jest.fn(() => '{"request":"Colors in the summary","observations":[{"type":"feature","title":"A"},{"type":"change","title":"B"}]}');

        // Act
        const result = hook.distillLocally({ transcript: "x", env: { CLAUDE_CODE_PATH: __filename }, exec });

        // Assert
        expect(result).toEqual([
            { type: "feature", title: "A", request: "Colors in the summary" },
            { type: "change", title: "B", request: "Colors in the summary" },
        ]);
    });

    it("invokes the CLI with the prompt + transcript and parses the result", () => {
        // Arrange
        const exec = jest.fn(() => '[{"type":"feature","title":"Passwordless login"}]');
        const env = { CLAUDE_CODE_PATH: __filename }; // a file that exists = binary "found"

        // Act
        const result = hook.distillLocally({ transcript: "user: hi", env, exec });

        // Assert
        expect(result).toEqual([{ type: "feature", title: "Passwordless login" }]);
        const [, args, options] = exec.mock.calls[0];
        expect(args[0]).toBe("-p");
        // No tools and no MCP server for the child: the transcript is untrusted text.
        expect(args).toEqual(expect.arrayContaining(["--tools", "", "--strict-mcp-config"]));
        // The prompt travels on stdin, never in argv (visible in `ps`).
        expect(args.join(" ")).not.toContain("user: hi");
        expect(options.input).toContain(hook.PROMPT);
        expect(options.input).toContain("<transcript>");
        expect(options.input).toContain("user: hi");
        // Time cap: Claude Code WAITS for the hook; without a timeout the end of the session hangs.
        expect(options.timeout).toBeGreaterThan(0);
    });

    it("returns null when the CLI is not installed (no subscription path available)", () => {
        // Arrange — no CLAUDE_CODE_PATH and an empty PATH: there is no binary to find
        const exec = jest.fn();

        // Act
        const result = hook.distillLocally({ transcript: "x", env: { PATH: "" }, exec });

        // Assert — it does not even try to run; the caller falls back
        expect(result).toBeNull();
        expect(exec).not.toHaveBeenCalled();
    });

    it("returns null when the CLI fails (timeout, rate limit, no subscription)", () => {
        // Arrange
        const exec = jest.fn(() => {
            throw new Error("ETIMEDOUT");
        });

        // Act
        const result = hook.distillLocally({ transcript: "x", env: { CLAUDE_CODE_PATH: __filename }, exec });

        // Assert — a failure becomes a fallback, not an exception
        expect(result).toBeNull();
    });

    it("returns null on unreadable output and [] when the model found nothing", () => {
        // Arrange
        const env = { CLAUDE_CODE_PATH: __filename };

        // Act / Assert — no JSON is a failure; an empty list is an answer
        expect(hook.distillLocally({ transcript: "x", env, exec: () => "rate limited, try later" })).toBeNull();
        expect(hook.distillLocally({ transcript: "x", env, exec: () => "overloaded []" })).toBeNull();
        expect(hook.distillLocally({ transcript: "x", env, exec: () => "[1, 2]" })).toBeNull();
        expect(hook.distillLocally({ transcript: "x", env, exec: () => "[]" })).toEqual([]);
        expect(hook.distillLocally({ transcript: "x", env, exec: () => '{"request":"","observations":[]}' })).toEqual([]);
    });
});

// A small transcript, below the MAX_SUBAGENT_BYTES cap.
const SMALL = () => ({ size: 10 });

describe("subagentTranscripts — files read by the subagents", () => {
    it("reads every agent-*.jsonl next to the main transcript", () => {
        // Arrange
        const files = { "/p/s1/subagents/agent-a.jsonl": "A", "/p/s1/subagents/agent-b.jsonl": "B" };
        const readdir = jest.fn(() => ["agent-a.jsonl", "agent-b.jsonl", "notes.txt"]);

        // Act
        const result = hook.subagentTranscripts("/p/s1.jsonl", { readdir, readFile: (f) => files[f], stat: SMALL });

        // Assert
        expect(readdir).toHaveBeenCalledWith("/p/s1/subagents");
        expect(result).toEqual(["A", "B"]);
    });

    it("returns nothing when the session had no subagent (no folder)", () => {
        // Arrange
        const readdir = () => {
            throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
        };

        // Act
        const result = hook.subagentTranscripts("/p/s1.jsonl", { readdir, readFile: () => "" });

        // Assert
        expect(result).toEqual([]);
    });

    it("skips a subagent transcript above the size cap", () => {
        // Arrange
        const stat = (f) => ({ size: f.endsWith("agent-big.jsonl") ? hook.MAX_SUBAGENT_BYTES + 1 : 10 });

        // Act
        const result = hook.subagentTranscripts("/p/s1.jsonl", { readdir: () => ["agent-big.jsonl", "agent-ok.jsonl"], readFile: () => "OK", stat });

        // Assert
        expect(result).toEqual(["OK"]);
    });

    it("skips an unreadable subagent file and keeps the others", () => {
        // Arrange
        const readFile = (f) => {
            if (f.endsWith("agent-a.jsonl")) throw new Error("EACCES");
            return "B";
        };

        // Act
        const result = hook.subagentTranscripts("/p/s1.jsonl", { readdir: () => ["agent-a.jsonl", "agent-b.jsonl"], readFile, stat: SMALL });

        // Assert
        expect(result).toEqual(["B"]);
    });
});

describe("the hook only dispatches — a detached process distills", () => {
    // SessionEnd has 1.5 s by default; the distillation takes ~25 s and died halfway.
    it("writes the event to a private temp file and spawns a DETACHED worker that outlives Claude Code", () => {
        // Arrange
        const written = {};
        const unref = jest.fn();
        const spawn = jest.fn(() => ({ unref }));
        const writeFile = (p, text) => {
            written[p] = text;
        };

        // Act
        const file = hook.dispatch('{"session_id":"s1"}', { spawn, writeFile, tmpDir: "/tmp/x" });

        // Assert
        expect(written[file]).toBe('{"session_id":"s1"}');
        const [bin, args, opts] = spawn.mock.calls[0];
        expect(bin).toBe(process.execPath);
        expect(args[0]).toMatch(/session-distill\.js$/);
        expect(opts).toMatchObject({ detached: true, stdio: "ignore" });
        expect(opts.env).toMatchObject({ KHALA_DISTILL_WORKER: "1", KHALA_DISTILL_EVENT_FILE: file });
        expect(unref).toHaveBeenCalled();
    });

    it("does not dispatch an empty event", () => {
        // Arrange
        const spawn = jest.fn();

        // Act
        const file = hook.dispatch("", { spawn });

        // Assert
        expect(file).toBeNull();
        expect(spawn).not.toHaveBeenCalled();
    });

    it("the worker reads the event and deletes the file, even when reading fails", () => {
        // Arrange
        const removed = [];
        const deps = { tmpDir: "/tmp/x", remove: (p) => removed.push(p) };
        const failingRead = () => {
            throw new Error("ENOENT");
        };

        // Act / Assert
        expect(hook.readEventFile("/tmp/x/khala-distill-1.json", { ...deps, readFile: () => "{}" })).toBe("{}");
        expect(() => hook.readEventFile("/tmp/x/khala-distill-2.json", { ...deps, readFile: failingRead })).toThrow();
        expect(removed).toEqual(["/tmp/x/khala-distill-1.json", "/tmp/x/khala-distill-2.json"]);
    });

    it.each([
        ["a file outside the private scratch directory", "/etc/khala-distill-1.json"],
        ["a file without the distill prefix", "/tmp/x/notes.json"],
        ["a path that climbs out of the directory", "/tmp/x/../khala-distill-1.json"],
        ["no file at all", undefined],
    ])("the worker never reads or deletes %s", (_label, file) => {
        // Arrange
        const readFile = jest.fn(() => "{}");
        const remove = jest.fn();

        // Act
        const input = hook.readEventFile(file, { tmpDir: "/tmp/x", readFile, remove });

        // Assert
        expect(input).toBe("");
        expect(readFile).not.toHaveBeenCalled();
        expect(remove).not.toHaveBeenCalled();
    });

    it("writes the event file with the exclusive-create flag in the private scratch directory", () => {
        // Arrange
        const fs = require("fs");
        const path = require("path");
        const spawn = jest.fn(() => ({ unref: jest.fn() }));

        // Act
        const file = hook.dispatch('{"session_id":"s1"}', { spawn });

        // Assert
        expect(path.dirname(file)).toBe(path.join(path.dirname(process.env.KHALA_CREDENTIALS_FILE), "tmp"));
        expect(fs.statSync(path.dirname(file)).mode & 0o777).toBe(0o700);
        expect(fs.statSync(file).mode & 0o777).toBe(0o600);
        expect(() => fs.writeFileSync(file, "x", { flag: "wx" })).toThrow();
        fs.rmSync(file);
    });

    it("the child claude session does not inherit the worker role", () => {
        // Act
        const child = hook.buildChildEnv({ KHALA_DISTILL_WORKER: "1", KHALA_DISTILL_EVENT_FILE: "/tmp/e.json", PATH: "/bin" });

        // Assert
        expect(child.KHALA_DISTILL_WORKER).toBeUndefined();
        expect(child.KHALA_DISTILL_EVENT_FILE).toBeUndefined();
        expect(child.KHALA_DISTILLING).toBe("1");
    });
});

describe("postIngest — outcome by status", () => {
    const originalFetch = global.fetch;
    afterEach(() => {
        global.fetch = originalFetch;
    });

    it.each([
        [200, "accepted"],
        [201, "accepted"],
        [500, "retry"],
        [503, "retry"],
        [429, "retry"],
        [408, "retry"],
        [401, "retry"],
        [400, "rejected"],
        [422, "rejected"],
    ])("status %i → %s", (status, expected) => {
        // Act / Assert
        expect(hook.outcomeOfStatus(status)).toBe(expected);
    });

    it("a network error is retryable (the API comes back)", async () => {
        // Arrange
        global.fetch = jest.fn(async () => {
            throw new TypeError("fetch failed");
        });

        // Act
        const outcome = hook.postIngest({ url: "http://localhost:5001", apiKey: "k", projectId: "p", observations: [] });

        // Assert
        await expect(outcome).resolves.toBe("retry");
    });

    it("a 2xx response is accepted", async () => {
        // Arrange
        global.fetch = jest.fn(async () => ({ ok: true, status: 200 }));

        // Act
        const outcome = await hook.postIngest({ url: "http://localhost:5001/", apiKey: "k", projectId: "p", observations: [] });

        // Assert
        expect(outcome).toBe("accepted");
        expect(global.fetch.mock.calls[0][0]).toBe("http://localhost:5001/observations/ingest");
    });
});
