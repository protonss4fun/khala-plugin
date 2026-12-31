"use strict";

// The org's alert settings on the machine (hooks/alert-settings.js): asked at most once a day, one
// copy per account and project, private, dropped with the access.

const fs = require("fs");
const os = require("os");
const path = require("path");
const { readAlertSettings, refreshAlertSettings, mayReport, alertsOn, DEFAULT_SECRET_OPTIONS } = require("../hooks/alert-settings");
const { createLocalStore, ownerOf } = require("../hooks/local-store");
const { markRestricted } = require("../hooks/project-access");
// The same file the API tests its answer against.
const SETTINGS = require("./fixtures/session-alert-settings.json");

const AUTH = { url: "https://khala.example/api", apiKey: "key-one" };
const OTHER = { ...AUTH, apiKey: "key-two" };
const PROJECT = "my-app";
const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;

let dir;
let clock;
let deps;

beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "khala-alerts-test-"));
    clock = Date.parse("2026-12-15T12:00:00Z");
    const now = () => clock;
    deps = { store: { ...createLocalStore({ baseDir: dir, now }), ownerOf }, now, fetchImpl: jest.fn(async () => ok(SETTINGS)) };
});

afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

const ok = (body) => ({ ok: true, status: 200, json: async () => body });
const refused = (status, code) => ({ ok: false, status, json: async () => ({ cause: { errors: [{ error: code }] } }) });
const refresh = (auth = AUTH, projectId = PROJECT, env = {}, more = {}) => refreshAlertSettings(auth, projectId, env, { ...deps, ...more });
const read = (auth = AUTH, projectId = PROJECT, env = {}) => readAlertSettings(auth, projectId, env, deps);
const fileOf = (projectId = PROJECT) => path.join(dir, projectId, "alerts.json");

describe("refreshAlertSettings", () => {
    it("asks for the project with the key and keeps the answer", async () => {
        const settings = await refresh(AUTH, "a b/c");

        const [url, options] = deps.fetchImpl.mock.calls[0];
        expect(url).toBe("https://khala.example/api/alerts/session/settings?projectId=a%20b%2Fc");
        expect(options.headers["x-api-key"]).toBe("key-one");
        expect(settings).toEqual(SETTINGS);
        expect(read(AUTH, "a b/c")).toEqual(SETTINGS);
    });

    it("makes no request for the second time in a day", async () => {
        await refresh();
        clock += 23 * HOUR;

        expect(await refresh()).toEqual(SETTINGS);
        expect(deps.fetchImpl).toHaveBeenCalledTimes(1);
    });

    it("asks again after a day, or when forced", async () => {
        await refresh();
        await refresh(AUTH, PROJECT, {}, { force: true });
        clock += 25 * HOUR;
        await refresh();

        expect(deps.fetchImpl).toHaveBeenCalledTimes(3);
    });

    it("uses the copy for up to 7 days with the API down", async () => {
        await refresh();
        deps.fetchImpl = jest.fn(async () => {
            throw new Error("down");
        });

        clock += 6 * DAY;
        expect(await refresh()).toEqual(SETTINGS);
        clock += 2 * DAY;
        expect(await refresh()).toBeNull();
    });

    it("keeps the copy when the server fails or answers something else", async () => {
        await refresh();
        for (const answer of [refused(503, "X"), ok({ hello: 1 }), ok(null)]) {
            deps.fetchImpl = jest.fn(async () => answer);
            expect(await refresh(AUTH, PROJECT, {}, { force: true })).toEqual(SETTINGS);
        }
    });

    it.each([401, 403])("drops the copy when the key is refused (%i)", async (status) => {
        await refresh();
        deps.fetchImpl = jest.fn(async () => refused(status, "NO"));

        expect(await refresh(AUTH, PROJECT, {}, { force: true })).toBeNull();
        expect(read()).toBeNull();
    });

    it("drops the copy and blocks the project on 404 PROJECT_RESTRICTED", async () => {
        await refresh();
        deps.fetchImpl = jest.fn(async () => refused(404, "PROJECT_RESTRICTED"));

        expect(await refresh(AUTH, PROJECT, {}, { force: true })).toBeNull();
        expect(fs.existsSync(fileOf())).toBe(false);

        await refresh();
        expect(deps.fetchImpl).toHaveBeenCalledTimes(1);
    });

    it("an API without the route changes nothing", async () => {
        deps.fetchImpl = jest.fn(async () => ({ ok: false, status: 404, json: async () => ({}) }));

        expect(await refresh()).toBeNull();
        expect(fs.existsSync(fileOf())).toBe(false);
    });

    it("KHALA_SESSION_ALERTS=0, no credential or no project: no request", async () => {
        await refresh(AUTH, PROJECT, { KHALA_SESSION_ALERTS: "0" });
        await refresh(null);
        await refresh(AUTH, "");

        expect(deps.fetchImpl).not.toHaveBeenCalled();
    });

    it("cleans what it keeps", async () => {
        deps.fetchImpl = jest.fn(async () =>
            ok({ enabled: true, report: "yes", options: ["login", "Not An Id", 3], prompt: `a\u001b[2J‮b${"x".repeat(5)}`, lessons: [{ option: "login", file: "a\nb.js" }, null] })
        );

        expect(await refresh()).toEqual({
            enabled: true,
            report: false,
            options: ["login"],
            prompt: "abxxxxx",
            lessons: [
                { option: "login", file: "a b.js", field: "" },
                { option: "", file: "", field: "" },
            ],
        });
    });

    it("drops an instruction that is too long instead of cutting it", async () => {
        deps.fetchImpl = jest.fn(async () => ok({ ...SETTINGS, prompt: "x".repeat(20001) }));

        expect((await refresh()).prompt).toBe("");
    });
});

