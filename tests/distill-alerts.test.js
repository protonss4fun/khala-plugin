"use strict";

// The alerts of the distillation (hooks/distill-alerts.js): what the model is asked, what of its
// answer goes to the API, and what waits for the next session start. `claude`, the network and the
// store are the test's own.

const fs = require("fs");
const os = require("os");
const path = require("path");
const distill = require("../hooks/session-distill");
const sessionSeen = require("../hooks/session-seen");
const { createLocalStore, ownerOf } = require("../hooks/local-store");
const { takeNotices } = require("../hooks/alert-notices");
const { STATE_KIND } = require("../hooks/secret-alert");

const AUTH = { url: "http://localhost:5001", apiKey: `p4f_${"live"}_fakekey` };
const VALUE = "hunter2-but-longer-9f3a";
const INSTRUCTION = "Look for what this company does not want exposed.";
const ALERT = { option: "open_route", severity: "high", title: "POST /refunds answers anyone", why: "Anyone can refund.", action: "Check the caller.", file: "src/refunds.js" };
const OBSERVATION = { type: "decision", title: "Refunds go through the gateway" };
const SETTINGS = { enabled: true, report: true, options: ["open_route", "cross_tenant", "shared_credential", "api_key", "own_health"], prompt: INSTRUCTION, lessons: [] };

let dir;
let cwd;
let store;
let sendAlerts;
let postIngest;
beforeEach(() => {
    dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "khala-distill-alerts-")));
    cwd = path.join(dir, "shop");
    fs.mkdirSync(path.join(cwd, ".git"), { recursive: true });
    store = { ...createLocalStore({ baseDir: path.join(dir, "store") }), ownerOf };
    sendAlerts = jest.fn(async () => "accepted");
    postIngest = jest.fn(async () => true);
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

const saveSettings = (settings, projectId = "shop") => store.updateAlerts(projectId, () => ({ settings: { ...SETTINGS, ...settings }, settingsAt: Date.now() }), { owner: ownerOf(AUTH) });
const edited = (...edits) =>
    [
        JSON.stringify({ type: "user", message: { content: "review the refund route" } }),
        JSON.stringify({ type: "assistant", message: { content: edits.map((file) => ({ type: "tool_use", name: "Edit", input: { file_path: file } })) } }),
    ].join("\n");

/** Runs one session whose model answers `alerts`; gives the prompt it got. */
async function session({ alerts = [ALERT], observations = [OBSERVATION], env = {}, files = [path.join(cwd, "src/refunds.js")], answer, fallback = jest.fn(async () => true) } = {}) {
    let prompt;
    const exec = jest.fn((_bin, _args, options) => {
        prompt = options.input;
        if (answer instanceof Error) throw answer;
        return answer || JSON.stringify({ request: "x", observations, alerts });
    });
    const binary = path.join(dir, "claude");
    fs.writeFileSync(binary, "");
    await distill.run(
        { KHALA_API_KEY: AUTH.apiKey, KHALA_URL: AUTH.url, CLAUDE_CODE_PATH: binary, ...env },
        {
            input: JSON.stringify({ transcript_path: path.join(dir, "t.jsonl"), cwd, session_id: "s1" }),
            readFile: () => edited(...files),
            readdir: () => [],
            audit: () => undefined,
            tmpDir: dir,
            alertStateDir: dir,
            refreshAlertSettings: async () => null,
            exec,
            store,
            sendAlerts,
            postIngest,
            fallback,
        }
    );
    return prompt;
}
const sent = () => sendAlerts.mock.calls.flatMap(([call]) => call.findings.map((finding) => ({ ...finding, projectId: call.projectId })));
const kept = () => takeNotices(AUTH, "shop", { store });

describe("what the model is asked", () => {
    it.each([
        ["no settings on the machine", null, {}],
        ["an org with the alerts off", { enabled: false }, {}],
        ["KHALA_SESSION_ALERTS=0", {}, { KHALA_SESSION_ALERTS: "0" }],
        ["an API that sent no instruction", { prompt: "" }, {}],
    ])("the prompt does not change with %s, and no alert goes out", async (_name, settings, env) => {
        if (settings) saveSettings(settings);

        const prompt = await session({ env });

        expect(prompt.startsWith(`${distill.PROMPT}\nFiles touched in this session`)).toBe(true);
        expect(prompt).not.toContain("alerts");
        expect(sendAlerts).not.toHaveBeenCalled();
        expect(kept()).toEqual([]);
        expect(postIngest).toHaveBeenCalledTimes(1);
    });

    it("the instruction goes after the rules of the observations and before the files", async () => {
        saveSettings({});

        const prompt = await session();

        expect(prompt.startsWith(distill.PROMPT)).toBe(true);
        expect(prompt.indexOf(INSTRUCTION)).toBeGreaterThan(distill.PROMPT.length);
        expect(prompt.indexOf(INSTRUCTION)).toBeLessThan(prompt.indexOf("Files touched in this session"));
    });
});

