"use strict";

// Testes do CLI scripts/khala-share.js (rule 05, AAA). Cobre: sem api-key (erro
// claro, sugere /khala:login), consulta (GET /me sem argumento), toggle on/off
// (PATCH /me), argumento inválido, e HTTP != 2xx. Mocka fetch — nunca toca rede real.

const khalaShare = require("../scripts/khala-share");

/** Cria um sink de stdout/stderr que acumula as linhas escritas (pra assert). */
function createSink() {
    const lines = [];
    return { write: (s) => lines.push(s), text: () => lines.join("") };
}

function jsonResponse(body, ok = true, status = 200) {
    return { ok, status, json: async () => body };
}

describe("khala-share — unwrapBody", () => {
    it("unwraps a gateway-enveloped body (payload.data)", () => {
        expect(khalaShare.unwrapBody({ data: { sharedConsciousness: true } })).toEqual({
            sharedConsciousness: true,
        });
    });

    it("returns the payload itself when there is no data envelope", () => {
        expect(khalaShare.unwrapBody({ sharedConsciousness: false })).toEqual({ sharedConsciousness: false });
    });

    it("returns null for a non-object payload", () => {
        expect(khalaShare.unwrapBody(null)).toBeNull();
        expect(khalaShare.unwrapBody("oops")).toBeNull();
    });
});

describe("khala-share — parseArg", () => {
    it("returns null when no argument is given", () => {
        expect(khalaShare.parseArg([])).toBeNull();
    });

    it("returns true for 'on' and false for 'off' (case-insensitive)", () => {
        expect(khalaShare.parseArg(["on"])).toBe(true);
        expect(khalaShare.parseArg(["OFF"])).toBe(false);
    });

    it("throws a clear error for an unknown argument", () => {
        expect(() => khalaShare.parseArg(["maybe"])).toThrow(/Argumento inválido/);
    });
});

describe("khala-share — statusLine", () => {
    it("describes the ACTIVATED state with the tenant", () => {
        expect(khalaShare.statusLine({ sharedConsciousness: true, tenantId: "aurora" })).toContain("ATIVADA");
    });

    it("describes the DEACTIVATED (isolated) state", () => {
        expect(khalaShare.statusLine({ sharedConsciousness: false })).toContain("DESATIVADA");
    });
});

