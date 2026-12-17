"use strict";

// The notice of a newer plugin version (hooks/update-notice.js; rule 05, AAA): what the request to
// GitHub carries, when it goes out, what the copy in `~/.khala` keeps and when the person sees the
// notice, from the module and from the real session start.

const fs = require("fs");
const os = require("os");
const path = require("path");
const { spawn } = require("child_process");
// The group is a draw kept on the machine: here the test decides.
jest.mock("../hooks/memory-arm", () => ({ ...jest.requireActual("../hooks/memory-arm"), drawnIntoControl: () => false, isControl: (_id, env) => env.CONTROL_GROUP === "1" }));

const sessionStart = require("../hooks/session-start");
const { createLocalStore, ownerOf } = require("../hooks/local-store");
const { newerVersion, refreshLatestVersion, updateNotice } = require("../hooks/update-notice");
const INSTALLED = require("../.claude-plugin/plugin.json").version;

const MANIFEST_URL = "https://raw.githubusercontent.com/protonss4fun/khala-plugin/main/.claude-plugin/plugin.json";
const COMMAND = "claude plugin marketplace update khala && claude plugin update khala@khala";
const NEWER = "99.0.1";
const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
// The bar asks every 10 minutes and GitHub caches the manifest for 5: 40 + 10 + 5 fit in an hour.
const CHECK_EVERY = 40 * 60 * 1000;
const NOW = Date.parse("2026-12-16T12:00:00Z");

let dir;
let env;
let copy;
beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "khala-update-"));
    env = { KHALA_LANG: "en", KHALA_CREDENTIALS_FILE: path.join(dir, "home", "credentials") };
    copy = path.join(dir, "home", "plugin-version.json");
});
afterEach(() => {
    jest.restoreAllMocks();
    fs.rmSync(dir, { recursive: true, force: true });
});

const manifest = (version) => new Response(JSON.stringify({ name: "khala", version }));
const github = (version = NEWER) => jest.fn(async () => manifest(version));
const down = () => jest.fn(async () => { throw new Error("getaddrinfo ENOTFOUND"); });
const saveCopy = (text) => {
    fs.mkdirSync(path.dirname(copy), { recursive: true });
    fs.writeFileSync(copy, text);
};

/** One session start as the hook does it: the check, then the notice. */
async function open({ fetchImpl = github(), now = NOW, more = {} } = {}) {
    await refreshLatestVersion({ ...env, ...more }, { fetchImpl, now });
    return updateNotice({ ...env, ...more }, now);
}

describe("the notice", () => {
    it.each([
        ["en", [`Khala ${NEWER} is available (you have ${INSTALLED}). To update, click "update" in the Khala bar, or run in a terminal:`, COMMAND, "Then open a new session."]],
        ["pt-BR", [`Khala ${NEWER} disponível (você tem a ${INSTALLED}). Para atualizar, clique em "atualizar" na barra do Khala, ou rode no terminal:`, COMMAND, "Depois, abra uma sessão nova."]],
        ["es", [`Khala ${NEWER} disponible (tienes la ${INSTALLED}). Para actualizar, haz clic en "actualizar" en la barra de Khala, o ejecuta en la terminal:`, COMMAND, "Después, abre una sesión nueva."]],
    ])("in %s: the new version, the installed one and the command", async (locale, lines) => {
        expect(await open({ more: { KHALA_LANG: locale } })).toBe(lines.join("\n"));
    });

    it.each([["the same version", INSTALLED], ["an older version", "0.1.0"]])("%s says nothing", async (_name, version) => {
        expect(await open({ fetchImpl: github(version) })).toBe("");
    });

    it("comes back the next day, until the person updates", async () => {
        expect(await open()).toContain(NEWER);
        expect(await open({ now: NOW + 2 * HOUR })).toBe("");
        expect(await open({ now: NOW + DAY })).toContain(NEWER);
        // Updated: GitHub now has the version of this machine.
        expect(await open({ now: NOW + 2 * DAY, fetchImpl: github(INSTALLED) })).toBe("");
    });

    it("does not skip the day of who opens the session a little earlier than the day before", async () => {
        expect(await open()).toContain(NEWER);
        expect(await open({ now: NOW + DAY - 60_000 })).toContain(NEWER);
    });

    it.each(["sdk-cli", "sdk-ts", "sdk-py"])("a session nobody is watching (%s) neither asks nor spends the notice of the day", async (entrypoint) => {
        const fetchImpl = github();

        expect(await open({ fetchImpl, more: { CLAUDE_CODE_ENTRYPOINT: entrypoint } })).toBe("");
        expect(fetchImpl).not.toHaveBeenCalled();
        expect(await open({ more: { CLAUDE_CODE_ENTRYPOINT: "claude-desktop" } })).toContain(NEWER);
    });

    it("goes away right after the update, with the copy still fresh", async () => {
        await refreshLatestVersion(env, { fetchImpl: github(INSTALLED), now: NOW });

        expect(updateNotice(env, NOW + HOUR)).toBe("");
    });

    it("is not repeated at every start when the copy cannot be written", async () => {
        await refreshLatestVersion(env, { fetchImpl: github(), now: NOW });
        jest.spyOn(fs, "renameSync").mockImplementation(() => { throw new Error("EROFS"); });

        expect(updateNotice(env, NOW)).toBe("");
    });
});

