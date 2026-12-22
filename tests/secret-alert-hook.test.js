"use strict";

// The hook that warns about a credential in a tool's answer (hooks/secret-alert.js). The person
// gets the notice, the org's admin gets the place, and the value goes nowhere.

const fs = require("fs");
const os = require("os");
const path = require("path");
const hook = require("../hooks/secret-alert");
const { createLocalStore, ownerOf } = require("../hooks/local-store");
const sessionSeen = require("../hooks/session-seen");

const UUID = "00000000-0000-4000-8000-000000000001";
const ENV = { KHALA_API_KEY: `p4f_${"live"}_fakekey`, KHALA_URL: "http://localhost:5001", KHALA_PROJECT: "shop", KHALA_LANG: "pt-BR" };
const AUTH = { url: ENV.KHALA_URL, apiKey: ENV.KHALA_API_KEY };
const SETTINGS = { enabled: true, report: true, options: ["login", "api_key", "database", "certificate"], prompt: "", lessons: [] };
const SECRET_LINE = `const CLIENT_SECRET = "${UUID}";`;

let dir;
let root;

beforeEach(() => {
    dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "khala-secret-alert-")));
    root = path.join(dir, "shop");
    write("functions/auth/sign-in.js", SECRET_LINE);
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

function write(name, content, base = root) {
    const file = path.join(base, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content);
    return file;
}

function harness({ settings = SETTINGS, send = async () => "accepted" } = {}) {
    const store = { ...createLocalStore({ baseDir: path.join(dir, "store") }), ownerOf };
    const stateDir = path.join(dir, "state");
    fs.mkdirSync(stateDir, { recursive: true });
    if (settings) store.updateAlerts("shop", () => ({ settings, settingsAt: Date.now() }), { owner: ownerOf(AUTH) });
    const trail = [];
    const deps = { store, stateDir, send: jest.fn(send), audit: (entry) => trail.push(entry) };
    const fire = async (event, env = ENV) => {
        const out = { data: "", write(text) { this.data += text; } };
        const input = typeof event === "string" ? event : JSON.stringify({ hook_event_name: "PostToolUse", session_id: "s1", cwd: root, ...event });
        await hook.run(env, out, { ...deps, input });
        return out.data ? JSON.parse(out.data) : null;
    };
    return { fire, deps, store, trail, stateDir };
}

const read = (file, content = SECRET_LINE) => ({ tool_name: "Read", tool_input: { file_path: path.join(root, file) }, tool_response: { type: "text", file: { filePath: path.join(root, file), content } } });
const bash = (command, stdout) => ({ tool_name: "Bash", tool_input: { command }, tool_response: { stdout, stderr: "" } });

const NOTICE =
    "Khala pegou um segredo exposto nesta sessão. Classificação: Senhas e acessos › Chaves e tokens · gravidade alta. " +
    "CLIENT_SECRET em functions/auth/sign-in.js. Rotacione o valor e tire-o do código. O admin da org foi avisado, sem o valor.";

