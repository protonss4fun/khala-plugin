"use strict";

// Tests for hooks/work-capture.js (rule 05, AAA): the hook that keeps where the work stopped. Real
// transcripts and a real store, in a temporary directory; only `git` and the spawn are injected.

const fs = require("fs");
const os = require("os");
const path = require("path");
const { execFileSync } = require("child_process");
const { createLocalStore, ownerOf } = require("../hooks/local-store");
const { saveWork, loadSession, offerWork } = require("../hooks/work-store");
const { main, dispatch, capture, catchUp, gitFacts, isEnabled } = require("../hooks/work-capture");

const ENV = Object.freeze({ KHALA_API_KEY: "p4f_live_x", KHALA_URL: "http://localhost:5001", KHALA_PROJECT: "shop", CLAUDE_PROJECT_DIR: "/repo" });
const AUTH = { url: ENV.KHALA_URL, apiKey: ENV.KHALA_API_KEY };
const NOW = 1_800_000_000_000;
const MINUTE = 60 * 1000;

let dir;
let store;
let transcript;

beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "khala-capture-"));
    store = { ...createLocalStore({ baseDir: path.join(dir, "projects") }), ownerOf };
    transcript = path.join(dir, "s1.jsonl");
    fs.writeFileSync(transcript, "");
});

afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
});

const line = (o) => `${JSON.stringify({ sessionId: "s1", ...o })}\n`;
const plan = (input) => line({ type: "assistant", message: { content: [{ type: "tool_use", id: "t", name: "mcp__ccd_turn__update_plan", input }] } });
const write = (...lines) => fs.appendFileSync(transcript, lines.join(""));
const STEPS = { items: [{ content: "A", status: "in_progress" }, { content: "B", status: "pending" }] };
const noGit = () => {
    throw new Error("not a repository");
};
const event = (over = {}) => ({ hook_event_name: "Stop", session_id: "s1", transcript_path: transcript, cwd: "/repo/api", at: NOW, ...over });
const run = (over = {}, deps = {}, env = ENV) => capture(JSON.stringify(event(over)), env, { store, now: () => NOW, exec: noGit, ...deps });
const kept = (id = "s1") => loadSession(AUTH, "shop", id, { store });

describe("capture — what is kept", () => {
    it("the end of a turn keeps the state, the folder and how far it read", async () => {
        write(line({ type: "last-prompt", lastPrompt: "go" }), plan(STEPS));
        await run();
        expect(kept()).toMatchObject({
            prompt: "go", root: "/repo", transcriptPath: transcript, offset: fs.statSync(transcript).size, end: null, git: null, background: [], at: NOW,
            steps: [{ text: "A", status: "in_progress" }, { text: "B", status: "pending" }],
        });
    });

    it("the next turn reads only what is new, on top of what it knew", async () => {
        write(plan(STEPS));
        await run();
        const before = kept().offset;
        write(plan({ advance: true }));
        const { readTranscriptFrom } = require("../hooks/distill-transcript");
        const readFrom = jest.fn(readTranscriptFrom);
        await run({ at: NOW + 1 }, { readFrom });
        expect(readFrom).toHaveBeenCalledWith(transcript, before);
        expect(kept().steps.map((step) => step.status)).toEqual(["completed", "in_progress"]);
    });

    it("a line still being written is read whole the next time", async () => {
        const whole = plan(STEPS);
        write(whole.slice(0, 40));
        await run();
        write(whole.slice(40));
        await run({ at: NOW + 1 });
        expect(kept().steps).toHaveLength(2);
    });

    it("a transcript shorter than what was read is read again from the start", async () => {
        write(line({ type: "last-prompt", lastPrompt: "a long first request" }), plan(STEPS));
        await run();
        fs.writeFileSync(transcript, line({ type: "last-prompt", lastPrompt: "new" }));
        await run({ at: NOW + 1 });
        expect(kept()).toMatchObject({ prompt: "new", steps: [] });
    });

    it("keeps at most five background tasks, masked and on one line", async () => {
        write(plan(STEPS));
        const tasks = Array.from({ length: 7 }, (_, i) => ({ description: `task ${i}\npassword=Xk29vLq81mZp77Qa` }));
        await run({ background_tasks: [...tasks] });
        expect(kept().background).toHaveLength(5);
        expect(kept().background[0]).toMatch(/^task 0 /);
        expect(JSON.stringify(kept())).not.toContain("Xk29vLq81mZp77Qa");
    });

    it("what ran in the background is kept when the session ends, and goes when it finished", async () => {
        write(plan(STEPS));
        await run({ background_tasks: [{ description: "tail logs" }] });
        await run({ hook_event_name: "SessionEnd", at: NOW + 1 });
        expect(kept().background).toEqual(["tail logs"]);
        await run({ background_tasks: [], at: NOW + 2 });
        expect(kept().background).toEqual([]);
    });

    it("the same session in another transcript file is read from the start", async () => {
        write(plan(STEPS));
        await run();
        const moved = path.join(dir, "moved.jsonl");
        fs.writeFileSync(moved, line({ type: "last-prompt", lastPrompt: `go ${"x".repeat(400)}` }));
        await run({ transcript_path: moved, at: NOW + 1 });
        expect(kept()).toMatchObject({ transcriptPath: moved, steps: [] });
        expect(kept().prompt).toMatch(/^go x/);
    });

    it("never asks the API which project it is", async () => {
        write(plan(STEPS));
        const repo = path.join(dir, "repo");
        fs.mkdirSync(repo);
        execFileSync("git", ["init", "-q"], { cwd: repo });
        execFileSync("git", ["remote", "add", "origin", "https://github.com/o/shop.git"], { cwd: repo });
        const fetchSpy = jest.spyOn(global, "fetch");
        const { KHALA_PROJECT: _project, ...env } = ENV;
        expect(await run({}, {}, { ...env, CLAUDE_PROJECT_DIR: repo })).toBe(true);
        expect(fetchSpy).not.toHaveBeenCalled();
        fetchSpy.mockRestore();
    });

    it("a session with nothing to tell is not kept", async () => {
        await run({ hook_event_name: "SessionEnd" });
        expect(kept()).toBeNull();
    });
});

