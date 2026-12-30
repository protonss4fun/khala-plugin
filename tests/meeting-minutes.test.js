"use strict";

// The meeting minutes written by the person's own Claude Code (hooks/meeting-minutes.js; rule 05, AAA).

const fs = require("fs");
const os = require("os");
const path = require("path");
const minutes = require("../hooks/meeting-minutes");

const AUTH = { KHALA_API_KEY: "key-one", KHALA_URL: "https://khala.example/api" };
const TASK = { requestId: "mr-1", rules: "Write the minutes.", text: "<transcricao>SPOKEN-LINE</transcricao>" };
const BODY = "# Checkout\n\n- Retry twice";
const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;

let dir;
let env;
let clock;
let spawn;
let out;

beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "khala-minutes-"));
    const claude = path.join(dir, "claude");
    fs.writeFileSync(claude, "");
    env = { ...AUTH, KHALA_CREDENTIALS_FILE: path.join(dir, "credentials"), KHALA_AUDIT_FILE: path.join(dir, "audit.log"), KHALA_LANG: "en", CLAUDE_CODE_PATH: claude, CLAUDE_CODE_ENTRYPOINT: "cli" };
    clock = Date.parse("2026-12-30T12:00:00Z");
    spawn = jest.fn(() => ({ unref: jest.fn() }));
    out = { write: jest.fn() };
});

afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

const now = () => clock;
const event = (name = "UserPromptSubmit", more = {}) => JSON.stringify({ hook_event_name: name, ...more });
const hook = (raw = event(), more = {}) => minutes.dispatch(raw, { ...env, ...more }, out, { now, spawn });
const ok = (body) => ({ ok: true, status: 200, json: async () => body });
const refused = (status, code) => ({ ok: false, status, json: async () => ({ cause: { errors: [{ error: code }] } }) });
const NOTHING = refused(404, "MEETINGS_REQUEST_NOT_FOUND");

/** Runs the worker against an API that answers `task` and then each of `posts`. */
async function work({ task = ok(TASK), posts = [ok({ id: "m-1" })], exec = jest.fn(() => `${BODY}\n`), more = {} } = {}) {
    const answers = [...posts];
    const fetchImpl = jest.fn(async (url, options) => {
        const answer = options.method === "GET" ? task : answers.length > 1 ? answers.shift() : answers[0];
        if (answer instanceof Error) throw answer;
        return answer;
    });
    await minutes.work({ ...env, ...more }, { fetchImpl, exec, now, waitMs: 0 });
    return { fetchImpl, exec, sent: fetchImpl.mock.calls.filter(([, options]) => options.method === "POST") };
}

const notices = () => out.write.mock.calls.map(([text]) => JSON.parse(text).systemMessage);
const exitWith = (stderr) =>
    jest.fn(() => {
        throw Object.assign(new Error("failed"), { status: 1, stderr, stdout: "" });
    });

describe("the hook", () => {
    it("starts a detached worker and makes no request itself", () => {
        expect(hook()).toBe(true);

        const [bin, args, options] = spawn.mock.calls[0];
        expect(bin).toBe(process.execPath);
        expect(args[0]).toMatch(/meeting-minutes\.js$/);
        expect(options).toMatchObject({ detached: true, stdio: "ignore", env: { KHALA_MINUTES_WORKER: "1", KHALA_API_KEY: "key-one" } });
        expect(out.write).not.toHaveBeenCalled();
    });

    it("asks at most once a minute, and keeps the time in a private file", () => {
        hook();
        clock += MINUTE - 1;
        expect(hook()).toBe(false);
        clock += 1;
        expect(hook()).toBe(true);

        expect(spawn).toHaveBeenCalledTimes(2);
        expect(fs.statSync(minutes.statePath(env)).mode & 0o777).toBe(0o600);
        expect(fs.readFileSync(minutes.statePath(env), "utf8")).not.toContain("key-one");
    });

    it("keeps each account on its own clock", () => {
        hook();
        expect(hook(event(), { KHALA_API_KEY: "key-two" })).toBe(true);
    });

    it("a clock that went back does not silence it", () => {
        hook();
        clock -= 3 * HOUR;
        expect(hook()).toBe(true);
    });

    it.each([
        ["turned off", { KHALA_MEETING_MINUTES: "0" }],
        ["no credential", { KHALA_API_KEY: "" }],
        ["inside a session Khala opened", { KHALA_DISTILLING: "1" }],
        ["claude -p", { CLAUDE_CODE_ENTRYPOINT: "sdk-cli" }],
    ])("does nothing: %s", (_, more) => {
        expect(hook(event(), more)).toBe(false);
        expect(spawn).not.toHaveBeenCalled();
    });

    it("a broken state file or event counts as empty", () => {
        fs.writeFileSync(minutes.statePath(env), "{oops");
        expect(hook("not json")).toBe(true);
    });

    it("never throws when the worker cannot start", () => {
        spawn.mockImplementation(() => {
            throw new Error("no process");
        });
        expect(hook()).toBe(false);
    });
});

