"use strict";

// The smart quota at the session start, and the partial pause of a Claude Code that runs no module.
const fs = require("fs");
const barState = require("../hooks/bar-state");
const { startQuota } = require("../hooks/quota-start");
const { policyPath, readPolicy, refreshPolicy } = require("../hooks/quota-policy");
const quotaPrompt = require("../hooks/quota-prompt");
const guard = require("../hooks/quota-guard");
const Ledger = require("../hooks/quota-ledger");
const usage = require("../hooks/session-usage");
const { AUTH, PROJECT, NOW, policyWith, world, khala, answer, refusal } = require("./quota-kit");

const DAY = 24 * 60 * 60 * 1000;
let home;
let server;
let sessionId;
let count = 0;

beforeEach(() => {
    home = world();
    server = khala({ policy: policyWith({ builder: { taskCap: 100 } }) });
    sessionId = `quota-start-${(count += 1)}`;
});
afterEach(() => home.clean());

const start = (over = {}) => startQuota({ auth: AUTH, projectId: PROJECT, sessionId, ...over }, home.env, { fetchImpl: server.fetchImpl, now: Date.now() });
const isWatched = () => barState.load(sessionId).quota === true;

describe("the session start", () => {
    test("brings the policy, keeps it private and marks the session", async () => {
        expect(await start()).toBe("");
        expect(isWatched()).toBe(true);
        const file = policyPath(AUTH, PROJECT, home.env);
        expect(fs.statSync(file).mode & 0o777).toBe(0o600);
        expect(fs.readFileSync(file, "utf8")).not.toContain(AUTH.apiKey);
    });

    test("with the smart quota off it asks nothing and takes the mark off", async () => {
        await start();
        server.requests.length = 0;
        home.env.KHALA_SMART_QUOTA = "0";
        await start();
        expect(isWatched()).toBe(false);
        expect(server.requests).toEqual([]);
    });

    test("turned off on the server: the copy goes", async () => {
        await start();
        server.policy = null;
        await start();
        expect(isWatched()).toBe(false);
        expect(fs.existsSync(policyPath(AUTH, PROJECT, home.env))).toBe(false);
    });

    test("with Khala out, the copy counts for seven days, and then the person is told", async () => {
        server.down = true;
        home.savePolicy(server.policy, Date.now() - 6 * DAY);
        expect(await start()).toBe("");
        expect(isWatched()).toBe(true);
        home.savePolicy(server.policy, Date.now() - 8 * DAY);
        expect(await start()).toContain("more than 7 days old");
        expect(isWatched()).toBe(false);
    });

    test("no project, no quota", async () => {
        await start({ projectId: null });
        expect(isWatched()).toBe(false);
    });

    test("never breaks the start", async () => {
        const broken = { recordQuota: () => { throw new Error("disk"); } };
        expect(await startQuota({ auth: AUTH, projectId: PROJECT, sessionId }, home.env, { fetchImpl: server.fetchImpl, state: broken })).toBe("");
    });
});

describe("a session left open", () => {
    test("keeps its mark for 35 days, not 7", () => {
        const dir = `${home.dir}/bar`;
        barState.recordProject("idle", PROJECT, { dir });
        barState.recordQuota("idle", true, { dir });
        barState.recordProject("plain", PROJECT, { dir });
        barState.prune({ dir, now: () => Date.now() + 10 * DAY });
        expect(barState.load("idle", { dir }).quota).toBe(true);
        expect(barState.load("plain", { dir }).projectId).toBeNull();
        barState.prune({ dir, now: () => Date.now() + 36 * DAY });
        expect(barState.load("idle", { dir }).projectId).toBeNull();
    });
});

