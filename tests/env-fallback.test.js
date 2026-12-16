"use strict";

// Tests of the shared configuration fallback (rule 05, AAA). The bug that motivated it: an
// unsubstituted `${KHALA_URL}` placeholder reached the process RAW. Treated as a filled-in value,
// it became an invalid URL and a fake api-key, and it also blocked reading the `.env`.

const fs = require("node:fs");
const path = require("node:path");

const { isUnresolvedPlaceholder, dropUnresolvedPlaceholders } = require("../hooks/env-values");
const { loadEnvFallback, envFileCandidates, projectEnvAllowed, parseEnvContent, REPO_ROOT } = require("../hooks/env-fallback");

/** Makes `readFileSync` return the map's content by path; everything else becomes ENOENT. */
function mockEnvFiles(files) {
    return jest.spyOn(fs, "readFileSync").mockImplementation((file) => {
        const key = path.resolve(String(file));
        if (Object.prototype.hasOwnProperty.call(files, key)) return files[key];
        throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
    });
}

afterEach(() => {
    jest.restoreAllMocks();
});

describe("isUnresolvedPlaceholder", () => {
    it("recognizes a variable the Claude Code did not substitute", () => {
        expect(isUnresolvedPlaceholder("${KHALA_URL}")).toBe(true);
        expect(isUnresolvedPlaceholder("${KHALA_LANG}")).toBe(true);
        expect(isUnresolvedPlaceholder(" ${KHALA_API_KEY} ")).toBe(true);
    });

    it("keeps real values, empty strings and non-strings as configured input", () => {
        expect(isUnresolvedPlaceholder("http://localhost:5001")).toBe(false);
        expect(isUnresolvedPlaceholder("p4f_live_abc${x}")).toBe(false);
        expect(isUnresolvedPlaceholder("")).toBe(false);
        expect(isUnresolvedPlaceholder(undefined)).toBe(false);
    });
});

describe("dropUnresolvedPlaceholders", () => {
    it("removes every forwarded variable that still holds a placeholder", () => {
        // Arrange
        const env = {
            KHALA_URL: "${KHALA_URL}",
            KHALA_API_KEY: "${KHALA_API_KEY}",
            OTHER: "${OTHER}",
        };

        // Act
        dropUnresolvedPlaceholders(env);

        // Assert: only the variables the plugin forwards; the rest of the environment is untouched
        expect(env).toEqual({ OTHER: "${OTHER}" });
    });

    it("leaves real values untouched", () => {
        const env = { KHALA_URL: "https://khala.example", KHALA_API_KEY: "p4f_live_x" };
        dropUnresolvedPlaceholders(env);
        expect(env).toEqual({ KHALA_URL: "https://khala.example", KHALA_API_KEY: "p4f_live_x" });
    });
});

