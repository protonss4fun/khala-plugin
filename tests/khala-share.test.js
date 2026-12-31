"use strict";

// Tests of the scripts/khala-share.js CLI (rule 05, AAA). They cover: no api-key (a clear
// error that suggests /khala:login), reading (GET /me with no argument), the on/off toggle
// (PATCH /me), an invalid argument, non-2xx HTTP and the Portuguese output. They mock fetch: no
// real network.

const khalaShare = require("../scripts/khala-share");

/** A stdout/stderr sink that accumulates the lines written (for assertions). */
function createSink() {
    const lines = [];
    return { write: (s) => lines.push(s), text: () => lines.join("") };
}

function jsonResponse(body, ok = true, status = 200) {
    return { ok, status, json: async () => body };
}

// The client header names the agent from the environment: a shell that exported one must not change it.
beforeEach(() => {
    delete process.env.KHALA_CLIENT_AGENT;
});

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
        expect(() => khalaShare.parseArg(["maybe"])).toThrow(/Invalid argument/);
    });
});

describe("khala-share — statusLine", () => {
    it("describes the ACTIVATED state with the tenant", () => {
        expect(khalaShare.statusLine({ sharedConsciousness: true, tenantId: "aurora" })).toContain("ON");
    });

    it("describes the DEACTIVATED (isolated) state: what stops and what goes on", () => {
        expect(khalaShare.statusLine({ sharedConsciousness: false })).toContain(
            "OFF. Your sessions start without the team summary, and what they learn on their own is discarded. " +
                "The AI still searches the memory, and what you ask it to save still goes to the team."
        );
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
        expect(init.headers["x-khala-client"]).toBe(`khala-plugin/${require("../.claude-plugin/plugin.json").version} (claude-code)`);
        expect(out.text()).toContain("ON");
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
        expect(init.headers["x-khala-client"]).toBe(`khala-plugin/${require("../.claude-plugin/plugin.json").version} (claude-code)`);
        expect(JSON.parse(init.body)).toEqual({ sharedConsciousness: true });
        expect(out.text()).toContain("ON");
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
        expect(out.text()).toContain("OFF");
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
        expect(errOut.text()).toContain("Invalid argument");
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
        expect(errOut.text()).toContain("Run /khala:login");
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

describe("khala-share — Portuguese output (KHALA_LANG=pt-BR)", () => {
    const PT = { KHALA_LANG: "pt-BR" };

    it("describes both states in Portuguese", () => {
        // Act
        const on = khalaShare.statusLine({ sharedConsciousness: true, tenantId: "aurora" }, PT);
        const off = khalaShare.statusLine({ sharedConsciousness: false }, PT);

        // Assert
        expect(on).toContain("ATIVADA");
        expect(on).toContain("aurora");
        expect(off).toContain(
            "DESATIVADA. Suas sessões começam sem o resumo do time, e o que aprendem sozinhas é descartado. " +
                "A IA continua consultando a memória, e o que você pede para guardar continua indo para o time."
        );
    });

    it("prints the missing key, the invalid argument and the HTTP failure in Portuguese", async () => {
        // Arrange
        const noKey = createSink();
        const badArg = createSink();
        const http = createSink();
        const env = { ...PT, KHALA_API_KEY: "p4f_live_x", KHALA_URL: "http://localhost:5001" };

        // Act
        await khalaShare.run([], PT, createSink(), noKey, {});
        await khalaShare.run(["maybe"], env, createSink(), badArg, {});
        await khalaShare.run([], env, createSink(), http, { fetchImpl: jest.fn().mockResolvedValue(jsonResponse({}, false, 401)) });

        // Assert
        expect(noKey.text()).toContain("KHALA_API_KEY não configurada. Rode /khala:login primeiro.");
        expect(badArg.text()).toContain('Argumento inválido: "maybe"');
        expect(http.text()).toContain("Falha ao consultar /me (HTTP 401)");
    });
});
