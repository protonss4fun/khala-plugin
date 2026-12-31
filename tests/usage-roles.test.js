"use strict";

// Tests for the usage split by role, activity and account (rule 05, AAA). What is pinned: the split has
// the same requests as the totals, a request is never guessed into a role, the account never leaves the
// machine by its id or name, and nothing is read or sent unless the org (or the machine) turns it on.

const fs = require("fs");
const os = require("os");
const path = require("path");

const usage = require("../hooks/session-usage");
const promptContext = require("../hooks/prompt-context");
const settings = require("../hooks/memory-settings");
const roles = require("../hooks/usage-roles");
const account = require("../hooks/usage-account");

const NOW = Date.parse("2026-12-03T15:00:00Z");
const DAY = "2026-12-03";
const ACCOUNT_A = "11111111-1111-4111-8111-111111111111";
const ACCOUNT_B = "22222222-2222-4222-8222-222222222222";
const ORG = "33333333-3333-4333-8333-333333333333";
const OTHER_ORG = "44444444-4444-4444-8444-444444444444";
const AUTH = { url: "http://localhost:5001", apiKey: "k-test" };
const METERS = ["inputTokens", "cacheWrite5mTokens", "cacheWrite1hTokens", "cacheReadTokens", "outputTokens", "requests"];

let dir;
let seq = 0;
beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "khala-roles-"));
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

const prompt = (over = {}) => JSON.stringify({ type: "user", sessionId: "s1", timestamp: `${DAY}T10:00:00.000Z`, promptId: `p${(seq += 1)}`, message: { role: "user", content: "SECRET PROMPT" }, ...over });
const tool = (name, input = {}) => ({ type: "tool_use", id: "t", name, input });

function answer({ tools = [], id, model = "claude-opus-5-6", output = 10, ts = `${DAY}T10:01:00.000Z`, ...over } = {}) {
    seq += 1;
    return JSON.stringify({ type: "assistant", sessionId: "s1", timestamp: ts, message: { id: id || `m${seq}`, model, content: tools, usage: { input_tokens: 1, output_tokens: output } }, ...over });
}

const limit = (over = {}) => JSON.stringify({ type: "assistant", sessionId: "s1", uuid: `u${(seq += 1)}`, timestamp: `${DAY}T10:02:00.000Z`, isApiErrorMessage: true, error: "rate_limit", message: { id: `e${seq}`, model: "<synthetic>", content: [], usage: { input_tokens: 0, output_tokens: 0 } }, ...over });

const refusal = (text) => limit({ message: { id: `e${(seq += 1)}`, model: "<synthetic>", content: [{ type: "text", text }] } });

/** Writes the session's transcript and its subagents' (`{ id: { type, lines } }`), and reads the usage. */
function read(lines, { agents = {}, ...opts } = {}) {
    const file = path.join(dir, "s1.jsonl");
    fs.writeFileSync(file, lines.join("\n"));
    const sub = path.join(dir, "s1", "subagents");
    fs.mkdirSync(sub, { recursive: true });
    for (const [id, { type, lines: own }] of Object.entries(agents)) {
        fs.writeFileSync(path.join(sub, `agent-${id}.jsonl`), own.join("\n"));
        if (type) fs.writeFileSync(path.join(sub, `agent-${id}.meta.json`), JSON.stringify({ agentType: type }));
    }
    return usage.readUsage(file, "s1", { byRole: {}, now: NOW, ...opts });
}

const byActivity = (list) => Object.fromEntries(list.map((entry) => [entry.activity || "none", entry.buckets.reduce((sum, b) => sum + b.outputTokens, 0)]));
const sumOf = (buckets) => METERS.map((name) => buckets.reduce((sum, bucket) => sum + bucket[name], 0));

