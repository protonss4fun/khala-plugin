"use strict";

// The guard, end to end on this machine: what goes to the model, what waits, and what an approval is worth.
const fs = require("fs");
const barState = require("../hooks/bar-state");
const { run } = require("../hooks/quota-guard");
const Ledger = require("../hooks/quota-ledger");
const { sentPath } = require("../hooks/session-usage");
const { ensurePrivateTmpDir } = require("../hooks/private-tmp");
const { AUTH, PROJECT, NOW, policyWith, world, khala } = require("./quota-kit");

const OPUS = "claude-opus-5-6";
const MINUTE = 60 * 1000;
let home;
let server;
let sessionId;
let count = 0;

beforeEach(() => {
    home = world();
    server = khala();
    sessionId = `quota-session-${(count += 1)}`;
    home.watch(sessionId);
    home.savePolicy(policyWith({ builder: { taskCap: 100 } }));
});
afterEach(() => home.clean());

const deps = (over = {}) => ({ fetchImpl: server.fetchImpl, now: NOW, ...over });
const step = (over = {}) => ({ sessionId, root: "/work/shop", model: OPUS, turnId: "t1", index: 0, prompt: "fix the login", ...over });
/** US$ of output on Opus 5.6 ($20 per million). */
const dollars = (usd) => ({ input_tokens: 0, output_tokens: usd * 50_000, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 });
const check = (event, over) => run("check", step(event), home.env, deps(over));
const record = (usd, event = {}, over = {}) => run("record", { ...step(event), usage: dollars(usd), toolUses: [], ...event }, home.env, deps(over));
const decide = (ask, answer, event) => run("decide", { ...step(event), held: ask.held, decisionId: ask.decisionId, ...answer }, home.env, deps());

