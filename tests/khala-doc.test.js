"use strict";

// Tests of the scripts/khala-doc.js CLI, behind /khala:doc. They cover the context the session's AI
// reads with, the send, one message per refusal, what is checked before any request, and what
// never leaves: the key, the file name and the reading's content in the audit or in an error.
//
// `os.homedir()` is the suite's temp dir (setup-env.js); the network is always a mock.

const crypto = require("crypto");
const fs = require("fs");
const os = require("os");
const path = require("path");

const khalaDoc = require("../scripts/khala-doc");
const audit = require("../hooks/audit-log");
const docCache = require("../hooks/doc-cache");
const localStore = require("../hooks/local-store");

const KHALA_DIR = path.join(os.homedir(), ".khala");
const URL_BASE = "https://console.khala.test/api";
const KEY = "p4f_live_topsecret";
const env = { KHALA_URL: URL_BASE, KHALA_API_KEY: KEY, KHALA_CREDENTIALS_FILE: path.join(KHALA_DIR, "credentials") };
const auth = { url: URL_BASE, apiKey: KEY };
const otherAuth = { url: URL_BASE, apiKey: "p4f_live_other" };
const HOUR = 60 * 60 * 1000;
const T0 = Date.parse("2026-12-15T12:00:00.000Z");
const PROMPT = { version: 3, instructions: "Extract the rules, the decisions and the contacts. Keep the document's language." };
const DOC_ID = "3f0c1d2e-0000-4000-8000-000000000001";
const MARKER = "CONTENT-THAT-MUST-NOT-LEAK";

let work;
let cwd;
let downloads;
let mdFile;

const headers = (entries = {}) => new Headers(entries);
const ok = (body) => ({ ok: true, status: 200, headers: headers(), json: async () => body, text: async () => JSON.stringify(body) });
const refusal = (status, code, { details, retryAfter } = {}) => ({
    ok: false,
    status,
    headers: headers(retryAfter ? { "retry-after": retryAfter } : {}),
    json: async () => {
        if (code === undefined) throw new SyntaxError("not json");
        return { name: "ValidationError", responseCode: status, cause: { errors: [{ error: code, message: "server text", details }] } };
    },
});
const networkError = () => Object.assign(new TypeError("fetch failed"), { cause: { code: "ECONNREFUSED" } });
const timeoutError = () => new DOMException("timed out", "TimeoutError");
const view = (over = {}) => ({ id: DOC_ID, projectId: "my-app", name: "Guide.md", version: 2, status: "ready", pendingStatus: null, ...over });

const reading = (over = {}) => ({
    promptVersion: 3,
    summary: "What the guide says.",
    sections: [
        { kind: "rule", title: "Refunds", body: "Refunds take two days.", concepts: ["refund"] },
        { kind: "contact", title: "Team", body: "Talk to the team.", concepts: [], pages: { from: 1, to: 2 } },
    ],
    ...over,
});
const section = (over = {}) => ({ kind: "rule", title: "T", body: "B", concepts: [], ...over });
const observation = (over = {}) => ({ type: "decision", title: "Refunds in two days", ...over });

/** An API mock: `routes` maps the end of a route to an answer (a function makes a new one per call). */
function api(routes = {}) {
    const all = { "/documents/reading-prompt": () => ok(PROMPT), "/concepts": () => ok({ data: [{ slug: "pix", uses: 4 }] }), "/documents/reading": () => ok(view()), ...routes };
    return jest.fn(async (url) => {
        const route = Object.keys(all).find((suffix) => new URL(url).pathname.endsWith(suffix));
        const answer = all[route]();
        if (answer instanceof Error || answer instanceof DOMException) throw answer;
        return answer;
    });
}

async function cli(argv, { fetchImpl = api(), environment = env, now = () => T0, dir = cwd } = {}) {
    const out = [];
    const err = [];
    const code = await khalaDoc.run(argv, environment, { write: (s) => out.push(s) }, { write: (s) => err.push(s) }, { fetchImpl, cwd: dir, now });
    return { code, out: out.join(""), err: err.join(""), fetchImpl };
}

async function context(extra = [], opts) {
    const result = await cli(["context", mdFile, ...extra], opts);
    return { ...result, json: result.code === 0 ? JSON.parse(result.out) : null };
}

function writeReading(value = reading(), file = path.join(work, "reading.json")) {
    fs.writeFileSync(file, typeof value === "string" ? value : JSON.stringify(value));
    return file;
}

const modeOf = (file) => fs.statSync(file).mode & 0o777;

beforeEach(() => {
    delete process.env.KHALA_CLIENT_AGENT;
    fs.rmSync(KHALA_DIR, { recursive: true, force: true });
    work = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "khala-doc-test-")));
    cwd = path.join(work, "my-app");
    downloads = path.join(work, "Downloads");
    fs.mkdirSync(cwd);
    fs.mkdirSync(downloads);
    mdFile = path.join(downloads, "Guide.md");
    fs.writeFileSync(mdFile, `# Guide\n\n${MARKER}\n`);
});

afterEach(() => {
    fs.rmSync(work, { recursive: true, force: true });
});

describe("khala-doc context", () => {
    it("prints the project of the cwd, the file, the concepts, the prompt and a new 0700 folder for the reading", async () => {
        // Act
        const { code, json, err, out, fetchImpl } = await context();

        // Assert
        expect(code).toBe(0);
        expect(err).toBe("");
        expect(json).toEqual({
            projectId: "my-app",
            file: mdFile,
            mediaType: "text/markdown",
            bytes: fs.statSync(mdFile).size,
            pages: null,
            concepts: ["pix"],
            prompt: PROMPT,
            readingPath: expect.stringMatching(/reading\.json$/),
        });
        expect(modeOf(path.dirname(json.readingPath))).toBe(0o700);
        expect(fs.existsSync(json.readingPath)).toBe(false);
        expect(out).not.toContain(KEY);
        expect(fetchImpl.mock.calls.map(([url]) => url)).toEqual([
            `${URL_BASE}/documents/reading-prompt`,
            `${URL_BASE}/projects/my-app/concepts?limit=100`,
        ]);
    });

    it("gives each call its own folder", async () => {
        const first = await context();
        const second = await context();
        expect(path.dirname(second.json.readingPath)).not.toBe(path.dirname(first.json.readingPath));
    });

    it("--project wins over the cwd, and a relative path is read from the cwd", async () => {
        fs.writeFileSync(path.join(cwd, "notes.markdown"), "# Notes");
        const { out } = await cli(["context", "notes.markdown", "--project", "core"]);
        expect(JSON.parse(out)).toMatchObject({ projectId: "core", file: path.join(cwd, "notes.markdown") });
    });

    it("counts the pages of a PDF, and says null when it cannot", async () => {
        // Arrange
        const pdf = path.join(downloads, "a.PDF");
        const packed = path.join(downloads, "b.pdf");
        fs.writeFileSync(pdf, "%PDF-1.4\n<</Type /Pages /Count 2>>\n<</Type /Page>>\n<</Type/Page/Parent 1 0 R>>");
        fs.writeFileSync(packed, "%PDF-1.7\nbinary");

        // Act / Assert
        expect(JSON.parse((await cli(["context", pdf])).out)).toMatchObject({ mediaType: "application/pdf", pages: 2 });
        expect(JSON.parse((await cli(["context", packed])).out).pages).toBeNull();
    });

    it.each([
        ["unreachable", networkError],
        ["5xx", () => refusal(500, "X")],
        ["an API without the route", () => refusal(404)],
    ])("the concepts route down (%s) gives an empty list and exit 0", async (_label, answer) => {
        const { code, json } = await context([], { fetchImpl: api({ "/concepts": answer }) });
        expect(code).toBe(0);
        expect(json.concepts).toEqual([]);
    });

    it("a second call within 24 h makes no request and gives the same prompt and concepts", async () => {
        const first = await context();
        const second = await context([], { now: () => T0 + 23 * HOUR });
        expect(second.fetchImpl).not.toHaveBeenCalled();
        expect(second.json.prompt).toEqual(first.json.prompt);
        expect(second.json.concepts).toEqual(first.json.concepts);
    });

    it.each([
        ["a copy older than 24 h", [], T0 + 25 * HOUR],
        ["--refresh", ["--refresh"], T0],
    ])("%s is fetched again and saved", async (_label, extra, at) => {
        // Arrange
        await context();
        const routes = { "/documents/reading-prompt": () => ok({ ...PROMPT, version: 4 }), "/concepts": () => ok({ data: [{ slug: "new" }] }) };

        // Act
        const { json, fetchImpl } = await context(extra, { fetchImpl: api(routes), now: () => at });
        const next = await context([], { now: () => at });

        // Assert
        expect(fetchImpl).toHaveBeenCalledTimes(2);
        expect(json).toMatchObject({ prompt: { version: 4 }, concepts: ["new"] });
        expect(next.json).toMatchObject({ prompt: { version: 4 }, concepts: ["new"] });
        expect(next.fetchImpl).not.toHaveBeenCalled();
    });

    it("with the API down uses the expired copy up to 7 days, saying so; after that, exit 1", async () => {
        // Arrange
        await context();
        const offline = () => api({ "/documents/reading-prompt": networkError, "/concepts": networkError });

        // Act
        const within = await context([], { fetchImpl: offline(), now: () => T0 + 7 * 24 * HOUR });
        const past = await context([], { fetchImpl: offline(), now: () => T0 + 7 * 24 * HOUR + 1 });

        // Assert
        expect(within.code).toBe(0);
        expect(within.json).toMatchObject({ prompt: PROMPT, concepts: ["pix"] });
        expect(within.err).toContain("version 3");
        expect(past.code).toBe(1);
        expect(past.err).toContain("ECONNREFUSED");
    });

    it.each([
        ["down", networkError, /ECONNREFUSED/],
        ["5xx", () => refusal(502), /HTTP 502/],
        ["old", () => refusal(404), /does not have the reading prompt/],
        ["out of shape", () => ok({ version: 1, instructions: "x" }), /unexpected/i],
        ["bad key", () => refusal(401, "UNAUTHENTICATED"), /\/khala:login/],
        ["suspended org", () => refusal(403, "ORG_SUSPENDED"), /organization is suspended/],
    ])("with no copy and no prompt from the API (%s): exit 1 with the reason, nothing printed", async (_label, answer, reason) => {
        const { code, out, err } = await context([], { fetchImpl: api({ "/documents/reading-prompt": answer }) });
        expect(code).toBe(1);
        expect(out).toBe("");
        expect(err).toMatch(reason);
    });

    it.each([
        ["restricted project", () => refusal(404, "PROJECT_RESTRICTED"), /restricted/],
        ["bad key", () => refusal(401, "UNAUTHENTICATED"), /\/khala:login/],
    ])("the concepts route refusing the person (%s) stops before the AI reads anything", async (_label, answer, reason) => {
        const { code, out, err } = await context([], { fetchImpl: api({ "/concepts": answer }) });
        expect(code).toBe(1);
        expect(out).toBe("");
        expect(err).toMatch(reason);
    });
});