describe("usage-roles — the day", () => {
    it("counts in the day of São Paulo, which turns at 03:00 UTC, while the totals keep the UTC day", async () => {
        // Arrange: 23:59 of the 2nd and 00:00 of the 3rd in São Paulo, both on the 3rd in UTC
        const lines = [
            prompt(), answer({ ts: `${DAY}T02:59:59.000Z`, output: 40 }), limit({ timestamp: `${DAY}T02:59:59.000Z` }), answer({ ts: `${DAY}T03:00:00.000Z`, output: 5 }),
        ];

        // Act
        const { buckets, roles: [split] } = await read(lines);

        // Assert
        expect(buckets.map(({ date, outputTokens }) => [date, outputTokens])).toEqual([[DAY, 45]]);
        expect(split.buckets.map(({ date, outputTokens, quotaStops }) => [date, outputTokens, quotaStops])).toEqual([["2026-12-02", 40, 1], [DAY, 5, undefined]]);
    });

    it("leaves out what the totals leave out when the machine's clock is behind", async () => {
        // Arrange: 20:30 of the 2nd in São Paulo by the clock, and an answer already on the 3rd in UTC
        const now = Date.parse("2026-12-02T23:30:00Z");
        const lines = [prompt(), answer({ ts: "2026-12-02T23:00:00.000Z", output: 5 }), answer({ ts: `${DAY}T00:30:00.000Z`, output: 40 })];

        // Act
        const { buckets, roles: [split] } = await read(lines, { now });

        // Assert
        expect(sumOf(split.buckets)).toEqual(sumOf(buckets));
    });
});

describe("usage-roles — the main conversation, by the tools of the turn", () => {
    it.each([
        ["only read", [tool("Read", { file_path: "a.js" }), tool("TodoWrite")], { role: "light", activity: "reading" }],
        ["only searched", [tool("Grep"), tool("mcp__ccd_turn__update_plan")], { role: "light", activity: "search" }],
        ["changed code after reading and running a command", [tool("Read"), tool("Bash"), tool("Edit", { file_path: "src/a.js" })], { role: "builder", activity: "code" }],
        ["wrote a document", [tool("Read"), tool("Write", { file_path: "docs/plan.md" })], {}],
        ["ran a command", [tool("Read"), tool("Bash")], {}],
        ["used no tool", [], {}],
    ])("a turn that %s", async (_label, tools, expected) => {
        // Act: the tool calls come on different answers of the same turn
        const { roles: split } = await read([prompt(), ...tools.map((one) => answer({ tools: [one] })), answer()]);

        // Assert
        expect(split.map(({ buckets: _buckets, ...entry }) => entry)).toEqual([expected]);
    });

    it("counts as planning what came before the plan, and the work that follows it apart", async () => {
        // Arrange: the person approves the plan inside the same prompt
        const lines = [
            prompt(), answer({ tools: [tool("Read")], output: 40 }), answer({ id: "m-plan", tools: [tool("ExitPlanMode")], output: 1 }), answer({ id: "m-plan", output: 2 }),
            answer({ tools: [tool("Edit", { file_path: "a.js" })], output: 5 }),
        ];

        // Act / Assert
        expect(byActivity((await read(lines)).roles)).toEqual({ plan: 42, code: 5 });
    });

    it("starts a new turn at each prompt, not at a skill's text or a compaction summary", async () => {
        // Arrange
        const lines = [
            prompt({ promptId: "p-a" }), answer({ tools: [tool("Edit", { file_path: "a.js" })], output: 100 }),
            prompt({ promptId: "p-a", isMeta: true }), answer({ output: 5 }),
            prompt({ promptId: "p-b" }), answer({ tools: [tool("Read")], output: 7 }),
            prompt({ promptId: undefined, isCompactSummary: true }), answer({ output: 1 }),
            prompt({ promptId: undefined }), answer({ output: 3 }),
        ];

        // Act / Assert
        expect(byActivity((await read(lines)).roles)).toEqual({ code: 105, reading: 8, none: 3 });
    });
});

