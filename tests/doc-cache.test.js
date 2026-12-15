"use strict";

// Tests of the local copies behind /khala:doc (hooks/doc-cache.js): the reading prompt and the
// project's concepts. What is locked down here: the second call within 24 h makes no request; an
// expired copy only serves while the API is down, up to 7 days; a copy never crosses accounts; a
// corrupted one counts as empty; files are 0600 and hold no secret.
//
// `os.homedir()` is the suite's temp dir (setup-env.js) and the network is always a mock.

const fs = require("fs");
const os = require("os");
const path = require("path");

const docCache = require("../hooks/doc-cache");
const localStore = require("../hooks/local-store");

const KHALA_DIR = path.join(os.homedir(), ".khala");
const env = { KHALA_CREDENTIALS_FILE: path.join(KHALA_DIR, "credentials") };
const auth = { url: "https://khala.test/api", apiKey: "p4f_live_secret_a" };
const other = { url: "https://khala.test/api", apiKey: "p4f_live_secret_b" };
const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
const T0 = Date.parse("2026-12-15T12:00:00.000Z");
const PROMPT = { version: 3, instructions: "Extract the rules, the decisions and the contacts of the document.\nKeep its language." };
const PROJECT = "payments";

const ok = (body) => ({ ok: true, status: 200, headers: new Headers(), json: async () => body });
const refusal = (status, code) => ({
    ok: false,
    status,
    headers: new Headers(),
    json: async () => ({ cause: { errors: code ? [{ error: code, message: "no" }] : [] } }),
});
const conceptsBody = (...slugs) => ({ data: slugs.map((slug) => ({ slug, uses: 1 })), pagination: {} });
const down = () => jest.fn().mockRejectedValue(Object.assign(new TypeError("fetch failed"), { cause: { code: "ECONNREFUSED" } }));

const getPrompt = (fetchImpl, opts = {}) => docCache.prompt({ auth, env, fetchImpl, now: () => T0, ...opts });
const getConcepts = (fetchImpl, opts = {}) => docCache.concepts({ auth, projectId: PROJECT, fetchImpl, now: () => T0, ...opts });
const promptFiles = () => fs.readdirSync(KHALA_DIR).filter((name) => name.startsWith("reading-prompt-"));
const conceptsFile = path.join(KHALA_DIR, "projects", PROJECT, "concepts.json");
const modeOf = (file) => fs.statSync(file).mode & 0o777;

beforeEach(() => {
    delete process.env.KHALA_CLIENT_AGENT;
    fs.rmSync(KHALA_DIR, { recursive: true, force: true });
});

describe("doc-cache — the deadlines", () => {
    it("are 24 hours without a request and 7 days with the API down", () => {
        expect(docCache.FRESH_MS).toBe(DAY);
        expect(docCache.MAX_AGE_MS).toBe(7 * DAY);
    });
});