describe("the cap of the task", () => {
    test("under the cap, the request goes and nothing leaves the machine", async () => {
        await record(0.5);
        expect(await check()).toEqual({ go: true });
        expect(server.requests).toEqual([]);
    });

    test("at the cap it stops, saying the spending, the cap, the exact request and what it expects", async () => {
        await record(1);
        const { go, text, ask } = await check();
        expect(go).toBe(false);
        expect(text).toBe("Paused: Build reached the cap of this task: US$ 1.00 of US$ 1.00. Nothing was sent to the model. Send the same request again to decide.");
        expect(ask.question).toBe("Build reached the cap of this task: US$ 1.00 of US$ 1.00. Next: “fix the login”. Expected cost: not known yet. Approve US$ 0.50 more?");
        expect(ask.options).toEqual(["Approve US$ 0.50", "Keep it paused"]);
        expect(server.decisions[0]).toMatchObject({ kind: "task_cap", role: "builder", unit: "usd_cents", cap: 100, spent: 100, extra: 50, command: "fix the login", projectId: PROJECT });
    });

    test("approved: it goes on, up to the new cap, and the approval is spent", async () => {
        await record(1);
        const { ask } = await check();
        expect(await decide(ask, { isApproved: true })).toEqual({ go: true });
        expect(server.decisions[0].status).toBe("used");
        expect(await check()).toMatchObject({ go: true });
        await record(0.5);
        const again = await check();
        expect(again.go).toBe(false);
        expect(server.decisions).toHaveLength(2);
    });

    test("denied: it stays paused", async () => {
        await record(1);
        const { ask } = await check();
        const { go, text } = await decide(ask, { isApproved: false });
        expect(go).toBe(false);
        expect(text).toContain("You kept it paused.");
        expect((await check()).go).toBe(false);
    });

    test("approved somewhere else: the same request goes, another one does not", async () => {
        await record(1);
        await check();
        server.approve();
        expect((await check({ turnId: "t2", prompt: "fix the login and the signup" })).go).toBe(false);
        expect(server.decisions[0].status).toBe("approved");
        expect(await check({ turnId: "t3" })).toMatchObject({ go: true });
        expect(server.decisions[0].status).toBe("used");
    });

    test("an approval Khala refuses to spend (expired, already used) opens nothing", async () => {
        await record(1);
        const { ask } = await check();
        server.decisions[0].status = "used";
        const { go, text } = await decide(ask, { isApproved: true });
        expect(go).toBe(false);
        expect(text).toContain("did not accept");
        expect((await check()).go).toBe(false);
    });

    test("an approval of another kind opens nothing", async () => {
        await record(1);
        await check();
        server.approve();
        const honest = server.fetchImpl;
        server.fetchImpl = async (url, init) => {
            const response = await honest(url, init);
            return /consume/.test(url) ? { ...response, json: async () => ({ ...(await response.json()), kind: "day_cap" }) } : response;
        };
        expect((await check()).go).toBe(false);
    });

    test("a subagent spends from its own role, and only that role stops", async () => {
        home.savePolicy(policyWith({ light: { taskCap: 100 } }));
        await record(1, { agentId: "a1", agentType: "Explore", turnId: "s1", prompt: "find it" });
        const agent = await check({ agentId: "a1", agentType: "Explore", turnId: "s1", index: 1 });
        expect(agent.go).toBe(false);
        expect(agent.text).toContain("Light work reached the cap");
        expect(await check()).toEqual({ go: true });
    });

    test("a summary waits with the work, with no question", async () => {
        await record(1);
        const { go, ask } = await run("check", { sessionId, model: OPUS, isCompact: true }, home.env, deps());
        expect(go).toBe(false);
        expect(ask).toBeUndefined();
        expect(server.decisions).toHaveLength(0);
    });

    test("what a summary spends counts, on the model of the last request", async () => {
        await record(0.5);
        await run("record", { sessionId, model: "", isCompact: true, usage: dollars(0.5) }, home.env, deps());
        expect((await check()).go).toBe(false);
    });

    test("a request never sends a secret to Khala", async () => {
        const secret = `ghp_${"a1B2".repeat(9)}`;
        await record(1, { prompt: `use ${secret}` });
        const { ask } = await check();
        expect(JSON.stringify(server.requests)).not.toContain(secret);
        expect(ask.question).not.toContain(secret);
    });

    test("80% is said once", async () => {
        await record(0.8);
        expect((await check()).notice).toBe("Build is at US$ 0.80 of US$ 1.00 in this task.");
        expect((await check()).notice).toBeUndefined();
    });

    test("the 80% notice can be turned off", async () => {
        home.savePolicy(policyWith({ builder: { taskCap: 100 } }, { cap_80: false }));
        await record(0.8);
        expect((await check()).notice).toBeUndefined();
    });

    test("a cap in tokens", async () => {
        home.savePolicy(policyWith({ builder: { taskCap: 1000, capUnit: "tokens" } }));
        await record(0.02, { model: "some-model" });
        expect((await check({ model: "some-model" })).text).toContain("1,000 tokens of 1,000 tokens");
    });
});

describe("the policy changes during the task", () => {
    test("a higher cap does not free the work that is stopped", async () => {
        await record(1);
        expect((await check()).go).toBe(false);
        home.savePolicy(policyWith({ builder: { taskCap: 900 } }));
        expect((await check()).go).toBe(false);
    });

    test("a lower cap counts at once", async () => {
        await record(0.5);
        expect((await check()).go).toBe(true);
        home.savePolicy(policyWith({ builder: { taskCap: 40 } }));
        expect((await check()).go).toBe(false);
    });

    test("the first request of a turn brings an old copy up to date", async () => {
        await record(0.5);
        home.savePolicy(policyWith({ builder: { taskCap: 100 } }), NOW - 11 * MINUTE);
        server.policy = policyWith({ builder: { taskCap: 40 } });
        expect((await check({ index: 1 })).go).toBe(true);
        expect((await check({ index: 0 })).go).toBe(false);
    });

    test("a policy older than seven days does nothing, and says so", async () => {
        await record(1);
        home.savePolicy(policyWith({ builder: { taskCap: 100 } }), NOW - 8 * 24 * 60 * MINUTE);
        server.down = true;
        expect(await check()).toEqual({ go: true, notice: expect.stringContaining("more than 7 days old") });
    });

    test("a policy that is off, or none, stops nothing", async () => {
        await record(1);
        home.savePolicy({ ...policyWith({ builder: { taskCap: 100 } }), enabled: false });
        expect(await check()).toEqual({ go: true });
    });
});