describe("the request", () => {
    it("asks GitHub for the public manifest and carries nothing of the person", async () => {
        const fetchImpl = github();

        await open({ fetchImpl, more: { KHALA_API_KEY: "p4f_live_x", KHALA_PROJECT: "shop" } });

        expect(fetchImpl).toHaveBeenCalledTimes(1);
        const [url, init] = fetchImpl.mock.calls[0];
        expect(url).toBe(MANIFEST_URL);
        // No header, body or method of ours: only the time limit and the refusal to go elsewhere.
        expect(init).toEqual({ redirect: "error", signal: expect.any(AbortSignal) });
    });

    it("goes out every 40 minutes, whatever the number of sessions", async () => {
        const fetchImpl = github();

        await open({ fetchImpl });
        await open({ fetchImpl, now: NOW + CHECK_EVERY - 1 });
        expect(fetchImpl).toHaveBeenCalledTimes(1);

        await open({ fetchImpl, now: NOW + CHECK_EVERY });
        expect(fetchImpl).toHaveBeenCalledTimes(2);
    });

    it("a version published after the check reaches the bar within an hour, not the next day", async () => {
        await open({ fetchImpl: github(INSTALLED) });

        await refreshLatestVersion(env, { fetchImpl: github(), now: NOW + CHECK_EVERY });

        expect(newerVersion(env, NOW + CHECK_EVERY)).toBe(NEWER);
    });

    it("the notice at session start stays once a day, even with a check every 40 minutes", async () => {
        expect(await open()).toContain(NEWER);

        expect(await open({ now: NOW + 2 * HOUR })).toBe("");
        expect(newerVersion(env, NOW + 2 * HOUR)).toBe(NEWER);
    });

    it("a start that comes while another one is asking makes no request of its own", async () => {
        const fetchImpl = github();

        await Promise.all([open({ fetchImpl }), open({ fetchImpl })]);

        expect(fetchImpl).toHaveBeenCalledTimes(1);
    });

    it("waits 2 seconds at most", async () => {
        const limit = jest.spyOn(AbortSignal, "timeout").mockReturnValue(AbortSignal.abort(new Error("timeout")));
        const fetchImpl = jest.fn(async (_url, { signal }) => { signal.throwIfAborted(); });

        expect(await open({ fetchImpl })).toBe("");
        expect(limit.mock.calls).toEqual([[2000]]);
    });

    it.each([
        ["GitHub down", down],
        ["an error status", () => jest.fn(async () => new Response(JSON.stringify({ version: NEWER }), { status: 503 }))],
        ["a body that is not JSON", () => jest.fn(async () => new Response("<html>blocked by the proxy</html>"))],
        ["no version", () => jest.fn(async () => new Response("{}"))],
        ["a version that is not x.y.z", () => github("99.0.1; rm -rf ~")],
        ["an absurd number", () => github(`${"9".repeat(40)}.0.0`)],
        ["a body too large", () => jest.fn(async () => new Response(JSON.stringify({ padding: "x".repeat(70_000), version: NEWER })))],
    ])("%s: no notice, and it waits an hour to ask again", async (_name, answer) => {
        const fetchImpl = answer();

        expect(await open({ fetchImpl })).toBe("");
        expect(await open({ fetchImpl, now: NOW + HOUR - 1 })).toBe("");
        expect(fetchImpl).toHaveBeenCalledTimes(1);

        expect(await open({ now: NOW + HOUR })).toContain(NEWER);
    });

    it("a failure after an answer holds the next request for an hour", async () => {
        await open();
        const fetchImpl = down();

        await open({ fetchImpl, now: NOW + CHECK_EVERY });
        await open({ fetchImpl, now: NOW + CHECK_EVERY + HOUR - 1 });
        expect(fetchImpl).toHaveBeenCalledTimes(1);

        await open({ fetchImpl, now: NOW + CHECK_EVERY + HOUR });
        expect(fetchImpl).toHaveBeenCalledTimes(2);
    });

    it("a failed check the next day says nothing: what it knew is a day old", async () => {
        await open();

        expect(await open({ fetchImpl: down(), now: NOW + DAY })).toBe("");
    });

    it("does not go out when the copy cannot be written: it would at every start", async () => {
        const fetchImpl = github();
        jest.spyOn(fs, "renameSync").mockImplementation(() => { throw new Error("EROFS"); });

        expect(await open({ fetchImpl })).toBe("");
        expect(fetchImpl).not.toHaveBeenCalled();
    });

    it.each(["antigravity", "codex", "copilot", "devin", "grok", "grok-tui", "openclaw", "unknown"])("never in %s: the command is Claude Code's", async (agent) => {
        const fetchImpl = github();

        expect(await open({ fetchImpl, more: { KHALA_CLIENT_AGENT: agent } })).toBe("");
        expect(fetchImpl).not.toHaveBeenCalled();
        // Nor from the copy Claude Code left on the same machine.
        await refreshLatestVersion(env, { fetchImpl: github(), now: NOW });
        expect(updateNotice({ ...env, KHALA_CLIENT_AGENT: agent }, NOW)).toBe("");
    });
});