describe("capture — how it stopped", () => {
    beforeEach(() => write(plan(STEPS)));

    it.each(["rate_limit", "billing_error", "authentication_failed", "oauth_org_not_allowed", "account_on_hold"])("%s is a limit", async (error) => {
        await run({ hook_event_name: "StopFailure", error });
        expect(kept().end).toBe("limit");
    });

    it("a passing failure changes nothing", async () => {
        await run({ hook_event_name: "StopFailure", error: "server_error" });
        expect(kept().end).toBeNull();
    });

    it("a turn after the limit means the session is at work again", async () => {
        await run({ hook_event_name: "StopFailure", error: "rate_limit" });
        await run({ at: NOW + 1 });
        expect(kept().end).toBeNull();
    });

    it("the end of the session is the end", async () => {
        await run({ hook_event_name: "SessionEnd" });
        expect(kept().end).toBe("ended");
    });

    it("/clear drops the work: the person chose to start over", async () => {
        await run({ hook_event_name: "SessionEnd", reason: "clear" });
        expect(offerWork(AUTH, "shop", { sessionId: "new", root: "/repo" }, { store, now: () => NOW })).toBeNull();
    });

    it("closing it after the limit is still a limit", async () => {
        await run({ hook_event_name: "StopFailure", error: "rate_limit" });
        await run({ hook_event_name: "SessionEnd", at: NOW + 1 });
        expect(kept().end).toBe("limit");
    });
});

describe("capture — when it keeps nothing", () => {
    beforeEach(() => write(plan(STEPS)));

    it("a project this account has no access to", async () => {
        store.saveAccess("shop", "none", { owner: ownerOf(AUTH) });
        expect(await run()).toBe(false);
        expect(kept()).toBeNull();
    });

    it("a transcript that is gone, or a broken event", async () => {
        expect(await run({ transcript_path: path.join(dir, "gone.jsonl") })).toBe(false);
        expect(await capture("{half", ENV, { store })).toBe(false);
    });
});

describe("gitFacts", () => {
    const answers = (status) => (_cmd, args) => (args.includes("status") ? status : args.includes("--short") ? "abc1234\n" : "feat/x\n");

    it("tells the branch, the commit and the names of the changed files", () => {
        expect(gitFacts("/repo", { exec: answers(" M api/a.js\0?? new file.js\0") })).toEqual({ branch: "feat/x", head: "abc1234", dirty: 2, files: ["api/a.js", "new file.js"] });
    });

    it("a renamed file counts once, by its new name", () => {
        expect(gitFacts("/repo", { exec: answers("R  new.js\0old.js\0 M b.js\0") })).toMatchObject({ dirty: 2, files: ["new.js", "b.js"] });
    });

    it("counts every file and names twenty", () => {
        const status = Array.from({ length: 30 }, (_, i) => ` M f${i}.js\0`).join("");
        const facts = gitFacts("/repo", { exec: answers(status) });
        expect(facts.dirty).toBe(30);
        expect(facts.files).toHaveLength(20);
    });

    it("never waits long nor takes git's lock", () => {
        const exec = jest.fn(answers(""));
        gitFacts("/repo", { exec });
        for (const [, , options] of exec.mock.calls) {
            expect(options).toMatchObject({ cwd: "/repo", timeout: 1500, windowsHide: true });
            expect(options.env.GIT_OPTIONAL_LOCKS).toBe("0");
        }
    });

    it("is null outside a repository, or when git does not answer", () => {
        expect(gitFacts("/repo", { exec: noGit })).toBeNull();
    });

    it("reads a real repository", () => {
        const repo = path.join(dir, "repo");
        fs.mkdirSync(repo);
        const git = (...args) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", ...args], { cwd: repo, stdio: "pipe" });
        git("init", "-q", "-b", "work");
        git("commit", "-q", "--allow-empty", "-m", "first");
        fs.writeFileSync(path.join(repo, "ação.txt"), "x");
        expect(gitFacts(repo)).toMatchObject({ branch: "work", head: expect.stringMatching(/^[0-9a-f]{7,}$/), dirty: 1, files: ["ação.txt"] });
    });
});