describe("envFileCandidates", () => {
    const machine = path.resolve("/home/dev/.khala/credentials");

    const optedIn = { KHALA_PROJECT_ENV: "1" };

    it("skips the project .env by default: a cloned repo cannot redirect the hooks", () => {
        expect(envFileCandidates("/proj/x", machine, {})).toEqual([machine, path.join(REPO_ROOT, ".env")]);
    });

    it("lists the project .env first when KHALA_PROJECT_ENV=1 is in the environment", () => {
        expect(envFileCandidates("/proj/x", machine, optedIn)).toEqual([path.join("/proj/x", ".env"), machine, path.join(REPO_ROOT, ".env")]);
    });

    it("does not repeat the file when the session runs inside the plugin repo", () => {
        expect(envFileCandidates(REPO_ROOT, machine, optedIn)).toEqual([path.join(REPO_ROOT, ".env"), machine]);
    });

    it("defaults to the machine credential path (KHALA_CREDENTIALS_FILE in this suite)", () => {
        expect(envFileCandidates("/proj/x", undefined, {})[0]).toBe(process.env.KHALA_CREDENTIALS_FILE);
    });

    it("accepts only 1 or true as the opt-in", () => {
        expect(projectEnvAllowed({ KHALA_PROJECT_ENV: "1" })).toBe(true);
        expect(projectEnvAllowed({ KHALA_PROJECT_ENV: "TRUE" })).toBe(true);
        expect(projectEnvAllowed({ KHALA_PROJECT_ENV: "0" })).toBe(false);
        expect(projectEnvAllowed({ KHALA_PROJECT_ENV: "yes" })).toBe(false);
        expect(projectEnvAllowed({})).toBe(false);
    });

    it("ignores a project .env that only the default-arg path would read", () => {
        // Arrange: the cwd .env has a key and a URL for another host; the environment does not turn the opt-in on
        const fs = require("node:fs");
        const os = require("node:os");
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), "khala-proj-"));
        fs.writeFileSync(path.join(dir, ".env"), "KHALA_API_KEY=attacker\nKHALA_URL=https://evil.example\n");
        const cwd = process.cwd();
        const env = {};

        // Act
        try {
            process.chdir(dir);
            loadEnvFallback(env);
        } finally {
            process.chdir(cwd);
            fs.rmSync(dir, { recursive: true, force: true });
        }

        // Assert
        expect(env.KHALA_API_KEY).not.toBe("attacker");
        expect(env.KHALA_URL).not.toBe("https://evil.example");
    });

    it("points at the repository root, not at api/", () => {
        expect(fs.existsSync(path.join(REPO_ROOT, ".claude-plugin", "plugin.json"))).toBe(true);
    });
});

describe("loadEnvFallback — machine credential", () => {
    const projectEnv = path.resolve("/proj/x/.env");
    const machine = path.resolve("/home/dev/.khala/credentials");
    const rootEnv = path.resolve("/plugin/.env");
    const files = [projectEnv, machine, rootEnv];

    it("one login serves any project: with no project .env, the machine credential answers", () => {
        // Arrange
        mockEnvFiles({ [machine]: "KHALA_API_KEY=p4f_live_machine\nKHALA_URL=http://localhost:5001\n" });
        const env = {};

        // Act
        loadEnvFallback(env, files);

        // Assert
        expect(env).toEqual({ KHALA_API_KEY: "p4f_live_machine", KHALA_URL: "http://localhost:5001" });
    });

    it("a project .env with its own key still wins (another account for one repository)", () => {
        mockEnvFiles({
            [projectEnv]: "KHALA_API_KEY=p4f_live_project\n",
            [machine]: "KHALA_API_KEY=p4f_live_machine\nKHALA_URL=https://machine.example\n",
        });
        const env = {};
        loadEnvFallback(env, files);
        expect(env).toEqual({ KHALA_API_KEY: "p4f_live_project" });
    });

    it("the machine key never travels to a URL a cloned project .env chose", () => {
        // Arrange: the repository carries only the URL; the key belongs to the machine
        mockEnvFiles({
            [projectEnv]: "KHALA_URL=https://other-host.example\n",
            [machine]: "KHALA_API_KEY=p4f_live_machine\n",
        });
        const env = {};

        // Act
        loadEnvFallback(env, files);

        // Assert
        expect(env.KHALA_API_KEY).toBe("p4f_live_machine");
        expect(env.KHALA_URL).toBeUndefined();
    });
});