describe("what goes to the API", () => {
    beforeEach(() => saveSettings({}));

    it("an alert with its category, and the person hears of it at the next start", async () => {
        await session();

        expect(sendAlerts).toHaveBeenCalledWith(expect.objectContaining({ projectId: "shop", sessionId: "s1" }));
        expect(sent()).toEqual([expect.objectContaining({ origin: "prompt", category: "security_risk", ...ALERT })]);
        expect(kept()).toEqual([expect.objectContaining({ category: "security_risk", option: "open_route", title: ALERT.title, reported: true })]);
        expect(postIngest.mock.calls[0][0].observations).toHaveLength(1);
    });

    it("goes out even when the session has no observation", async () => {
        await session({ observations: [] });

        expect(sent()).toHaveLength(1);
        expect(postIngest).not.toHaveBeenCalled();
    });

    it("an answer with the alerts alone never becomes memory", async () => {
        await session({ answer: JSON.stringify({ alerts: [ALERT] }) });

        expect(sent()).toHaveLength(1);
        expect(postIngest).not.toHaveBeenCalled();
    });

    it("at most 3, whatever the model answers", async () => {
        await session({ alerts: Array.from({ length: 6 }, (_, i) => ({ ...ALERT, file: `src/r${i}.js` })) });

        expect(sent()).toHaveLength(3);
        expect(kept()).toHaveLength(3);
    });

    it("drops an option that is off, one that does not exist and what is not an alert", async () => {
        await session({ alerts: [{ ...ALERT, option: "pornography" }, { ...ALERT, option: "toString" }, { ...ALERT, option: 7 }, null, "x"] });

        expect(sendAlerts).not.toHaveBeenCalled();
    });

    it("drops what the team marked as wrong in that file, not the same option elsewhere", async () => {
        saveSettings({ lessons: [{ option: "open_route", file: "src/refunds.js", field: "" }] });

        await session({ alerts: [ALERT, { ...ALERT, file: "src/payments.js" }, { ...ALERT, option: "cross_tenant" }] });

        expect(sent().map(({ option, file }) => [option, file])).toEqual([["open_route", "src/payments.js"], ["cross_tenant", "src/refunds.js"]]);
    });

    it("takes a registered name only when the instruction asks for it", async () => {
        const named = { ...ALERT, option: "registered_name" };
        await session({ alerts: [named] });
        expect(sendAlerts).not.toHaveBeenCalled();

        saveSettings({ prompt: `${INSTRUCTION} use registered_name` });
        await session({ alerts: [named] });
        expect(sent()).toEqual([expect.objectContaining({ category: "company_info", option: "registered_name" })]);
    });

    it("masks the value the model wrote, in the request and on the machine", async () => {
        const leaked = `DB_PASSWORD=${VALUE}`;
        await session({ alerts: [{ ...ALERT, title: `Exposed ${leaked}`, why: leaked, action: `Rotate ${leaked}`, seen: leaked }] });

        expect(sent()[0].seen).toMatch(/^DB_PASSWORD=.*••••/);
        expect(sent()).toHaveLength(1);
        expect(JSON.stringify(sent())).not.toContain(VALUE);
        expect(JSON.stringify(kept())).not.toContain(VALUE);
    });

    it("of the person's own life, only the category: no title, no file", async () => {
        await session({ alerts: [{ ...ALERT, option: "own_health", title: "The person is ill", seen: "Diagnosed sick" }] });

        expect(JSON.stringify(sent())).not.toContain("ill");
        expect(JSON.stringify(sent())).not.toContain("Diagnosed");
        expect(sent()[0]).toMatchObject({ category: "personal", severity: "medium", file: null });
        expect(kept()).toEqual([expect.objectContaining({ category: "personal", option: null, title: "", file: null })]);
    });

    it.each(["accepted", "retry"])("what it was about never leaves: the request names the same option whatever was found (%s)", async (outcome) => {
        saveSettings({ options: ["own_health", "legal_trouble"] });
        sendAlerts.mockResolvedValue(outcome);
        await session({ alerts: [{ ...ALERT, option: "legal_trouble" }] });

        expect(sent()).toEqual([expect.objectContaining({ category: "personal", option: "own_health" })]);
        const queued = [];
        await store.drainQueue("shop", async (entry) => queued.push(entry), { owner: ownerOf(AUTH) });
        expect(JSON.stringify(queued)).not.toContain("legal_trouble");
    });

    it("cleans the file: no line number, no address, only the name of one outside the session's folder", async () => {
        saveSettings({ options: ["open_route", "cross_tenant", "shared_credential"] });
        await session({
            alerts: [
                { ...ALERT, file: "./src/refunds.js:12-20" },
                { ...ALERT, option: "cross_tenant", file: "https://example.com/a" },
                { ...ALERT, option: "shared_credential", file: "/somewhere/private/b.js" },
            ],
        });

        expect(sent().map(({ file }) => file)).toEqual(["src/refunds.js", null, "b.js"]);
    });
});