describe("catchUp — a session that died in the middle of a turn", () => {
    const aged = (ms) => fs.utimesSync(transcript, new Date(NOW - ms), new Date(NOW - ms));
    const registered = () => ({
        title: "", titleBy: null, prompt: "", steps: [], recap: "", ask: "", prs: [],
        sessionId: "s1", root: "/repo", transcriptPath: transcript, offset: 0, git: null, background: [], end: null, at: NOW - 60 * MINUTE,
    });
    const starting = { sessionId: "new", root: "/repo" };
    const catching = () => catchUp(AUTH, "shop", starting, { store, now: () => NOW });

    it("reads what it did after the last save, and when", () => {
        saveWork(AUTH, "shop", registered(), { store, now: () => NOW });
        write(line({ type: "last-prompt", lastPrompt: "go" }), plan(STEPS));
        aged(10 * MINUTE);
        catching();
        expect(kept()).toMatchObject({ prompt: "go", at: NOW - 10 * MINUTE, steps: [{ text: "A" }, { text: "B" }] });
        expect(offerWork(AUTH, "shop", starting, { store, now: () => NOW }).sessionId).toBe("s1");
    });

    it.each([
        ["one at work in another window", {}, 1000],
        ["one of another folder", { root: "/other" }, 10 * MINUTE],
    ])("leaves %s alone", (_name, over, age) => {
        saveWork(AUTH, "shop", { ...registered(), ...over }, { store, now: () => NOW });
        write(plan(STEPS));
        aged(age);
        catching();
        expect(kept().steps).toEqual([]);
    });

    const answer = (extra) => line({ type: "assistant", message: { content: [{ type: "text", text: "ok" }] }, ...extra });
    const stoppedWith = (end, ...lines) => {
        write(plan(STEPS));
        saveWork(AUTH, "shop", { ...registered(), steps: [{ text: "A", status: "in_progress" }, { text: "B", status: "pending" }], offset: fs.statSync(transcript).size, end }, { store, now: () => NOW });
        write(...lines);
    };
    const offered = () => offerWork(AUTH, "shop", starting, { store, now: () => NOW });

    it.each(["ended", "limit"])("a session that stopped (%s) and is answering again is at work", (end) => {
        stoppedWith(end, answer());
        aged(10 * 1000);
        catching();
        expect(offered()).toBeNull();
    });

    it.each(["ended", "limit"])("a session that stopped (%s), went on, finished and died has nothing to offer", (end) => {
        stoppedWith(end, answer(), plan({ done: [1, 2] }));
        aged(10 * MINUTE);
        catching();
        expect(offered()).toBeNull();
    });

    it("what Claude Code writes after the limit does not make the session look alive", () => {
        stoppedWith("limit", answer({ isApiErrorMessage: true, error: "rate_limit" }), line({ type: "cost-state" }));
        aged(5 * 1000);
        catching();
        expect(offered()).toMatchObject({ sessionId: "s1", end: "limit", at: NOW - 60 * MINUTE });
    });

    it("writes nothing when the transcript did not grow", () => {
        stoppedWith("limit");
        const updateWork = jest.fn(store.updateWork);
        catchUp(AUTH, "shop", starting, { store: { ...store, updateWork }, now: () => NOW });
        expect(updateWork).not.toHaveBeenCalled();
    });

    it("a transcript that is gone does not stop the others", () => {
        saveWork(AUTH, "shop", { ...registered(), sessionId: "gone", transcriptPath: path.join(dir, "gone.jsonl"), at: NOW - MINUTE }, { store, now: () => NOW });
        saveWork(AUTH, "shop", registered(), { store, now: () => NOW });
        write(plan(STEPS));
        aged(10 * MINUTE);
        catching();
        expect(kept().steps).toHaveLength(2);
    });
});