describe("khala-doc — checks before any request", () => {
    const refused = async (argv, reason, opts) => {
        const { code, out, err, fetchImpl } = await cli(argv, opts);
        expect(code).toBe(1);
        expect(out).toBe("");
        expect(err).toMatch(reason);
        expect(fetchImpl).not.toHaveBeenCalled();
    };

    it("refuses another extension, a missing file, a folder and a file over 20 MB", async () => {
        // Arrange
        const docx = path.join(downloads, "a.docx");
        const folder = path.join(downloads, "folder.md");
        const big = path.join(downloads, "big.pdf");
        fs.writeFileSync(docx, "x");
        fs.mkdirSync(folder);
        fs.writeFileSync(big, "");
        fs.truncateSync(big, 20 * 1024 * 1024 + 1);
        const json = writeReading();

        // Act / Assert
        for (const [file, reason] of [
            [docx, /\.md, \.markdown and \.pdf/],
            [path.join(downloads, "missing.md"), /could not be read/],
            [folder, /could not be read/],
            [big, /20 MB/],
        ]) {
            await refused(["context", file], reason);
            await refused(["send", file, json], reason);
        }
    });

    it.each([
        ["a .pdf that is not a PDF", "fake.pdf", "<html>"],
        ["a .pdf with something before the signature", "late.pdf", "\n%PDF-1.4"],
        ["an empty .pdf", "empty.pdf", ""],
        ["a .md with a NUL", "nul.md", "# a\u0000b"],
        ["a .md that is not UTF-8", "latin1.md", Buffer.from("# Ação", "latin1")],
        ["a .markdown in UTF-16", "wide.markdown", Buffer.from("\ufeff# a", "utf16le")],
    ])("refuses %s, as the API does", async (_label, name, content) => {
        const file = path.join(downloads, name);
        fs.writeFileSync(file, content);
        await refused(["context", file], /does not match its extension/);
        await refused(["send", file, writeReading()], /does not match its extension/);
    });

    it.each([
        ["UTF-8 with a BOM", "bom.md", "\ufeff# Ação 🚀"],
        ["an empty .md", "empty.md", ""],
        ["a PDF with binary after the signature", "bin.pdf", Buffer.from([0x25, 0x50, 0x44, 0x46, 0x2d, 0x00, 0xff])],
    ])("lets %s through, as the API does at this check", async (_label, name, content) => {
        const file = path.join(downloads, name);
        fs.writeFileSync(file, content);
        expect((await cli(["context", file])).code).toBe(0);
    });

    it("a project blocked in access.json stops both commands, for this account only", async () => {
        localStore.saveAccess("my-app", "none", { owner: localStore.ownerOf(auth) });
        await refused(["context", mdFile], /restricted/);
        await refused(["send", mdFile, writeReading()], /restricted/);
        expect((await cli(["context", mdFile], { environment: { ...env, KHALA_API_KEY: otherAuth.apiKey } })).code).toBe(0);
    });

    it.each([[undefined], ["${KHALA_API_KEY}"]])("without a key (%s) says to run /khala:login", async (key) => {
        const environment = { ...env, KHALA_API_KEY: key };
        await refused(["context", mdFile], /\/khala:login/, { environment });
        await refused(["send", mdFile, writeReading()], /\/khala:login/, { environment });
    });

    it.each([
        [[]],
        [["other", "a.md"]],
        [["context"]],
        [["context", "a.md", "b.md"]],
        [["context", "a.md", "--replace"]],
        [["context", "a.md", "--project"]],
        [["send", "a.md"]],
        [["send", "a.md", "r.json", "--refresh"]],
    ])("invalid use %j prints the usage", async (argv) => {
        await refused(argv, /khala-doc\.js context <file>/);
    });

    it("a project name that is not one (`..`) never becomes a route", async () => {
        await refused(["context", mdFile, "--project", ".."], /project/);
    });
});

