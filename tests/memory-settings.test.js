"use strict";

// Tests of the org's memory settings on the machine (rule 05, AAA): the machine's variable wins,
// then the copy saved for THIS account, then the default; the copy is private and never read under
// another key or server; fetching never throws.

const fs = require("fs");
const os = require("os");
const path = require("path");
const settings = require("../hooks/memory-settings");

const auth = { url: "https://console.khala.p4f.app/api", apiKey: "p4f_live_abc" };
let dir;
let env;

beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "khala-settings-test-"));
    env = { KHALA_MEMORY_SETTINGS_FILE: path.join(dir, "nested", "memory-settings.json") };
});

afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
});

function okResponse(body) {
    return { ok: true, status: 200, json: async () => body };
}

// The client header names the agent from the environment: a shell that exported one must not change it.
beforeEach(() => {
    delete process.env.KHALA_CLIENT_AGENT;
});

describe("memory-settings — location", () => {
    it("KHALA_MEMORY_SETTINGS_FILE moves the copy, still one file per account", () => {
        // Act
        const where = settings.settingsPath(auth, { KHALA_MEMORY_SETTINGS_FILE: "/x/s.json" });

        // Assert
        expect(where).toMatch(/^\/x\/s-[0-9a-f]{16}\.json$/);
    });

    it("lives next to the machine credential by default, one file per account", () => {
        // Arrange
        const saved = process.env.KHALA_MEMORY_SETTINGS_FILE;
        delete process.env.KHALA_MEMORY_SETTINGS_FILE;
        const credEnv = { KHALA_CREDENTIALS_FILE: "/home/me/.khala/credentials" };

        // Act
        const mine = settings.settingsPath(auth, credEnv);
        const other = settings.settingsPath({ ...auth, apiKey: "p4f_live_other" }, credEnv);
        process.env.KHALA_MEMORY_SETTINGS_FILE = saved;

        // Assert
        expect(mine).toMatch(/^\/home\/me\/\.khala\/memory-settings-[0-9a-f]{16}\.json$/);
        expect(other).not.toBe(mine);
        expect(mine).not.toContain(auth.apiKey);
    });
});

