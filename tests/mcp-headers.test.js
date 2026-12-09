"use strict";

// Tests of the MCP headers helper (rule 05, AAA). The promise: after `/khala:login`, the MCP
// tools work with nothing else to configure. The helper hands Claude Code the
// machine credential as a bearer token, only when that credential belongs to production (the
// only address of the MCP server), and never prints anything but a JSON object.

const fs = require("fs");
const os = require("os");
const path = require("path");
const { spawnSync } = require("child_process");
const { headersFor, main } = require("../hooks/mcp-headers");
const { DEFAULT_URL } = require("../hooks/default-url");

const KEY = "p4f_live_" + "a".repeat(64);
// The plugin build the MCP helper names, from the manifest it ships with.
const CLIENT = `khala-plugin/${require("../.claude-plugin/plugin.json").version} (claude-code)`;
const HELPER = path.join(__dirname, "..", "hooks", "mcp-headers.js");

let dir;
let file;

beforeEach(() => {
    delete process.env.KHALA_CLIENT_AGENT;
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "khala-mcp-headers-"));
    file = path.join(dir, "credentials");
});

afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
});

function sink() {
    let text = "";
    return { write: (chunk) => (text += chunk), text: () => text };
}

describe("mcp-headers — which credential becomes a header", () => {
    it("reads the process's credential when the environment it gets does not name one", () => {
        // Arrange
        fs.writeFileSync(file, `KHALA_API_KEY=${KEY}\nKHALA_URL=${DEFAULT_URL}\n`);
        const previous = process.env.KHALA_CREDENTIALS_FILE;
        process.env.KHALA_CREDENTIALS_FILE = file;

        try {
            // Act
            const headers = headersFor({});

            // Assert
            expect(headers).toEqual({ Authorization: `Bearer ${KEY}`, "x-khala-client": CLIENT });
        } finally {
            if (previous === undefined) delete process.env.KHALA_CREDENTIALS_FILE;
            else process.env.KHALA_CREDENTIALS_FILE = previous;
        }
    });

    it("run as another agent's helper (--agent grok): the client header names that agent", () => {
        // Arrange
        fs.writeFileSync(file, `KHALA_API_KEY=${KEY}\nKHALA_URL=${DEFAULT_URL}\n`);
        const out = sink();

        // Act
        main(out, { KHALA_CREDENTIALS_FILE: file }, ["--agent", "grok"]);

        // Assert
        expect(JSON.parse(out.text())["x-khala-client"]).toBe(CLIENT.replace("(claude-code)", "(grok-build)"));
    });

    it.each([
        ["an adapter it does not know", ["--agent", "evil"], CLIENT.replace(" (claude-code)", "")],
        ["--agent with no value", ["--agent"], CLIENT],
    ])("--agent with %s: never a guessed agent", (_case, argv, expected) => {
        // Arrange
        fs.writeFileSync(file, `KHALA_API_KEY=${KEY}\nKHALA_URL=${DEFAULT_URL}\n`);
        const out = sink();

        // Act
        main(out, { KHALA_CREDENTIALS_FILE: file }, argv);

        // Assert
        expect(JSON.parse(out.text())["x-khala-client"]).toBe(expected);
    });

    it("sends the login's key as a bearer token when the login is for production", () => {
        // Arrange
        fs.writeFileSync(file, `KHALA_API_KEY=${KEY}\nKHALA_URL=${DEFAULT_URL}\n`);

        // Act
        const headers = headersFor({ KHALA_CREDENTIALS_FILE: file });

        // Assert
        expect(headers).toEqual({ Authorization: `Bearer ${KEY}`, "x-khala-client": CLIENT });
    });

    it("treats a login without a URL as production, the default", () => {
        // Arrange
        fs.writeFileSync(file, `KHALA_API_KEY=${KEY}\n`);

        // Act + Assert
        expect(headersFor({ KHALA_CREDENTIALS_FILE: file })).toEqual({ Authorization: `Bearer ${KEY}`, "x-khala-client": CLIENT });
    });

    it.each([
        ["an upper-case host", "https://CONSOLE.khala.p4f.app/api"],
        ["the default https port", "https://console.khala.p4f.app:443/api"],
    ])("treats %s as production", (_label, url) => {
        // Arrange
        fs.writeFileSync(file, `KHALA_API_KEY=${KEY}\nKHALA_URL=${url}\n`);

        // Act + Assert
        expect(headersFor({ KHALA_CREDENTIALS_FILE: file })).toEqual({ Authorization: `Bearer ${KEY}`, "x-khala-client": CLIENT });
    });

    it("ignores a trailing slash in the login's URL", () => {
        // Arrange
        fs.writeFileSync(file, `KHALA_API_KEY=${KEY}\nKHALA_URL=${DEFAULT_URL}/\n`);

        // Act + Assert
        expect(headersFor({ KHALA_CREDENTIALS_FILE: file })).toEqual({ Authorization: `Bearer ${KEY}`, "x-khala-client": CLIENT });
    });

    it("keeps the key of a login to another environment away from production", () => {
        // Arrange
        fs.writeFileSync(file, `KHALA_API_KEY=${KEY}\nKHALA_URL=http://localhost:5001\n`);

        // Act + Assert
        expect(headersFor({ KHALA_CREDENTIALS_FILE: file })).toEqual({});
    });

    it.each([
        ["a host that only starts like production", "https://console.khala.p4f.app/api.example.com"],
        ["a path below the production base", "https://console.khala.p4f.app/api/other"],
        ["plain http to the production host", "http://console.khala.p4f.app/api"],
        ["another port on the production host", "https://console.khala.p4f.app:8443/api"],
        ["a query string", "https://console.khala.p4f.app/api?x=1"],
        ["a fragment", "https://console.khala.p4f.app/api#x"],
        ["text that is not a URL", "console.khala.p4f.app/api"],
    ])("keeps the key away from production for %s", (_label, url) => {
        // Arrange
        fs.writeFileSync(file, `KHALA_API_KEY=${KEY}\nKHALA_URL=${url}\n`);

        // Act + Assert
        expect(headersFor({ KHALA_CREDENTIALS_FILE: file })).toEqual({});
    });

    it("reads the process environment when none is given", () => {
        // Arrange — the suite points KHALA_CREDENTIALS_FILE at a temp file (tests/setup-env.js)
        fs.writeFileSync(process.env.KHALA_CREDENTIALS_FILE, `KHALA_API_KEY=${KEY}\n`);
        const out = sink();

        try {
            // Act
            const headers = headersFor();
            const code = main(out);

            // Assert
            expect(headers).toEqual({ Authorization: `Bearer ${KEY}`, "x-khala-client": CLIENT });
            expect([code, JSON.parse(out.text())]).toEqual([0, headers]);
        } finally {
            fs.rmSync(process.env.KHALA_CREDENTIALS_FILE, { force: true });
        }
    });

    it("sends nothing when there is no login on the machine", () => {
        // Act + Assert
        expect(headersFor({ KHALA_CREDENTIALS_FILE: path.join(dir, "missing") })).toEqual({});
    });

    it.each([
        ["no key line", `KHALA_URL=${DEFAULT_URL}\n`],
        ["an empty key", `KHALA_API_KEY=\n`],
        ["a key that is not a Khala api-key", "KHALA_API_KEY=eyJhbGciOiJIUzI1NiJ9.x.y\n"],
        ["a key with inner whitespace", `KHALA_API_KEY=${KEY} extra\n`],
        ["a key with a non-ASCII character", `KHALA_API_KEY=${KEY}é\n`],
        ["a placeholder", "KHALA_API_KEY=${KHALA_API_KEY}\n"],
    ])("sends nothing for %s", (_label, content) => {
        // Arrange
        fs.writeFileSync(file, content);

        // Act + Assert
        expect(headersFor({ KHALA_CREDENTIALS_FILE: file })).toEqual({});
    });

    it("uses the last key line, as the login writes and the hooks read", () => {
        // Arrange
        const newer = "p4f_live_" + "b".repeat(64);
        fs.writeFileSync(file, `KHALA_API_KEY=${KEY}\nKHALA_API_KEY=${newer}\n`);

        // Act + Assert
        expect(headersFor({ KHALA_CREDENTIALS_FILE: file })).toEqual({ Authorization: `Bearer ${newer}`, "x-khala-client": CLIENT });
    });

    it("sends nothing when the file cannot be read", () => {
        // Arrange — a directory where the file should be
        fs.mkdirSync(file);

        // Act + Assert
        expect(headersFor({ KHALA_CREDENTIALS_FILE: file })).toEqual({});
    });
});