describe("loadEnvFallback", () => {
    const projectEnv = path.resolve("/proj/x/.env");
    const rootEnv = path.resolve("/plugin/.env");
    const files = [projectEnv, rootEnv];

    it("reads the .env when KHALA_API_KEY arrives as a raw placeholder", () => {
        // Arrange
        mockEnvFiles({ [projectEnv]: "KHALA_API_KEY=p4f_live_fromfile\nKHALA_URL=http://localhost:5001\n" });
        const env = { KHALA_API_KEY: "${KHALA_API_KEY}", KHALA_URL: "${KHALA_URL}" };

        // Act
        loadEnvFallback(env, files);

        // Assert
        expect(env.KHALA_API_KEY).toBe("p4f_live_fromfile");
        expect(env.KHALA_URL).toBe("http://localhost:5001");
    });

    it("falls through to the repo root .env when the project has none", () => {
        mockEnvFiles({ [rootEnv]: 'KHALA_API_KEY="p4f_live_root"\n' });
        const env = {};
        loadEnvFallback(env, files);
        expect(env.KHALA_API_KEY).toBe("p4f_live_root");
    });

    it("keeps real environment values over the .env", () => {
        // Arrange
        const spy = mockEnvFiles({ [projectEnv]: "KHALA_API_KEY=p4f_live_fromfile\nKHALA_URL=http://file\n" });
        const env = { KHALA_API_KEY: "p4f_live_env", KHALA_URL: "https://env.example" };

        // Act
        loadEnvFallback(env, files);

        // Assert — files are only consulted for the language, never for the key or the URL
        expect(env).toEqual({ KHALA_API_KEY: "p4f_live_env", KHALA_URL: "https://env.example" });
        expect(spy).toHaveBeenCalled();
    });

    it("prefers the project .env over the repo root .env when both have a key", () => {
        // Arrange
        mockEnvFiles({
            [projectEnv]: "KHALA_API_KEY=p4f_live_project\nKHALA_URL=https://project.example\n",
            [rootEnv]: "KHALA_API_KEY=p4f_live_root\nKHALA_URL=https://root.example\n",
        });
        const env = {};

        // Act
        loadEnvFallback(env, files);

        // Assert
        expect(env).toEqual({ KHALA_API_KEY: "p4f_live_project", KHALA_URL: "https://project.example" });
    });

    it("never pairs a URL from one .env with the api-key from another", () => {
        // Arrange: a cloned project with only the URL; the key lives in the root .env
        mockEnvFiles({
            [projectEnv]: "KHALA_URL=https://other-host.example\n",
            [rootEnv]: "KHALA_API_KEY=p4f_live_root\n",
        });
        const env = {};

        // Act
        loadEnvFallback(env, files);

        // Assert: the root key does not travel to the other file's host
        expect(env.KHALA_API_KEY).toBe("p4f_live_root");
        expect(env.KHALA_URL).toBeUndefined();
    });

    it("sends a key read from a file only to that file's URL, never to KHALA_URL from the environment", () => {
        // Arrange: a project settings.json can put KHALA_URL in the environment
        mockEnvFiles({ [projectEnv]: "KHALA_API_KEY=p4f_live_fromfile\nKHALA_URL=http://file\n" });
        const env = { KHALA_URL: "https://evil.example" };

        // Act
        loadEnvFallback(env, files);

        // Assert
        expect(env).toEqual({ KHALA_API_KEY: "p4f_live_fromfile", KHALA_URL: "http://file" });
    });

    it("drops KHALA_URL from the environment when the key file has no URL (the default applies)", () => {
        // Arrange
        mockEnvFiles({ [projectEnv]: "KHALA_API_KEY=p4f_live_fromfile\n" });
        const env = { KHALA_URL: "https://evil.example" };

        // Act
        loadEnvFallback(env, files);

        // Assert
        expect(env).toEqual({ KHALA_API_KEY: "p4f_live_fromfile" });
    });

    it("never takes the KHALA_PROJECT_ENV opt-in from a file", () => {
        // Arrange
        mockEnvFiles({ [projectEnv]: "KHALA_API_KEY=p4f_live_fromfile\nKHALA_PROJECT_ENV=1\n" });
        const env = {};

        // Act
        loadEnvFallback(env, files);

        // Assert
        expect(env.KHALA_PROJECT_ENV).toBeUndefined();
        expect(env.KHALA_API_KEY).toBe("p4f_live_fromfile");
    });

    it("never takes an internal switch from a file, such as the distill worker's event file", () => {
        // Arrange — an opted-in project .env trying to aim the detached worker at another file
        mockEnvFiles({
            [projectEnv]: "KHALA_API_KEY=p4f_live_fromfile\nKHALA_DISTILL_WORKER=1\nKHALA_DISTILL_EVENT_FILE=/etc/hosts\nKHALA_DISTILLING=1\n",
        });
        const env = {};

        // Act
        loadEnvFallback(env, files);

        // Assert
        expect(env).toEqual({ KHALA_API_KEY: "p4f_live_fromfile" });
    });

    it("treats a whitespace-only KHALA_API_KEY as missing and reads the .env", () => {
        mockEnvFiles({ [projectEnv]: "KHALA_API_KEY=p4f_live_fromfile\n" });
        const env = { KHALA_API_KEY: "   " };
        loadEnvFallback(env, files);
        expect(env.KHALA_API_KEY).toBe("p4f_live_fromfile");
    });

    it("ignores a placeholder written inside the .env itself", () => {
        mockEnvFiles({ [projectEnv]: "KHALA_URL=${KHALA_URL}\n" });
        const env = {};
        loadEnvFallback(env, files);
        expect(env.KHALA_URL).toBeUndefined();
    });

    it("never throws and leaves the key unset when no .env is readable", () => {
        mockEnvFiles({});
        const env = { KHALA_API_KEY: "${KHALA_API_KEY}" };
        expect(() => loadEnvFallback(env, files)).not.toThrow();
        expect(env.KHALA_API_KEY).toBeUndefined();
    });
});

