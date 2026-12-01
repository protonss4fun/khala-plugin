"use strict";

// Tests of the scripts/device-login.js CLI (rule 05, AAA). They cover the happy device flow
// (code → pending → approved, writes the machine credential), the error exits (denied, expired,
// timeout, non-2xx HTTP) and the Portuguese output. They mock fetch/fs/sleep: no real network or disk.

const path = require("node:path");
const deviceLogin = require("../scripts/device-login");

/** A stdout/stderr sink that accumulates the lines written (for assertions). */
function createSink() {
    const lines = [];
    return { write: (s) => lines.push(s), text: () => lines.join("") };
}

/** In-memory fake filesystem: what `machine-credentials.writeCredentials` uses. */
function createFakeFs(initialFiles = {}) {
    const files = { ...initialFiles };
    return {
        files,
        readFileSync: (filePath) => {
            if (!(filePath in files)) {
                const error = new Error(`ENOENT: no such file or directory, open '${filePath}'`);
                error.code = "ENOENT";
                throw error;
            }
            return files[filePath];
        },
        writeFileSync: (filePath, content) => {
            files[filePath] = content;
        },
        mkdirSync: () => undefined,
        renameSync: (from, to) => {
            files[to] = files[from];
            delete files[from];
        },
        chmodSync: () => undefined,
    };
}

describe("device-login — maskToken", () => {
    it("masks a prefixed token, keeping only the prefix visible", () => {
        expect(deviceLogin.maskToken("p4f_live_abc123XYZ")).toBe("p4f_live_…");
    });

    it("shows only an ellipsis for a token without a recognizable prefix", () => {
        expect(deviceLogin.maskToken("abcdefghijklmnop")).toBe("…");
    });

    it("returns empty string for an empty/undefined token", () => {
        expect(deviceLogin.maskToken("")).toBe("");
        expect(deviceLogin.maskToken(undefined)).toBe("");
    });
});

describe("device-login — unwrapBody", () => {
    it("unwraps a gateway-enveloped body (payload.data)", () => {
        expect(deviceLogin.unwrapBody({ data: { status: "approved" } })).toEqual({ status: "approved" });
    });

    it("returns the payload itself when there is no data envelope", () => {
        expect(deviceLogin.unwrapBody({ status: "pending" })).toEqual({ status: "pending" });
    });

    it("returns null for a non-object payload", () => {
        expect(deviceLogin.unwrapBody(null)).toBeNull();
        expect(deviceLogin.unwrapBody("oops")).toBeNull();
    });
});