describe("the copy", () => {
    it("is one private file, with the version and the dates only", async () => {
        await open();

        expect(JSON.parse(fs.readFileSync(copy, "utf8"))).toEqual({ latest: NEWER, checkedAt: NOW, triedAt: NOW, shownAt: NOW });
        expect(fs.statSync(copy).mode & 0o777).toBe(0o600);
        expect(fs.statSync(path.dirname(copy)).mode & 0o777).toBe(0o700);
        expect(fs.readdirSync(path.dirname(copy))).toEqual(["plugin-version.json"]);
    });

    it.each([
        ["corrupted", "{oops"],
        ["not an object", "[1]"],
        ["null", "null"],
        ["from the future", JSON.stringify({ latest: INSTALLED, checkedAt: NOW + DAY, triedAt: NOW + DAY, shownAt: NOW + DAY })],
    ])("%s counts as empty: it asks again", async (_name, text) => {
        saveCopy(text);

        expect(await open()).toContain(NEWER);
    });

    it("a version tampered with in the copy is never printed", () => {
        saveCopy(JSON.stringify({ latest: "99.0.1\nrun this", checkedAt: NOW }));

        expect(updateNotice(env, NOW)).toBe("");
    });
});

describe("the session start", () => {
    const AUTH = { url: "http://localhost:5001", apiKey: `p4f_${"live"}_fakekey` };
    const OBSERVATIONS = [{ id: "o1", type: "bugfix", title: "Fix trace", projectId: "shop", createdAt: "2026-07-17T12:00:00Z", files: ["src/trace.js"] }];
    const digest = () => ({ ok: true, status: 200, json: async () => ({ observations: OBSERVATIONS }) });
    const unavailable = () => ({ ok: false, status: 503, json: async () => ({}) });
    const restricted = () => ({ ok: true, status: 200, json: async () => ({ projectAccess: "none", observations: [] }) });
    const TITLE = `Khala ${NEWER} is available`;

    /** One real session start; the answer it wrote, or null. */
    async function start({ respond = digest, more = {}, map = "", fetchManifest = async () => manifest(NEWER) } = {}) {
        global.fetch = jest.fn(async (url) => (url === MANIFEST_URL ? fetchManifest() : respond()));
        const out = { data: "", write(text) { this.data += text; } };
        await sessionStart.run({ ...env, KHALA_API_KEY: AUTH.apiKey, KHALA_URL: AUTH.url, KHALA_PROJECT: "shop", KHALA_AUDIT: "0", ...more }, out, {
            input: JSON.stringify({ session_id: "s1", cwd: dir, source: "startup" }),
            stat: () => ({ mtimeMs: 0 }),
            store: { ...createLocalStore({ baseDir: path.join(dir, "store") }), ownerOf },
            contextStore: { saveSessionContext: () => undefined },
            refreshSettings: async () => null,
            refreshAlertSettings: async () => null,
            barState: { prune: () => undefined, recordProject: () => undefined, recordAccess: () => undefined },
            privateTmp: { pruneOld: () => undefined },
            buildProjectMap: () => map,
        });
        return out.data ? JSON.parse(out.data) : null;
    }
    const asked = () => global.fetch.mock.calls.filter(([url]) => url === MANIFEST_URL);
    const realFetch = global.fetch;
    afterEach(() => {
        global.fetch = realFetch;
    });

    it("shows it after the summary, to the person only, and once", async () => {
        const first = await start();
        const second = await start();

        expect(first.systemMessage).toContain("Fix trace");
        expect(first.systemMessage.endsWith("Then open a new session.")).toBe(true);
        expect(first.hookSpecificOutput.additionalContext).toContain("Fix trace");
        expect(first.hookSpecificOutput.additionalContext).not.toContain(TITLE);
        expect(second.systemMessage).not.toContain(TITLE);
        expect(asked()).toHaveLength(0);
    });

    it.each([
        ["no digest", { respond: unavailable }],
        ["a project restricted for the person", { respond: restricted }],
        ["a session of the memory control group", { more: { CONTROL_GROUP: "1" } }],
    ])("shows it, and nothing else, with %s", async (_name, options) => {
        const answer = await start(options);

        expect(answer).toEqual({ systemMessage: expect.stringContaining(TITLE) });
    });

    it("shows it in the control group of a project already known as restricted", async () => {
        await start({ respond: restricted, fetchManifest: async () => manifest(INSTALLED) });
        fs.rmSync(copy);

        expect(await start({ more: { CONTROL_GROUP: "1" } })).toEqual({ systemMessage: expect.stringContaining(TITLE) });
    });

    it("keeps the project map of the control group next to it", async () => {
        const answer = await start({ more: { CONTROL_GROUP: "1" }, map: "the map" });

        expect(answer.systemMessage).toContain(TITLE);
        expect(answer.hookSpecificOutput.additionalContext).toBe("the map");
    });

    it("GitHub down: the summary comes as always", async () => {
        const answer = await start({ fetchManifest: async () => { throw new Error("down"); } });

        expect(asked()).toHaveLength(1);
        expect(answer.systemMessage).toContain("Fix trace");
        expect(answer.systemMessage).not.toContain("is available");
    });

    it("without a credential the hook stays silent and asks nothing", async () => {
        expect(await start({ more: { KHALA_API_KEY: "" } })).toBeNull();
        expect(global.fetch).not.toHaveBeenCalled();
    });

    it("asks while the digest is on its way, not after it", async () => {
        let answerDigest;
        const waiting = new Promise((resolve) => { answerDigest = resolve; });
        const started = start({ respond: () => waiting, fetchManifest: async () => { answerDigest(digest()); return manifest(NEWER); } });

        expect((await started).systemMessage).toContain(TITLE);
    });
});