describe("the notice", () => {
    it("says the classification, the field and the file, to the person and to the model", async () => {
        const h = harness();

        const answer = await h.fire(read("functions/auth/sign-in.js"));

        expect(answer.systemMessage).toBe(NOTICE);
        expect(answer.hookSpecificOutput.hookEventName).toBe("PostToolUse");
        expect(answer.hookSpecificOutput.additionalContext).toContain(NOTICE);
        expect(answer.hookSpecificOutput.additionalContext).toMatch(/Start your next reply with this notice, word for word/);
        expect(answer.hookSpecificOutput.additionalContext).toMatch(/Never repeat the exposed value/);
    });

    it("keeps the value out of the answer, the request, the local state and the audit trail", async () => {
        const h = harness();

        const answer = await h.fire(read("functions/auth/sign-in.js"));

        const state = fs.readdirSync(h.stateDir).map((name) => fs.readFileSync(path.join(h.stateDir, name), "utf8")).join("");
        expect(state).toContain("CLIENT_SECRET");
        for (const text of [JSON.stringify(answer), JSON.stringify(h.deps.send.mock.calls), state, JSON.stringify(h.trail)]) expect(text).not.toContain(UUID);
        expect(h.deps.send.mock.calls[0][0]).toMatchObject({
            projectId: "shop",
            sessionId: "s1",
            findings: [{ origin: "rule", category: "secret", severity: "high", option: "api_key", ruleId: "credential_value", field: "CLIENT_SECRET", file: "functions/auth/sign-in.js" }],
        });
    });

    it("counts several and names the first three", async () => {
        const h = harness();
        const content = ["A_SECRET", "B_SECRET", "C_SECRET", "D_SECRET"].map((name) => `${name}=${UUID}`).join("\n");

        const { systemMessage } = await h.fire(read("functions/auth/sign-in.js", content));

        expect(systemMessage).toMatch(/^Khala pegou 4 segredos expostos nesta sessão\./);
        expect(systemMessage).toContain("C_SECRET em");
        expect(systemMessage).not.toContain("D_SECRET");
        expect(systemMessage).toContain("E mais 1. Rotacione os valores");
    });

    it.each([
        ["en", "Khala caught a secret exposed in this session. Classification: Passwords and access › Keys and tokens · high severity."],
        ["es", "Khala detectó un secreto expuesto en esta sesión. Clasificación: Contraseñas y accesos › Claves y tokens · gravedad alta."],
    ])("speaks %s", async (KHALA_LANG, start) => {
        const answer = await harness().fire(read("functions/auth/sign-in.js"), { ...ENV, KHALA_LANG });

        expect(answer.systemMessage.startsWith(start)).toBe(true);
    });

    it("answers a failed call under its own event", async () => {
        const answer = await harness().fire({ hook_event_name: "PostToolUseFailure", tool_name: "Bash", tool_input: { command: "npm start" }, error: `Exit code 1\nCLIENT_SECRET=${UUID}` });

        expect(answer.hookSpecificOutput.hookEventName).toBe("PostToolUseFailure");
        expect(answer.systemMessage).toContain("CLIENT_SECRET em saída de comando.");
    });
});

describe("was the admin told?", () => {
    it.each(["retry", "rejected", "restricted", "unrecorded"])("does not say so when the API answers %s", async (outcome) => {
        const answer = await harness({ send: async () => outcome }).fire(read("functions/auth/sign-in.js"));

        expect(answer.systemMessage).toContain("CLIENT_SECRET");
        expect(answer.systemMessage).not.toContain("admin");
    });

    it.each([
        ["an isolated person", { ...SETTINGS, report: false }, ENV],
        ["an org with the alerts off", { ...SETTINGS, enabled: false }, { ...ENV, KHALA_SESSION_ALERTS: "1" }],
        ["no copy of the settings", null, { ...ENV, KHALA_SESSION_ALERTS: "1" }],
    ])("sends nothing for %s, and still warns", async (_name, settings, env) => {
        const h = harness({ settings });

        const answer = await h.fire(read("functions/auth/sign-in.js"), env);

        expect(answer.systemMessage).toContain("CLIENT_SECRET");
        expect(answer.systemMessage).not.toContain("admin");
        expect(h.deps.send).not.toHaveBeenCalled();
    });
});

describe("once per session", () => {
    it("says nothing the second time, and warns about another field of the same file", async () => {
        const h = harness();
        await h.fire(read("functions/auth/sign-in.js"));

        expect(await h.fire(read("functions/auth/sign-in.js"))).toBeNull();
        expect((await h.fire(read("functions/auth/sign-in.js", `${SECRET_LINE}\nDB_PASSWORD=Merch4nt!9`))).systemMessage).toContain("DB_PASSWORD");
        expect(h.deps.send).toHaveBeenCalledTimes(2);
        expect(await h.fire({ ...read("functions/auth/sign-in.js"), session_id: "s2" })).not.toBeNull();
    });

    it("warns once when the session and its subagents find it at the same time", async () => {
        const h = harness();
        const events = [undefined, "a1", "a2", "a3"].map((agent_id) => ({ ...read("functions/auth/sign-in.js"), agent_id }));

        const answers = await Promise.all(events.map((event) => h.fire(event)));

        expect(answers.filter(Boolean)).toHaveLength(1);
        expect(h.deps.send).toHaveBeenCalledTimes(1);
    });

    it("warns once about a secret repeated in the same answer", async () => {
        const h = harness();

        const { systemMessage } = await h.fire(read("functions/auth/sign-in.js", `${SECRET_LINE}\n`.repeat(2000)));

        expect(systemMessage).toBe(NOTICE);
        expect(Object.keys(sessionSeen.loadCounts("s1", hook.STATE_KIND, { dir: h.stateDir }))).toHaveLength(1);
        expect(h.deps.send.mock.calls[0][0].findings).toHaveLength(1);
    });
});