describe("device-login — run() (device-flow completo)", () => {
    const BASE_URL = "http://localhost:5001";
    const CREDS = path.join("/home/dev", ".khala", "credentials");

    function jsonResponse(body, ok = true, status = 200) {
        return { ok, status, json: async () => body };
    }

    it("without an injected file, writes to the process's credential even when the environment it gets does not name one", async () => {
        // Arrange
        const fetchImpl = jest
            .fn()
            .mockResolvedValueOnce(
                jsonResponse({
                    deviceCode: "dc-1",
                    userCode: "WXYZ-1234",
                    verificationUriComplete: "http://localhost:5000/device?code=WXYZ-1234",
                    expiresIn: 600,
                    interval: 5,
                })
            )
            .mockResolvedValueOnce(jsonResponse({ status: "approved", apiKey: "p4f_live_secret123" }));
        const fakeFs = createFakeFs();

        // Act
        const exitCode = await deviceLogin.run({ KHALA_URL: BASE_URL }, createSink(), createSink(), {
            fetchImpl,
            fsImpl: fakeFs,
            sleepImpl: jest.fn().mockResolvedValue(undefined),
            cwd: "/nowhere",
        });

        // Assert
        expect(exitCode).toBe(0);
        expect(Object.keys(fakeFs.files)).toEqual([process.env.KHALA_CREDENTIALS_FILE]);
    });

    it("happy path: code → pending → approved, writes the machine credential and exits 0", async () => {
        // Arrange
        const fetchImpl = jest
            .fn()
            // POST /device/code
            .mockResolvedValueOnce(
                jsonResponse({
                    deviceCode: "dc-1",
                    userCode: "WXYZ-1234",
                    verificationUri: "http://localhost:5000/device",
                    verificationUriComplete: "http://localhost:5000/device?code=WXYZ-1234",
                    expiresIn: 600,
                    interval: 5,
                })
            )
            // POST /device/token (1st attempt) → pending
            .mockResolvedValueOnce(jsonResponse({ status: "pending" }))
            // POST /device/token (2nd attempt) → approved
            .mockResolvedValueOnce(
                jsonResponse({
                    status: "approved",
                    apiKey: "p4f_live_secreta123",
                    tenantId: "tenant-abc",
                    tenantName: "Acme",
                    userEmail: "ana@example.com",
                    keyName: "claude-code-cli",
                })
            );
        const fakeFs = createFakeFs();
        const sleepImpl = jest.fn().mockResolvedValue(undefined);
        const out = createSink();
        const errOut = createSink();

        // Act
        const exitCode = await deviceLogin.run(
            { KHALA_URL: BASE_URL },
            out,
            errOut,
            { fetchImpl, fsImpl: fakeFs, credentialsFile: CREDS, sleepImpl }
        );

        // Assert
        expect(exitCode).toBe(0);
        expect(fetchImpl).toHaveBeenCalledTimes(3);
        expect(fetchImpl.mock.calls[0][0]).toBe(`${BASE_URL}/device/code`);
        expect(fetchImpl.mock.calls[1][0]).toBe(`${BASE_URL}/device/token`);
        expect(sleepImpl).toHaveBeenCalledTimes(2); // polling before each attempt

        // Shows the link and the code prominently, copyable.
        expect(out.text()).toContain("Open: http://localhost:5000/device?code=WXYZ-1234   (code: WXYZ-1234)");
        // Confirms success without ever printing the full token.
        expect(out.text()).toContain("✓ Signed in: ana@example.com (org Acme)");
        expect(out.text()).toContain("It covers every project on this machine");
        expect(out.text()).toContain(CREDS);
        expect(out.text()).not.toContain("p4f_live_secreta123");
        expect(errOut.text()).toBe("");

        // Writes the api-key (+ url) to the MACHINE credential, nothing in the project's .env. The
        // api-key resolves the tenant on its own, so KHALA_TENANT is not written (even though the
        // backend returns tenantId).
        expect(Object.keys(fakeFs.files)).toEqual([CREDS]);
        expect(fakeFs.files[CREDS]).toBe(
            "KHALA_API_KEY=p4f_live_secreta123\nKHALA_URL=http://localhost:5001\n"
        );
    });

    it("warns when this project's own .env has a key, which beats the machine credential here", async () => {
        // Arrange
        const fetchImpl = jest
            .fn()
            .mockResolvedValueOnce(
                jsonResponse({ deviceCode: "dc-9", userCode: "QQQQ-1111", verificationUriComplete: "http://x/device?code=QQQQ-1111", expiresIn: 600, interval: 5 })
            )
            .mockResolvedValueOnce(jsonResponse({ status: "approved", apiKey: "p4f_live_novo", tenantName: "T", userEmail: "u@x" }));
        const fakeFs = createFakeFs({ [path.join("/project", ".env")]: "KHALA_API_KEY=p4f_live_velho\n" });
        const out = createSink();

        // Act
        const exitCode = await deviceLogin.run({ KHALA_URL: BASE_URL, KHALA_PROJECT_ENV: "1" }, out, createSink(), {
            fetchImpl,
            fsImpl: fakeFs,
            credentialsFile: CREDS,
            cwd: "/project",
            sleepImpl: jest.fn().mockResolvedValue(undefined),
        });

        // Assert
        expect(exitCode).toBe(0);
        expect(out.text()).toContain("has its own KHALA_API_KEY, which wins over the machine credential in this project");
        expect(out.text()).not.toContain("p4f_live_velho");
        expect(fakeFs.files[path.join("/project", ".env")]).toBe("KHALA_API_KEY=p4f_live_velho\n"); // leaves the .env alone
    });

    it("says nothing about the project .env without the KHALA_PROJECT_ENV opt-in", async () => {
        // Arrange
        const fetchImpl = jest
            .fn()
            .mockResolvedValueOnce(
                jsonResponse({ deviceCode: "dc-8", userCode: "QQQQ-2222", verificationUriComplete: "http://x/device?code=QQQQ-2222", expiresIn: 600, interval: 5 })
            )
            .mockResolvedValueOnce(jsonResponse({ status: "approved", apiKey: "p4f_live_novo", tenantName: "T", userEmail: "u@x" }));
        const fakeFs = createFakeFs({ [path.join("/project", ".env")]: "KHALA_API_KEY=p4f_live_velho\n" });
        const out = createSink();

        // Act
        const exitCode = await deviceLogin.run({ KHALA_URL: BASE_URL }, out, createSink(), {
            fetchImpl,
            fsImpl: fakeFs,
            credentialsFile: CREDS,
            cwd: "/project",
            sleepImpl: jest.fn().mockResolvedValue(undefined),
        });

        // Assert: without the opt-in the hooks do not read the project .env, so it wins nothing
        expect(exitCode).toBe(0);
        expect(out.text()).not.toContain("has its own KHALA_API_KEY");
        // Off the default, the server is shown before the link
        expect(out.text()).toContain(`Server: ${BASE_URL}`);
    });

    it("does not print the server when it is the default", async () => {
        // Arrange
        const fetchImpl = jest
            .fn()
            .mockResolvedValueOnce(
                jsonResponse({ deviceCode: "dc-7", userCode: "QQQQ-3333", verificationUriComplete: "https://x/device?code=QQQQ-3333", expiresIn: 600, interval: 5 })
            )
            .mockResolvedValueOnce(jsonResponse({ status: "approved", apiKey: "p4f_live_novo", tenantName: "T", userEmail: "u@x" }));
        const out = createSink();

        // Act
        await deviceLogin.run({}, out, createSink(), {
            fetchImpl,
            fsImpl: createFakeFs(),
            credentialsFile: CREDS,
            cwd: "/project",
            sleepImpl: jest.fn().mockResolvedValue(undefined),
        });

        // Assert
        expect(out.text()).not.toContain("Server:");
    });

    it("says nothing about the project when its .env has no key", () => {
        // Act / Assert
        expect(deviceLogin.projectEnvHasKey("/project", createFakeFs({ "/project/.env": "NODE_ENV=dev\n" }))).toBe(false);
        expect(deviceLogin.projectEnvHasKey("/project", createFakeFs())).toBe(false);
    });

    it("denied: stops polling, writes nothing and exits non-zero", async () => {
        // Arrange
        const fetchImpl = jest
            .fn()
            .mockResolvedValueOnce(
                jsonResponse({
                    deviceCode: "dc-2",
                    userCode: "AAAA-0000",
                    verificationUriComplete: "http://localhost:5000/device?code=AAAA-0000",
                    expiresIn: 600,
                    interval: 5,
                })
            )
            .mockResolvedValueOnce(jsonResponse({ status: "denied" }));
        const fakeFs = createFakeFs();
        const out = createSink();
        const errOut = createSink();

        // Act
        const exitCode = await deviceLogin.run(
            { KHALA_URL: BASE_URL },
            out,
            errOut,
            { fetchImpl, fsImpl: fakeFs, credentialsFile: CREDS, sleepImpl: jest.fn().mockResolvedValue(undefined) }
        );

        // Assert
        expect(exitCode).toBe(1);
        expect(errOut.text()).toContain("Login denied");
        expect(fakeFs.files[CREDS]).toBeUndefined();
    });

    it("expired: a clear error and a non-zero exit", async () => {
        // Arrange
        const fetchImpl = jest
            .fn()
            .mockResolvedValueOnce(
                jsonResponse({
                    deviceCode: "dc-3",
                    userCode: "BBBB-1111",
                    verificationUriComplete: "http://localhost:5000/device?code=BBBB-1111",
                    expiresIn: 600,
                    interval: 5,
                })
            )
            .mockResolvedValueOnce(jsonResponse({ status: "expired" }));
        const errOut = createSink();

        // Act
        const exitCode = await deviceLogin.run(
            { KHALA_URL: BASE_URL },
            createSink(),
            errOut,
            { fetchImpl, fsImpl: createFakeFs(), credentialsFile: CREDS, sleepImpl: jest.fn().mockResolvedValue(undefined) }
        );

        // Assert
        expect(exitCode).toBe(1);
        expect(errOut.text()).toContain("Code expired");
    });

    it("timeout: expiresIn runs out without approval and exits non-zero", async () => {
        // Arrange: a fake clock that is already expired from the 2nd reading on.
        const fetchImpl = jest.fn().mockResolvedValueOnce(
            jsonResponse({
                deviceCode: "dc-4",
                userCode: "CCCC-2222",
                verificationUriComplete: "http://localhost:5000/device?code=CCCC-2222",
                expiresIn: 1, // 1s: expires almost at once
                interval: 5,
            })
        );
        let calls = 0;
        const now = () => {
            calls += 1;
            // 1st call (deadline computation) at t=0; the 2nd (loop check) already at t=2s.
            return calls === 1 ? 0 : 2000;
        };
        const errOut = createSink();

        // Act
        const exitCode = await deviceLogin.run(
            { KHALA_URL: BASE_URL },
            createSink(),
            errOut,
            {
                fetchImpl,
                fsImpl: createFakeFs(),
                credentialsFile: CREDS,
                sleepImpl: jest.fn().mockResolvedValue(undefined),
                now,
            }
        );

        // Assert
        expect(exitCode).toBe(1);
        expect(errOut.text()).toContain("Timed out");
        // Only /device/code was called: the timeout hit before the 1st poll.
        expect(fetchImpl).toHaveBeenCalledTimes(1);
    });

    it("backend down (non-2xx HTTP) on /device/code: a clear error and a non-zero exit", async () => {
        // Arrange
        const fetchImpl = jest.fn().mockResolvedValueOnce(jsonResponse({}, false, 503));
        const errOut = createSink();

        // Act
        const exitCode = await deviceLogin.run(
            { KHALA_URL: BASE_URL },
            createSink(),
            errOut,
            { fetchImpl, fsImpl: createFakeFs(), credentialsFile: CREDS }
        );

        // Assert
        expect(exitCode).toBe(1);
        expect(errOut.text()).toContain("HTTP 503");
    });

    it("uses the production default URL when KHALA_URL is not set", async () => {
        // Arrange
        const fetchImpl = jest.fn().mockResolvedValueOnce(jsonResponse({}, false, 500));

        // Act
        await deviceLogin.run({}, createSink(), createSink(), { fetchImpl, fsImpl: createFakeFs(), credentialsFile: CREDS });

        // Assert
        expect(fetchImpl.mock.calls[0][0]).toBe("https://console.khala.p4f.app/api/device/code");
    });
});