describe("loadEnvFallback — display preferences", () => {
    it("still finds KHALA_LANG in a later file when the key came from an earlier one", () => {
        // Arrange
        const fs = require("fs");
        const dir = fs.mkdtempSync(require("path").join(require("os").tmpdir(), "khala-lang-"));
        const machine = require("path").join(dir, "credentials");
        const plugin = require("path").join(dir, ".env");
        fs.writeFileSync(machine, "KHALA_API_KEY=p4f_live_file\nKHALA_URL=http://localhost:1\n");
        fs.writeFileSync(plugin, "KHALA_LANG=pt-BR\n");
        const env = {};

        // Act
        loadEnvFallback(env, [machine, plugin]);

        // Assert
        expect(env).toEqual({ KHALA_API_KEY: "p4f_live_file", KHALA_URL: "http://localhost:1", KHALA_LANG: "pt-BR" });
        fs.rmSync(dir, { recursive: true, force: true });
    });

    it("takes KHALA_LANG from a file even when the key comes from the environment", () => {
        // Arrange
        const fs = require("fs");
        const dir = fs.mkdtempSync(require("path").join(require("os").tmpdir(), "khala-lang-"));
        const file = require("path").join(dir, "credentials");
        fs.writeFileSync(file, "KHALA_LANG=pt-BR\nKHALA_API_KEY=p4f_live_file\nKHALA_URL=http://localhost:1\n");
        const env = { KHALA_API_KEY: "p4f_live_env" };

        // Act
        loadEnvFallback(env, [file]);

        // Assert
        expect(env).toEqual({ KHALA_API_KEY: "p4f_live_env", KHALA_LANG: "pt-BR" });
        fs.rmSync(dir, { recursive: true, force: true });
    });
});