describe("the line it was seen on", () => {
    const seenOf = async (event) => {
        const h = harness();
        await h.fire(event);
        return h.deps.send.mock.calls[0][0].findings[0].seen;
    };

    it("goes with the finding, the value masked", async () => {
        const seen = await seenOf(read("functions/auth/sign-in.js"));

        expect(seen).toMatch(/^const CLIENT_SECRET = ".*••••.*";$/);
        expect(seen).not.toContain(UUID);
    });

    it.each([
        ["grep -n", `functions/auth/sign-in.js:12:${SECRET_LINE}`],
        ["a context line of grep", `functions/auth/sign-in.js-12-${SECRET_LINE}`],
        ["cat -n", `     2\t  ${SECRET_LINE}`],
    ])("without what %s puts before it: the file already says where", async (_name, stdout) => {
        write("functions/auth/sign-in.js", `const a = 1;\n  ${SECRET_LINE}\n`);

        expect(await seenOf(bash("grep -rn SECRET functions/auth/sign-in.js", stdout))).toMatch(/^const CLIENT_SECRET/);
    });

    it("keeps a prefix that is not the file, such as the key of a YAML line", async () => {
        write("config/app.yml", `client_secret: "${UUID}"\n`);

        const seen = await seenOf(read("config/app.yml", `client_secret: "${UUID}"`));

        expect(seen).toMatch(/^client_secret: /);
        expect(seen).not.toContain(UUID);
    });

    it.each([
        ["a color code", "\x1b[01;31m\x1b[K", "\x1b[m\x1b[K"],
        ["a zero-width space", "\u200b", ""],
    ])("masks a secret that %s splits, joined back by the cleaning", async (_name, before, after) => {
        const key = "sk_live_51HabcDEF1234567890xyz";
        const broken = `${key.slice(0, 7)}${before}${key.slice(7, 9)}${after}${key.slice(9)}`;
        const stdout = `${SECRET_LINE} OTHER=${broken}`;
        write("functions/auth/sign-in.js", stdout);

        const seen = await seenOf(read("functions/auth/sign-in.js", stdout));

        expect(seen).not.toMatch(/HabcDEF|1234567890xyz/);
        expect(seen).not.toContain(UUID);
    });

    it.each([
        ["macOS", "/Users/joao.silva/work/app/.env"],
        ["Linux", "/home/joao.silva/work/app/.env"],
        ["Windows", "C:\\Users\\joao.silva\\work\\app\\.env"],
    ])("hides the person's home folder (%s), even in a path that does not resolve", async (_name, place) => {
        const seen = await seenOf(bash("ssh box grep -rn SECRET .", `${place}:3:${SECRET_LINE}`));

        expect(seen).not.toContain("joao.silva");
        expect(seen).toContain("~");
    });

    it("is cut at the API's limit", async () => {
        const long = `${SECRET_LINE} // ${"x".repeat(400)}`;
        write("functions/auth/sign-in.js", long);

        expect((await seenOf(read("functions/auth/sign-in.js", long))).length).toBeLessThanOrEqual(hook.SEEN_MAX);
    });
});

