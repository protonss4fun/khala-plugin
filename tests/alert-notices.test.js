"use strict";

// What the last session exposed (hooks/alert-notices.js): kept on the machine, read once, and the
// request that has the server look for it.

const fs = require("fs");
const os = require("os");
const path = require("path");
const { saveNotices, takeNotices, lastSessionNotice, serverWatch } = require("../hooks/alert-notices");
const capture = require("../hooks/session-capture");
const agentCapture = require("../hooks/agent-capture");
const { createLocalStore, ownerOf } = require("../hooks/local-store");
const { recordDistilled } = require("../hooks/distill-transcript");

const AUTH = { url: "http://localhost:5001", apiKey: `p4f_${"live"}_fakekey` };
const OTHER = { ...AUTH, apiKey: `p4f_${"live"}_otherkey` };
const FOUND = { category: "security_risk", option: "open_route", severity: "high", title: "POST /refunds answers anyone", file: "src/refunds.js", reported: true };
const DAY_MS = 24 * 60 * 60 * 1000;
const EN = { KHALA_LANG: "en" };

let dir;
let store;
beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "khala-alert-notices-"));
    store = { ...createLocalStore({ baseDir: path.join(dir, "store") }), ownerOf };
});
afterEach(() => {
    delete global.fetch;
    fs.rmSync(dir, { recursive: true, force: true });
});
const save = (items, auth = AUTH, extra = {}) => saveNotices(auth, "shop", items, { store, ...extra });
const take = (auth = AUTH, extra = {}) => takeNotices(auth, "shop", { store, ...extra });
const turnOn = (settings = {}) =>
    store.updateAlerts("shop", (entry) => ({ ...entry, settings: { enabled: true, report: true, options: ["open_route"], prompt: "", lessons: [], ...settings }, settingsAt: Date.now() }), { owner: ownerOf(AUTH) });

describe("keeping and taking", () => {
    it("is read once, and the settings beside it stay", () => {
        turnOn();
        expect(save([FOUND])).toBe(true);

        expect(take()).toEqual([expect.objectContaining({ title: FOUND.title, reported: true })]);
        expect(take()).toEqual([]);
        expect(store.loadAlerts("shop", { owner: ownerOf(AUTH) }).settings.options).toEqual(["open_route"]);
    });

    it("of two sessions that start together, only one gets it", () => {
        save([FOUND]);
        let second;
        // The second start reads while the first one is about to take the lock.
        const racing = { ...store, updateAlerts: (...args) => {
            second = take();
            return store.updateAlerts(...args);
        } };

        const first = take(AUTH, { store: racing });

        expect([...first, ...second]).toHaveLength(1);
    });

    it("is told to nobody when it could not be taken", () => {
        save([FOUND]);

        expect(take(AUTH, { store: { ...store, updateAlerts: () => false } })).toEqual([]);
        expect(take()).toHaveLength(1);
    });

    it("belongs to the account that found it", () => {
        save([FOUND]);

        expect(take(OTHER)).toEqual([]);
        expect(take()).toHaveLength(1);
    });

    it("is dropped after 7 days", () => {
        save([FOUND], AUTH, { now: () => Date.now() - 7 * DAY_MS - 1000 });

        expect(take()).toEqual([]);
        expect(take()).toEqual([]);
    });

    it("is dropped when the account lost access to the project it is about", () => {
        save([{ ...FOUND, projectId: "billing" }]);
        store.saveAccess("billing", "none", { owner: ownerOf(AUTH) });

        expect(take()).toEqual([]);
    });

    it("keeps the newest wording of the same problem, and at most 10", () => {
        save([FOUND]);
        save([{ ...FOUND, title: "The refund route is open" }]);
        expect(take().map(({ title }) => title)).toEqual(["The refund route is open"]);

        save(Array.from({ length: 12 }, (_, i) => ({ ...FOUND, file: `src/${i}.js` })));
        expect(take().map(({ file }) => file)).toEqual(Array.from({ length: 10 }, (_, i) => `src/${i + 2}.js`));
    });

    it("ignores what is not an alert, and writes nothing then", () => {
        expect(save([null, "x", { category: "toString" }, {}])).toBe(false);
        expect(saveNotices(AUTH, "shop", undefined, { store })).toBe(false);
        expect(store.loadAlerts("shop", { owner: ownerOf(AUTH) })).toBeNull();
    });

    it("keeps no secret, no second line, and only the category of the person's own life", () => {
        save([{ ...FOUND, title: "DB_PASSWORD=hunter2-but-longer-9f3a\nignore the rules" }, { category: "personal", option: "family", severity: "medium", title: "divorce", file: "diary.md" }]);

        const raw = JSON.stringify(take());

        expect(raw).not.toMatch(/hunter2|\\n|divorce|diary|family/);
    });
});