describe("khala-doc send — the reading's limits, with no request", () => {
    const cases = [
        ["promptVersion missing", reading({ promptVersion: undefined }), /promptVersion/],
        ["promptVersion not an integer", reading({ promptVersion: 1.5 }), /promptVersion/],
        ["promptVersion as text", reading({ promptVersion: "3" }), /promptVersion/],
        ["blank summary", reading({ summary: " \n" }), /summary/],
        ["long summary", reading({ summary: MARKER.padEnd(1201, "x") }), /summary.*1200/],
        ["no sections", reading({ sections: [] }), /sections/],
        ["61 sections", reading({ sections: Array.from({ length: 61 }, () => section()) }), /sections.*60/],
        ["unknown field at the top", { ...reading(), [MARKER]: 1 }, /promptVersion, summary, sections, observations/],
        ["observations not a list", reading({ observations: MARKER }), /field observations.*0 to 10/],
        ["11 observations", reading({ observations: Array.from({ length: 11 }, () => observation()) }), /field observations.*0 to 10/],
        ["an observation that is not an object", reading({ observations: [observation(), MARKER] }), /observation 2/],
        ["unknown observation type", reading({ observations: [observation({ type: MARKER })] }), /observation 1, field type.*discovery, feature, change, bugfix, refactor, decision, security/],
        ["a section kind as an observation type", reading({ observations: [observation({ type: "rule" })] }), /observation 1, field type/],
        ["observation without a title", reading({ observations: [observation({ title: undefined })] }), /observation 1, field title/],
        ["long observation title", reading({ observations: [observation({ title: MARKER.padEnd(161, "x") })] }), /observation 1, field title.*160/],
        ["long subtitle", reading({ observations: [observation({ subtitle: MARKER.padEnd(241, "x") })] }), /observation 1, field subtitle.*240/],
        ["blank subtitle", reading({ observations: [observation({ subtitle: " " })] }), /observation 1, field subtitle/],
        ["null subtitle", reading({ observations: [observation({ subtitle: null })] }), /observation 1, field subtitle/],
        ["null files", reading({ observations: [observation({ files: null })] }), /observation 1, field files/],
        ["9 facts", reading({ observations: [observation({ facts: Array(9).fill("f") })] }), /observation 1, field facts.*8/],
        ["long fact", reading({ observations: [observation({ facts: [MARKER.padEnd(301, "x")] })] }), /observation 1, field facts.*300/],
        ["long narrative", reading({ observations: [observation({ narrative: MARKER.padEnd(2001, "x") })] }), /observation 1, field narrative.*2000/],
        ["9 observation concepts", reading({ observations: [observation({ concepts: Array(9).fill("a") })] }), /observation 1, field concepts.*8/],
        ["21 files", reading({ observations: [observation({ files: Array(21).fill("a.md") })] }), /observation 1, field files.*20/],
        ["long file path", reading({ observations: [observation({ files: [MARKER.padEnd(513, "x")] })] }), /observation 1, field files.*512/],
        ["observation pages backwards", reading({ observations: [observation({ pages: { from: 3, to: 2 } })] }), /observation 1, field pages/],
        ["unknown field in an observation", reading({ observations: [observation({ [MARKER]: 1 })] }), /observation 1.*type, title, subtitle, facts, narrative, concepts, files, pages/],
        ["a section that is not an object", reading({ sections: [section(), MARKER] }), /section 2/],
        ["unknown kind", reading({ sections: [section({ kind: MARKER })] }), /section 1, field kind/],
        ["long title", reading({ sections: [section(), section({ title: MARKER.padEnd(161, "x") })] }), /section 2, field title.*160/],
        ["long body", reading({ sections: [section({ body: MARKER.padEnd(4001, "x") })] }), /section 1, field body.*4000/],
        ["blank body", reading({ sections: [section({ body: "  " })] }), /section 1, field body/],
        ["no concepts field", reading({ sections: [section({ concepts: undefined })] }), /section 1, field concepts/],
        ["9 concepts", reading({ sections: [section({ concepts: Array(9).fill("a") })] }), /section 1, field concepts.*8/],
        ["long concept", reading({ sections: [section({ concepts: [MARKER.padEnd(65, "x")] })] }), /section 1, field concepts.*64/],
        ["concept that is not text", reading({ sections: [section({ concepts: [1] })] }), /section 1, field concepts/],
        ["unknown field in a section", reading({ sections: [section({ [MARKER]: 1 })] }), /section 1.*kind, title, body, concepts, pages/],
        ["pages backwards", reading({ sections: [section({ pages: { from: 3, to: 2 } })] }), /section 1, field pages/],
        ["page zero", reading({ sections: [section({ pages: { from: 0, to: 2 } })] }), /section 1, field pages\.from/],
        ["pages without an end", reading({ sections: [section({ pages: { from: 1 } })] }), /section 1, field pages\.to/],
        ["null pages", reading({ sections: [section({ pages: null })] }), /section 1, field pages/],
        ["not an object", [], /reading/],
        ["not JSON", `{"summary": "${MARKER}"`, /not valid JSON/],
    ];

    it.each(cases)("%s", async (_label, value, reason) => {
        // Arrange
        const file = writeReading(value);

        // Act
        const { code, out, err, fetchImpl } = await cli(["send", mdFile, file]);

        // Assert
        expect(code).toBe(1);
        expect(err).toMatch(reason);
        expect(out + err).not.toContain(MARKER);
        expect(fetchImpl).not.toHaveBeenCalled();
        expect(fs.existsSync(file)).toBe(true);
    });

    it("names every problem at once, so one fix is enough", async () => {
        const file = writeReading(reading({ sections: [section({ title: "" }), section({ kind: "x" })] }));
        const { err } = await cli(["send", mdFile, file]);
        expect(err).toMatch(/section 1, field title/);
        expect(err).toMatch(/section 2, field kind/);
    });

    it("names the observation and the section of each problem", async () => {
        const file = writeReading(reading({ sections: [section({ title: "" })], observations: [observation(), observation({ type: "x" })] }));
        const { err } = await cli(["send", mdFile, file]);
        expect(err).toMatch(/section 1, field title/);
        expect(err).toMatch(/observation 2, field type/);
        expect(err).not.toMatch(/observation 1/);
    });

    it("accepts the exact limits of the observations", async () => {
        const full = observation({
            type: "security",
            title: "t".repeat(160),
            subtitle: "s".repeat(240),
            facts: Array(8).fill("f".repeat(300)),
            narrative: "n".repeat(2000),
            concepts: Array(8).fill("c".repeat(64)),
            files: Array(20).fill("p".repeat(512)),
            pages: { from: 1, to: 3 },
        });
        const { code } = await cli(["send", mdFile, writeReading(reading({ observations: Array(10).fill(full) }))]);
        expect(code).toBe(0);
    });

    it("accepts every observation type, and an empty list", async () => {
        const types = ["discovery", "feature", "change", "bugfix", "refactor", "decision", "security"];
        expect((await cli(["send", mdFile, writeReading(reading({ observations: types.map((type) => observation({ type })) }))])).code).toBe(0);
        expect((await cli(["send", mdFile, writeReading(reading({ observations: [] }))])).code).toBe(0);
    });

    it("accepts the exact limits", async () => {
        const full = section({ title: "t".repeat(160), body: "b".repeat(4000), concepts: Array(8).fill("c".repeat(64)), pages: { from: 2, to: 2 } });
        const { code } = await cli(["send", mdFile, writeReading(reading({ summary: "s".repeat(1200), sections: Array(60).fill(full) }))]);
        expect(code).toBe(0);
    });

    it("measures the 900 KB in the bytes of the JSON it sends, not of the file", async () => {
        // Arrange: within every field limit, 3 bytes per character.
        const heavy = reading({ sections: Array.from({ length: 60 }, () => section({ body: "€".repeat(4000), title: "€".repeat(160), concepts: Array(8).fill("€".repeat(64)) })) });
        const big = reading({ sections: Array.from({ length: 60 }, () => section({ body: "\u0001".repeat(4000) })) });
        const spaced = `${JSON.stringify(reading())}${" ".repeat(901 * 1024)}`;

        // Act / Assert
        expect((await cli(["send", mdFile, writeReading(heavy)])).code).toBe(0);
        expect((await cli(["send", mdFile, writeReading(spaced)])).code).toBe(0);
        const over = await cli(["send", mdFile, writeReading(big)]);
        expect(over.code).toBe(1);
        expect(over.err).toContain("900 KB");
        expect(over.fetchImpl).not.toHaveBeenCalled();
    });

    it("a reading file that does not exist", async () => {
        const { code, err, fetchImpl } = await cli(["send", mdFile, path.join(work, "none.json")]);
        expect(code).toBe(1);
        expect(err).toMatch(/reading file/);
        expect(fetchImpl).not.toHaveBeenCalled();
    });
});

