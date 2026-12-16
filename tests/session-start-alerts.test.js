"use strict";

// The session start tells what the last session exposed (hooks/alert-notices.js): once, to the
// person and to the model, whatever happens to the memory.

const fs = require("fs");
const os = require("os");
const path = require("path");
// The group is a draw kept on the machine: here the test decides.
jest.mock("../hooks/memory-arm", () => ({ ...jest.requireActual("../hooks/memory-arm"), drawnIntoControl: () => false, isControl: (_id, env) => env.CONTROL_GROUP === "1" }));

const hook = require("../hooks/session-start");
const { saveNotices } = require("../hooks/alert-notices");
const { createLocalStore, ownerOf } = require("../hooks/local-store");

const AUTH = { url: "http://localhost:5001", apiKey: `p4f_${"live"}_fakekey` };
const FOUND = { category: "security_risk", option: "open_route", severity: "high", title: "POST /refunds answers anyone", file: "src/refunds.js", reported: true };
const NOTICE = "Khala found something to look at in your last session in this project.";
const OBSERVATIONS = [{ id: "o1", type: "bugfix", title: "Fix trace", projectId: "shop", createdAt: "2026-07-17T12:00:00Z", files: ["src/trace.js"] }];

let dir;
let store;
let contextStore;
beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "khala-start-alerts-"));
    store = { ...createLocalStore({ baseDir: path.join(dir, "store") }), ownerOf };
    contextStore = { saveSessionContext: jest.fn() };
    saveNotices(AUTH, "shop", [FOUND], { store });
});
afterEach(() => {
    delete global.fetch;
    fs.rmSync(dir, { recursive: true, force: true });
});

const digest = () => ({ ok: true, status: 200, json: async () => ({ observations: OBSERVATIONS }) });
const unavailable = () => ({ ok: false, status: 503, json: async () => ({}) });
const restricted = () => ({ ok: true, status: 200, json: async () => ({ projectAccess: "none", observations: [] }) });

/** One session start; the answer it wrote, or null. */
async function start({ source = "startup", env = {}, respond = digest } = {}) {
    global.fetch = jest.fn(async () => respond());
    const out = { data: "", write(text) { this.data += text; } };
    await hook.run(
        { KHALA_API_KEY: AUTH.apiKey, KHALA_URL: AUTH.url, KHALA_PROJECT: "shop", KHALA_LANG: "en", ...env },
        out,
        {
            input: JSON.stringify({ session_id: "s1", cwd: dir, source }),
            stat: () => ({ mtimeMs: 0 }),
            store,
            contextStore,
            refreshSettings: async () => null,
            refreshAlertSettings: async () => null,
            barState: { prune: () => undefined, recordProject: () => undefined, recordAccess: () => undefined },
            privateTmp: { pruneOld: () => undefined },
            buildProjectMap: () => "",
        }
    );
    return out.data ? JSON.parse(out.data) : null;
}

it("opens with the notice, for the person and for the model, and only once", async () => {
    const first = await start();
    const second = await start();

    expect(first.systemMessage.startsWith(NOTICE)).toBe(true);
    expect(first.systemMessage).toContain("Security flaws › Route that skips the caller check · high severity. POST /refunds answers anyone.");
    expect(first.hookSpecificOutput.additionalContext).toContain("Start your next reply with this notice");
    expect(first.hookSpecificOutput.additionalContext).toContain(NOTICE);
    expect(first.hookSpecificOutput.additionalContext).toContain("Fix trace");
    expect(JSON.stringify(second)).not.toContain(NOTICE);
});

it("the subagents do not get it: only what the model got of the memory is recorded for them", async () => {
    await start();

    const [, given] = contextStore.saveSessionContext.mock.calls[0];
    expect(given).toContain("Fix trace");
    expect(given).not.toContain(NOTICE);
});

it.each([
    ["the memory kept out of the prompt", { env: { KHALA_SESSION_CONTEXT: "none" } }],
    ["the API down", { respond: unavailable }],
    ["a session of the memory control group", { env: { CONTROL_GROUP: "1" } }],
    ["a resumed session", { source: "resume" }],
])("still tells it with %s", async (_name, options) => {
    const answer = await start(options);

    expect(answer.systemMessage).toContain(NOTICE);
    expect(answer.hookSpecificOutput).toEqual({ hookEventName: "SessionStart", additionalContext: expect.stringContaining(NOTICE) });
});

it("a compaction is the same session: the notice waits for the next start", async () => {
    expect(JSON.stringify(await start({ source: "compact" }))).not.toContain(NOTICE);
    expect((await start()).systemMessage).toContain(NOTICE);
});

it("KHALA_SESSION_ALERTS=0 and a project the account lost access to say nothing", async () => {
    expect(JSON.stringify(await start({ env: { KHALA_SESSION_ALERTS: "0" } }))).not.toContain(NOTICE);
    expect(JSON.stringify(await start({ respond: restricted }))).not.toContain(NOTICE);
});