describe("device-login — Portuguese output (KHALA_LANG=pt-BR)", () => {
    const jsonResponse = (body, ok = true, status = 200) => ({ ok, status, json: async () => body });
    const codeBody = {
        deviceCode: "dc-pt",
        userCode: "PPPP-0001",
        verificationUriComplete: "http://localhost:5000/device?code=PPPP-0001",
        expiresIn: 600,
        interval: 5,
    };
    const env = { KHALA_URL: "http://localhost:5001", KHALA_LANG: "pt-BR" };

    it("prints the prompts, the success lines and the path in Portuguese", async () => {
        // Arrange
        const fetchImpl = jest
            .fn()
            .mockResolvedValueOnce(jsonResponse(codeBody))
            .mockResolvedValueOnce(jsonResponse({ status: "approved", apiKey: "p4f_live_pt", tenantName: "Acme", userEmail: "ana@example.com" }));
        const out = createSink();

        // Act
        const exitCode = await deviceLogin.run(env, out, createSink(), {
            fetchImpl,
            fsImpl: createFakeFs(),
            credentialsFile: "/home/.khala/credentials",
            sleepImpl: jest.fn().mockResolvedValue(undefined),
        });

        // Assert
        expect(exitCode).toBe(0);
        expect(out.text()).toContain("Solicitando código de acesso ao Khala...");
        expect(out.text()).toContain("Abra: http://localhost:5000/device?code=PPPP-0001   (código: PPPP-0001)");
        expect(out.text()).toContain("Autenticado: ana@example.com (org Acme)");
        expect(out.text()).toContain("Vale para todo projeto desta máquina");
        expect(out.text()).not.toContain("p4f_live_pt");
    });

    it("speaks Portuguese when KHALA_LANG sits in the machine credential file", async () => {
        // Arrange
        const dir = require("fs").mkdtempSync(require("path").join(require("os").tmpdir(), "khala-login-lang-"));
        const credentials = require("path").join(dir, "credentials");
        require("fs").writeFileSync(credentials, "KHALA_LANG=pt-BR\n");
        const fetchImpl = jest.fn().mockResolvedValueOnce(jsonResponse({}, false, 503));
        const err = createSink();

        // Act
        await deviceLogin.run({ KHALA_URL: "http://localhost:5001", KHALA_CREDENTIALS_FILE: credentials }, createSink(), err, {
            fetchImpl,
            fsImpl: createFakeFs(),
            credentialsFile: "/home/.khala/credentials",
            sleepImpl: jest.fn().mockResolvedValue(undefined),
        });

        // Assert
        expect(err.text()).toMatch(/[ãçõ]|Falha|falhou/);
        require("fs").rmSync(dir, { recursive: true, force: true });
    });

    it("prints the denial and the HTTP failure in Portuguese", async () => {
        // Arrange
        const denied = jest.fn().mockResolvedValueOnce(jsonResponse(codeBody)).mockResolvedValueOnce(jsonResponse({ status: "denied" }));
        const down = jest.fn().mockResolvedValueOnce(jsonResponse({}, false, 503));
        const deniedErr = createSink();
        const downErr = createSink();
        const deps = { fsImpl: createFakeFs(), credentialsFile: "/c", sleepImpl: jest.fn().mockResolvedValue(undefined) };

        // Act
        await deviceLogin.run(env, createSink(), deniedErr, { ...deps, fetchImpl: denied });
        await deviceLogin.run(env, createSink(), downErr, { ...deps, fetchImpl: down });

        // Assert
        expect(deniedErr.text()).toContain("Login negado");
        expect(downErr.text()).toContain("Falha ao solicitar o código de acesso (HTTP 503)");
    });

    it("warns about the project .env key in Portuguese", async () => {
        // Arrange
        const fetchImpl = jest
            .fn()
            .mockResolvedValueOnce(jsonResponse(codeBody))
            .mockResolvedValueOnce(jsonResponse({ status: "approved", apiKey: "p4f_live_pt", tenantName: "T", userEmail: "u@x" }));
        const out = createSink();

        // Act
        await deviceLogin.run({ ...env, KHALA_PROJECT_ENV: "1" }, out, createSink(), {
            fetchImpl,
            fsImpl: createFakeFs({ "/project/.env": "KHALA_API_KEY=p4f_live_old\n" }),
            credentialsFile: "/c",
            cwd: "/project",
            sleepImpl: jest.fn().mockResolvedValue(undefined),
        });

        // Assert
        expect(out.text()).toContain("tem KHALA_API_KEY própria");
    });
});