describe("the report the cap of the day trusts", () => {
    const bucket = { day: "2027-01-04", model: "claude-opus-5-6", inputTokens: 1, cacheWrite5mTokens: 0, cacheWrite1hTokens: 0, cacheReadTokens: 0, outputTokens: 1, requests: 1 };
    const report = (outcome) =>
        usage.report(JSON.stringify({ session_id: sessionId, transcript_path: "/t.jsonl", cwd: home.dir }), { ...home.env, KHALA_PROJECT: PROJECT }, {
            tmpDir: home.dir,
            isOn: (name) => name === "smartQuota",
            accountCodes: async () => () => null,
            readUsage: async () => ({ buckets: [bucket], roles: [{ buckets: [bucket] }] }),
            postUsage: async () => ({ outcome, reason: "x", ms: 1, byRole: outcome === "recorded" }),
            audit: () => {},
        });

    test("is marked only after Khala took it", async () => {
        await report("failed");
        expect(fs.existsSync(usage.sentPath(sessionId, home.dir))).toBe(false);
        const before = Date.now();
        await report("recorded");
        expect(fs.statSync(usage.sentPath(sessionId, home.dir)).mtimeMs).toBeGreaterThanOrEqual(before - 1);
    });
});

describe("the copy of the policy", () => {
    test("is of one account and one project", async () => {
        await start();
        expect(readPolicy(AUTH, PROJECT, home.env)).not.toBeNull();
        expect(readPolicy({ ...AUTH, apiKey: "p4f_live_other" }, PROJECT, home.env)).toBeNull();
        expect(readPolicy(AUTH, "other", home.env)).toBeNull();
    });

    test("an answer of another contract, or an error, leaves it as it was", async () => {
        await start();
        for (const body of [answer(200, { contract: "quota/9", enabled: true }), answer(500, {}), answer(404, {})]) {
            expect(await refreshPolicy(AUTH, PROJECT, home.env, { fetchImpl: async () => body })).toBe("failed");
        }
        expect(readPolicy(AUTH, PROJECT, home.env)).not.toBeNull();
    });

    test("a copy saved a moment after the clock was read counts", async () => {
        const before = Date.now() - 50;
        await start();
        expect(readPolicy(AUTH, PROJECT, home.env, before)).not.toBeNull();
        expect(readPolicy(AUTH, PROJECT, home.env, before - DAY)).toBeNull();
    });

    test("losing access to the project deletes it", async () => {
        await start();
        const restricted = answer(404, refusal("PROJECT_RESTRICTED"));
        await refreshPolicy(AUTH, PROJECT, home.env, { fetchImpl: async () => restricted });
        expect(readPolicy(AUTH, PROJECT, home.env)).toBeNull();
    });
});