describe("where it is", () => {
    const whereOf = async (event) => {
        const h = harness();
        const answer = await h.fire(event);
        return { file: h.deps.send.mock.calls[0][0].findings[0].file, notice: answer.systemMessage };
    };

    it.each([
        ["grep -n", `functions/auth/sign-in.js:12:${SECRET_LINE}`],
        ["grep -rn with another file first", `other.js:1:x\nfunctions/auth/sign-in.js:12:${SECRET_LINE}`],
        ["a context line of grep", `functions/auth/sign-in.js-12-${SECRET_LINE}`],
        ["grep without -n", `functions/auth/sign-in.js:${SECRET_LINE}`],
    ])("takes the file from %s", async (_name, stdout) => {
        expect((await whereOf(bash("grep -rn SECRET .", stdout))).file).toBe("functions/auth/sign-in.js");
    });

    it("takes the only file a command names, after its cd", async () => {
        expect((await whereOf(bash("cd functions && cat auth/sign-in.js | head -5", SECRET_LINE))).file).toBe("functions/auth/sign-in.js");
    });

    it.each([
        ["cat", SECRET_LINE],
        ["cat -n", `     2\t  ${SECRET_LINE}`],
    ])("of the files %s names, takes the one that holds the line", async (command, stdout) => {
        write("b.js", "x");
        write("functions/auth/sign-in.js", `const a = 1;\n  ${SECRET_LINE}\n`);

        expect((await whereOf(bash(`${command} b.js functions/auth/sign-in.js`, stdout))).file).toBe("functions/auth/sign-in.js");
    });

    it("takes the file of a grep that ran after a cd", async () => {
        expect((await whereOf(bash("cd functions && grep -rn SECRET .", `auth/sign-in.js:12:${SECRET_LINE}`))).file).toBe("functions/auth/sign-in.js");
    });

    it("takes the file of a diff that was saved and read", async () => {
        const diff = ["1\t+++ b/src/a.js", "2\t@@ -1 +1 @@", `3\t+${SECRET_LINE}`].join("\n");

        expect((await whereOf({ tool_name: "Read", tool_input: { file_path: path.join(root, "x.diff") }, tool_response: diff })).file).toBe("src/a.js");
    });

    it("takes the file from a diff and from git show", async () => {
        const diff = ["diff --git a/src/a.js b/src/a.js", "--- a/src/a.js", "+++ b/src/a.js", "@@ -1 +1 @@", `+${SECRET_LINE}`].join("\n");

        expect((await whereOf(bash("git diff", diff))).file).toBe("src/a.js");
        expect((await whereOf(bash("git show main:functions/auth/sign-in.js", SECRET_LINE))).file).toBe("functions/auth/sign-in.js");
    });

    it("names no file when none of the ones named holds the line", async () => {
        write("b.js", "x");
        write("c.js", "y");

        const { file, notice } = await whereOf(bash("cat b.js c.js; printenv", SECRET_LINE));

        expect(file).toBeNull();
        expect(notice).toContain("CLIENT_SECRET em saída de comando.");
    });

    it("takes the file Grep searched, when its lines do not say", async () => {
        const event = { tool_name: "Grep", tool_input: { path: path.join(root, "functions/auth/sign-in.js"), pattern: "SECRET" }, tool_response: { mode: "content", content: `12:${SECRET_LINE}` } };

        expect((await whereOf(event)).file).toBe("functions/auth/sign-in.js");
    });

    it("says it was a tool when an MCP tool answered", async () => {
        const event = { tool_name: "mcp__notes__read", tool_input: {}, tool_response: [{ type: "text", text: SECRET_LINE }] };

        expect((await whereOf(event)).notice).toContain("CLIENT_SECRET em resposta de uma ferramenta.");
    });

    it("gives only the name of a file outside the project", async () => {
        const outside = write("notes/keys.txt", SECRET_LINE, path.join(dir, "home"));

        const { file, notice } = await whereOf(bash(`cat ${outside}`, SECRET_LINE));

        expect(file).toBe("keys.txt");
        expect(notice).not.toContain(dir);
    });

    it("masks a secret inside the path or the field", async () => {
        const key = `sk_${"live"}_Ab12Cd34Ef56Gh78`;
        write(`config/${key}/a.js`, SECRET_LINE);

        const { file, notice } = await whereOf(read(`config/${key}/a.js`));

        expect(file).toBe(`config/sk_${"live"}_••••/a.js`);
        expect(notice).not.toContain(key);
    });

    it("sends a repository of a folder session to its own project, with its own settings", async () => {
        // Arrange — the session is open in a folder that only holds repositories
        const h = harness({ settings: null });
        const env = { ...ENV, KHALA_PROJECT: undefined };
        fs.mkdirSync(path.join(root, "core", ".git"), { recursive: true });
        const file = write("core/src/a.js", SECRET_LINE);
        h.store.updateAlerts("shop", () => ({ settings: SETTINGS, settingsAt: Date.now() }), { owner: ownerOf(AUTH) });
        h.deps.refreshAlertSettings = jest.fn(async () => ({ ...SETTINGS, lessons: [] }));

        // Act
        await h.fire({ tool_name: "Read", tool_input: { file_path: file }, tool_response: SECRET_LINE }, env);

        // Assert
        expect(h.deps.refreshAlertSettings.mock.calls[0][1]).toBe("core");
        expect(h.deps.send.mock.calls[0][0]).toMatchObject({ projectId: "core", findings: [{ file: "src/a.js" }] });
    });
});