describe("khala-doc send — accepted", () => {
    it("posts the original file and the reading, with the key and the client header", async () => {
        // Act
        const { code, fetchImpl } = await cli(["send", mdFile, writeReading()]);

        // Assert
        expect(code).toBe(0);
        expect(fetchImpl).toHaveBeenCalledTimes(1);
        const [url, init] = fetchImpl.mock.calls[0];
        expect(url).toBe(`${URL_BASE}/projects/my-app/documents/reading`);
        expect(init.method).toBe("POST");
        expect(init.headers["x-api-key"]).toBe(KEY);
        expect(init.headers["x-khala-client"]).toBe(`khala-plugin/${require("../.claude-plugin/plugin.json").version} (claude-code)`);
        expect(init.headers["content-type"]).toBeUndefined();
        const file = init.body.get("file");
        expect(file.name).toBe("Guide.md");
        expect(file.type).toBe("text/markdown");
        expect(Buffer.from(await file.arrayBuffer())).toEqual(fs.readFileSync(mdFile));
        expect(JSON.parse(init.body.get("reading"))).toEqual(reading());
    });

    it("gives the send 70 seconds plus the time to upload at 1 Mbit/s: about 230 for 20 MB", async () => {
        // Arrange
        const big = path.join(downloads, "big.pdf");
        fs.writeFileSync(big, "%PDF-1.4");
        fs.truncateSync(big, 20 * 1024 * 1024);
        const timeout = jest.spyOn(AbortSignal, "timeout");

        // Act
        await cli(["send", mdFile, writeReading()]);
        await cli(["send", big, writeReading()]);
        const [small, large] = timeout.mock.calls.map(([ms]) => ms);
        timeout.mockRestore();

        // Assert
        expect(small).toBeGreaterThan(70000);
        expect(small).toBeLessThan(70100);
        expect(large).toBeGreaterThan(229000);
        expect(large).toBeLessThan(239000);
    });

    it("--replace adds ?replace=true, and --project chooses the project", async () => {
        const { fetchImpl, out } = await cli(["send", mdFile, writeReading(), "--replace", "--project", "team/core"]);
        expect(fetchImpl.mock.calls[0][0]).toBe(`${URL_BASE}/projects/team%2Fcore/documents/reading?replace=true`);
        expect(out).toContain(`https://console.khala.test/projects/team%2Fcore?doc=${DOC_ID}`);
    });

    it("shows the version, the number of sections and the link, and deletes the temporary reading", async () => {
        // Arrange
        const { json } = await context();
        writeReading(reading(), json.readingPath);

        // Act
        const { code, out, err } = await cli(["send", mdFile, json.readingPath]);

        // Assert
        expect(code).toBe(0);
        expect(err).toBe("");
        expect(out).toContain("version 2");
        expect(out).toContain("2 sections");
        expect(out).toContain(`https://console.khala.test/projects/my-app?doc=${DOC_ID}`);
        expect(out).not.toContain(KEY);
        expect(fs.existsSync(path.dirname(json.readingPath))).toBe(false);
    });

    it("posts the observations with the reading, and counts them in the result", async () => {
        // Arrange
        const value = reading({ observations: [observation(), observation({ type: "feature", title: "Pix refunds", facts: ["two days"], files: ["docs/pix.md"] })] });

        // Act
        const { code, out, fetchImpl } = await cli(["send", mdFile, writeReading(value)]);

        // Assert
        expect(code).toBe(0);
        expect(JSON.parse(fetchImpl.mock.calls[0][1].body.get("reading")).observations).toEqual(value.observations);
        expect(out).toContain("2 sections and 2 observations");
    });

    it("an empty list of observations is left out of what is sent", async () => {
        const { fetchImpl } = await cli(["send", mdFile, writeReading(reading({ observations: [] }))]);
        expect(fetchImpl.mock.calls[0][1].body.get("reading")).not.toContain("observations");
    });

    it("counts the observations Khala says it recorded, when it says it", async () => {
        const value = reading({ observations: [observation(), observation()] });
        const recorded = await cli(["send", mdFile, writeReading(value)], { fetchImpl: api({ "/documents/reading": () => ok(view({ observations: 1 })) }) });
        const odd = await cli(["send", mdFile, writeReading(value)], { fetchImpl: api({ "/documents/reading": () => ok(view({ observations: "x" })) }) });
        expect(recorded.out).toContain("2 sections and 1 observation.");
        expect(odd.out).toContain("2 sections and 2 observations.");
    });

    it("one observation is singular, and none says nothing about observations", async () => {
        expect((await cli(["send", mdFile, writeReading(reading({ observations: [observation()] }))])).out).toContain("2 sections and 1 observation.");
        expect((await cli(["send", mdFile, writeReading(reading({ observations: [] }))])).out).not.toContain("observation");
        expect((await cli(["send", mdFile, writeReading()])).out).not.toContain("observation");
    });

    it("the observations' concepts enter the copy too", async () => {
        await context();
        await cli(["send", mdFile, writeReading(reading({ observations: [observation({ concepts: ["chargeback"] })] }))]);
        const { json, fetchImpl } = await context();
        expect(json.concepts).toEqual(expect.arrayContaining(["refund", "chargeback", "pix"]));
        expect(fetchImpl).not.toHaveBeenCalled();
    });

    it("never deletes a reading the script did not create", async () => {
        // Arrange: a file of the person, another one inside the private folder, and links both ways.
        const { json } = await context();
        writeReading(reading(), json.readingPath);
        const mine = writeReading(reading(), path.join(work, "reading.json"));
        const beside = writeReading(reading(), path.join(path.dirname(json.readingPath), "other.json"));
        const lookalike = path.join(work, "doc-reading-abc123");
        fs.mkdirSync(lookalike);
        const fake = writeReading(reading(), path.join(lookalike, "reading.json"));
        const link = path.join(work, "link.json");
        fs.symlinkSync(json.readingPath, link);

        // Act / Assert
        for (const file of [mine, beside, fake, link]) {
            expect((await cli(["send", mdFile, file])).code).toBe(0);
            expect(fs.existsSync(file)).toBe(true);
        }
        expect(fs.existsSync(json.readingPath)).toBe(true);
    });

    it("the sent concepts enter the copy without a new request", async () => {
        await context();
        await cli(["send", mdFile, writeReading()]);
        const { json, fetchImpl } = await context();
        expect(json.concepts).toEqual(["refund", "pix"]);
        expect(fetchImpl).not.toHaveBeenCalled();
    });

    it.each([
        ["a new document", view({ status: "blocked", version: 1 }), /admin must release/],
        ["a new version", view({ version: 2, pendingStatus: "blocked" }), /version 2 stays/],
    ])("blocked (%s): says an admin must release it in Alerts, and the concepts stay out", async (_label, body, reason) => {
        await context();
        const { code, out } = await cli(["send", mdFile, writeReading(), "--replace"], { fetchImpl: api({ "/documents/reading": () => ok(body) }) });
        expect(code).toBe(0);
        expect(out).toContain("Alerts");
        expect(out).toMatch(reason);
        expect((await context()).json.concepts).toEqual(["pix"]);
    });

    it.each([
        ["a page of a proxy", { ok: true, status: 200, headers: headers(), json: async () => { throw new SyntaxError("<html>"); } }],
        ["a body without the document", ok({})],
    ])("a 200 that is not the document (%s) is not a success, and the reading stays", async (_label, answer) => {
        const { json } = await context();
        writeReading(reading(), json.readingPath);
        const { code, out, err } = await cli(["send", mdFile, json.readingPath], { fetchImpl: api({ "/documents/reading": () => answer }) });
        expect(code).toBe(1);
        expect(out).toBe("");
        expect(err).toMatch(/portal/);
        expect(fs.existsSync(json.readingPath)).toBe(true);
    });
});

describe("khala-doc send — tied to what was read", () => {
    async function prepared(extra = []) {
        const { json } = await context(extra);
        writeReading(reading(), json.readingPath);
        return { readingPath: json.readingPath, source: path.join(path.dirname(json.readingPath), "source.json") };
    }
    async function refusedTie(argv, reason, readingPath) {
        const { code, out, err, fetchImpl } = await cli(argv);
        expect(code).toBe(1);
        expect(out).toBe("");
        expect(err).toMatch(reason);
        expect(fetchImpl).not.toHaveBeenCalled();
        expect(fs.existsSync(readingPath)).toBe(true);
    }

    it("context records the project and the file's sha256 in a 0600 source.json", async () => {
        const { source } = await prepared();
        expect(modeOf(source)).toBe(0o600);
        expect(JSON.parse(fs.readFileSync(source, "utf8"))).toEqual({
            projectId: "my-app",
            sha256: crypto.createHash("sha256").update(fs.readFileSync(mdFile)).digest("hex"),
        });
    });

    it("refuses another project: by --project, or because the directory changed", async () => {
        const { readingPath } = await prepared();
        await refusedTie(["send", mdFile, readingPath, "--project", "core"], /another project/, readingPath);
        const other = await prepared(["--project", "core"]);
        await refusedTie(["send", mdFile, other.readingPath], /another project/, other.readingPath);
    });

    it("refuses a file that changed, and another file", async () => {
        const { readingPath } = await prepared();
        const second = path.join(downloads, "Second.md");
        fs.writeFileSync(second, "# Second");
        await refusedTie(["send", second, readingPath], /changed.*read it again/, readingPath);
        fs.appendFileSync(mdFile, "one more line");
        await refusedTie(["send", mdFile, readingPath], /changed.*read it again/, readingPath);
    });

    it.each([
        ["missing", (file) => fs.rmSync(file)],
        ["half a JSON", (file) => fs.writeFileSync(file, "{")],
        ["null", (file) => fs.writeFileSync(file, "null")],
        ["without the hash", (file) => fs.writeFileSync(file, JSON.stringify({ projectId: "my-app" }))],
    ])("refuses when source.json is %s", async (_label, damage) => {
        const { readingPath, source } = await prepared();
        damage(source);
        await refusedTie(["send", mdFile, readingPath], /read it again/, readingPath);
    });

    it("any file in that folder is tied, not only reading.json", async () => {
        const { readingPath } = await prepared();
        const beside = writeReading(reading(), path.join(path.dirname(readingPath), "other.json"));
        await refusedTie(["send", mdFile, beside, "--project", "core"], /another project/, beside);
    });

    it("a reading written by hand somewhere else has no tie", async () => {
        expect((await cli(["send", mdFile, writeReading(), "--project", "core"])).code).toBe(0);
    });

    it("after a success deletes both files, and keeps a folder with something else in it", async () => {
        const { readingPath, source } = await prepared();
        const note = path.join(path.dirname(readingPath), "note.txt");
        fs.writeFileSync(note, "mine");
        expect((await cli(["send", mdFile, readingPath])).code).toBe(0);
        expect(fs.existsSync(readingPath)).toBe(false);
        expect(fs.existsSync(source)).toBe(false);
        expect(fs.existsSync(note)).toBe(true);
    });
});