describe("the cap of the day", () => {
    beforeEach(() => home.savePolicy(policyWith({ builder: { dayCap: 1000 } })));
    const cost = (usd, role = "builder") => ({ role, costNanoUsd: String(usd * 1e9), inputTokens: "10" });

    test("adds the server's total to what this machine spent after it", async () => {
        server.costs = [cost(9)];
        expect((await check()).go).toBe(true);
        await record(1, {}, { now: NOW + MINUTE });
        const { go, text, ask } = await check({ index: 1 }, { now: NOW + 2 * MINUTE });
        expect(go).toBe(false);
        expect(text).toContain("your cap of the day in this project: US$ 10.00 of US$ 10.00");
        expect(ask.held.kind).toBe("day_cap");
    });

    test("the day turns at midnight in São Paulo, not at 21:00", async () => {
        home.watch("another");
        const at = (time) => ({ now: Date.parse(time) });
        server.policy = policyWith({ builder: { dayCap: 1000 } });
        await record(10, {}, at("2027-01-04T23:00:00.000Z"));
        expect((await check({ sessionId: "another" }, at("2027-01-05T02:59:00.000Z"))).go).toBe(false);
        expect(server.requests.find(({ url }) => url.includes("/quota/costs")).url).toContain("from=2027-01-04&to=2027-01-04");
        expect((await check({ sessionId: "another" }, at("2027-01-05T03:00:00.000Z"))).go).toBe(true);
    });

    test("does not count twice what the session already reported", async () => {
        await record(5);
        ensurePrivateTmpDir();
        fs.writeFileSync(sentPath(sessionId), "");
        fs.utimesSync(sentPath(sessionId), new Date(NOW + MINUTE), new Date(NOW + MINUTE));
        server.costs = [cost(5)];
        await check({}, { now: NOW + 2 * MINUTE });
        const day = Ledger.readDay(AUTH, PROJECT, "2027-01-04", home.env);
        expect(Ledger.spentToday(day, "builder").nano).toBe(5e9);
        fs.rmSync(sentPath(sessionId));
    });

    test("a request added to a row after the report is not taken as reported", async () => {
        await record(1);
        ensurePrivateTmpDir();
        fs.writeFileSync(sentPath(sessionId), "");
        fs.utimesSync(sentPath(sessionId), new Date(NOW + 20_000), new Date(NOW + 20_000));
        await record(1, { index: 1 }, { now: NOW + 40_000 });
        server.costs = [cost(1)];
        await check({}, { now: NOW + MINUTE });
        expect(Ledger.spentToday(Ledger.readDay(AUTH, PROJECT, "2027-01-04", home.env), "builder").nano).toBeGreaterThanOrEqual(2e9);
        fs.rmSync(sentPath(sessionId));
    });

    test("with Khala out, only one request a minute waits for its total", async () => {
        server.down = true;
        for (const seconds of [0, 10, 20]) await check({}, { now: NOW + seconds * 1000 });
        expect(server.requests).toHaveLength(1);
        await check({}, { now: NOW + 2 * MINUTE });
        expect(server.requests).toHaveLength(2);
    });

    test("work without a role on the server counts for the builder, as on this machine", async () => {
        server.costs = [cost(6), cost(4, null)];
        expect((await check()).go).toBe(false);
    });

    test("a member cannot answer: it waits in the queue for someone who can", async () => {
        server.costs = [cost(10)];
        server.canResolve = false;
        const { go, text, ask } = await check();
        expect(go).toBe(false);
        expect(ask).toBeUndefined();
        expect(text).toContain("A maintainer or an administrator has to approve it");
        server.approve();
        expect(await check()).toMatchObject({ go: true });
    });

    test("with Khala out, nobody approves the day", async () => {
        await record(10);
        server.down = true;
        const { go, text, ask } = await check();
        expect([go, ask]).toEqual([false, undefined]);
        expect(text).toContain("this approval needs it");
    });

    test("the server's total is asked for once in five minutes", async () => {
        await check();
        await check({ index: 1 });
        expect(server.requests.filter(({ url }) => url.includes("/quota/costs"))).toHaveLength(1);
    });
});