describe("mcp-headers — the process Claude Code runs", () => {
    it("prints one JSON object", () => {
        // Arrange
        fs.writeFileSync(file, `KHALA_API_KEY=${KEY}\n`);
        const out = sink();

        // Act
        const code = main(out, { KHALA_CREDENTIALS_FILE: file });

        // Assert
        expect(code).toBe(0);
        expect(JSON.parse(out.text())).toEqual({ Authorization: `Bearer ${KEY}`, "x-khala-client": CLIENT });
    });

    it("prints an empty object, still exit 0, when reading the login throws unexpectedly", () => {
        // Arrange — a fresh copy of the helper whose credential parser throws
        fs.writeFileSync(file, `KHALA_API_KEY=${KEY}\n`);
        const out = sink();
        let isolatedMain;

        try {
            jest.isolateModules(() => {
                jest.doMock("../hooks/env-fallback", () => ({
                    parseEnvContent: () => {
                        throw new Error("unexpected parser failure");
                    },
                }));
                ({ main: isolatedMain } = require("../hooks/mcp-headers"));
            });

            // Act
            const code = isolatedMain(out, { KHALA_CREDENTIALS_FILE: file });

            // Assert
            expect([code, out.text()]).toEqual([0, "{}\n"]);
        } finally {
            jest.dontMock("../hooks/env-fallback");
        }
    });

    it("prints an empty object, still exit 0, when there is no login", () => {
        // Arrange
        const out = sink();

        // Act
        const code = main(out, { KHALA_CREDENTIALS_FILE: path.join(dir, "missing") });

        // Assert
        expect(code).toBe(0);
        expect(out.text()).toBe("{}\n");
    });

    it.each([
        ["with a login", true, { Authorization: `Bearer ${KEY}`, "x-khala-client": CLIENT }],
        ["without a login", false, {}],
    ])("runs as a script, %s, with exit 0 and nothing on stderr", (_label, withLogin, expected) => {
        // Arrange
        if (withLogin) fs.writeFileSync(file, `KHALA_API_KEY=${KEY}\n`);

        // Act
        const run = spawnSync(process.execPath, [HELPER], {
            env: { PATH: process.env.PATH, HOME: dir, KHALA_CREDENTIALS_FILE: file },
            encoding: "utf8",
        });

        // Assert
        expect(run.status).toBe(0);
        expect(JSON.parse(run.stdout)).toEqual(expected);
        expect(run.stderr).toBe("");
    });

    it("finds ~/.khala/credentials by itself when no path is given", () => {
        // Arrange — the home of this run holds the login
        fs.mkdirSync(path.join(dir, ".khala"));
        fs.writeFileSync(path.join(dir, ".khala", "credentials"), `KHALA_API_KEY=${KEY}\n`);

        // Act
        const run = spawnSync(process.execPath, [HELPER], {
            env: { PATH: process.env.PATH, HOME: dir },
            encoding: "utf8",
        });

        // Assert
        expect(JSON.parse(run.stdout)).toEqual({ Authorization: `Bearer ${KEY}`, "x-khala-client": CLIENT });
    });
});

describe("mcp-headers — the plugin manifest", () => {
    const manifest = JSON.parse(fs.readFileSync(path.join(__dirname, "..", ".claude-plugin", "plugin.json"), "utf8"));
    const server = manifest.mcpServers.khala;

    it("asks Claude Code to run the helper from the plugin's own folder", () => {
        // Assert
        expect(server.headersHelper).toBe('node "${CLAUDE_PLUGIN_ROOT}/hooks/mcp-headers.js"');
    });

    it("points the MCP server at the production URL the helper checks the login against", () => {
        // Assert — the helper only sends the key when the login is for DEFAULT_URL
        expect(server.url).toBe(`${DEFAULT_URL}/mcp`);
    });

    it("sends no static header: the login's bearer token is the only credential", () => {
        // Assert
        expect(server).not.toHaveProperty("headers");
    });
});