describe("usage-roles — subagents, by their type", () => {
    it.each([
        ["Explore", "search"], ["Plan", "plan"], ["web-fetch", "reading"], ["acme:code-reviewer", "review"], ["acme:api-reviewer", "review"],
        ["general-purpose", ""], ["reviewer-notes", ""], ["constructor", ""], [undefined, ""],
    ])("%s → %s", (type, activity) => {
        expect(roles.activityOfAgent(type)).toBe(activity);
    });

    it("counts each subagent by its type, whatever the turn was, and none without the file that names it", async () => {
        // Arrange
        const of = (agentId, output) => answer({ isSidechain: true, agentId, output, tools: [tool("Edit", { file_path: "a.js" })] });

        // Act
        const { roles: split } = await read([prompt(), answer({ tools: [tool("Read")], output: 1 })], {
            agents: { a1: { type: "Explore", lines: [of("a1", 20)] }, a2: { type: "acme:code-reviewer", lines: [of("a2", 30)] }, a3: { lines: [of("a3", 40)] }, a4: { type: "Plan", lines: [of("../a4", 50)] } },
        });

        // Assert
        expect(byActivity(split)).toEqual({ search: 20, review: 30, none: 90, reading: 1 });
        expect(JSON.stringify(split)).not.toMatch(/Explore|reviewer|acme/);
    });
});

describe("usage-roles — the numbers", () => {
    it("adds up to the totals, with no text of the session", async () => {
        // Arrange: a message on two lines, two models, and lines that do not count
        const lines = [
            prompt(), answer({ id: "m-x", output: 10, tools: [tool("Read", { file_path: "SECRET.js" })] }), answer({ id: "m-x", output: 80 }),
            prompt(), answer({ model: "claude-haiku-5-5", tools: [tool("Bash", { command: "SECRET" })] }),
            answer({ sessionId: "other", output: 999 }), answer({ ts: "2020-01-01T00:00:00.000Z" }), "{broken \"type\":\"assistant\"",
        ];

        // Act
        const { buckets, roles: split } = await read(lines);

        // Assert
        expect(sumOf(split.flatMap((entry) => entry.buckets))).toEqual(sumOf(buckets));
        expect(byActivity(split)).toEqual({ reading: 80, none: 10 });
        expect(JSON.stringify(split)).not.toContain("SECRET");
    });

    it("counts the times the quota ran out on the model in use, and no other error", async () => {
        // Act: the second stop is on a day without a request
        const { roles: split } = await read([
            limit(), prompt(), answer({ tools: [tool("Read")] }), limit(), limit({ error: "overloaded" }), refusal("API Error: Server is temporarily limiting requests"), refusal("API Error: Request rejected (429)"), limit({ timestamp: "2026-12-02T10:00:00.000Z" }),
        ]);

        // Assert: a stop before any answer has no model, and is left out
        expect(split).toHaveLength(1);
        expect(split[0].buckets).toEqual([
            expect.objectContaining({ date: DAY, model: "claude-opus-5-6", requests: 1, quotaStops: 1 }),
            expect.objectContaining({ date: "2026-12-02", model: "claude-opus-5-6", requests: 0, outputTokens: 0, quotaStops: 1 }),
        ]);
    });

    it("counts no stop on a model the server would refuse", async () => {
        // Act
        const { roles: split } = await read([prompt(), answer(), answer({ model: "vendor:model" }), limit()]);

        // Assert
        expect(split[0].buckets).toEqual([expect.objectContaining({ model: "claude-opus-5-6", quotaStops: 1 })]);
    });

    it("splits by branch only when asked", async () => {
        // Arrange
        const lines = [prompt(), answer({ gitBranch: "feat/a", output: 5 }), answer({ gitBranch: "HEAD", output: 6 })];

        // Act / Assert
        expect((await read(lines)).roles).toHaveLength(1);
        expect((await read(lines, { byBranch: true, stateDir: dir })).roles.map((entry) => entry.branch)).toEqual([undefined, "feat/a"]);
    });

    it("sends at most what the server takes, adding the lightest up in the entry without a role", async () => {
        // Arrange: 130 branches, the heaviest last
        const lines = [prompt(), ...Array.from({ length: 130 }, (_, i) => answer({ gitBranch: `b${i}`, output: i + 1 }))];

        // Act
        const { buckets, roles: split } = await read(lines, { byBranch: true, stateDir: dir });

        // Assert
        expect(split).toHaveLength(roles.MAX_ENTRIES);
        expect(split[0].branch).toBe("b129");
        expect(Object.keys(split[split.length - 1])).toEqual(["buckets"]);
        expect(sumOf(split.flatMap((entry) => entry.buckets))).toEqual(sumOf(buckets));
    });

    it("keeps under the server's rows too", async () => {
        // Arrange: 6 branches on 90 days each
        const day = (i) => new Date(NOW - (i + 1) * 86400000).toISOString();
        const lines = [prompt(), ...Array.from({ length: 540 }, (_, i) => answer({ gitBranch: `b${i % 6}`, ts: day(Math.floor(i / 6)), output: 1 + (i % 6) }))];

        // Act
        const { buckets, roles: split } = await read(lines, { byBranch: true, stateDir: dir });

        // Assert
        expect(split.reduce((sum, entry) => sum + entry.buckets.length, 0)).toBeLessThanOrEqual(roles.MAX_ROWS);
        expect(sumOf(split.flatMap((entry) => entry.buckets))).toEqual(sumOf(buckets));
    });

    it("gives no split for a session without a request, and none at all unless asked", async () => {
        expect((await read([prompt()])).roles).toBeNull();
        expect(await read([prompt(), answer()], { byRole: undefined })).not.toHaveProperty("roles");
    });
});