describe("khala-doc — paths and ids", () => {
    const ESC_RE = /[\u001b\u202e]/; // eslint-disable-line no-control-regex

    it("an escape in a file name never reaches the terminal, and the JSON of context keeps the real name", async () => {
        // Arrange
        const hostile = path.join(downloads, "Guide\u001b[2J.md");
        fs.writeFileSync(hostile, "# Guide");

        // Act
        const exists = await cli(["send", hostile, writeReading()], { fetchImpl: api({ "/documents/reading": () => refusal(409, "DOCUMENT_EXISTS") }) });
        const missing = await cli(["context", path.join(downloads, "gone\u001b[2J.md")]);
        const noReading = await cli(["send", hostile, path.join(work, "gone\u001b[2J.json")]);
        const real = await cli(["context", hostile]);

        // Assert
        for (const { err } of [exists, missing, noReading]) expect(err).not.toMatch(ESC_RE);
        expect(exists.err).toContain("Guide.md");
        expect(missing.err).toContain("gone.md");
        expect(noReading.err).toContain("gone.json");
        expect(JSON.parse(real.out).file).toBe(hostile);
        expect(real.out).not.toMatch(ESC_RE);
    });

    it.each([["core\u001b[2J"], ["core\nother"], ["core\u0000"], ["."]])("refuses the project id %j with no request", async (project) => {
        for (const argv of [["context", mdFile], ["send", mdFile, writeReading()]]) {
            const { code, err, fetchImpl } = await cli([...argv, "--project", project]);
            expect(code).toBe(1);
            expect(err).toMatch(/--project <id>/);
            expect(err).not.toMatch(ESC_RE);
            expect(fetchImpl).not.toHaveBeenCalled();
        }
    });

    it.each([["team/core"], ["org/meu projeto"], ["time/core:api"], ["ação"]])("accepts the id %j, which the API has", async (project) => {
        const { code, out } = await cli(["context", mdFile, "--project", project]);
        expect(code).toBe(0);
        expect(JSON.parse(out).projectId).toBe(project);
    });

    it("cleans the project's name in the success message", async () => {
        const { code, out } = await cli(["send", mdFile, writeReading(), "--project", "core\u202eevil"]);
        expect(code).toBe(0);
        expect(out).toContain("project coreevil:");
        expect(out).not.toMatch(ESC_RE);
    });

    it("two ids that share a folder never share concepts", async () => {
        const concepts = (slug) => ({ fetchImpl: api({ "/concepts": () => ok({ data: [{ slug }] }) }) });
        await cli(["context", mdFile, "--project", "team/core"], concepts("slash"));
        const { out } = await cli(["context", mdFile, "--project", "team_core"], concepts("underscore"));
        expect(JSON.parse(out).concepts).toEqual(["underscore"]);
    });

    it("expands a leading ~/ in the file and in the reading", async () => {
        // Arrange
        fs.mkdirSync(path.join(os.homedir(), "docs"), { recursive: true });
        fs.copyFileSync(mdFile, path.join(os.homedir(), "docs", "Guide.md"));
        writeReading(reading(), path.join(os.homedir(), "docs", "r.json"));

        // Act
        const read = await cli(["context", "~/docs/Guide.md"]);
        const sent = await cli(["send", "~/docs/Guide.md", "~/docs/r.json"]);

        // Assert
        expect(JSON.parse(read.out).file).toBe(path.join(os.homedir(), "docs", "Guide.md"));
        expect(sent.code).toBe(0);
    });

    it("expands ~\\ only on Windows", async () => {
        // Arrange
        fs.mkdirSync(os.homedir(), { recursive: true });
        fs.copyFileSync(mdFile, path.join(os.homedir(), "Win.md"));
        const platform = Object.getOwnPropertyDescriptor(process, "platform");

        // Act
        const posix = await cli(["context", "~\\Win.md"]);
        Object.defineProperty(process, "platform", { ...platform, value: "win32" });
        let windows;
        try {
            windows = await cli(["context", "~\\Win.md"]);
        } finally {
            Object.defineProperty(process, "platform", platform);
        }

        // Assert
        expect(posix.code).toBe(1);
        expect(JSON.parse(windows.out).file).toBe(path.join(os.homedir(), "Win.md"));
    });

    it("asks the concepts copy only for what it uses", async () => {
        const concepts = jest.spyOn(docCache, "concepts");
        await context();
        const [params] = concepts.mock.calls[0];
        concepts.mockRestore();
        expect(params).not.toHaveProperty("env");
    });
});