describe("the worker", () => {
    it("writes the request with the person's claude and sends only the minutes", async () => {
        const { fetchImpl, exec, sent } = await work();

        const [url, options] = fetchImpl.mock.calls[0];
        expect(url).toBe("https://khala.example/api/meetings/minutes-request/task");
        expect(options.headers["x-api-key"]).toBe("key-one");
        expect(exec.mock.calls[0][2].input).toBe(`${TASK.rules}\n\n${TASK.text}`);
        expect(sent).toHaveLength(1);
        expect(sent[0][0]).toBe("https://khala.example/api/meetings/minutes-request/minutes");
        expect(JSON.parse(sent[0][1].body)).toEqual({ requestId: "mr-1", body: BODY });
    });

    it("runs claude with no tool, no plugin, no session saved and no Khala credential", async () => {
        const { exec } = await work();
        const [, args, options] = exec.mock.calls[0];

        expect(args).toEqual(expect.arrayContaining(["--safe-mode", "--no-session-persistence", "--strict-mcp-config"]));
        expect(args[args.indexOf("--tools") + 1]).toBe("");
        expect(args.join(" ")).not.toContain("SPOKEN-LINE");
        expect(options.env.KHALA_API_KEY).toBeUndefined();
        expect(options.env.KHALA_DISTILLING).toBe("1");
        expect(options.cwd).toBe(path.join(dir, "tmp"));
    });

    it("leaves nothing of what was said, or of the minutes, on the disk", async () => {
        await work();
        await work({ exec: exitWith("SPOKEN-LINE") });

        const files = fs.readdirSync(dir, { recursive: true }).map((name) => path.join(dir, name)).filter((file) => fs.statSync(file).isFile());
        expect(files.length).toBeGreaterThan(1);
        for (const file of files) expect(fs.readFileSync(file, "utf8")).not.toMatch(/SPOKEN-LINE|Retry twice/);
        expect(fs.readFileSync(env.KHALA_AUDIT_FILE, "utf8")).toContain('"outcome":"ok"');
    });

    it("does not run claude with nothing waiting, and asks again a minute later", async () => {
        hook();
        const { exec } = await work({ task: NOTHING });
        clock += MINUTE;

        expect(exec).not.toHaveBeenCalled();
        expect(hook()).toBe(true);
    });

    it.each([
        ["meetings off", refused(404, "MEETINGS_DISABLED")],
        ["an API without the route", { ok: false, status: 404, json: async () => ({}) }],
        ["a refused key", refused(401, "UNAUTHORIZED")],
    ])("%s: stops asking for 6 hours, unless a new session starts", async (_, task) => {
        await work({ task });

        clock += 5 * HOUR;
        expect(hook()).toBe(false);
        expect(hook(event("SessionStart", { source: "compact" }))).toBe(false);
        expect(hook(event("SessionStart", { source: "startup" }))).toBe(true);
        clock += HOUR;
        expect(hook()).toBe(true);
    });

    it("turned on again: forgets that it was off", async () => {
        await work({ task: refused(404, "MEETINGS_DISABLED") });
        await work({ task: NOTHING });

        expect(hook()).toBe(true);
    });

    it.each([
        ["down", new Error("down")],
        ["answering something else", ok({ hello: 1 })],
        ["answering 503", refused(503, "X")],
    ])("the API %s: writes nothing and stays quiet", async (_, task) => {
        const { exec } = await work({ task });

        expect(exec).not.toHaveBeenCalled();
        expect(hook()).toBe(true);
        expect(notices()).toEqual([]);
    });

    it("tries to send again when the API is down for a moment, without writing twice", async () => {
        const { exec, sent } = await work({ posts: [new Error("down"), refused(503, "X"), ok({ id: "m-1" })] });

        expect(sent).toHaveLength(3);
        expect(exec).toHaveBeenCalledTimes(1);
    });

    it("canceled while it was being written: it is over, with no failure", async () => {
        const { sent } = await work({ posts: [NOTHING] });
        hook();

        expect(sent).toHaveLength(1);
        expect(notices()).toEqual([]);
    });

    it("gives up after two failures, tells the person once and spends no more tokens", async () => {
        const exec = exitWith("weekly limit reached");
        await work({ exec });
        hook();
        expect(notices()).toEqual([]);

        await work({ exec });
        await work({ exec });
        hook();
        hook();

        expect(exec).toHaveBeenCalledTimes(2);
        expect(notices()).toEqual([expect.stringContaining("exit 1: usage limit reached")]);
    });

    it("minutes the API refuses count as a failure too, with no other attempt to send", async () => {
        const { sent } = await work({ posts: [refused(400, "REQUEST_VALIDATION")] });
        await work({ posts: [refused(400, "REQUEST_VALIDATION")] });
        hook();

        expect(sent).toHaveLength(1);
        expect(notices()[0]).toContain("HTTP 400");
    });

    it("an empty answer is never sent", async () => {
        const { sent } = await work({ exec: jest.fn(() => "  \n") });

        expect(sent).toHaveLength(0);
    });

    it.each([
        ["en", "claude auth login"],
        ["pt-BR", "o app tem um login separado"],
        ["es", "la app tiene su propio inicio de sesión"],
    ])("a login only the person can do is told at the first failure (%s)", async (lang, text) => {
        await work({ exec: exitWith("Not logged in · Please run /login") });
        hook(event(), { KHALA_LANG: lang });

        expect(notices()[0]).toContain(text);
    });

    it("no claude on the machine: tells it at the first failure", async () => {
        await work({ more: { CLAUDE_CODE_PATH: "", PATH: "" } });
        hook();

        expect(notices()[0]).toContain("claude binary not found");
    });

    it("after giving up, tells the API which request to skip, and only then", async () => {
        const exec = exitWith("weekly limit reached");
        await work({ exec });
        const second = await work({ exec });
        const third = await work({ exec, task: ok({ requestId: null }) });

        expect(second.fetchImpl.mock.calls[0][0]).toMatch(/\/task$/);
        expect(third.fetchImpl.mock.calls[0][0]).toMatch(/\/task\?skip=mr-1$/);
        expect(exec).toHaveBeenCalledTimes(2);
    });

    it("a meeting the person is no longer in: nothing is written, and the hook keeps asking", async () => {
        await work({ task: refused(404, "MEETINGS_MEETING_NOT_FOUND") });

        expect(hook()).toBe(true);
    });

    it("minutes refused with meetings just turned off are a failure, not a closed request", async () => {
        const posts = [refused(404, "MEETINGS_DISABLED")];
        await work({ posts });
        await work({ posts });
        hook();

        expect(notices()[0]).toContain("HTTP 404");
        expect(notices()[0]).not.toContain("auth login");
    });

    it("a new request starts from zero after one that was given up", async () => {
        const exec = exitWith("weekly limit reached");
        await work({ exec });
        await work({ exec });

        const { sent } = await work({ task: ok({ ...TASK, requestId: "mr-2" }) });

        expect(sent).toHaveLength(1);
    });

    it("two workers at once: the second leaves, and the request is written once", async () => {
        let second;
        const exec = jest.fn(() => {
            second = work();
            return BODY;
        });
        await work({ exec });

        expect((await second).fetchImpl).not.toHaveBeenCalled();
    });

    it("turned off or without a credential, asks nothing", async () => {
        for (const more of [{ KHALA_MEETING_MINUTES: "0" }, { KHALA_API_KEY: "" }]) expect((await work({ more })).fetchImpl).not.toHaveBeenCalled();
    });
});

it("runs at the session start and at every prompt, in Claude Code only", () => {
    const { hooks } = require("../hooks/hooks.json");
    const events = Object.keys(hooks).filter((name) => JSON.stringify(hooks[name]).includes("meeting-minutes.js"));

    expect(events).toEqual(["SessionStart", "UserPromptSubmit"]);
});