describe("memory-settings — who decides", () => {
    it("uses the defaults without a copy: read-gate on, per-prompt context and error recall off", () => {
        // Act / Assert
        expect(settings.isOn("readGate", env, auth)).toBe(true);
        expect(settings.isOn("contextOnPrompt", env, auth)).toBe(false);
        expect(settings.isOn("errorRecall", env, auth)).toBe(false);
    });

    it("keeps the read gate's control group off unless the org or the machine turns it on", () => {
        // Act / Assert: off by default
        expect(settings.isOn("readGateControl", env, auth)).toBe(false);

        // Arrange: the org turns it on
        settings.saveSettings({ readGate: true, readGateControl: true }, auth, env);

        // Act / Assert: the org's copy is followed, and the machine's variable wins over it
        expect(settings.isOn("readGateControl", env, auth)).toBe(true);
        expect(settings.isOn("readGateControl", { ...env, KHALA_READ_GATE_CONTROL: "0" }, auth)).toBe(false);
        expect(settings.cleanSettings({ readGateControl: "yes", readGate: true })).toEqual({ readGate: true });
    });

    it("keeps the answer from memory on unless the org or the machine turns it off", () => {
        // Act / Assert: on by default
        expect(settings.isOn("memoryAnswer", env, auth)).toBe(true);

        // Arrange: the org turns it off
        settings.saveSettings({ memoryAnswer: false }, auth, env);

        // Act / Assert: the org's copy is followed, and the machine's variable wins over it
        expect(settings.isOn("memoryAnswer", env, auth)).toBe(false);
        expect(settings.isOn("memoryAnswer", { ...env, KHALA_MEMORY_ANSWER: "1" }, auth)).toBe(true);
    });

    it("keeps the memory control group on unless the org or the machine turns it off", () => {
        // Act / Assert: on by default
        expect(settings.isOn("memoryControl", env, auth)).toBe(true);

        // Arrange: the org turns it off
        settings.saveSettings({ memoryControl: false }, auth, env);

        // Act / Assert: the org's copy is followed, and the machine's variable wins over it
        expect(settings.isOn("memoryControl", env, auth)).toBe(false);
        expect(settings.isOn("memoryControl", { ...env, KHALA_MEMORY_CONTROL: "1" }, auth)).toBe(true);
        expect(settings.isOn("memoryControl", { KHALA_MEMORY_CONTROL: "0" }, null)).toBe(false);
        expect(settings.cleanSettings({ memoryControl: "no", readGate: true })).toEqual({ readGate: true });
    });

    it("keeps the project map and the capture in parts off unless the org or the machine turns them on", () => {
        // Act / Assert: off by default
        expect(settings.isOn("projectMap", env, auth)).toBe(false);
        expect(settings.isOn("captureParts", env, auth)).toBe(false);

        // Arrange: the org turns both on
        settings.saveSettings({ projectMap: true, captureParts: true }, auth, env);

        // Act / Assert: the org's copy is followed, and the machine's variable wins over it
        expect(settings.isOn("projectMap", env, auth)).toBe(true);
        expect(settings.isOn("captureParts", env, auth)).toBe(true);
        expect(settings.isOn("projectMap", { ...env, KHALA_PROJECT_MAP: "0" }, auth)).toBe(false);
        expect(settings.isOn("captureParts", { ...env, KHALA_CAPTURE_PARTS: "0" }, auth)).toBe(false);
    });

    it("follows the org's copy saved for this account", () => {
        // Arrange
        settings.saveSettings({ readGate: false, contextOnPrompt: true }, auth, env);

        // Act / Assert
        expect(settings.isOn("readGate", env, auth)).toBe(false);
        expect(settings.isOn("contextOnPrompt", env, auth)).toBe(true);
        expect(settings.isOn("errorRecall", env, auth)).toBe(false); // not sent → default
    });

    it("lets the machine's variable win over the org, both ways", () => {
        // Arrange
        settings.saveSettings({ readGate: false, contextOnPrompt: true, errorRecall: false }, auth, env);

        // Act / Assert
        expect(settings.isOn("readGate", { ...env, KHALA_READ_GATE: "1" }, auth)).toBe(true);
        expect(settings.isOn("contextOnPrompt", { ...env, KHALA_CONTEXT_ON_PROMPT: "0" }, auth)).toBe(false);
        expect(settings.isOn("errorRecall", { ...env, KHALA_ERROR_RECALL: "1" }, auth)).toBe(true);
    });

    it("ignores a variable that is neither 0 nor 1 and falls back to the org", () => {
        // Arrange
        settings.saveSettings({ errorRecall: true }, auth, env);

        // Act / Assert
        expect(settings.isOn("errorRecall", { ...env, KHALA_ERROR_RECALL: "true" }, auth)).toBe(true);
    });

    it("never uses a copy saved under another key or another server", () => {
        // Arrange
        settings.saveSettings({ readGate: false }, auth, env);

        // Act / Assert
        expect(settings.isOn("readGate", env, { ...auth, apiKey: "p4f_live_other" })).toBe(true);
        expect(settings.isOn("readGate", env, { ...auth, url: "http://localhost:5001" })).toBe(true);
        expect(settings.isOn("readGate", env, null)).toBe(true);
    });

    it("keeps each account's copy: a second org's session start never evicts the first", () => {
        // Arrange
        const other = { ...auth, apiKey: "p4f_live_other" };

        // Act
        settings.saveSettings({ readGate: false }, auth, env);
        settings.saveSettings({ readGate: true, contextOnPrompt: true }, other, env);

        // Assert
        expect(settings.isOn("readGate", env, auth)).toBe(false);
        expect(settings.isOn("readGate", env, other)).toBe(true);
        expect(settings.isOn("contextOnPrompt", env, other)).toBe(true);
    });

    it("drops a copy no refresh renewed for longer than a week, back to the default", () => {
        // Arrange
        const now = Date.now();
        settings.saveSettings({ readGate: false }, auth, env);
        const spy = jest.spyOn(Date, "now");

        // Act / Assert
        spy.mockReturnValue(now + settings.MAX_AGE_MS - 60000);
        expect(settings.isOn("readGate", env, auth)).toBe(false);
        spy.mockReturnValue(now + settings.MAX_AGE_MS + 60000);
        expect(settings.isOn("readGate", env, auth)).toBe(true);
        spy.mockRestore();
    });

    it("falls back to the default for a broken copy and an unknown key", () => {
        // Arrange
        fs.mkdirSync(path.dirname(env.KHALA_MEMORY_SETTINGS_FILE), { recursive: true });
        fs.writeFileSync(settings.settingsPath(auth, env), "{not json");

        // Act / Assert
        expect(settings.isOn("readGate", env, auth)).toBe(true);
        expect(settings.isOn("somethingElse", env, auth)).toBe(false);
    });
});