describe("what it leaves alone", () => {
    it("a made-up value of a test file, printed among others or in a diff", async () => {
        write("b.js", "x");
        write("tests/auth.test.js", SECRET_LINE);
        const diff = ["+++ b/tests/auth.test.js", "@@ -1 +1 @@", `+${SECRET_LINE}`].join("\n");

        expect(await harness().fire(bash("cat b.js tests/auth.test.js", SECRET_LINE))).toBeNull();
        expect(await harness().fire(bash("git diff", diff))).toBeNull();
    });

    it("the files of a pattern: the tests' are left out, the code's are not", async () => {
        write("tests/fixtures/app/config/dev.js", SECRET_LINE);
        write("config/dev.js", SECRET_LINE);
        write("config/.hidden.js", "x");

        expect(await harness().fire(bash("cat tests/fixtures/app/config/*.js b.js", SECRET_LINE))).toBeNull();
        const h = harness();
        await h.fire(bash("cat config/*.js b.js", SECRET_LINE));
        expect(h.deps.send.mock.calls[0][0].findings[0].file).toBe("config/dev.js");
    });

    describe("the code of a test, when nothing says the file", () => {
        const shown = (...lines) => harness().fire(bash("git show other:x", lines.join("\n")));
        const CONFIG = [`module.exports = {`, `    clientSecret: "${UUID}",`, "};"];

        it.each([
            ["a mock", "beforeEach(() => {", "    create.mockResolvedValue({", `        clientSecret: "${UUID}",`],
            ["a constant before the mocks", `    private static final String CLIENT_SECRET = "${UUID}";`, "", "    @Mock private UserService userService;"],
        ])("%s", async (_name, ...lines) => {
            expect(await shown(...lines)).toBeNull();
        });

        it.each([
            ["the same value in a config", ...CONFIG],
            ["a config after another header", "describe('x', () => {", "});", "== config.js", ...CONFIG],
            ["a config that starts as a file", "describe('x', () => {", "});", '"use strict";', ...CONFIG],
            ["the environment, even next to a test", "describe('x', () => {", "});", `CLIENT_SECRET="${UUID}"`],
            ["a config far from the test", "describe('x', () => {", ...Array(10).fill("    run();"), ...CONFIG],
            ["a call to a regex's test", `if (RE.test("a")) use({ clientSecret: "${UUID}" });`],
        ])("but not %s", async (_name, ...lines) => {
            expect(await shown(...lines)).not.toBeNull();
        });

        it("also in a file that keeps an output, but not its other lines", async () => {
            const test = ["    @ParameterizedTest", `    "{clientSecret: '${UUID}'}",`].join("\n");

            expect(await harness().fire(read("out/run.txt", test))).toBeNull();
            expect(await harness().fire(read("out/run.txt", `@Test\nCLIENT_SECRET=${UUID}`))).not.toBeNull();
        });

        it("nor a file that is known and is no test", async () => {
            const code = `describe("x", () => {});\n${SECRET_LINE}`;

            expect(await harness().fire(read("functions/auth/sign-in.js", code))).not.toBeNull();
        });
    });

    it("but not what another command printed after a test file", async () => {
        write("tests/auth.test.js", "x");

        expect(await harness().fire(bash("cat tests/auth.test.js; printenv", SECRET_LINE))).not.toBeNull();
    });

    it.each([
        ["an option the org turned off", { ...SETTINGS, options: ["login"] }],
        ["a place the team marked as wrong", { ...SETTINGS, lessons: [{ option: "api_key", file: "functions/auth/sign-in.js", field: "CLIENT_SECRET" }] }],
        ["an org with the alerts off", { ...SETTINGS, enabled: false }],
        ["a machine with no settings", null],
    ])("%s", async (_name, settings) => {
        const h = harness({ settings });

        expect(await h.fire(read("functions/auth/sign-in.js"))).toBeNull();
        expect(h.deps.send).not.toHaveBeenCalled();
    });

    it("warns about another field of a file with a lesson", async () => {
        const h = harness({ settings: { ...SETTINGS, lessons: [{ option: "api_key", file: "functions/auth/sign-in.js", field: "API_KEY" }] } });

        expect(await h.fire(read("functions/auth/sign-in.js"))).not.toBeNull();
    });

    it.each(["tests/auth.js", "src/__mocks__/a.js", "src/auth.test.js", "src/AuthServiceTest.java", "src/AuthIT.java", ".env.example", "config.sample.json"])("the made-up values of %s", async (file) => {
        expect(await harness().fire(read(file))).toBeNull();
    });

    it.each([
        ["broken JSON", "{"],
        ["an empty answer", bash("ls", "")],
        ["no answer", { tool_name: "Bash", tool_input: { command: "ls" } }],
        ["a binary file", () => read("functions/auth/sign-in.js", `\0\u0001\ufffd${SECRET_LINE}`)],
        ["an image", { tool_name: "Read", tool_input: {}, tool_response: { type: "image", file: { base64: SECRET_LINE } } }],
        ["ordinary code", () => read("functions/auth/sign-in.js", "const token = process.env.TOKEN;")],
    ])("%s", async (_name, event) => {
        expect(await harness().fire(typeof event === "function" ? event() : event)).toBeNull();
    });

    it.each([
        ["without a credential", { ...ENV, KHALA_API_KEY: undefined, KHALA_HOME: "/nowhere" }],
        ["inside the distillation", { ...ENV, KHALA_DISTILLING: "1" }],
        ["turned off on the machine", { ...ENV, KHALA_SESSION_ALERTS: "0" }],
    ])("everything, %s", async (_name, env) => {
        const h = harness();
        if (!env.KHALA_API_KEY) jest.spyOn(require("../hooks/session-capture"), "resolveAuth").mockReturnValue(null);

        expect(await h.fire(read("functions/auth/sign-in.js"), env)).toBeNull();
        jest.restoreAllMocks();
    });
});