describe("usage-account — which account is paying", () => {
    const signIn = (uuid) => fs.writeFileSync(path.join(dir, ".claude.json"), JSON.stringify({ oauthAccount: { accountUuid: uuid, emailAddress: "ana@example.com" } }));

    it("reads the signed-in account's id, or the one the app that opened the session names", () => {
        // Arrange
        signIn(ACCOUNT_A);

        // Act
        const signedIn = account.currentAccount({ CLAUDE_CONFIG_DIR: dir });
        const fromApp = account.currentAccount({ CLAUDE_CONFIG_DIR: dir, CLAUDE_CODE_OAUTH_TOKEN: "x", CLAUDE_CODE_ACCOUNT_UUID: ACCOUNT_B });

        // Assert: a fingerprint, never the id nor the e-mail
        expect(signedIn).toMatch(/^[0-9a-f]{64}$/);
        expect(fromApp).toMatch(/^[0-9a-f]{64}$/);
        expect(fromApp).not.toBe(signedIn);
    });

    it.each([
        ["an API key pays", { ANTHROPIC_API_KEY: "x", CLAUDE_CODE_ACCOUNT_UUID: ACCOUNT_A }],
        ["a cloud provider pays", { CLAUDE_CODE_USE_BEDROCK: "1" }],
        ["the token was given by hand", { CLAUDE_CODE_OAUTH_TOKEN: "x" }],
        ["nobody is signed in", { CLAUDE_CONFIG_DIR: "/nowhere" }],
    ])("knows none when %s", (_label, env) => {
        signIn(ACCOUNT_A);
        expect(account.currentAccount({ CLAUDE_CONFIG_DIR: dir, ...env })).toBe("");
    });

    it("knows none when the file holds something that is not an id", () => {
        signIn("ana@example.com");
        expect(account.currentAccount({ CLAUDE_CONFIG_DIR: dir })).toBe("");
    });
});

