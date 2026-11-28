"use strict";

// Testes do CLI scripts/device-login.js (rule 05, AAA). Cobre o device-flow feliz
// (code → pending → approved, grava a credencial da máquina), e as saídas de erro (denied, expired,
// timeout, HTTP != 2xx). Mocka fetch/fs/sleep — nunca toca rede ou disco reais.

const path = require("node:path");
const deviceLogin = require("../scripts/device-login");

/** Cria um sink de stdout/stderr que acumula as linhas escritas (pra assert). */
function createSink() {
    const lines = [];
    return { write: (s) => lines.push(s), text: () => lines.join("") };
}

/** Fake filesystem em memória — o que `machine-credentials.writeCredentials` usa. */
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

    it("happy path: code → pending → approved, grava a credencial da máquina e sai 0", async () => {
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
            // POST /device/token (1ª tentativa) → pending
            .mockResolvedValueOnce(jsonResponse({ status: "pending" }))
            // POST /device/token (2ª tentativa) → approved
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
        expect(sleepImpl).toHaveBeenCalledTimes(2); // polling antes de cada tentativa

        // Mostra o link + o código em destaque, copiáveis.
        expect(out.text()).toContain("Abra: http://localhost:5000/device?code=WXYZ-1234   (código: WXYZ-1234)");
        // Confirma sucesso sem nunca imprimir o token completo.
        expect(out.text()).toContain("✓ Autenticado: ana@example.com — org Acme");
        expect(out.text()).toContain("vale para todo projeto desta máquina");
        expect(out.text()).toContain(CREDS);
        expect(out.text()).not.toContain("p4f_live_secreta123");
        expect(errOut.text()).toBe("");

        // Grava a api-key (+ url) na credencial da MÁQUINA — nada no .env do projeto. A api-key
        // resolve o tenant sozinha — não gravamos KHALA_TENANT (mesmo o backend devolvendo tenantId).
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
        expect(out.text()).toContain("tem KHALA_API_KEY própria, que vence a credencial da máquina neste projeto");
        expect(out.text()).not.toContain("p4f_live_velho");
        expect(fakeFs.files[path.join("/project", ".env")]).toBe("KHALA_API_KEY=p4f_live_velho\n"); // não mexe no .env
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

        // Assert — sem opt-in o .env do projeto não é lido pelos hooks, logo não vence nada
        expect(exitCode).toBe(0);
        expect(out.text()).not.toContain("KHALA_API_KEY própria");
        // Fora do padrão, o servidor aparece antes do link
        expect(out.text()).toContain(`Servidor: ${BASE_URL}`);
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
        expect(out.text()).not.toContain("Servidor:");
    });

    it("says nothing about the project when its .env has no key", () => {
        // Act / Assert
        expect(deviceLogin.projectEnvHasKey("/project", createFakeFs({ "/project/.env": "NODE_ENV=dev\n" }))).toBe(false);
        expect(deviceLogin.projectEnvHasKey("/project", createFakeFs())).toBe(false);
    });

    it("denied: para o polling, não grava nada e sai != 0", async () => {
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
        expect(errOut.text()).toContain("Login negado");
        expect(fakeFs.files[CREDS]).toBeUndefined();
    });

    it("expired: erro claro e sai != 0", async () => {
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
        expect(errOut.text()).toContain("Código expirado");
    });

    it("timeout: estoura expiresIn sem aprovação e sai != 0", async () => {
        // Arrange — relógio fake que já nasce vencido a partir da 2ª leitura.
        const fetchImpl = jest.fn().mockResolvedValueOnce(
            jsonResponse({
                deviceCode: "dc-4",
                userCode: "CCCC-2222",
                verificationUriComplete: "http://localhost:5000/device?code=CCCC-2222",
                expiresIn: 1, // 1s — expira quase imediatamente
                interval: 5,
            })
        );
        let calls = 0;
        const now = () => {
            calls += 1;
            // 1ª chamada (cálculo do deadline) em t=0; a 2ª (checagem do loop) já em t=2s.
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
        expect(errOut.text()).toContain("Tempo esgotado");
        // Só o /device/code foi chamado — o timeout bateu antes do 1º poll.
        expect(fetchImpl).toHaveBeenCalledTimes(1);
    });

    it("backend fora do ar (HTTP != 2xx) em /device/code: erro claro e sai != 0", async () => {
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