describe("the partial pause, with no module", () => {
    const spentSoFar = (usd, activity) => async () => ({
        roles: [{ ...(activity ? { activity } : {}), buckets: [{ model: "claude-opus-5-6", inputTokens: 0, cacheWrite5mTokens: 0, cacheWrite1hTokens: 0, cacheReadTokens: 0, outputTokens: usd * 50_000 }] }],
    });
    const event = (over = {}) => ({ session_id: sessionId, transcript_path: "/t.jsonl", hook_event_name: "UserPromptSubmit", prompt: "go", ...over });
    const at = (minutes) => NOW + minutes * 60_000;
    const check = (read, minutes, over) => quotaPrompt.check(event(over), home.env, { read, now: at(minutes), fetchImpl: server.fetchImpl });

    beforeEach(() => {
        home.savePolicy(policyWith({ builder: { taskCap: 100 } }));
        home.watch(sessionId);
    });

    test("counts from the first time it sees the session, and stops at the cap", async () => {
        expect(await check(spentSoFar(5), 0)).toBeNull();
        expect(await check(spentSoFar(5.9), 1)).toBeNull();
        expect(await check(spentSoFar(6), 2)).toMatchObject({ kind: "task_cap", role: "builder", spent: 100 });
    });

    test("looks at the role of the tool", async () => {
        await check(spentSoFar(0), 0);
        const tool = (tool_name) => ({ hook_event_name: "PreToolUse", tool_name, tool_input: { file_path: "a.js" } });
        expect(await check(spentSoFar(2), 1, tool("Grep"))).toBeNull();
        expect(await check(spentSoFar(2), 2, tool("Edit"))).toMatchObject({ role: "builder" });
    });

    test("the cap of the day counts what this session spent", async () => {
        home.savePolicy(policyWith({ builder: { dayCap: 100 } }));
        await check(spentSoFar(0), 0);
        expect(await check(spentSoFar(1), 1)).toMatchObject({ kind: "day_cap" });
    });

    test("the cap of the day adds up the sessions that ran with no module", async () => {
        home.savePolicy(policyWith({ builder: { dayCap: 100 } }));
        const other = `${sessionId}-b`;
        home.watch(other);
        const inOther = { session_id: other };
        await check(spentSoFar(0), 0);
        await check(spentSoFar(0), 0, inOther);
        expect(await check(spentSoFar(0.6), 1)).toBeNull();
        expect(await check(spentSoFar(0.6), 1)).toBeNull();
        expect(await check(spentSoFar(0.6), 2, inOther)).toMatchObject({ kind: "day_cap", spent: 120 });
    });

    test("a turn that turned out to be other work leaves the role it was counted in", async () => {
        home.savePolicy(policyWith({ builder: { dayCap: 100 }, light: { dayCap: 1000 } }));
        await check(spentSoFar(0), 0);
        await check(spentSoFar(0.9), 1);
        await check(spentSoFar(0.9, "search"), 2);
        const day = Ledger.readDay(AUTH, PROJECT, "2027-01-04", home.env);
        expect(Ledger.spentToday(day, "builder").nano).toBe(0);
        expect(Ledger.spentToday(day, "light").nano).toBe(9e8);
    });

    test("the cap of the day counts what Khala knows of other machines", async () => {
        home.savePolicy(policyWith({ builder: { dayCap: 100 } }));
        server.costs = [{ role: "builder", costNanoUsd: "1000000000" }];
        expect(await check(spentSoFar(0), 0)).toMatchObject({ kind: "day_cap" });
    });

    test("leaves at once when the module is there", async () => {
        const request = { sessionId, model: "claude-opus-5-6", turnId: "t1", index: 0, prompt: "go" };
        await guard.run("check", request, home.env, { fetchImpl: server.fetchImpl, now: NOW });
        const read = jest.fn();
        expect(await check(read, 1)).toBeNull();
        expect(read).not.toHaveBeenCalled();
    });

    test("what was spent with no module still counts when the module comes back", async () => {
        await check(spentSoFar(0), 0);
        await check(spentSoFar(0.9), 1);
        const request = { sessionId, model: "claude-opus-5-6", turnId: "t1", index: 0, prompt: "go" };
        const { notice } = await guard.run("check", request, home.env, { fetchImpl: server.fetchImpl, now: at(2) });
        expect(notice).toContain("US$ 0.90 of US$ 1.00");
    });

    test("a session start asks the module to show up again", async () => {
        const request = { sessionId, model: "claude-opus-5-6", turnId: "t1", index: 0, prompt: "go" };
        await guard.run("check", request, home.env, { fetchImpl: server.fetchImpl, now: NOW });
        await start();
        const read = jest.fn(spentSoFar(0));
        await check(read, 1);
        expect(read).toHaveBeenCalled();
    });

    test("prints what stops a prompt, and what ends the turn at a tool", async () => {
        await check(spentSoFar(0), 0);
        const said = async (over) => {
            const out = { write: jest.fn() };
            await quotaPrompt.main(home.env, { out, read: spentSoFar(1), now: at(1), readStdin: async () => JSON.stringify(event(over)) });
            return JSON.parse(out.write.mock.calls[0][0]);
        };
        expect(await said()).toEqual({ decision: "block", reason: expect.stringContaining("Go on in a new session") });
        expect(await said({ hook_event_name: "PreToolUse", tool_name: "Bash", tool_input: {} })).toMatchObject({ continue: false, hookSpecificOutput: { permissionDecision: "deny" } });
    });

    test("in a session nobody watches it reads nothing", async () => {
        barState.recordQuota(sessionId, false);
        const read = jest.fn();
        await quotaPrompt.main(home.env, { read, readStdin: async () => JSON.stringify(event()) });
        await quotaPrompt.main(home.env, { read, readStdin: async () => "not json" });
        expect(read).not.toHaveBeenCalled();
    });
});