describe("usage-account — the notes of a session", () => {
    const on = { isOn: () => true };
    const note = (now, name, over = {}) => account.noteAccount("s1", {}, AUTH, { ...on, dir, now, account: () => name, ...over });
    const env = () => ({ KHALA_CREDENTIALS_FILE: path.join(dir, "credentials") });
    const me = (tenantId = ORG, ok = true) => jest.fn(async () => ({ ok, json: async () => ({ tenantId }) }));
    const codes = (fetchImpl, auth = AUTH) => account.accountCodes("s1", env(), auth, { dir, fetchImpl });

    it("tells the account between two notes that agree, and none across a switch or outside the notes", async () => {
        // Arrange: a turn with A, then a login with B before the next one
        note(100, "a"); note(200, "a"); note(300, "b"); note(400, "b");

        // Act
        const codeAt = await codes(me());

        // Assert
        expect(codeAt(100)).toMatch(/^[0-9a-f]{32}$/);
        expect(codeAt(150)).toBe(codeAt(200));
        expect(codeAt(350)).not.toBe(codeAt(150));
        expect([50, 250, 450].map(codeAt)).toEqual(["", "", ""]);
    });

    it("keeps the notes for this user only", () => {
        note(100, "a");
        const [file] = fs.readdirSync(dir).filter((name) => name.endsWith(".json"));
        expect(fs.statSync(path.join(dir, file)).mode & 0o777).toBe(0o600);
    });

    it("gives the same account one code per organization, whatever the key", async () => {
        // Arrange
        note(100, "a");

        // Act
        const first = (await codes(me()))(100);
        const otherKey = (await codes(me(), { ...AUTH, apiKey: "k-2" }))(100);
        const otherOrg = (await codes(me(OTHER_ORG), { ...AUTH, apiKey: "k-3" }))(100);

        // Assert
        expect(otherKey).toBe(first);
        expect(otherOrg).not.toBe(first);
    });

    it("asks for the organization once: the second report makes no request", async () => {
        // Arrange
        note(100, "a");
        const fetchImpl = me();

        // Act
        await codes(fetchImpl);
        const codeAt = await codes(fetchImpl);

        // Assert
        expect(fetchImpl).toHaveBeenCalledTimes(1);
        expect(codeAt(100)).not.toBe("");
    });

    it("asks again after 30 days, and keeps the old answer while the API is out", async () => {
        // Arrange
        note(100, "a");
        const before = (await codes(me()))(100);
        const [file] = fs.readdirSync(dir).filter((name) => name.startsWith("organization-"));
        const saved = JSON.parse(fs.readFileSync(path.join(dir, file), "utf8"));
        fs.writeFileSync(path.join(dir, file), JSON.stringify({ ...saved, savedAt: Date.now() - 31 * 86400000 }));

        // Act
        const offline = (await codes(jest.fn(async () => { throw new Error("offline"); })))(100);
        const renewed = (await codes(me(OTHER_ORG)))(100);

        // Assert
        expect(offline).toBe(before);
        expect(renewed).not.toBe(before);
    });

    it("keeps the notes out of the weekly cleanup of the other session files", () => {
        // Arrange
        note(100, "a");
        const [file] = fs.readdirSync(dir).filter((name) => name.endsWith(".json"));

        // Assert: Claude Code keeps a transcript for 30 days
        expect(file.startsWith("khala-")).toBe(false);
        expect(file.startsWith(account.NOTES_PREFIX)).toBe(true);
        expect(account.NOTES_MAX_AGE_MS).toBeGreaterThan(30 * 86400000);
    });

    it("notes the account when the limit stops the turn, before the person signs in to another one", () => {
        const { hooks } = JSON.parse(fs.readFileSync(path.join(__dirname, "../hooks/hooks.json"), "utf8"));
        const entry = hooks.StopFailure.find(({ hooks: list }) => list[0].command.includes("session-usage.js"));
        expect(entry.matcher.split("|")).toContain("rate_limit");
    });

    it("knows no account, and does not throw, when the organization cannot be told", async () => {
        // Arrange
        note(100, "a");
        const failures = [me(ORG, false), me("not-an-id"), jest.fn(async () => { throw new Error("offline"); })];

        // Act / Assert
        for (const fetchImpl of failures) expect((await codes(fetchImpl))(100)).toBe("");
    });

    it("asks nothing when the session has no account noted", async () => {
        // Arrange
        note(100, "");
        const fetchImpl = me();

        // Act / Assert
        expect((await codes(fetchImpl))(100)).toBe("");
        expect(fetchImpl).not.toHaveBeenCalled();
    });

    it("reads and notes nothing with the smart quota or the usage report off, or without a credential, and never throws", () => {
        const read = jest.fn(() => "a");

        // Act
        note(100, "a", { isOn: () => false, account: read });
        account.noteAccount("s1", {}, null, { ...on, dir, account: read });
        account.noteAccount("s1", { KHALA_SESSION_USAGE: "0" }, AUTH, { ...on, dir, account: read });
        expect(read).not.toHaveBeenCalled();
        note(100, "a", { account: () => { throw new Error("EACCES"); } });

        // Assert
        expect(fs.readdirSync(dir)).toEqual([]);
    });

    it("puts the code on the requests of the stretch", async () => {
        // Arrange
        note(Date.parse(`${DAY}T10:00:00Z`), "a"); note(Date.parse(`${DAY}T10:05:00Z`), "a");
        const codeAt = await codes(me());

        // Act
        const { roles: split } = await read([prompt(), answer({ output: 9 }), answer({ output: 2, ts: `${DAY}T11:00:00.000Z` })], { byRole: { accountAt: codeAt } });

        // Assert
        expect(split.map((entry) => [entry.account, entry.buckets[0].outputTokens])).toEqual([[codeAt(Date.parse(`${DAY}T10:01:00Z`)), 9], [undefined, 2]]);
    });
});