describe("without Khala", () => {
    test("the person still answers for their own task", async () => {
        await record(1);
        server.down = true;
        const { ask } = await check();
        expect(ask.decisionId).toBeNull();
        expect(await decide(ask, { isApproved: true })).toEqual({ go: true });
        expect(await check()).toMatchObject({ go: true });
    });

    test.each([
        [429, "Too many requests"],
        [403, "did not accept"],
    ])("a refusal (%s) is not an absence: it stays paused", async (status, text) => {
        await record(1);
        server.refuse = status;
        const verdict = await check();
        expect(verdict.go).toBe(false);
        expect(verdict.ask).toBeUndefined();
        expect(verdict.text).toContain(text);
    });
});

describe("the wrong model for the work", () => {
    const code = [{ name: "Edit", input: { file_path: "a.js" } }];

    test("heavy work on an economy model stops at the next request, and a yes is worth this turn only", async () => {
        home.savePolicy(policyWith({}));
        const haiku = { model: "claude-haiku-5-5" };
        expect((await check(haiku)).go).toBe(true);
        await record(0.01, { ...haiku, toolUses: code });
        const { go, ask } = await check({ ...haiku, index: 1 });
        expect(go).toBe(false);
        expect(ask.question).toBe("Build is heavy work, and claude-haiku-5-5 is an economy model. Next: “fix the login”. Go on this once?");
        expect(await decide(ask, { isApproved: true }, haiku)).toEqual({ go: true });
        expect((await check({ ...haiku, index: 2 })).go).toBe(true);
        await record(0.01, { ...haiku, turnId: "t2", toolUses: code });
        expect((await check({ ...haiku, turnId: "t2", index: 1 })).go).toBe(false);
    });

    test("a reviewer on the model that built", async () => {
        home.savePolicy(policyWith({ builder: { model: OPUS } }));
        const { go, ask } = await check({ agentId: "r1", agentType: "team:code-reviewer", turnId: "s1", prompt: "review it" });
        expect(go).toBe(false);
        expect(ask.held.kind).toBe("same_model");
    });
});

describe("a reason asked for", () => {
    test("no button approves: the text the person writes does, and it is kept", async () => {
        home.savePolicy(policyWith({ builder: { taskCap: 100 } }, { approval_reason: true }));
        await record(1);
        const { ask } = await check();
        expect(ask.approve).toBeNull();
        expect(ask.options).toEqual(["Keep it paused", "Decide later"]);
        await decide(ask, { isApproved: true, reason: "release today" });
        expect(server.decisions[0].reason).toBe("release today");
    });
});

describe("the role of the main conversation", () => {
    beforeEach(() => home.savePolicy(policyWith({ builder: { taskCap: 100 }, light: { taskCap: 1000 }, planner: { taskCap: 1000 } })));

    test("a turn that only read goes to light work", async () => {
        await record(0.6, { toolUses: [{ name: "Grep", input: {} }] });
        await record(0.6, { turnId: "t2", toolUses: [{ name: "Read", input: {} }] });
        expect((await check({ turnId: "t3" })).go).toBe(true);
    });

    test("a turn that ends up changing code takes all of its spending to the builder", async () => {
        await record(0.6, { toolUses: [{ name: "Read", input: {} }] });
        await record(0.6, { index: 1, toolUses: [{ name: "Edit", input: { file_path: "a.js" } }] });
        expect((await check({ index: 2 })).go).toBe(false);
    });

    test("an approved plan closes its stretch: what follows is other work", async () => {
        await record(0.9, { toolUses: [{ name: "ExitPlanMode", input: {} }] });
        await record(0.2, { index: 1, toolUses: [{ name: "Write", input: { file_path: "a.js" } }] });
        const { totals, open } = Ledger.readSession(sessionId, home.env);
        expect(totals.planner.nano).toBe(9e8);
        expect(open.nano).toBe(2e8);
    });
});