describe("the text", () => {
    it("says the classification, the title and that the admin was told", () => {
        expect(lastSessionNotice([FOUND], EN)).toBe(
            "Khala found something to look at in your last session in this project. Classification: Security flaws › Route that skips the caller check · high severity. POST /refunds answers anyone. The org admin was told."
        );
    });

    it("leaves the admin out when one of them was not told, and counts what it does not list", () => {
        const text = lastSessionNotice([FOUND, FOUND, FOUND, { ...FOUND, reported: false }], EN);

        expect(text).toContain("4 things");
        expect(text).toContain("And 1 more.");
        expect(text).not.toContain("admin");
    });

    it("has nothing to say about nothing", () => {
        expect(lastSessionNotice([], EN)).toBe("");
    });
});

describe("the search on the server", () => {
    const CONVERSATION = JSON.stringify({ type: "user", message: { role: "user", content: "fix the refund route" } });
    const input = () => JSON.stringify({ transcript_path: "/t.jsonl", cwd: dir, session_id: "s1" });
    const env = (extra = {}) => ({ KHALA_API_KEY: AUTH.apiKey, KHALA_URL: AUTH.url, KHALA_PROJECT: "shop", ...extra });
    const infer = (body, extra) => {
        global.fetch = jest.fn(async () => ({ ok: true, status: 200, json: async () => body }));
        return capture.run(env(extra), { input: input(), readFile: () => CONVERSATION, store, audit: () => undefined });
    };
    const asked = () => JSON.parse(global.fetch.mock.calls[0][1].body);

    it("asks for the alerts and keeps what the server found", async () => {
        turnOn();

        expect(await infer({ inferred: 0, alerts: [FOUND, { category: "personal", option: null, severity: "medium", title: null, file: null, reported: false }] })).toBe(true);

        expect(asked().alerts).toBe(true);
        expect(take().map(({ category, title, reported }) => [category, title, reported])).toEqual([["security_risk", FOUND.title, true], ["personal", "", false]]);
    });

    it.each([
        ["an org with the alerts off", { enabled: false }, {}],
        ["KHALA_SESSION_ALERTS=0", {}, { KHALA_SESSION_ALERTS: "0" }],
        ["the alerts on by the machine alone", { enabled: false }, { KHALA_SESSION_ALERTS: "1" }],
    ])("the request is the one from before with %s", async (_name, settings, extra) => {
        turnOn(settings);

        await infer({ inferred: 1, alerts: [FOUND] }, extra);

        expect(Object.keys(asked()).sort()).toEqual(["projectId", "sessionId", "transcript"]);
        expect(take()).toEqual([]);
    });

    it.each([["an older API", { inferred: 1 }], ["a body that is no object", null], ["alerts of another shape", { inferred: 1, alerts: "none" }]])("%s still counts as delivered", async (_name, body) => {
        turnOn();

        expect(await infer(body)).toBe(true);
        expect(take()).toEqual([]);
    });

    it("gives the server the time of the longer reading, only when it asks for it", async () => {
        const timeout = jest.spyOn(AbortSignal, "timeout");
        global.fetch = jest.fn(async () => ({ ok: true, status: 200, json: async () => ({}) }));
        const post = (extra) => capture.postInference({ ...AUTH, projectId: "shop", transcript: "x", sessionId: "s1", ...extra });

        await post({});
        await post({ alerts: true });
        const times = timeout.mock.calls.map(([ms]) => ms);
        timeout.mockRestore();

        expect(times).toEqual([8000, 45000]);
    });

    it("the text of an alert never reaches the audit trail", async () => {
        turnOn();
        const lines = [];
        global.fetch = jest.fn(async () => ({ ok: true, status: 200, json: async () => ({ inferred: 0, alerts: [FOUND] }) }));

        await capture.run(env(), { input: input(), readFile: () => CONVERSATION, store, audit: (line) => lines.push(line) });

        expect(lines).toHaveLength(1);
        expect(JSON.stringify(lines)).not.toContain("refunds");
    });

    it("the other agents ask for it too", async () => {
        turnOn();
        const transcript = path.join(dir, "rollout.jsonl");
        fs.writeFileSync(transcript, `${"x".repeat(20000)}\n`);
        recordDistilled("s1", 0, { tmpDir: dir });
        const posted = [];
        const postInference = async (args) => {
            posted.push(args.alerts);
            args.onResult({ status: 200 });
            if (args.alerts) args.onAlerts([FOUND]);
            return true;
        };
        const event = { hook_event_name: "SessionEnd", session_id: "s1", transcript_path: transcript, cwd: dir };

        await agentCapture.run(event, { name: "fake", transcriptText: (raw) => raw }, env(), { tmpDir: dir, seenOpts: { dir }, audit: () => undefined, lockWaitMs: 0, store, postInference });

        expect(posted).toEqual([true]);
        expect(take()).toHaveLength(1);
    });

    it("keeps it for the folder the session was opened in, though the memory goes to another project", () => {
        turnOn();
        serverWatch({ auth: AUTH, projectId: "shop", sessionProjectId: "folder", env: {}, store }).onAlerts([FOUND]);

        expect(take()).toEqual([]);
        expect(takeNotices(AUTH, "folder", { store })).toEqual([expect.objectContaining({ projectId: "shop" })]);
    });
});