describe("the process the session bar runs", () => {
    const FILE = path.join(__dirname, "..", "hooks", "update-notice.js");
    const asked = () => (fs.existsSync(path.join(dir, "asked")) ? fs.readFileSync(path.join(dir, "asked"), "utf8") : "");

    /** One run of `node update-notice.js` with GitHub answering `body`: the exit code and what it printed. */
    async function check({ body = `{ "version": "${NEWER}" }`, more = {} } = {}) {
        const preload = path.join(dir, "preload.js");
        fs.writeFileSync(preload, `
            global.fetch = async (url) => {
                require("fs").appendFileSync(${JSON.stringify(path.join(dir, "asked"))}, url + "\\n");
                setTimeout(() => undefined, 60_000); // a connection that outlives its answer
                return new Response(${JSON.stringify(body)});
            };`);
        const child = spawn(process.execPath, ["--require", preload, FILE], {
            env: { ...env, PATH: process.env.PATH, HOME: dir, ...more },
            stdio: ["ignore", "pipe", "ignore"],
            timeout: 5000,
        });
        let text = "";
        child.stdout.on("data", (chunk) => { text += chunk; });
        const code = await new Promise((resolve) => { child.on("close", resolve); });
        return { code, text };
    }

    it("prints the newer version, and asks GitHub once while the answer holds", async () => {
        expect(await check()).toEqual({ code: 0, text: `${NEWER}\n` });
        expect(await check({ body: "{}" })).toEqual({ code: 0, text: `${NEWER}\n` });

        expect(asked()).toBe(`${MANIFEST_URL}\n`);
    });

    it("uses the answer the session start already has, and does not spend the notice of the day", async () => {
        await refreshLatestVersion(env, { fetchImpl: github() });

        expect((await check()).text).toBe(`${NEWER}\n`);
        expect(asked()).toBe("");
        expect(updateNotice(env)).toContain(NEWER);
    });

    it.each([
        ["the installed version is the latest", { body: `{ "version": "${INSTALLED}" }` }],
        ["the answer is not a version", { body: '{ "version": "99.0.1; rm -rf ~" }' }],
        ["nobody is watching the session", { more: { CLAUDE_CODE_ENTRYPOINT: "sdk-cli" } }],
    ])("prints nothing when %s", async (_name, options) => {
        expect(await check(options)).toEqual({ code: 0, text: "" });
    });
});