describe("the model of a subagent", () => {
    const route = (agentType) => run("route", { sessionId, agentType }, home.env, deps());

    test("comes from its role; a type that says nothing keeps the session's", async () => {
        home.savePolicy(policyWith({ light: { model: "claude-haiku-5-5" }, builder: { model: OPUS } }));
        expect(await route("Explore")).toEqual({ model: "claude-haiku-5-5" });
        expect(await route("Plan")).toEqual({});
        expect(await route("general-purpose")).toEqual({});
    });
});

describe("the files", () => {
    test("are private, and a damaged one stops the work instead of forgetting the spending", async () => {
        await record(1);
        const file = Ledger.sessionPath(sessionId, home.env);
        expect(fs.statSync(file).mode & 0o777).toBe(0o600);
        fs.writeFileSync(file, "{");
        await expect(check()).rejects.toThrow();
    });

    test("old ones go", async () => {
        await record(1);
        const file = Ledger.sessionPath(sessionId, home.env);
        Ledger.prune(home.env, Date.now());
        expect(fs.existsSync(file)).toBe(true);
        Ledger.prune(home.env, Date.now() + 36 * 24 * 60 * MINUTE);
        expect(fs.existsSync(file)).toBe(false);
    });

    test("without a credential there is nothing to guard; with no project the check failed, and it pauses", async () => {
        expect(await run("check", step(), { ...home.env, KHALA_API_KEY: "" }, deps())).toEqual({ go: true });
        barState.recordQuota("no-project", true);
        await expect(run("check", step({ sessionId: "no-project" }), home.env, deps())).rejects.toThrow("project is unknown");
    });
});

describe("what is written down", () => {
    test("a record sent again after half of it was written counts once", async () => {
        const full = Ledger.dayPath(AUTH, PROJECT, "2027-01-04", home.env);
        fs.mkdirSync(full, { recursive: true });
        await expect(record(0.6, { recordId: "r1" })).rejects.toThrow();
        fs.rmdirSync(full);
        await record(0.6, { recordId: "r1" });
        await record(0.6, { recordId: "r1" });
        expect((await check()).go).toBe(true);
        expect(Ledger.readDay(AUTH, PROJECT, "2027-01-04", home.env).rows).toMatchObject([{ nano: 6e8 }]);
    });

    test("the text of a request is kept masked and cut, and a change after the cut is still another request", async () => {
        const token = `ghp_${"a1B2".repeat(9)}`;
        const prompt = `use ${token} ${"x".repeat(3000)}`;
        await record(1, { prompt });
        await check({ prompt });
        await check({ prompt: `${prompt}!`, turnId: "t2" });
        const text = fs.readFileSync(Ledger.sessionPath(sessionId, home.env), "utf8");
        expect(text).not.toContain(token);
        expect(text.length).toBeLessThan(4000);
        expect(server.decisions).toHaveLength(2);
        expect(server.decisions[0].command).toBe(server.decisions[1].command);
    });

    test("keeps the newest subagents only", async () => {
        for (let i = 0; i < Ledger.MAX_AGENTS + 5; i += 1) await record(0.0001, { agentId: `a${i}`, agentType: "Explore" });
        const { agents } = Ledger.readSession(sessionId, home.env);
        expect(Object.keys(agents)).toHaveLength(Ledger.MAX_AGENTS);
        expect(agents[`a${Ledger.MAX_AGENTS + 4}`]).toBeDefined();
    });
});

describe("the account", () => {
    test("goes in the fingerprint and to Khala as a code, never as it is", async () => {
        const { noteAccount } = require("../hooks/usage-account");
        noteAccount(sessionId, home.env, AUTH, { isOn: () => true, account: () => "fingerprint", now: NOW });
        const honest = server.fetchImpl;
        server.fetchImpl = async (url, init) =>
            url.endsWith("/me") ? { ok: true, json: async () => ({ tenantId: "11111111-1111-4111-8111-111111111111" }) } : honest(url, init);
        await record(1);
        await check();
        expect(server.decisions[0].account).toMatch(/^[0-9a-f]{32}$/);
    });
});