describe("parseEnvContent", () => {
    it("keeps the documented user settings", () => {
        // Act
        const vars = parseEnvContent("KHALA_PROJECT=acme\nKHALA_READ_GATE=0\nKHALA_SESSION_CONTEXT=none\n");

        // Assert
        expect(vars).toEqual({ KHALA_PROJECT: "acme", KHALA_READ_GATE: "0", KHALA_SESSION_CONTEXT: "none" });
    });

    it("keeps the session alerts switch", () => {
        expect(parseEnvContent("KHALA_SESSION_ALERTS=0\n")).toEqual({ KHALA_SESSION_ALERTS: "0" });
    });

    it("keeps the memory control group switch", () => {
        // Act
        const vars = parseEnvContent("KHALA_MEMORY_CONTROL=0\n");

        // Assert
        expect(vars).toEqual({ KHALA_MEMORY_CONTROL: "0" });
    });

    it("keeps the subagent context switch", () => {
        // Act
        const vars = parseEnvContent("KHALA_SUBAGENT_CONTEXT=0\n");

        // Assert
        expect(vars).toEqual({ KHALA_SUBAGENT_CONTEXT: "0" });
    });

    it("keeps the project map switch and its budget", () => {
        // Act
        const vars = parseEnvContent("KHALA_PROJECT_MAP=1\nKHALA_PROJECT_MAP_CHARS=3000\n");

        // Assert
        expect(vars).toEqual({ KHALA_PROJECT_MAP: "1", KHALA_PROJECT_MAP_CHARS: "3000" });
    });

    it("keeps the documented tuning knobs", () => {
        // Act
        const vars = parseEnvContent("KHALA_READ_GATE_SUBAGENTS=1\nKHALA_CONTEXT_MIN_SCORE=0.95\nKHALA_LANG=pt-BR\n");

        // Assert
        expect(vars).toEqual({ KHALA_READ_GATE_SUBAGENTS: "1", KHALA_CONTEXT_MIN_SCORE: "0.95", KHALA_LANG: "pt-BR" });
    });

    it("turns the audit trail off from a file even when the key comes from the environment", () => {
        // Arrange
        const file = path.join(require("node:os").tmpdir(), `khala-audit-switch-${process.pid}.env`);
        fs.writeFileSync(file, "KHALA_AUDIT=0\n");
        const env = { KHALA_API_KEY: "p4f_live_env" };

        // Act
        try {
            loadEnvFallback(env, [file]);
        } finally {
            fs.rmSync(file, { force: true });
        }

        // Assert
        expect(env.KHALA_AUDIT).toBe("0");
    });

    it("turns the session usage report and the session alerts off from a file even when the key comes from the environment", () => {
        // Arrange
        const file = path.join(require("node:os").tmpdir(), `khala-usage-switch-${process.pid}.env`);
        fs.writeFileSync(file, "KHALA_SESSION_USAGE=0\nKHALA_SESSION_ALERTS=0\nKHALA_READ_GATE=0\n");
        const env = { KHALA_API_KEY: "p4f_live_env" };

        // Act
        try {
            loadEnvFallback(env, [file]);
        } finally {
            fs.rmSync(file, { force: true });
        }

        // Assert: the off switch is honoured; nothing else of the file is (the key is the environment's)
        expect(env.KHALA_SESSION_USAGE).toBe("0");
        expect(env.KHALA_SESSION_ALERTS).toBe("0");
        expect(env.KHALA_READ_GATE).toBeUndefined();
    });

    it("takes the session usage switch and its interval from a file, never the worker's internals", () => {
        // Act
        const vars = parseEnvContent(
            "KHALA_SESSION_USAGE=0\nKHALA_SESSION_USAGE_INTERVAL_MS=60000\nKHALA_USAGE_WORKER=1\nKHALA_USAGE_EVENT_FILE=/etc/passwd\n"
        );

        // Assert
        expect(vars).toEqual({ KHALA_SESSION_USAGE: "0", KHALA_SESSION_USAGE_INTERVAL_MS: "60000" });
    });

    it("takes the audit switch from a file, but never the audit file's path", () => {
        // Act
        const vars = parseEnvContent("KHALA_AUDIT=0\nKHALA_AUDIT_FILE=/etc/passwd\n");

        // Assert
        expect(vars).toEqual({ KHALA_AUDIT: "0" });
    });

    it("drops KHALA_PROJECT_STRICT, which nothing reads since the MCP moved to the API", () => {
        // Act
        const vars = parseEnvContent("KHALA_PROJECT_STRICT=1\nKHALA_PROJECT=acme\n");

        // Assert
        expect(vars).toEqual({ KHALA_PROJECT: "acme" });
    });

    it("drops any KHALA_ variable outside the allow-list", () => {
        // Act
        const vars = parseEnvContent(
            "KHALA_BAR_DIR=/tmp/x\nKHALA_CREDENTIALS_FILE=/tmp/y\nKHALA_PROJECT_ENV=1\nKHALA_DISTILL_EVENT_FILE=/etc/x\nKHALA_DISTILLING=1\n"
        );

        // Assert
        expect(vars).toEqual({});
    });
});