describe("session-usage — the report with the split by role", () => {
    const ENV = { KHALA_API_KEY: "k-test", KHALA_URL: "http://localhost:5001", KHALA_PROJECT: "khala" };
    const event = JSON.stringify({ session_id: "s1", transcript_path: "/t/s1.jsonl", hook_event_name: "Stop", cwd: "/repo" });
    const bucket = (i = 0) => ({ date: DAY, model: `m-${i}`, inputTokens: 1, cacheWrite5mTokens: 0, cacheWrite1hTokens: 0, cacheReadTokens: 0, outputTokens: 1, requests: 1 });
    const split = [{ role: "light", activity: "search", buckets: [bucket()] }];
    const branches = [{ scope: "none", buckets: [bucket()] }];
    const recorded = { outcome: "recorded", status: 200, ms: 1 };
    const refused = { outcome: "rejected", status: 400, ms: 1 };
    const base = (over = {}) => ({
        readUsage: jest.fn(async () => ({ buckets: [bucket()], branches, roles: split })),
        isOn: jest.fn(() => true), accountCodes: jest.fn(async () => () => ""), armOf: () => null, memoryArmOf: () => null, keepDecision: jest.fn(),
        postUsage: jest.fn(async () => recorded), deniedFiles: () => [], audit: jest.fn(), ...over,
    });

    it("sends the split when the smart quota is on", async () => {
        // Arrange
        const deps = base();

        // Act
        await usage.report(event, ENV, deps);

        // Assert
        expect(deps.readUsage).toHaveBeenCalledWith("/t/s1.jsonl", "s1", { byBranch: true, byRole: { accountAt: expect.any(Function) } });
        expect(deps.postUsage.mock.calls[0][0].roles).toBe(split);
    });

    it("neither splits nor looks for the account when it is off", async () => {
        // Arrange
        const deps = base({ isOn: jest.fn(() => false), readUsage: jest.fn(async () => ({ buckets: [bucket()], branches: null })) });

        // Act
        await usage.report(event, ENV, deps);

        // Assert
        expect(deps.accountCodes).not.toHaveBeenCalled();
        expect(deps.readUsage).toHaveBeenCalledWith("/t/s1.jsonl", "s1", { byBranch: false });
        expect(deps.postUsage.mock.calls[0][0].roles).toBeUndefined();
    });

    it("leaves the split out first for a server that does not know it, keeping the branches", async () => {
        // Arrange
        const deps = base({ postUsage: jest.fn().mockResolvedValueOnce(refused).mockResolvedValueOnce(recorded) });

        // Act
        await usage.report(event, ENV, deps);

        // Assert
        expect(deps.postUsage.mock.calls[1][0]).toMatchObject({ branches });
        expect(deps.postUsage.mock.calls[1][0].roles).toBeUndefined();
        expect(deps.audit).toHaveBeenCalledWith(expect.objectContaining({ outcome: "recorded", reason: "sent without the roles" }));
    });

    it("sends no split when the totals take more than one report", async () => {
        // Arrange
        const deps = base({ readUsage: jest.fn(async () => ({ buckets: Array.from({ length: 205 }, (_, i) => bucket(i)), branches, roles: split })) });

        // Act
        await usage.report(event, ENV, deps);

        // Assert
        expect(deps.postUsage).toHaveBeenCalledTimes(2);
        for (const [sent] of deps.postUsage.mock.calls) expect(sent.roles).toBeUndefined();
    });

    it("postUsage puts the split in the body", async () => {
        // Arrange
        const fetchMock = jest.spyOn(globalThis, "fetch").mockResolvedValue({ ok: true, status: 200 });

        // Act
        await usage.postUsage({ ...AUTH, projectId: "khala", sessionId: "s1", roles: split, buckets: [bucket()] });

        // Assert
        expect(JSON.parse(fetchMock.mock.calls[0][1].body).roles).toEqual(split);
        fetchMock.mockRestore();
    });

    it.each([
        ["kept the split", async () => ({ recorded: true, byRole: true }), true],
        ["left the split out", async () => ({ recorded: true, byRole: false }), false],
        ["did not say", async () => { throw new Error("not JSON"); }, false],
    ])("only stops counting on this machine what the server has: it %s", async (_case, json, isSent) => {
        // Arrange
        const fetchMock = jest.spyOn(globalThis, "fetch").mockResolvedValue({ ok: true, status: 200, json });

        // Act
        await usage.report(event, ENV, base({ postUsage: usage.postUsage, tmpDir: dir }));

        // Assert
        expect(fs.existsSync(usage.sentPath("s1", dir))).toBe(isSent);
        fetchMock.mockRestore();
    });

    it("notes the account at the end of the turn, before the worker starts", () => {
        // Arrange
        const noteAccount = jest.fn();

        // Act
        usage.dispatch(event, ENV, { tmpDir: dir, noteAccount, spawn: () => ({ unref() {} }) });

        // Assert
        expect(noteAccount).toHaveBeenCalledWith("s1", ENV, expect.objectContaining({ apiKey: "k-test" }), { dir });
    });
});

