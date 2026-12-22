"use strict";

// Sending the session alerts (hooks/session-alerts.js): what goes in the request, what each answer
// of the API means, and what waits in the local queue.

const fs = require("fs");
const os = require("os");
const path = require("path");
const { sendAlerts, reportAlerts, classificationOf, secretNotice } = require("../hooks/session-alerts");
const { createLocalStore, ownerOf } = require("../hooks/local-store");
const { translator } = require("../hooks/i18n");
const messages = require("../hooks/messages/session-alerts");

const AUTH = { url: "http://localhost:5001/", apiKey: `p4f_${"live"}_fakekey` };
const FINDING = { origin: "rule", category: "secret", severity: "high", option: "api_key", ruleId: "credential_value", field: "CLIENT_SECRET", file: null, projectId: "shop", source: "command" };
const SETTINGS = { enabled: true, report: true };
const answer = (status, body) => ({ status, ok: status < 300, json: async () => body });
const sending = (fetchImpl, extra = {}) => sendAlerts({ ...AUTH, projectId: "shop", sessionId: "s1", findings: [FINDING], fetchImpl, ...extra });

let dir;
let store;
beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "khala-session-alerts-"));
    store = createLocalStore({ baseDir: dir });
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

describe("sendAlerts", () => {
    it("sends only the fields of the contract, without the empty ones", async () => {
        const fetchImpl = jest.fn(async () => answer(201, { data: { created: 1, duplicates: 0, limited: 0 } }));

        expect(await sending(fetchImpl)).toBe("accepted");

        const [url, request] = fetchImpl.mock.calls[0];
        expect(url).toBe("http://localhost:5001/alerts/session");
        expect(JSON.parse(request.body)).toEqual({
            projectId: "shop",
            sessionId: "s1",
            findings: [{ origin: "rule", category: "secret", severity: "high", option: "api_key", ruleId: "credential_value", field: "CLIENT_SECRET" }],
        });
    });

    it("sends the line it was seen on, already masked by whoever found it", async () => {
        const fetchImpl = jest.fn(async () => answer(201, { data: { created: 1 } }));

        await sending(fetchImpl, { findings: [{ ...FINDING, seen: "CLIENT_SECRET=••••" }] });

        expect(JSON.parse(fetchImpl.mock.calls[0][1].body).findings[0].seen).toBe("CLIENT_SECRET=••••");
    });

    it("sends at most 20 findings", async () => {
        const fetchImpl = jest.fn(async () => answer(201, { data: { created: 20 } }));

        await sending(fetchImpl, { findings: Array.from({ length: 25 }, () => FINDING) });

        expect(JSON.parse(fetchImpl.mock.calls[0][1].body).findings).toHaveLength(20);
    });

    it.each([
        ["a new alert", { created: 1, duplicates: 0, limited: 0 }, "accepted"],
        ["an alert that exists", { created: 0, duplicates: 1, limited: 0 }, "accepted"],
        ["the daily limit", { created: 1, duplicates: 0, limited: 1 }, "unrecorded"],
        ["nothing recorded", { created: 0, duplicates: 0, limited: 0 }, "unrecorded"],
        ["a body it does not know", undefined, "unrecorded"],
    ])("a 2xx with %s", async (_name, data, outcome) => {
        expect(await sending(async () => answer(201, { data }))).toBe(outcome);
    });

    it.each([[500, "retry"], [429, "retry"], [401, "retry"], [400, "rejected"], [404, "rejected"]])("a %s", async (status, outcome) => {
        expect(await sending(async () => answer(status, {}))).toBe(outcome);
    });

    it("tells a restricted project apart, and an API that is down", async () => {
        const restricted = answer(404, { cause: { errors: [{ error: "PROJECT_RESTRICTED" }] } });

        expect(await sending(async () => restricted)).toBe("restricted");
        expect(await sending(async () => { throw new TypeError("fetch failed"); })).toBe("retry");
    });
});

describe("reportAlerts", () => {
    const report = (send, settings = SETTINGS) => reportAlerts({ auth: AUTH, projectId: "shop", sessionId: "s1", findings: [FINDING], settings }, { send: async () => send, store });

    it("says the admin was told only when every finding became an alert", async () => {
        expect(await report("accepted")).toBe(true);
        expect(await report("unrecorded")).toBe(false);
        expect(store.queueSize("shop")).toBe(0);
    });

    it("queues what did not go in, for this account, without the key", async () => {
        expect(await report("retry")).toBe(false);

        const kept = [];
        await store.drainQueue("shop", async (payload) => kept.push(payload) > 0, { owner: ownerOf(AUTH) });
        expect(kept).toEqual([expect.objectContaining({ type: "alerts", projectId: "shop", sessionId: "s1", findings: [expect.objectContaining({ field: "CLIENT_SECRET" })] })]);
        expect(JSON.stringify(kept)).not.toContain(AUTH.apiKey);
    });

    it("deletes what the machine kept of a project turned restricted, and sends no more", async () => {
        await report("retry");
        const send = jest.fn();

        await report("restricted");
        await reportAlerts({ auth: AUTH, projectId: "shop", sessionId: "s1", findings: [FINDING], settings: SETTINGS }, { send, store });

        expect(store.queueSize("shop")).toBe(0);
        expect(store.loadAccess("shop", { owner: ownerOf(AUTH) })).toBe("none");
        expect(send).not.toHaveBeenCalled();
    });

    it.each([["an isolated person", { enabled: true, report: false }], ["an org with the alerts off", { enabled: false, report: true }], ["no settings", null]])("sends nothing for %s", async (_name, settings) => {
        const send = jest.fn();

        expect(await reportAlerts({ auth: AUTH, projectId: "shop", sessionId: "s1", findings: [FINDING], settings }, { send, store })).toBe(false);
        expect(send).not.toHaveBeenCalled();
    });
});

describe("the texts", () => {
    it("names the category and the option as the console does, and skips what it does not know", () => {
        const t = translator(messages, { KHALA_LANG: "pt-BR" });

        expect(classificationOf({ category: "improper", option: "pornography" }, t)).toBe("Conteúdo impróprio › Pornografia");
        expect(classificationOf({ category: "personal", option: null }, t)).toBe("Vida pessoal");
        expect(classificationOf({ category: "secret", option: "toString" }, t)).toBe("Senhas e acessos");
    });

    it("does not repeat the admin sentence when it was not told", () => {
        expect(secretNotice([FINDING], { env: { KHALA_LANG: "en" } })).toBe(
            "Khala caught a secret exposed in this session. Classification: Passwords and access › Keys and tokens · high severity. CLIENT_SECRET in the output of a command. Rotate the value and take it out of the code."
        );
    });
});