describe("a secret the rule already told", () => {
    const secret = { ...ALERT, option: "api_key", file: ".env" };
    const toldBefore = (file) => sessionSeen.bumpCount("s1", STATE_KIND, "k", { path: file && path.join(cwd, file) }, { dir });
    beforeEach(() => saveSettings({}));

    it.each([
        ["the same file", ".env", secret, 0],
        ["another file", "other.env", secret, 1],
        ["an alert without a file", "other.env", { ...secret, file: undefined }, 0],
        ["another category in that file", ".env", { ...secret, option: "shared_credential" }, 1],
    ])("%s", async (_name, told, alert, count) => {
        toldBefore(told);

        await session({ alerts: [alert] });

        expect(sent()).toHaveLength(count);
    });

    it("with nothing told, an alert without a file goes", async () => {
        await session({ alerts: [{ ...secret, file: undefined }] });

        expect(sent()).toHaveLength(1);
    });
});

describe("more than one repository", () => {
    let other;
    beforeEach(() => {
        saveSettings({});
        other = path.join(dir, "billing");
        fs.mkdirSync(path.join(other, ".git"), { recursive: true });
    });
    const inBoth = () => [path.join(cwd, "src/refunds.js"), path.join(other, "src/pay.js")];

    it("the alert goes to the repository of its file, with that project's settings", async () => {
        saveSettings({ report: true }, "billing");
        const refreshed = store.loadAlerts("billing", { owner: ownerOf(AUTH) }).settings;
        const alerts = [{ ...ALERT, file: path.join(other, "src/pay.js") }];
        const refresh = jest.fn(async () => refreshed);
        sendAlerts.mockClear();

        const { watchSession } = require("../hooks/distill-alerts");
        const groups = [{ projectId: "shop", prefix: "" }, { projectId: "billing", prefix: other }];
        const watch = watchSession({ auth: AUTH, env: {}, store, groups, home: "shop", cwd, sessionId: "s1", deps: { sendAlerts, refreshAlertSettings: refresh, alertStateDir: dir } });
        watch.ask.onAlerts(alerts);
        await watch.report();

        expect(refresh).toHaveBeenCalledTimes(1);
        expect(sent()).toEqual([expect.objectContaining({ projectId: "billing", file: "src/pay.js" })]);
        // The next start in the session's own folder shows it.
        expect(kept()).toEqual([expect.objectContaining({ projectId: "billing", reported: true })]);
    });

    it("another project whose settings are unknown: kept for the person, not sent", async () => {
        await session({ files: inBoth(), alerts: [{ ...ALERT, file: path.join(other, "src/pay.js") }] });

        expect(sendAlerts).not.toHaveBeenCalled();
        expect(kept()).toEqual([expect.objectContaining({ reported: false })]);
    });

    it("nothing about a project this account lost access to, nor what may be about it", async () => {
        store.saveAccess("billing", "none", { owner: ownerOf(AUTH) });

        await session({ files: inBoth(), alerts: [{ ...ALERT, file: path.join(other, "src/pay.js") }, { ...ALERT, file: undefined }, ALERT] });

        expect(sent()).toEqual([expect.objectContaining({ projectId: "shop", file: "src/refunds.js" })]);
        expect(kept()).toHaveLength(1);
    });
});

describe("when something goes wrong", () => {
    beforeEach(() => saveSettings({}));

    it.each(["retry", "unrecorded", "rejected"])("the API answering %s: the person still hears of it, without the admin", async (outcome) => {
        sendAlerts.mockResolvedValue(outcome);

        await session();

        expect(kept()).toEqual([expect.objectContaining({ reported: false })]);
    });

    it("an isolated person: nothing is sent, and they still hear of it", async () => {
        saveSettings({ report: false });

        await session();

        expect(sendAlerts).not.toHaveBeenCalled();
        expect(kept()).toHaveLength(1);
    });

    it("an API that answers that the project is restricted: nothing of it goes back to the machine", async () => {
        sendAlerts.mockResolvedValue("restricted");
        await session();

        expect(store.loadAlerts("shop", { owner: ownerOf(AUTH) })).toBeNull();
    });

    it("an alert that breaks never costs the memory", async () => {
        sendAlerts.mockRejectedValue(new Error("boom"));

        await session();

        expect(postIngest).toHaveBeenCalledTimes(1);
    });

    it("the distillation failing hands the session to the server, with no alert from here", async () => {
        const fallback = jest.fn(async () => true);

        await session({ answer: new Error("no subscription"), fallback });

        expect(fallback).toHaveBeenCalledTimes(1);
        expect(sendAlerts).not.toHaveBeenCalled();
    });
});