describe("doc-cache — the reading prompt", () => {
    it("fetches with the key and the client header, and the second call within 24 h makes no request", async () => {
        // Arrange
        const fetchImpl = jest.fn().mockResolvedValue(ok(PROMPT));

        // Act
        const first = await getPrompt(fetchImpl);
        const second = await getPrompt(fetchImpl, { now: () => T0 + DAY });

        // Assert
        expect(first).toEqual(PROMPT);
        expect(second).toEqual(PROMPT);
        expect(fetchImpl).toHaveBeenCalledTimes(1);
        const [url, init] = fetchImpl.mock.calls[0];
        expect(url).toBe("https://khala.test/api/documents/reading-prompt");
        expect(init.headers["x-api-key"]).toBe(auth.apiKey);
        expect(init.headers["x-khala-client"]).toMatch(/^khala-plugin\//);
        expect(init.signal).toBeInstanceOf(AbortSignal);
    });

    it("keeps one 0600 file per account, with no key and no leftover", async () => {
        // Act
        await getPrompt(jest.fn().mockResolvedValue(ok(PROMPT)));
        await getPrompt(jest.fn().mockResolvedValue(ok(PROMPT)), { auth: other });

        // Assert
        const files = promptFiles();
        expect(files).toHaveLength(2);
        for (const name of files) {
            expect(name).toMatch(/^reading-prompt-[0-9a-f]{16}\.json$/);
            expect(modeOf(path.join(KHALA_DIR, name))).toBe(0o600);
            const text = fs.readFileSync(path.join(KHALA_DIR, name), "utf8");
            expect(text).not.toContain("p4f_live");
            expect(text).not.toContain("khala.test");
        }
    });

    it.each([
        ["older than 24 h", { now: () => T0 + DAY + 1 }],
        ["refresh", { refresh: true }],
        ["saved in the future", { now: () => T0 - HOUR }],
    ])("fetches again and saves: %s", async (_label, opts) => {
        // Arrange
        await getPrompt(jest.fn().mockResolvedValue(ok(PROMPT)));
        const newer = { ...PROMPT, version: 4 };
        const fetchImpl = jest.fn().mockResolvedValue(ok(newer));

        // Act
        const result = await getPrompt(fetchImpl, opts);
        const unused = jest.fn();
        const next = await getPrompt(unused, { now: opts.now || (() => T0) });

        // Assert
        expect(result).toEqual(newer);
        expect(next).toEqual(newer);
        expect(fetchImpl).toHaveBeenCalledTimes(1);
        expect(unused).not.toHaveBeenCalled();
    });

    it.each([
        ["unreachable", down],
        ["5xx", () => jest.fn().mockResolvedValue(refusal(503))],
        ["an answer out of shape", () => jest.fn().mockResolvedValue(ok({ version: 9, instructions: "short" }))],
    ])("with the API down (%s) serves the expired copy up to 7 days, then nothing", async (_label, broken) => {
        // Arrange
        await getPrompt(jest.fn().mockResolvedValue(ok(PROMPT)));
        const onFailure = jest.fn();

        // Act
        const within = await getPrompt(broken(), { now: () => T0 + 7 * DAY, onFailure });
        const past = await getPrompt(broken(), { now: () => T0 + 7 * DAY + 1, onFailure });

        // Assert
        expect(within).toEqual(PROMPT);
        expect(past).toBeNull();
        expect(onFailure).toHaveBeenCalledTimes(2);
    });

    it.each([401, 403])("HTTP %i is a refusal, not an outage: the expired copy is not served", async (status) => {
        // Arrange
        await getPrompt(jest.fn().mockResolvedValue(ok(PROMPT)));
        const onFailure = jest.fn();

        // Act
        const result = await getPrompt(jest.fn().mockResolvedValue(refusal(status, "X")), { now: () => T0 + 2 * DAY, onFailure });

        // Assert
        expect(result).toBeNull();
        expect(onFailure).toHaveBeenCalledWith(expect.objectContaining({ status, code: "X" }));
    });

    it("never reads another account's copy, even renamed to this account's file", async () => {
        // Arrange
        await getPrompt(jest.fn().mockResolvedValue(ok(PROMPT)));
        const mine = path.join(KHALA_DIR, promptFiles()[0]);
        await getPrompt(jest.fn().mockResolvedValue(ok({ ...PROMPT, version: 8 })), { auth: other });
        const theirs = path.join(KHALA_DIR, promptFiles().find((name) => path.join(KHALA_DIR, name) !== mine));
        fs.copyFileSync(theirs, mine);
        const fetchImpl = jest.fn().mockResolvedValue(ok(PROMPT));

        // Act
        const result = await getPrompt(fetchImpl);

        // Assert
        expect(result).toEqual(PROMPT);
        expect(fetchImpl).toHaveBeenCalledTimes(1);
    });

    it.each([
        ["half a JSON", () => "{"],
        ["null", () => "null"],
        ["instructions too short", (saved) => JSON.stringify({ ...saved, value: { version: 3, instructions: "x" } })],
        ["instructions too long", (saved) => JSON.stringify({ ...saved, value: { version: 3, instructions: "x".repeat(8001) } })],
        ["version is not a positive integer", (saved) => JSON.stringify({ ...saved, value: { ...PROMPT, version: "3" } })],
        ["no date", (saved) => JSON.stringify({ ...saved, savedAt: undefined })],
    ])("a corrupted copy counts as empty: %s", async (_label, corrupt) => {
        // Arrange
        await getPrompt(jest.fn().mockResolvedValue(ok(PROMPT)));
        const file = path.join(KHALA_DIR, promptFiles()[0]);
        fs.writeFileSync(file, corrupt(JSON.parse(fs.readFileSync(file, "utf8"))));

        // Act
        const offline = await getPrompt(down());
        const online = await getPrompt(jest.fn().mockResolvedValue(ok(PROMPT)));

        // Assert
        expect(offline).toBeNull();
        expect(online).toEqual(PROMPT);
    });

    it("accepts 50 and 8,000 characters, and refuses 49 and 8,001 without saving", async () => {
        const withLength = (length) => ok({ version: 1, instructions: "x".repeat(length) });
        for (const length of [49, 8001]) {
            expect(await getPrompt(jest.fn().mockResolvedValue(withLength(length)))).toBeNull();
            expect(fs.existsSync(KHALA_DIR) ? promptFiles() : []).toEqual([]);
        }
        for (const length of [50, 8000]) {
            const result = await getPrompt(jest.fn().mockResolvedValue(withLength(length)), { refresh: true });
            expect(result.instructions).toHaveLength(length);
        }
    });

    it("strips terminal escapes and invisible characters from the API's text", async () => {
        const instructions = `${PROMPT.instructions}\u001b[2J‮`;
        expect(await getPrompt(jest.fn().mockResolvedValue(ok({ version: 3, instructions })))).toEqual(PROMPT);
    });
});

describe("doc-cache — the project's concepts", () => {
    it("asks for 100, returns the slugs, and the second call within 24 h makes no request", async () => {
        // Arrange
        const fetchImpl = jest.fn().mockResolvedValue(ok(conceptsBody("pix", "refund")));

        // Act
        const first = await getConcepts(fetchImpl, { projectId: "team/core" });
        const second = await getConcepts(fetchImpl, { projectId: "team/core" });

        // Assert
        expect(first).toEqual(["pix", "refund"]);
        expect(second).toEqual(first);
        expect(fetchImpl).toHaveBeenCalledTimes(1);
        expect(fetchImpl.mock.calls[0][0]).toBe("https://khala.test/api/projects/team%2Fcore/concepts?limit=100");
    });

    it("an empty list is a copy too: a project without concepts does not ask again", async () => {
        const fetchImpl = jest.fn().mockResolvedValue(ok(conceptsBody()));
        expect(await getConcepts(fetchImpl)).toEqual([]);
        expect(await getConcepts(fetchImpl)).toEqual([]);
        expect(fetchImpl).toHaveBeenCalledTimes(1);
    });

    it("drops what is not a concept and keeps at most 100", async () => {
        const body = conceptsBody("ok", "", "y".repeat(65), ...Array.from({ length: 120 }, (_, i) => `c${i}`));
        body.data.push(null, { slug: 7 });
        const result = await getConcepts(jest.fn().mockResolvedValue(ok(body)));
        expect(result).toHaveLength(100);
        expect(result.slice(0, 2)).toEqual(["ok", "c0"]);
    });

    it("keeps both accounts in one 0600 file without a secret, each reading only its own", async () => {
        // Act
        await getConcepts(jest.fn().mockResolvedValue(ok(conceptsBody("mine"))));
        await getConcepts(jest.fn().mockResolvedValue(ok(conceptsBody("theirs"))), { auth: other });

        // Assert
        const unused = jest.fn();
        expect(await getConcepts(unused)).toEqual(["mine"]);
        expect(await getConcepts(unused, { auth: other })).toEqual(["theirs"]);
        expect(unused).not.toHaveBeenCalled();
        expect(modeOf(conceptsFile)).toBe(0o600);
        expect(fs.readFileSync(conceptsFile, "utf8")).not.toContain("p4f_live");
    });

    it("with the API down serves the expired copy up to 7 days, then an empty list", async () => {
        await getConcepts(jest.fn().mockResolvedValue(ok(conceptsBody("pix"))));
        expect(await getConcepts(down(), { now: () => T0 + 7 * DAY })).toEqual(["pix"]);
        expect(await getConcepts(down(), { now: () => T0 + 7 * DAY + 1 })).toEqual([]);
    });

    it("a project the API says is restricted does not serve the expired copy", async () => {
        // Arrange
        await getConcepts(jest.fn().mockResolvedValue(ok(conceptsBody("pix"))));
        const onFailure = jest.fn();

        // Act
        const result = await getConcepts(jest.fn().mockResolvedValue(refusal(404, "PROJECT_RESTRICTED")), { refresh: true, onFailure });

        // Assert
        expect(result).toEqual([]);
        expect(onFailure).toHaveBeenCalledWith(expect.objectContaining({ status: 404, code: "PROJECT_RESTRICTED" }));
    });

    it.each([["half a JSON", "{"], ["no owners", "[]"], ["concepts is not a list", null]])("a corrupted copy counts as empty: %s", async (_label, text) => {
        // Arrange
        await getConcepts(jest.fn().mockResolvedValue(ok(conceptsBody("pix"))));
        const saved = JSON.parse(fs.readFileSync(conceptsFile, "utf8"));
        saved.owners[localStore.ownerOf(auth)].value = "pix";
        fs.writeFileSync(conceptsFile, text === null ? JSON.stringify(saved) : text);

        // Act / Assert
        expect(await getConcepts(down())).toEqual([]);
        expect(await getConcepts(jest.fn().mockResolvedValue(ok(conceptsBody("pix"))))).toEqual(["pix"]);
        expect(await getConcepts(down())).toEqual(["pix"]);
    });
});

describe("doc-cache — isRefusal", () => {
    it.each([
        [{ status: 401 }, true],
        [{ status: 403, code: "ORG_SUSPENDED" }, true],
        [{ status: 404, code: "PROJECT_RESTRICTED" }, true],
        [{ status: 404 }, false],
        [{ status: 503 }, false],
        [{ reason: "ECONNREFUSED" }, false],
        [{ malformed: true }, false],
    ])("%j → %s", (failure, expected) => {
        expect(docCache.isRefusal(failure)).toBe(expected);
    });
});

describe("doc-cache — two ids in one folder", () => {
    it("the copy of `team/core` is an empty one for `team_core`, also to add to", async () => {
        // Arrange
        await getConcepts(jest.fn().mockResolvedValue(ok(conceptsBody("slash"))), { projectId: "team/core" });

        // Act
        docCache.addConcepts({ auth, projectId: "team_core", concepts: ["new"] });

        // Assert
        expect(await getConcepts(down(), { projectId: "team_core" })).toEqual([]);
        expect(await getConcepts(jest.fn(), { projectId: "team/core" })).toEqual(["slash"]);
    });
});

describe("doc-cache — addConcepts", () => {
    it("adds the sent concepts as the API names them, without a repeat, a request or a new deadline", async () => {
        // Arrange
        await getConcepts(jest.fn().mockResolvedValue(ok(conceptsBody("pix", "refund"))));

        // Act
        docCache.addConcepts({ auth, projectId: PROJECT, concepts: ["Chargeback", "PIX", "Estorno Automático", "Chargeback"] });

        // Assert
        const unused = jest.fn();
        expect(await getConcepts(unused)).toEqual(["chargeback", "pix", "estorno-automatico", "refund"]);
        expect(unused).not.toHaveBeenCalled();
        const later = jest.fn().mockResolvedValue(ok(conceptsBody("fresh")));
        expect(await getConcepts(later, { now: () => T0 + DAY + 1 })).toEqual(["fresh"]);
    });

    it("leaves out the error reminders, which the API does not count as concepts", async () => {
        await getConcepts(jest.fn().mockResolvedValue(ok(conceptsBody("pix"))));
        docCache.addConcepts({ auth, projectId: PROJECT, concepts: ["error:E1", " Erro: timeout", "error-handling", "erro"] });
        expect(await getConcepts(jest.fn())).toEqual(["error-handling", "erro", "pix"]);
    });

    it("keeps the 100 limit: the new ones stay and the least used leave", async () => {
        await getConcepts(jest.fn().mockResolvedValue(ok(conceptsBody(...Array.from({ length: 100 }, (_, i) => `c${i}`)))));
        docCache.addConcepts({ auth, projectId: PROJECT, concepts: ["new"] });
        const result = await getConcepts(jest.fn());
        expect(result).toHaveLength(100);
        expect(result[0]).toBe("new");
        expect(result).not.toContain("c99");
    });

    it("without a copy creates none: a partial list must not hide the API's for a day", async () => {
        docCache.addConcepts({ auth, projectId: PROJECT, concepts: ["new"] });
        const fetchImpl = jest.fn().mockResolvedValue(ok(conceptsBody("pix")));
        expect(await getConcepts(fetchImpl)).toEqual(["pix"]);
        expect(fetchImpl).toHaveBeenCalledTimes(1);
    });
});

describe("doc-cache — losing access to the project", () => {
    it("forgetProject deletes this account's concepts and keeps the other account's", async () => {
        // Arrange
        await getConcepts(jest.fn().mockResolvedValue(ok(conceptsBody("mine"))));
        await getConcepts(jest.fn().mockResolvedValue(ok(conceptsBody("theirs"))), { auth: other });

        // Act
        expect(localStore.forgetProject(PROJECT, { owner: localStore.ownerOf(auth) })).toBe(true);

        // Assert
        expect(await getConcepts(down())).toEqual([]);
        expect(await getConcepts(down(), { auth: other })).toEqual(["theirs"]);
    });

    it("a concepts.json that cannot be written does not keep the queue, and the answer is false", async () => {
        // Arrange
        const owner = localStore.ownerOf(auth);
        await getConcepts(jest.fn().mockResolvedValue(ok(conceptsBody("mine"))));
        await getConcepts(jest.fn().mockResolvedValue(ok(conceptsBody("theirs"))), { auth: other });
        localStore.enqueueIngest(PROJECT, { n: 1 }, { owner });
        const rename = fs.renameSync;
        const broken = jest.spyOn(fs, "renameSync").mockImplementation((from, to) => {
            if (to === conceptsFile) throw Object.assign(new Error("disk full"), { code: "ENOSPC" });
            return rename(from, to);
        });

        // Act
        const done = localStore.forgetProject(PROJECT, { owner });
        broken.mockRestore();

        // Assert
        expect(done).toBe(false);
        expect(localStore.queueSize(PROJECT)).toBe(0);
    });

    it("with no account left, or a corrupted file, the file goes", async () => {
        const owner = localStore.ownerOf(auth);
        await getConcepts(jest.fn().mockResolvedValue(ok(conceptsBody("mine"))));
        localStore.forgetProject(PROJECT, { owner });
        expect(fs.existsSync(conceptsFile)).toBe(false);

        fs.writeFileSync(conceptsFile, "{");
        localStore.forgetProject(PROJECT, { owner });
        expect(fs.existsSync(conceptsFile)).toBe(false);
    });
});