describe("an answer with many secrets", () => {
    const many = (count) => Array.from({ length: count }, (_, at) => `SVC${at}_PASSWORD=Merch4nt!${at}x`).join("\n");

    it("tells 20 at a time, and the next answer tells the rest", async () => {
        const h = harness();
        const counts = [];
        for (let time = 0; time < 3; time++) {
            h.deps.send.mockClear();
            await h.fire(bash("printenv", many(30)));
            counts.push(h.deps.send.mock.calls.flatMap(([call]) => call.findings).length);
        }

        expect(counts).toEqual([20, 10, 0]);
    });

    it("reads text separated by NUL, as `env -0` prints it, and around a binary piece", async () => {
        const stdout = "PATH=/bin\0DB_PASSWORD=Merch4nt!9\0\u0001\ufffd\0API_PASSWORD=Merch4nt!8\0";

        const { systemMessage } = await harness().fire(bash("env -0", stdout));

        expect(systemMessage).toContain("DB_PASSWORD");
        expect(systemMessage).toContain("API_PASSWORD");
    });
});

it("an example file outside the session's folder is still an example", async () => {
    write("tests/fixtures/creds.js", SECRET_LINE, path.join(dir, "other"));

    expect(await harness().fire(bash("cat ../other/tests/fixtures/creds.js", SECRET_LINE))).toBeNull();
});

describe("cost", () => {
    it("looks for the project, which asks git, only when the answer has a secret", async () => {
        const resolve = jest.spyOn(require("../hooks/session-capture"), "resolveProjectId");

        await harness().fire(bash("ls", "ordinary output"));
        expect(resolve).not.toHaveBeenCalled();
        await harness().fire(bash("printenv", "DB_PASSWORD=Merch4nt!9"));
        expect(resolve).toHaveBeenCalled();
        resolve.mockRestore();
    });

    it("a secret already told asks nothing of the API again", async () => {
        const h = harness();
        write("other/creds.js", SECRET_LINE);
        fs.mkdirSync(path.join(root, "other/.git"));
        const refresh = jest.fn(async () => null);
        h.deps.refreshAlertSettings = refresh;
        const event = read("other/creds.js");

        await h.fire(event, { ...ENV, KHALA_PROJECT: undefined });
        await h.fire(event, { ...ENV, KHALA_PROJECT: undefined });

        expect(refresh).toHaveBeenCalledTimes(1);
    });

    // Far from the 5 s of the hook; the limit is loose because the coverage and a busy machine slow it.
    it("reads 512 KB without a finding in up to 400 ms of CPU", () => {
        const source = fs.readFileSync(path.join(__dirname, "../hooks/session-distill.js"), "utf8");
        const text = source.repeat(Math.ceil((512 * 1024) / source.length)).slice(0, 512 * 1024);
        const event = { tool_name: "Bash", tool_input: { command: "cat x" }, cwd: root, tool_response: { stdout: text, stderr: "" } };
        const cpuMs = () => {
            const start = process.cpuUsage();
            expect(hook.findingsOf(event, root, ENV)).toEqual([]);
            const used = process.cpuUsage(start);
            return (used.user + used.system) / 1000;
        };
        cpuMs();

        expect(Math.min(cpuMs(), cpuMs(), cpuMs())).toBeLessThan(400);
    });

    it("stops reading at 512 KB", () => {
        expect(hook.textOf({ a: "x".repeat(600 * 1024), b: "y" })).toHaveLength(512 * 1024);
    });
});