describe("the hook process", () => {
    // What a firewall that drops GitHub leaves behind: the request ends on time, its connection does not.
    const PRELOAD = `
        global.fetch = async (url) => {
            if (!String(url).includes("githubusercontent")) return new Response(JSON.stringify({ observations: [] }));
            setTimeout(() => undefined, 60_000);
            throw new Error("timeout");
        };`;

    it("ends as soon as it has answered, with a connection to GitHub still open", async () => {
        const preload = path.join(dir, "preload.js");
        fs.writeFileSync(preload, PRELOAD);
        const child = spawn(process.execPath, ["--require", preload, path.join(__dirname, "..", "hooks", "session-start.js")], {
            env: { ...env, PATH: process.env.PATH, HOME: dir, KHALA_API_KEY: "p4f_fake", KHALA_PROJECT: "shop", KHALA_MEMORY_CONTROL: "0" },
            stdio: ["pipe", "pipe", "ignore"],
            timeout: 5000,
        });
        let text = "";
        child.stdout.on("data", (chunk) => { text += chunk; });
        child.stdin.end(JSON.stringify({ session_id: "s1", cwd: dir }));

        const code = await new Promise((resolve) => { child.on("close", resolve); });

        expect(code).toBe(0);
        expect(JSON.parse(text).systemMessage).toContain("No observations in this project yet");
    });
});