describe("khala-share — run()", () => {
    const BASE_URL = "http://localhost:5001";

    it("errors out with no KHALA_API_KEY and suggests /khala:login", async () => {
        // Arrange
        const errOut = createSink();

        // Act
        const code = await khalaShare.run([], {}, createSink(), errOut, {});

        // Assert
        expect(code).toBe(1);
        expect(errOut.text()).toContain("/khala:login");
    });

    it("with no argument, GETs /me and prints the current status", async () => {
        // Arrange
        const fetchImpl = jest
            .fn()
            .mockResolvedValueOnce(jsonResponse({ sharedConsciousness: true, tenantId: "aurora" }));
        const out = createSink();

        // Act
        const code = await khalaShare.run([], { KHALA_URL: BASE_URL, KHALA_API_KEY: "p4f_live_x" }, out, createSink(), {
            fetchImpl,
        });

        // Assert
        expect(code).toBe(0);
        expect(fetchImpl).toHaveBeenCalledTimes(1);
        const [url, init] = fetchImpl.mock.calls[0];
        expect(url).toBe(`${BASE_URL}/me`);
        expect(init.method).toBe("GET");
        expect(init.headers["x-api-key"]).toBe("p4f_live_x");
        expect(out.text()).toContain("ATIVADA");
        expect(out.text()).not.toContain("p4f_live_x");
    });

    it("with 'on', PATCHes /me with sharedConsciousness=true", async () => {
        // Arrange
        const fetchImpl = jest
            .fn()
            .mockResolvedValueOnce(jsonResponse({ sharedConsciousness: true, tenantId: "aurora" }));
        const out = createSink();

        // Act
        const code = await khalaShare.run(
            ["on"],
            { KHALA_URL: BASE_URL, KHALA_API_KEY: "p4f_live_x" },
            out,
            createSink(),
            { fetchImpl }
        );

        // Assert
        expect(code).toBe(0);
        const [url, init] = fetchImpl.mock.calls[0];
        expect(url).toBe(`${BASE_URL}/me`);
        expect(init.method).toBe("PATCH");
        expect(JSON.parse(init.body)).toEqual({ sharedConsciousness: true });
        expect(out.text()).toContain("ATIVADA");
    });

    it("with 'off', PATCHes /me with sharedConsciousness=false", async () => {
        // Arrange
        const fetchImpl = jest.fn().mockResolvedValueOnce(jsonResponse({ sharedConsciousness: false }));
        const out = createSink();

        // Act
        const code = await khalaShare.run(
            ["off"],
            { KHALA_URL: BASE_URL, KHALA_API_KEY: "p4f_live_x" },
            out,
            createSink(),
            { fetchImpl }
        );

        // Assert
        expect(code).toBe(0);
        const [, init] = fetchImpl.mock.calls[0];
        expect(JSON.parse(init.body)).toEqual({ sharedConsciousness: false });
        expect(out.text()).toContain("DESATIVADA");
    });

    it("rejects an invalid argument without calling fetch", async () => {
        // Arrange
        const fetchImpl = jest.fn();
        const errOut = createSink();

        // Act
        const code = await khalaShare.run(["maybe"], { KHALA_API_KEY: "p4f_live_x" }, createSink(), errOut, {
            fetchImpl,
        });

        // Assert
        expect(code).toBe(1);
        expect(errOut.text()).toContain("Argumento inválido");
        expect(fetchImpl).not.toHaveBeenCalled();
    });

    it("reports a clear error on HTTP != 2xx", async () => {
        // Arrange
        const fetchImpl = jest.fn().mockResolvedValueOnce(jsonResponse({}, false, 401));
        const errOut = createSink();

        // Act
        const code = await khalaShare.run([], { KHALA_API_KEY: "p4f_live_expirada" }, createSink(), errOut, {
            fetchImpl,
        });

        // Assert
        expect(code).toBe(1);
        expect(errOut.text()).toContain("HTTP 401");
    });

    it("uses the production default URL when KHALA_URL is not set", async () => {
        // Arrange
        const fetchImpl = jest.fn().mockResolvedValueOnce(jsonResponse({ sharedConsciousness: true }));

        // Act
        await khalaShare.run([], { KHALA_API_KEY: "p4f_live_x" }, createSink(), createSink(), { fetchImpl });

        // Assert
        expect(fetchImpl.mock.calls[0][0]).toBe("https://console.khala.p4f.app/api/me");
    });
});

describe("khala-share — unresolved ${...} placeholders", () => {
    it("treats a raw ${KHALA_API_KEY} as missing and asks for /khala:login", async () => {
        // Arrange
        const out = createSink();
        const errOut = createSink();
        const fetchImpl = jest.fn();

        // Act
        const code = await khalaShare.run([], { KHALA_API_KEY: "${KHALA_API_KEY}" }, out, errOut, { fetchImpl });

        // Assert
        expect(code).toBe(1);
        expect(errOut.text()).toContain("rode /khala:login");
        expect(fetchImpl).not.toHaveBeenCalled();
    });

    it("uses the default URL when KHALA_URL is a raw placeholder", async () => {
        // Arrange
        const fetchImpl = jest.fn().mockResolvedValue(jsonResponse({ sharedConsciousness: true }));

        // Act
        const code = await khalaShare.run(
            [],
            { KHALA_API_KEY: "p4f_live_x", KHALA_URL: "${KHALA_URL}" },
            createSink(),
            createSink(),
            { fetchImpl }
        );

        // Assert
        expect(code).toBe(0);
        expect(fetchImpl.mock.calls[0][0]).toBe("https://console.khala.p4f.app/api/me");
    });
});