describe("dispatch — the hook only starts the work", () => {
    const spawned = () => jest.fn(() => ({ unref: jest.fn() }));
    const send = (over, env, spawn) => dispatch(JSON.stringify(event(over)), env, { spawn, now: () => NOW });

    it("hands a detached process only what it needs", () => {
        const spawn = spawned();
        expect(send({ last_assistant_message: "the whole answer", at: undefined }, ENV, spawn)).toBe(true);
        const [, args, options] = spawn.mock.calls[0];
        expect(args[0]).toMatch(/work-capture\.js$/);
        expect(options).toMatchObject({ detached: true, stdio: "ignore", windowsHide: true });
        expect(JSON.parse(options.env.KHALA_WORK_EVENT)).toEqual({ hook_event_name: "Stop", session_id: "s1", transcript_path: transcript, cwd: "/repo/api", at: NOW });
    });

    it("also after another hook held the turn: what came next is the state that matters", () => {
        const spawn = spawned();
        expect(send({ stop_hook_active: true }, ENV, spawn)).toBe(true);
    });

    it.each([
        ["without a credential", { ...ENV, KHALA_API_KEY: "" }],
        ["inside a distillation", { ...ENV, KHALA_DISTILLING: "1" }],
        ["turned off", { ...ENV, KHALA_WORK_RESUME: "0" }],
        ["with no person in front", { ...ENV, CLAUDE_CODE_ENTRYPOINT: "sdk-cli" }],
    ])("does nothing %s", (_name, env) => {
        const spawn = spawned();
        expect(send({}, env, spawn)).toBe(false);
        expect(spawn).not.toHaveBeenCalled();
    });

    it("does nothing with no session, no transcript or a broken event", () => {
        const spawn = spawned();
        expect(send({ session_id: "" }, ENV, spawn)).toBe(false);
        expect(send({ transcript_path: undefined }, ENV, spawn)).toBe(false);
        expect(dispatch("{half", ENV, { spawn })).toBe(false);
        expect(spawn).not.toHaveBeenCalled();
    });

    it("a spawn that fails never breaks the turn", () => {
        const spawn = () => {
            throw new Error("EAGAIN");
        };
        expect(send({}, ENV, spawn)).toBe(false);
    });

    it("is on unless the person turns it off", () => {
        expect(isEnabled({})).toBe(true);
        expect(isEnabled({ KHALA_WORK_RESUME: "0" })).toBe(false);
    });
});

describe("main", () => {
    it("as the detached process, captures the event it was given", async () => {
        const deps = { capture: jest.fn(async () => true), loadEnv: jest.fn(), dispatch: jest.fn() };
        const env = { KHALA_WORK_EVENT: "EVENT" };
        await main(env, deps);
        expect(deps.capture).toHaveBeenCalledWith("EVENT", env);
        expect(deps.loadEnv).not.toHaveBeenCalled();
        expect(deps.dispatch).not.toHaveBeenCalled();
    });

    it("as the hook, loads the settings and dispatches what came in", async () => {
        const deps = { loadEnv: jest.fn(), readStdin: async () => "RAW", dispatch: jest.fn(), capture: jest.fn() };
        const env = { ...ENV };
        await main(env, deps);
        expect(deps.loadEnv).toHaveBeenCalledWith(env);
        expect(deps.dispatch).toHaveBeenCalledWith("RAW", env);
        expect(deps.capture).not.toHaveBeenCalled();
    });

    it("never throws when stdin fails", async () => {
        const deps = { loadEnv: jest.fn(), readStdin: async () => Promise.reject(new Error("EPIPE")), dispatch: jest.fn() };
        await expect(main({ ...ENV }, deps)).resolves.toBeUndefined();
    });
});

describe("registration", () => {
    const { hooks, description } = JSON.parse(fs.readFileSync(path.join(__dirname, "..", "hooks", "hooks.json"), "utf8"));
    const entries = (name) => (hooks[name] || []).filter((entry) => entry.hooks.some((hook) => hook.command.includes("work-capture.js")));

    it.each(["Stop", "SessionEnd", "StopFailure"])("runs on %s", (name) => {
        expect(entries(name)).toHaveLength(1);
    });

    it("StopFailure only runs for the errors that are a limit", () => {
        const { LIMIT_ERRORS } = require("../hooks/work-state");
        expect(entries("StopFailure")[0].matcher.split("|").sort()).toEqual([...LIMIT_ERRORS].sort());
    });

    it("the description says how to turn it off", () => {
        expect(description).toContain("KHALA_WORK_RESUME=0");
    });

    it("the machine's settings file may turn it off, even when the credential comes from the environment", () => {
        const { loadEnvFallback } = require("../hooks/env-fallback");
        const file = path.join(dir, "credentials");
        fs.writeFileSync(file, "KHALA_WORK_RESUME=0\n");
        expect(loadEnvFallback({ KHALA_API_KEY: "p4f_live_x" }, [file]).KHALA_WORK_RESUME).toBe("0");
    });
});