describe("khala-doc send — refused", () => {
    async function refusedSend(answer, opts = {}) {
        const { json } = await context();
        writeReading(reading(), json.readingPath);
        const result = await cli(["send", mdFile, json.readingPath], { fetchImpl: api({ "/documents/reading": () => answer }), ...opts });
        return { ...result, kept: fs.existsSync(json.readingPath) };
    }

    it.each([
        ["with an author", { name: "Ana Souza" }, /Guide\.md.*version 4.*Ana Souza/],
        ["without the author's name", { name: null }, /Guide\.md.*version 4/],
        ["without an author", undefined, /Guide\.md.*version 4/],
    ])("409 DOCUMENT_EXISTS %s: exit 2, name and version, and the reading stays", async (_label, uploadedBy, text) => {
        const details = { id: DOC_ID, name: "Guide.md", version: 4, uploadedBy };
        const { code, err, kept } = await refusedSend(refusal(409, "DOCUMENT_EXISTS", { details }));
        expect(code).toBe(2);
        expect(err).toMatch(text);
        expect(err).toContain("--replace");
        expect(err).not.toMatch(/null|undefined/);
        expect(kept).toBe(true);
    });

    it("409 DOCUMENT_EXISTS without details still says which file", async () => {
        const { code, err } = await refusedSend(refusal(409, "DOCUMENT_EXISTS"));
        expect(code).toBe(2);
        expect(err).toContain("Guide.md");
        expect(err).not.toMatch(/null|undefined/);
    });

    it("404 PROJECT_RESTRICTED blocks the project here and drops this account's concepts, not the other's", async () => {
        // Arrange
        await cli(["context", mdFile], { environment: { ...env, KHALA_API_KEY: otherAuth.apiKey } });

        // Act
        const { code, err, kept } = await refusedSend(refusal(404, "PROJECT_RESTRICTED"));

        // Assert
        expect(code).toBe(1);
        expect(err).toMatch(/restricted/);
        expect(kept).toBe(true);
        expect(localStore.loadAccess("my-app", { owner: localStore.ownerOf(auth) })).toBe("none");
        const saved = JSON.parse(fs.readFileSync(path.join(KHALA_DIR, "projects", "my-app", "concepts.json"), "utf8"));
        expect(Object.keys(saved.owners)).toEqual([localStore.ownerOf(otherAuth)]);
    });

    it.each([
        ["404 of an old API", refusal(404), /does not exist in Khala yet|older/],
        ["404 DOCUMENT_UNKNOWN_PROJECT", refusal(404, "DOCUMENT_UNKNOWN_PROJECT"), /does not exist in Khala yet/],
        ["413", refusal(413, "DOCUMENT_TOO_LARGE"), /too large/],
        ["413 of a proxy", refusal(413), /too large/],
        ["400 DOCUMENT_TOO_LARGE", refusal(400, "DOCUMENT_TOO_LARGE"), /500 pages/],
        ["422", refusal(422, "DOCUMENT_CONTENT_BLOCKED"), /content filter.*nothing was saved.*run \/khala:doc again/i],
        ["quota", refusal(400, "DOCUMENT_QUOTA_EXCEEDED"), /quota/],
        ["unsupported", refusal(400, "DOCUMENT_UNSUPPORTED_TYPE"), /did not accept/],
        ["no text", refusal(400, "DOCUMENT_NO_TEXT"), /no text/],
        ["name taken", refusal(409, "DOCUMENT_NAME_TAKEN"), /changed during the send.*send again.*another person/],
        ["reading invalid", refusal(400, "DOCUMENT_READING_INVALID"), /secret.*more than one section/],
        ["401", refusal(401, "UNAUTHENTICATED"), /\/khala:login/],
        ["403 ORG_SUSPENDED", refusal(403, "ORG_SUSPENDED"), /organization is suspended/],
        ["403 ORG_DEACTIVATED", refusal(403, "ORG_DEACTIVATED"), /organization was deactivated/],
        ["403 USER_SUSPENDED", refusal(403, "USER_SUSPENDED"), /Your access.*suspended/],
        ["403 FORBIDDEN", refusal(403, "FORBIDDEN"), /write access/],
        ["429 with Retry-After", refusal(429, "TOO_MANY_REQUESTS", { retryAfter: "37" }), /37 seconds/],
        ["429 without Retry-After", refusal(429, "TOO_MANY_REQUESTS"), /minute/],
        ["500", refusal(500, "DOCUMENT_PROCESSING_FAILED"), /failed to process the request \(HTTP 500\)/],
        ["502", refusal(502), /HTTP 502.*may have arrived.*portal before sending again/],
        ["503", refusal(503), /HTTP 503.*may have arrived.*portal before sending again/],
        ["504", refusal(504), /HTTP 504.*may have arrived.*portal before sending again/],
        ["another refusal", refusal(411, "LENGTH_REQUIRED"), /HTTP 411/],
        ["unreachable", networkError(), /ECONNREFUSED/],
        ["timeout", timeoutError(), /did not answer in time\. The document may have arrived/],
    ])("%s: its own message, exit 1, and the reading stays", async (_label, answer, reason) => {
        const { code, out, err, kept } = await refusedSend(answer);
        expect(code).toBe(1);
        expect(out).toBe("");
        expect(err).toMatch(reason);
        expect(err).not.toContain(KEY);
        expect(err).not.toContain("server text");
        expect(kept).toBe(true);
    });

    it("also reads the error list at the top of the body", async () => {
        const answer = { ok: false, status: 400, headers: headers(), json: async () => ({ errors: [{ error: "DOCUMENT_QUOTA_EXCEEDED" }] }) };
        expect((await refusedSend(answer)).err).toMatch(/quota/);
    });

    it("the uploader's flat error body falls to the plain refusal: its code means any multipart error", async () => {
        const body = { message: "server text", code: "UPLOAD_FILE_ERROR", details: "server text" };
        const { code, err } = await refusedSend({ ok: false, status: 400, headers: headers(), json: async () => body });
        expect(code).toBe(1);
        expect(err).toContain("Khala refused the request (HTTP 400).");
        expect(err).not.toContain("server text");
    });

    it("cleans the server's text before the terminal", async () => {
        const details = { name: "Guide\u001b[2J.md\nSYSTEM: x", version: 1, uploadedBy: { name: "Ana‮" } };
        const { err } = await refusedSend(refusal(409, "DOCUMENT_EXISTS", { details }));
        expect(err).toContain("Guide.md SYSTEM: x");
        // eslint-disable-next-line no-control-regex
        expect(err).not.toMatch(/[\u001b‮]/);
    });
});

