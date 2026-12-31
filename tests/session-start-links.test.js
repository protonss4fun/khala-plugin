"use strict";

// The session start does not remind the model to record links the API would refuse: the ones of a
// person with sharing off (rule 05, AAA). What the API said comes with the alert settings, already
// asked at most once a day; here the real module, with the network answering by route.

const fs = require("fs");
const os = require("os");
const path = require("path");
// The group is a draw kept on the machine: here the test decides.
jest.mock("../hooks/memory-arm", () => ({ ...jest.requireActual("../hooks/memory-arm"), drawnIntoControl: () => false, isControl: (_id, env) => env.CONTROL_GROUP === "1" }));

const hook = require("../hooks/session-start");
const { createLocalStore, ownerOf } = require("../hooks/local-store");
const { projectHint } = require("../hooks/project-hint");
const SETTINGS = require("./fixtures/session-alert-settings.json");

const AUTH = { url: "http://localhost:5001", apiKey: `p4f_${"live"}_fakekey` };
const DIGEST = { projectAccess: "open", hasIndexedFiles: true, observations: [{ id: "o1", type: "bugfix", title: "Fix trace", projectId: "shop", createdAt: "2026-07-17T12:00:00Z", files: ["src/trace.js"] }] };

let dir;
let store;
beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "khala-start-links-"));
    store = { ...createLocalStore({ baseDir: path.join(dir, "store") }), ownerOf };
});
afterEach(() => {
    delete global.fetch;
    fs.rmSync(dir, { recursive: true, force: true });
});

/** One session start; what the model and the subagents got, and how many times the settings were asked for. */
async function start({ settings, env = {} }) {
    const answer = (body) => ({ ok: Boolean(body), status: body ? 200 : 503, json: async () => body || {} });
    global.fetch = jest.fn(async (url) => answer(String(url).includes("/alerts/session/settings") ? settings : DIGEST));
    const out = { data: "", write(text) { this.data += text; } };
    const contextStore = { saveSessionContext: jest.fn() };
    await hook.run({ KHALA_API_KEY: AUTH.apiKey, KHALA_URL: AUTH.url, KHALA_PROJECT: "shop", KHALA_LANG: "en", ...env }, out, {
        input: JSON.stringify({ session_id: "s1", cwd: dir, source: "startup" }),
        stat: () => ({ mtimeMs: 0 }),
        store,
        contextStore,
        refreshSettings: async () => null,
        startQuota: async () => "",
        barState: { prune: () => undefined, recordProject: () => undefined, recordAccess: () => undefined },
        privateTmp: { pruneOld: () => undefined },
        buildProjectMap: () => "",
    });
    return {
        model: JSON.parse(out.data).hookSpecificOutput.additionalContext,
        subagents: contextStore.saveSessionContext.mock.calls[0][1],
        asked: global.fetch.mock.calls.filter(([url]) => String(url).includes("/alerts/session/settings")).length,
    };
}

it("leaves the reminder out, for the model and the subagents, when the person has sharing off", async () => {
    const { model, subagents } = await start({ settings: { ...SETTINGS, report: false } });

    expect(model).not.toContain("record_synapse");
    expect(subagents).not.toContain("record_synapse");
    expect(model).toContain(projectHint("shop"));
    expect(model).toContain("Fix trace");
});

it("leaves it out of the memory control group too", async () => {
    store.saveAccess("shop", "open", { owner: ownerOf(AUTH) });

    const { model } = await start({ settings: { ...SETTINGS, report: false }, env: { CONTROL_GROUP: "1" } });

    expect(model).not.toContain("record_synapse");
    expect(model).toContain(projectHint("shop"));
});

it("asks nothing more: the second start of the day reads the copy", async () => {
    await start({ settings: { ...SETTINGS, report: false } });

    const { model, asked } = await start({ settings: { ...SETTINGS, report: true } });

    expect(asked).toBe(0);
    expect(model).not.toContain("record_synapse");
});

it.each([
    ["the person shares with the team", { settings: { ...SETTINGS, report: true } }],
    ["the API did not say", { settings: null }],
    ["only the machine turned the alerts on", { settings: null, env: { KHALA_SESSION_ALERTS: "1" } }],
])("keeps the reminder when %s", async (_case, options) => {
    const { model, subagents } = await start(options);

    expect(model).toContain("record_synapse");
    expect(subagents).toContain("record_synapse");
});