describe("memory-settings — the saved copy", () => {
    it("keeps only known booleans, in a file only its owner can read, and never the key", () => {
        // Act
        const saved = settings.saveSettings({ readGate: false, contextOnPrompt: "yes", extra: true }, auth, env);

        // Assert
        const file = settings.settingsPath(auth, env);
        const content = fs.readFileSync(file, "utf8");
        expect(saved).toBe(true);
        expect(JSON.parse(content).settings).toEqual({ readGate: false });
        expect(content).not.toContain(auth.apiKey);
        expect(fs.statSync(file).mode & 0o777).toBe(0o600);
        expect(fs.readdirSync(path.dirname(file))).toEqual([path.basename(file)]); // no leftover .tmp
    });

    it("saves nothing for a body without any known setting", () => {
        // Act / Assert
        expect(settings.saveSettings({ other: true }, auth, env)).toBe(false);
        expect(settings.saveSettings(null, auth, env)).toBe(false);
        expect(fs.existsSync(settings.settingsPath(auth, env))).toBe(false);
    });

    it("answers false instead of throwing when the copy cannot be written", () => {
        // Arrange
        const fsImpl = { ...fs, mkdirSync: () => { throw new Error("EACCES"); } };

        // Act / Assert
        expect(settings.saveSettings({ readGate: false }, auth, env, fsImpl)).toBe(false);
    });
});

describe("memory-settings — refresh from the server", () => {
    it("fetches the org's settings with the hook headers and saves them", async () => {
        // Arrange
        const fetchImpl = jest.fn().mockResolvedValue(okResponse({ contextOnPrompt: true, readGate: true, errorRecall: false }));

        // Act
        const result = await settings.refreshSettings({ ...auth, url: `${auth.url}/` }, env, { fetchImpl });

        // Assert
        expect(result).toEqual({ contextOnPrompt: true, readGate: true, errorRecall: false });
        const [url, options] = fetchImpl.mock.calls[0];
        expect(url).toBe("https://console.khala.p4f.app/api/organization/memory-settings");
        expect(options.headers).toMatchObject({
            "x-api-key": "p4f_live_abc",
            "x-khala-source": "hook",
            "x-khala-client": `khala-plugin/${require("../.claude-plugin/plugin.json").version} (claude-code)`,
        });
        expect(settings.isOn("contextOnPrompt", env, auth)).toBe(true);
    });

    it.each([
        ["a network failure", () => jest.fn().mockRejectedValue(new Error("ECONNREFUSED"))],
        ["an HTTP error", () => jest.fn().mockResolvedValue({ ok: false, status: 404, json: async () => ({}) })],
        ["an unexpected body", () => jest.fn().mockResolvedValue(okResponse({ data: [] }))],
    ])("keeps the copy saved before after %s", async (_label, makeFetch) => {
        // Arrange
        settings.saveSettings({ readGate: false }, auth, env);

        // Act
        const result = await settings.refreshSettings(auth, env, { fetchImpl: makeFetch() });

        // Assert
        expect(result).toBeNull();
        expect(settings.isOn("readGate", env, auth)).toBe(false);
    });

    it("does nothing without an account", async () => {
        // Arrange
        const fetchImpl = jest.fn();

        // Act / Assert
        expect(await settings.refreshSettings(null, env, { fetchImpl })).toBeNull();
        expect(fetchImpl).not.toHaveBeenCalled();
    });
});