describe("prompt-context — notes the account at the start of the turn", () => {
    it("notes it and hands the same event on, whether or not the retrieval is on", async () => {
        // Arrange
        const input = JSON.stringify({ session_id: "s1", prompt: "hi" });
        const deps = { loadEnv: jest.fn(), readStdin: async () => input, noteAccount: jest.fn(), run: jest.fn() };
        const env = { KHALA_API_KEY: "k-test", KHALA_URL: "http://localhost:5001" };

        // Act
        await promptContext.main(env, deps);

        // Assert
        expect(deps.noteAccount).toHaveBeenCalledWith("s1", env, expect.objectContaining({ apiKey: "k-test" }));
        expect(deps.run).toHaveBeenCalledWith(env, process.stdout, { input });
    });

    it("still runs the retrieval for an event it cannot read", async () => {
        // Arrange
        const deps = { loadEnv: jest.fn(), readStdin: async () => "", noteAccount: jest.fn(), run: jest.fn() };

        // Act
        await promptContext.main({}, deps);

        // Assert
        expect(deps.noteAccount).not.toHaveBeenCalled();
        expect(deps.run).toHaveBeenCalled();
    });
});

describe("memory-settings — the smart quota", () => {
    it("is off by default, and the machine's variable wins", () => {
        expect(settings.isOn("smartQuota", {})).toBe(false);
        expect(settings.isOn("smartQuota", { KHALA_SMART_QUOTA: "1" })).toBe(true);
        expect(settings.cleanSettings({ smartQuota: true })).toEqual({ smartQuota: true });
    });
});