describe("device-login — background login output", () => {
    const fs = require("node:fs");
    const os = require("node:os");
    let home;
    let env;

    beforeEach(() => {
        home = fs.mkdtempSync(path.join(os.tmpdir(), "khala-login-test-"));
        env = { KHALA_CREDENTIALS_FILE: path.join(home, ".khala", "credentials") };
    });

    afterEach(() => fs.rmSync(home, { recursive: true, force: true }));

    it("starts the login detached and writes to a private 0600 file under ~/.khala/tmp", () => {
        // Arrange
        const child = { unref: jest.fn() };
        const spawnImpl = jest.fn(() => child);

        // Act
        const file = deviceLogin.startBackground({ env, spawnImpl, script: "/x/device-login.js" });

        // Assert
        expect(file.startsWith(path.join(home, ".khala", "tmp", "login-"))).toBe(true);
        expect(fs.statSync(file).mode & 0o777).toBe(0o600);
        expect(fs.statSync(path.dirname(file)).mode & 0o777).toBe(0o700);
        expect(spawnImpl).toHaveBeenCalledWith(process.execPath, ["/x/device-login.js"], expect.objectContaining({ detached: true }));
        expect(child.unref).toHaveBeenCalled();
    });

    it("prints the output of a login file it created", () => {
        // Arrange
        const file = deviceLogin.startBackground({ env, spawnImpl: () => ({ unref() {} }) });
        fs.writeFileSync(file, "Open: https://example/device\n");
        const out = { write: jest.fn() };

        // Act
        const code = deviceLogin.showOutput(file, { env, out });

        // Assert
        expect(code).toBe(0);
        expect(out.write).toHaveBeenCalledWith("Open: https://example/device\n");
    });

    it("refuses to read any file outside ~/.khala/tmp", () => {
        // Arrange
        const out = { write: jest.fn() };

        // Act
        const code = deviceLogin.showOutput("/etc/passwd", { env, out });
        const traversal = deviceLogin.showOutput(path.join(home, ".khala", "tmp", "..", "credentials"), { env, out });

        // Assert
        expect(code).toBe(2);
        expect(traversal).toBe(2);
        expect(out.write).not.toHaveBeenCalledWith(expect.stringContaining("root"));
    });
});