describe("the copy", () => {
    it("is private and never holds the key", async () => {
        await refresh();

        expect(fs.statSync(fileOf()).mode & 0o777).toBe(0o600);
        expect(fs.readFileSync(fileOf(), "utf8")).not.toContain(AUTH.apiKey);
    });

    it("does not serve another account nor another project", async () => {
        await refresh();

        expect(read(OTHER)).toBeNull();
        expect(read(AUTH, "other-app")).toBeNull();
        // Both names share a folder.
        await refresh(AUTH, "a/b");
        expect(read(AUTH, "a_b")).toBeNull();
    });

    it("counts as empty when corrupted", async () => {
        await refresh();
        fs.writeFileSync(fileOf(), "{ broken");

        expect(read()).toBeNull();
        expect(await refresh()).toEqual(SETTINGS);
    });

    it("goes when the account loses the project, and the other account keeps its own", async () => {
        await refresh();
        await refresh(OTHER);

        markRestricted(PROJECT, { ...AUTH, store: deps.store });

        expect(read()).toBeNull();
        expect(read(OTHER)).toEqual(SETTINGS);
    });
});

describe("on or off", () => {
    it("is off without a copy and follows the org with one", () => {
        expect(alertsOn(null, {})).toBe(false);
        expect(alertsOn({ enabled: false }, {})).toBe(false);
        expect(alertsOn({ enabled: true }, {})).toBe(true);
    });

    it("the machine's variable wins", () => {
        expect(alertsOn({ enabled: true }, { KHALA_SESSION_ALERTS: "0" })).toBe(false);
        expect(alertsOn({ enabled: false }, { KHALA_SESSION_ALERTS: "1" })).toBe(true);
    });

    it("KHALA_SESSION_ALERTS=1 with no copy: the default secret options, and nothing is sent", () => {
        const settings = read(AUTH, PROJECT, { KHALA_SESSION_ALERTS: "1" });

        expect(settings).toEqual({ enabled: true, report: false, options: [...DEFAULT_SECRET_OPTIONS], prompt: "", lessons: [] });
        expect(DEFAULT_SECRET_OPTIONS).toEqual(["login", "api_key", "database", "credential_link", "cloud", "certificate"]);
    });
});

describe("mayReport", () => {
    it.each([true, false])("is what the API said of this person (%p)", async (report) => {
        deps.fetchImpl = jest.fn(async () => ok({ ...SETTINGS, report }));
        await refresh();

        expect(mayReport(AUTH, PROJECT, deps)).toBe(report);
        expect(deps.fetchImpl).toHaveBeenCalledTimes(1);
    });

    it("is null with no copy, for another account and with a copy too old", async () => {
        const before = mayReport(AUTH, PROJECT, deps);
        await refresh();
        const otherAccount = mayReport(OTHER, PROJECT, deps);
        clock += 8 * DAY;

        expect([before, otherAccount, mayReport(AUTH, PROJECT, deps)]).toEqual([null, null, null]);
    });
});