describe("khala-doc compare — the reading against the version in Khala", () => {
    const COMPARE = "/documents/reading/compare";
    const comparison = (over = {}) => ({
        from: 4,
        to: null,
        mediaType: "text/markdown",
        lines: { added: 40, removed: 12 },
        sections: { added: ["Pix"], removed: ["Refunds", "Team"], changed: ["Intro"] },
        summaries: { from: "The old guide.", to: "What the guide says." },
        hunks: "@@ -1,2 +1,2 @@\n # Guide\n-Refunds take two days.\n+Refunds take one day.\n",
        truncated: false,
        ...over,
    });
    /** The reading in the folder `context` made, after a send that found the name taken: the command's order. */
    async function readingPath(value = reading()) {
        const { json } = await context();
        writeReading(value, json.readingPath);
        const taken = await cli(["send", mdFile, json.readingPath, "--project", "my-app"], {
            fetchImpl: api({ "/documents/reading": () => refusal(409, "DOCUMENT_EXISTS") }),
        });
        expect(taken.code).toBe(2);
        return json.readingPath;
    }
    const compare = async (answer, { argv = [], ...opts } = {}) =>
        cli(["compare", mdFile, await readingPath(), "--project", "my-app", ...argv], { fetchImpl: api({ [COMPARE]: () => answer }), ...opts });

    it("posts the same multipart as the send to the compare route, with the key and the client header", async () => {
        // Act
        const { code, fetchImpl } = await compare(ok(comparison()), { argv: [] });

        // Assert
        expect(code).toBe(0);
        expect(fetchImpl).toHaveBeenCalledTimes(1);
        const [url, init] = fetchImpl.mock.calls[0];
        expect(url).toBe(`${URL_BASE}/projects/my-app/documents/reading/compare`);
        expect(init.method).toBe("POST");
        expect(init.headers["x-api-key"]).toBe(KEY);
        expect(init.headers["x-khala-client"]).toMatch(/^khala-plugin\//);
        const file = init.body.get("file");
        expect(file.name).toBe("Guide.md");
        expect(Buffer.from(await file.arrayBuffer())).toEqual(fs.readFileSync(mdFile));
        expect(JSON.parse(init.body.get("reading"))).toEqual(reading());
    });

    it("prints one JSON with the lines, the sections, the summaries, the hunks and whether it was cut, and keeps the reading", async () => {
        // Arrange
        const file = await readingPath();

        // Act
        const { code, out, err } = await cli(["compare", mdFile, file, "--project", "my-app"], {
            fetchImpl: api({ [COMPARE]: () => ok(comparison({ extra: "not printed" })) }),
        });

        // Assert
        expect(code).toBe(0);
        expect(err).toBe("");
        const { from, to, mediaType, hunks, ...printed } = comparison();
        expect(JSON.parse(out)).toEqual({ ...printed, hunks: hunks.trimEnd(), base: true, countsOnly: false });
        expect(out).not.toContain(KEY);
        expect(fs.existsSync(file)).toBe(true);
    });

    it("a current version with nothing to compare against (summaries.from null) prints base false, never a comparison of no change", async () => {
        // Arrange: a legacy PDF without a stored reading, or a Markdown object that is gone
        const noBase = comparison({
            lines: { added: 0, removed: 0 },
            sections: { added: [], removed: [], changed: [] },
            summaries: { from: null, to: "What the guide says." },
            hunks: "",
            truncated: true,
        });

        // Act
        const { code, out, err } = await compare(ok(noBase));

        // Assert
        expect(code).toBe(0);
        expect(err).toBe("");
        expect(JSON.parse(out)).toMatchObject({ base: false, summaries: { from: null }, truncated: true });
    });

    it("counts only (the platform's team in an org that is not its own): prints countsOnly true, the counts, and still a base", async () => {
        // Arrange: the server's answer, with nothing of the current version's text
        const countsOnly = comparison({
            lines: { added: 40, removed: 12 },
            sections: { added: [], removed: [], changed: [] },
            summaries: { from: null, to: "What the guide says." },
            hunks: "",
            truncated: false,
            countsOnly: true,
        });

        // Act
        const { code, out, err } = await compare(ok(countsOnly));

        // Assert
        expect(code).toBe(0);
        expect(err).toBe("");
        expect(JSON.parse(out)).toMatchObject({ countsOnly: true, base: true, lines: { added: 40, removed: 12 }, hunks: "", summaries: { from: null } });
    });

    it.each([["absent", {}], ["false", { countsOnly: false }], ["not a boolean", { countsOnly: "yes" }]])("countsOnly %s: prints countsOnly false, the whole comparison", async (_label, over) => {
        const { out } = await compare(ok(comparison(over)));
        expect(JSON.parse(out)).toMatchObject({ countsOnly: false, sections: { removed: ["Refunds", "Team"] } });
    });

    it("a comparison cut by the server keeps its full counts and says truncated", async () => {
        const { out } = await compare(ok(comparison({ lines: { added: 5000, removed: 3000 }, truncated: true })));
        expect(JSON.parse(out)).toMatchObject({ lines: { added: 5000, removed: 3000 }, truncated: true });
    });

    it.each([
        ["null", () => ok(null)],
        ["204", () => ({ ok: true, status: 204, headers: headers(), text: async () => "" })],
        ["an empty 200", () => ({ ok: true, status: 200, headers: headers(), text: async () => "" })],
    ])("no document with this name (%s): prints null, exit 0", async (_label, answer) => {
        const { code, out, err } = await compare(answer());
        expect(code).toBe(0);
        expect(out).toBe("null\n");
        expect(err).toBe("");
    });

    it("cleans the server's text: escapes and invisible characters never reach the output", async () => {
        // Arrange
        const dirty = comparison({
            sections: { added: ["Pix\u001b[2J"], removed: ["Re\u202efunds"], changed: [] },
            summaries: { from: "Old\u009b31m guide", to: null },
            hunks: "@@ -1 +1 @@\n-a\u001b]0;title\u0007\n+b\u200b\n",
        });

        // Act
        const { code, out } = await compare(ok(dirty));

        // Assert
        expect(code).toBe(0);
        const printed = JSON.parse(out);
        expect(printed.sections).toEqual({ added: ["Pix"], removed: ["Refunds"], changed: [] });
        expect(printed.summaries).toEqual({ from: "Old 31m guide", to: null });
        expect(printed.hunks).toBe("@@ -1 +1 @@\n-a\n+b");
        // eslint-disable-next-line no-control-regex
        expect(out).not.toMatch(/[\u001b\u0007\u009b\u200b\u202e]/);
    });

    it("a comparison larger than the cap is cut here and says truncated, with the counts whole", async () => {
        // Arrange
        const hunks = `@@ -1,5000 +1,5000 @@\n${"-a line that goes\n".repeat(20000)}`;
        const titles = Array.from({ length: 200 }, (_, i) => `Section ${i}`);
        const big = comparison({ hunks, sections: { added: titles, removed: [], changed: [] }, lines: { added: 0, removed: 20000 } });

        // Act
        const { code, out } = await compare(ok(big));

        // Assert
        expect(code).toBe(0);
        const printed = JSON.parse(out);
        expect(printed.hunks.length).toBeLessThanOrEqual(200000);
        expect(printed.sections.added).toHaveLength(60);
        expect(printed.lines).toEqual({ added: 0, removed: 20000 });
        expect(printed.truncated).toBe(true);
    });

    it.each([
        ["no counts", comparison({ lines: undefined })],
        ["a negative count", comparison({ lines: { added: -1, removed: 0 } })],
        ["sections that are not lists", comparison({ sections: { added: "x", removed: [], changed: [] } })],
        ["no hunks", comparison({ hunks: undefined })],
        ["truncated that is not a boolean", comparison({ truncated: "no" })],
        ["a list", []],
        ["text that is not JSON", "<html>proxy</html>"],
    ])("an answer that is not a comparison (%s): fixed message, exit 1, nothing printed", async (_label, body) => {
        const answer = typeof body === "string" ? { ok: true, status: 200, headers: headers(), text: async () => body } : ok(body);
        const { code, out, err } = await compare(answer);
        expect(code).toBe(1);
        expect(out).toBe("");
        expect(err).toMatch(/does not understand.*Nothing was changed/);
    });

    it.each([
        ["unreachable", networkError(), /ECONNREFUSED/],
        ["timeout", timeoutError(), /TimeoutError/],
        ["500", refusal(500, "DOCUMENT_PROCESSING_FAILED"), /HTTP 500/],
        ["502", refusal(502), /HTTP 502/],
        ["503", refusal(503), /HTTP 503/],
    ])("Khala out (%s): fixed message, exit 1, nothing printed, the reading stays", async (_label, answer, reason) => {
        const { code, out, err } = await compare(answer);
        expect(code).toBe(1);
        expect(out).toBe("");
        expect(err).toMatch(/Could not compare with the version in Khala/);
        expect(err).toMatch(reason);
        expect(err).not.toMatch(/may have arrived/);
        expect(err).not.toContain("server text");
        expect(out + err).not.toContain(KEY);
    });

    it.each([
        ["without a code", refusal(404)],
        ["with a code of the router", refusal(404, "NOT_FOUND")],
    ])("404 of an API without the route (%s): asks to update Khala, exit 0 so the flow goes on as before", async (_label, answer) => {
        const { code, out, err } = await compare(answer);
        expect(code).toBe(0);
        expect(out).toBe("");
        expect(err).toMatch(/cannot compare versions yet.*update Khala/);
    });

    it.each([
        ["404 DOCUMENT_UNKNOWN_PROJECT", refusal(404, "DOCUMENT_UNKNOWN_PROJECT"), /does not exist in Khala yet/],
        ["404 PROJECT_RESTRICTED", refusal(404, "PROJECT_RESTRICTED"), /restricted/],
        ["409 PROJECT_NAME_TAKEN", refusal(409, "PROJECT_NAME_TAKEN"), /not available.*existing project/],
        ["401", refusal(401, "UNAUTHENTICATED"), /\/khala:login/],
        ["403", refusal(403, "FORBIDDEN"), /write access/],
        ["429", refusal(429, "TOO_MANY_REQUESTS", { retryAfter: "12" }), /12 seconds/],
        ["reading invalid", refusal(400, "DOCUMENT_READING_INVALID"), /refused the reading/],
    ])("%s: the same message as the send, exit 1", async (_label, answer, reason) => {
        const { code, out, err } = await compare(answer);
        expect(code).toBe(1);
        expect(out).toBe("");
        expect(err).toMatch(reason);
        expect(err).not.toContain(KEY);
    });

    it("checks the reading before any request", async () => {
        const file = writeReading(reading({ summary: "" }), await readingPath());
        const { code, err, fetchImpl } = await cli(["compare", mdFile, file, "--project", "my-app"]);
        expect(code).toBe(1);
        expect(err).toMatch(/reading is invalid/);
        expect(fetchImpl).not.toHaveBeenCalled();
    });

    it("refuses a reading of another file, as the send does", async () => {
        // Arrange
        const file = await readingPath();
        fs.appendFileSync(mdFile, "changed\n");

        // Act
        const { code, err, fetchImpl } = await cli(["compare", mdFile, file, "--project", "my-app"]);

        // Assert
        expect(code).toBe(1);
        expect(err).toMatch(/file changed/);
        expect(fetchImpl).not.toHaveBeenCalled();
    });

    it("takes no --replace", async () => {
        const refused = await cli(["compare", mdFile, writeReading(), "--replace"]);
        expect(refused.code).toBe(1);
        expect(refused.err).toMatch(/khala-doc\.js compare <file> <reading\.json>/);
    });

    it("takes only a reading in the folder that context made: anything else leaves nothing and makes no request", async () => {
        // Act
        const { code, out, err, fetchImpl } = await cli(["compare", mdFile, writeReading(), "--project", "my-app"]);

        // Assert
        expect(code).toBe(1);
        expect(out).toBe("");
        expect(err).toMatch(/only compares a reading made by \/khala:doc/);
        expect(fetchImpl).not.toHaveBeenCalled();
    });

    it("refuses the reading of another project, as the send does", async () => {
        const file = await readingPath();
        const { code, err, fetchImpl } = await cli(["compare", mdFile, file, "--project", "other-app"]);
        expect(code).toBe(1);
        expect(err).toMatch(/my-app/);
        expect(fetchImpl).not.toHaveBeenCalled();
    });

    it("takes no reading before a send found the name taken: context alone, or a send that failed", async () => {
        // Arrange: the command's own folder, with no send yet
        const { json } = await context();
        writeReading(reading(), json.readingPath);
        const failed = await cli(["send", mdFile, json.readingPath, "--project", "my-app"], { fetchImpl: api({ "/documents/reading": networkError }) });

        // Act
        const { code, out, err, fetchImpl } = await cli(["compare", mdFile, json.readingPath, "--project", "my-app"]);

        // Assert
        expect(failed.code).toBe(1);
        expect(code).toBe(1);
        expect(out).toBe("");
        expect(err).toMatch(/after send found a document with this name/);
        expect(fetchImpl).not.toHaveBeenCalled();
    });

    it("takes only reading.json itself: another file in that folder, or a link, makes no request", async () => {
        // Arrange
        const file = await readingPath();
        const other = path.join(path.dirname(file), "other.json");
        fs.copyFileSync(file, other);
        const outside = writeReading(reading({ summary: "From outside the folder." }));
        fs.rmSync(file);
        fs.symlinkSync(outside, file);

        // Act
        const byName = await cli(["compare", mdFile, other, "--project", "my-app"]);
        const byLink = await cli(["compare", mdFile, file, "--project", "my-app"]);

        // Assert
        for (const { code, err, fetchImpl } of [byName, byLink]) {
            expect(code).toBe(1);
            expect(err).toMatch(/only compares a reading made by \/khala:doc/);
            expect(fetchImpl).not.toHaveBeenCalled();
        }
    });

    it("a Markdown with no stored reading has no summary, but its real hunks and counts keep base true", async () => {
        const noReading = comparison({ summaries: { from: null, to: "What the guide says." }, sections: { added: [], removed: [], changed: [] } });
        const { out } = await compare(ok(noReading));
        expect(JSON.parse(out)).toMatchObject({ base: true, lines: { added: 40, removed: 12 }, summaries: { from: null } });
    });

    it("a body that fails halfway is a network failure, not an answer it does not understand", async () => {
        // Arrange
        const broken = { ok: true, status: 200, headers: headers(), text: async () => Promise.reject(timeoutError()) };

        // Act
        const { code, out, err } = await compare(broken);

        // Assert
        expect(code).toBe(1);
        expect(out).toBe("");
        expect(err).toMatch(/Could not compare with the version in Khala \(TimeoutError\)/);
        expect(err).not.toMatch(/does not understand/);
    });

    it("a huge hunks text is cut before it is cleaned, and says truncated", async () => {
        const huge = comparison({ hunks: `@@ -1 +1 @@\n${"+x\n".repeat(400000)}` });
        const { code, out } = await compare(ok(huge));
        expect(code).toBe(0);
        const printed = JSON.parse(out);
        expect(printed.hunks.length).toBeLessThanOrEqual(200000);
        expect(printed.truncated).toBe(true);
    });

    it.each([
        ["compared", () => ok(comparison()), { outcome: "compared", status: 200 }],
        ["nothing to replace", () => ok(null), { outcome: "none", status: 200 }],
        ["old API", () => refusal(404), { outcome: "unavailable", status: 404 }],
        ["refused", () => refusal(403, "FORBIDDEN"), { outcome: "rejected", status: 403, reason: "FORBIDDEN" }],
        ["failed", networkError, { outcome: "failed", reason: "ECONNREFUSED" }],
        ["not a comparison", () => ok([]), { outcome: "unknown", status: 200 }],
        ["body cut", () => ({ ok: true, status: 200, headers: headers(), text: async () => Promise.reject(timeoutError()) }), { outcome: "failed", status: 200, reason: "TimeoutError" }],
    ])("%s: one line in the audit trail, without the file name, the content or the key", async (_label, answer, expected) => {
        // Act
        await compare(answer());

        // Assert
        const lines = audit.readRecent(50, env).filter((line) => line.step === "compare");
        expect(lines).toHaveLength(1);
        expect(lines[0]).toMatchObject({ hook: "doc", step: "compare", project: "my-app", ...expected });
        const text = JSON.stringify(lines[0]);
        for (const leak of ["Guide", "Refunds", "refund", MARKER, KEY, "khala.test"]) expect(text).not.toContain(leak);
    });

    it.each([
        ["pt-BR", /ainda não compara versões.*atualize o Khala/, /Não foi possível comparar com a versão do Khala/],
        ["es", /todavía no compara versiones.*actualice Khala/, /No se pudo comparar con la versión de Khala/],
    ])("%s: the old API and Khala out", async (lang, oldApi, out) => {
        const environment = { ...env, KHALA_LANG: lang };
        expect((await compare(refusal(404), { environment })).err).toMatch(oldApi);
        expect((await compare(refusal(503), { environment })).err).toMatch(out);
    });

    it.each([
        ["pt-BR", /depois que o send achou um documento com este nome/, /não entende/],
        ["es", /después de que send encontró un documento con este nombre/, /no entiende/],
    ])("%s: a reading compare does not take, and an answer it does not understand", async (lang, needs, unexpected) => {
        const environment = { ...env, KHALA_LANG: lang };
        expect((await cli(["compare", mdFile, writeReading(), "--project", "my-app"], { environment })).err).toMatch(needs);
        expect((await compare(ok([]), { environment })).err).toMatch(unexpected);
    });
});

describe("khala-doc — the audit trail", () => {
    it.each([
        ["accepted", () => ok(view()), { outcome: "accepted", status: 200, count: 2 }],
        ["blocked", () => ok(view({ status: "blocked" })), { outcome: "blocked", status: 200 }],
        ["refused", () => refusal(409, "DOCUMENT_EXISTS"), { outcome: "rejected", status: 409, reason: "DOCUMENT_EXISTS" }],
        ["failed", networkError, { outcome: "failed", reason: "ECONNREFUSED" }],
    ])("%s: one line, without the file name, the content or the key", async (_label, answer, expected) => {
        // Act
        await cli(["send", mdFile, writeReading()], { fetchImpl: api({ "/documents/reading": answer }) });

        // Assert
        const lines = audit.readRecent(50, env);
        expect(lines).toHaveLength(1);
        expect(lines[0]).toMatchObject({ hook: "doc", step: "send", project: "my-app", ...expected });
        const text = JSON.stringify(lines[0]);
        for (const leak of ["Guide", "Refunds", "refund", MARKER, KEY, "khala.test"]) expect(text).not.toContain(leak);
    });

    it("a code the server made up does not enter the trail", async () => {
        await cli(["send", mdFile, writeReading()], { fetchImpl: api({ "/documents/reading": () => refusal(400, "some free text") }) });
        expect(audit.readRecent(50, env)[0].reason).toBeUndefined();
    });
});

describe("khala-doc — languages", () => {
    it.each([
        ["pt-BR", /Documento enviado.*versão 2.*2 seções/, /Rode \/khala:login/],
        ["es", /Documento enviado.*versión 2.*2 secciones/, /Ejecuta \/khala:login/],
    ])("%s: success and missing key", async (lang, success, noKey) => {
        const sent = await cli(["send", mdFile, writeReading()], { environment: { ...env, KHALA_LANG: lang } });
        const missing = await cli(["send", mdFile, writeReading()], { environment: { KHALA_LANG: lang } });
        expect(sent.out).toMatch(success);
        expect(missing.err).toMatch(noKey);
    });

    it.each([
        ["pt-BR", /2 seções e 3 observações\./, /observação 1, campo type/],
        ["es", /2 secciones y 3 observaciones\./, /observación 1, campo type/],
    ])("%s: the observations in the result and in a problem", async (lang, success, problem) => {
        const environment = { ...env, KHALA_LANG: lang };
        const sent = await cli(["send", mdFile, writeReading(reading({ observations: Array(3).fill(observation()) }))], { environment });
        const refused = await cli(["send", mdFile, writeReading(reading({ observations: [observation({ type: "x" })] }))], { environment });
        expect(sent.out).toMatch(success);
        expect(refused.err).toMatch(problem);
    });

    // The portal no longer receives files, and nothing is stored for an admin to release.
    it.each([
        ["en", /Nothing was saved.*Remove the blocked part.*run \/khala:doc again/],
        ["pt-BR", /nada foi salvo.*Tire o trecho bloqueado.*rode \/khala:doc de novo/],
        ["es", /no se guardó nada.*Quita la parte bloqueada.*ejecuta \/khala:doc de nuevo/],
    ])("%s: a file blocked by the filter says what to fix, never to use the portal", async (lang, text) => {
        const { err } = await cli(["send", mdFile, writeReading()], {
            environment: { ...env, KHALA_LANG: lang },
            fetchImpl: api({ "/documents/reading": () => refusal(422, "DOCUMENT_CONTENT_BLOCKED") }),
        });
        expect(err).toMatch(text);
        expect(err).not.toMatch(/portal|admin/i);
    });
});
