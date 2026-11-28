"use strict";

// Tests of the MCP REST client (rule 05, AAA). They cover: the config fallback (.env), URL/query
// building, payload unwrapping (object vs. collection) and the authenticated GET (success,
// non-2xx HTTP, network error, non-JSON body). The api-key never leaks into error messages.

const fs = require("node:fs");

jest.mock("node:fs");

const {
    DEFAULT_URL,
    loadEnvFallback,
    getConfig,
    buildUrl,
    unwrapObject,
    unwrapCollection,
    getJson,
    postJson,
} = require("../mcp/client");

beforeEach(() => {
    jest.resetAllMocks();
});

describe("loadEnvFallback", () => {
    it("reads no file when the environment already has the key and the language", () => {
        // Arrange
        const env = { KHALA_API_KEY: "p4f_live_already", KHALA_LANG: "en" };

        // Act
        loadEnvFallback(env);

        // Assert
        expect(fs.readFileSync).not.toHaveBeenCalled();
        expect(env.KHALA_API_KEY).toBe("p4f_live_already");
    });

    it("reads KHALA_* vars from the repo .env when the key is missing", () => {
        // Arrange
        const env = {};
        fs.readFileSync.mockReturnValue('KHALA_API_KEY="p4f_live_fromenv"\nKHALA_URL=http://localhost:5001\n');

        // Act
        loadEnvFallback(env);

        // Assert
        expect(env.KHALA_API_KEY).toBe("p4f_live_fromenv");
        expect(env.KHALA_URL).toBe("http://localhost:5001");
    });

    it("tolerates a missing/unreadable .env (no throw)", () => {
        // Arrange
        const env = {};
        fs.readFileSync.mockImplementation(() => {
            throw new Error("ENOENT");
        });

        // Act & Assert
        expect(() => loadEnvFallback(env)).not.toThrow();
        expect(env.KHALA_API_KEY).toBeUndefined();
    });
});

describe("getConfig", () => {
    it("resolves url/apiKey from the environment (no .env needed)", () => {
        // Arrange
        const env = { KHALA_API_KEY: "p4f_live_x", KHALA_URL: "https://khala.p4f.app" };

        // Act
        const config = getConfig(env);

        // Assert
        expect(config).toEqual({ url: "https://khala.p4f.app", apiKey: "p4f_live_x", project: undefined, strict: false });
    });

    it("falls back to DEFAULT_URL and null apiKey when nothing is configured", () => {
        // Arrange
        fs.readFileSync.mockImplementation(() => {
            throw new Error("ENOENT");
        });

        // Act
        const config = getConfig({});

        // Assert
        expect(config).toEqual({ url: DEFAULT_URL, apiKey: null, project: undefined, strict: false });
    });
});

describe("getConfig — project scope from a file", () => {
    it("returns KHALA_PROJECT and KHALA_PROJECT_STRICT resolved from the project .env", () => {
        // Arrange
        fs.readFileSync.mockImplementation((file) => {
            if (String(file).endsWith(".env")) return "KHALA_PROJECT=acme\nKHALA_PROJECT_STRICT=1\n";
            throw new Error("ENOENT");
        });
        const env = { KHALA_PROJECT_ENV: "1", CLAUDE_PROJECT_DIR: "/repos/acme" };

        // Act
        const config = getConfig(env);

        // Assert
        expect(config.project).toBe("acme");
        expect(config.strict).toBe(true);
        expect(env.KHALA_PROJECT).toBeUndefined();
    });
});

describe("getConfig — a new login takes effect without restarting the MCP server", () => {
    it("reads the machine credential again on every call and never caches it in the environment", () => {
        // Arrange
        let saved = "KHALA_API_KEY=p4f_live_first\nKHALA_URL=https://a.example.com\n";
        fs.readFileSync.mockImplementation((file) => {
            if (String(file).endsWith("credentials")) return saved;
            throw new Error("ENOENT");
        });
        const env = {};

        // Act
        const first = getConfig(env);
        saved = "KHALA_API_KEY=p4f_live_second\nKHALA_URL=https://b.example.com\n";
        const second = getConfig(env);

        // Assert
        expect(first).toEqual({ url: "https://a.example.com", apiKey: "p4f_live_first", project: undefined, strict: false });
        expect(second).toEqual({ url: "https://b.example.com", apiKey: "p4f_live_second", project: undefined, strict: false });
        expect(env).toEqual({});
    });
});

describe("buildUrl", () => {
    it("joins base + path and appends a querystring, skipping empty/undefined values", () => {
        // Act
        const url = buildUrl("http://localhost:5001/", "/observations", {
            projectId: "checkout",
            userId: undefined,
            limit: "",
        });

        // Assert
        expect(url).toBe("http://localhost:5001/observations?projectId=checkout");
    });

    it("returns just the endpoint when there is no query", () => {
        // Act
        const url = buildUrl("http://localhost:5001", "/knowledge/projects", {});

        // Assert
        expect(url).toBe("http://localhost:5001/knowledge/projects");
    });
});

describe("unwrapObject", () => {
    it("returns the flat body as-is when there is no data wrapper", () => {
        const body = { userId: "u1", role: "TENANT_ADMIN" };
        expect(unwrapObject(body)).toBe(body);
    });

    it("unwraps a single-object data envelope", () => {
        const inner = { userId: "u1", role: "TENANT_ADMIN" };
        expect(unwrapObject({ data: inner })).toBe(inner);
    });

    it("does not unwrap when data is an array (that is a collection, not an object)", () => {
        const body = { data: ["a", "b"] };
        expect(unwrapObject(body)).toBe(body);
    });

    it("returns null for a non-object payload", () => {
        expect(unwrapObject(null)).toBeNull();
        expect(unwrapObject("oops")).toBeNull();
    });
});

describe("unwrapCollection", () => {
    it("returns the envelope as-is when data is already an array", () => {
        const envelope = { data: [{ id: 1 }], pagination: { limit: 25, count: 1 } };
        expect(unwrapCollection(envelope)).toBe(envelope);
    });

    it("unwraps one level of double-wrap ({ data: { data, pagination } })", () => {
        const inner = { data: [{ id: 1 }], pagination: { limit: 25, count: 1 } };
        expect(unwrapCollection({ data: inner })).toBe(inner);
    });

    it("falls back to an empty envelope for a non-object payload", () => {
        expect(unwrapCollection(null)).toEqual({ data: [], pagination: { limit: 0, count: 0 } });
    });
});

describe("getJson", () => {
    it("GETs with the x-api-key header and returns the parsed JSON body", async () => {
        // Arrange
        const fetchImpl = jest.fn().mockResolvedValue({
            ok: true,
            json: jest.fn().mockResolvedValue({ data: [], pagination: { limit: 25, count: 0 } }),
        });

        // Act
        const body = await getJson({
            url: "http://localhost:5001",
            apiKey: "p4f_live_x",
            path: "/observations",
            query: { projectId: "checkout" },
            fetchImpl,
        });

        // Assert
        expect(fetchImpl).toHaveBeenCalledWith(
            "http://localhost:5001/observations?projectId=checkout",
            expect.objectContaining({
                method: "GET",
                headers: { "x-api-key": "p4f_live_x", "x-khala-source": "mcp", accept: "application/json" },
            })
        );
        expect(body).toEqual({ data: [], pagination: { limit: 25, count: 0 } });
    });

    it("throws a clear error (without the api-key) on a non-2xx response", async () => {
        // Arrange
        const fetchImpl = jest.fn().mockResolvedValue({ ok: false, status: 401 });

        // Act & Assert
        await expect(
            getJson({ url: "http://localhost:5001", apiKey: "p4f_live_secret", path: "/me", fetchImpl })
        ).rejects.toThrow(/HTTP 401/);
    });

    it("wraps a network failure in a clear error", async () => {
        // Arrange
        const fetchImpl = jest.fn().mockRejectedValue(new Error("ECONNREFUSED"));

        // Act & Assert
        await expect(
            getJson({ url: "http://localhost:5001", apiKey: "p4f_live_x", path: "/me", fetchImpl })
        ).rejects.toThrow(/Network failure calling \/me/);
    });

    it("throws a clear error when the body is not valid JSON", async () => {
        // Arrange
        const fetchImpl = jest.fn().mockResolvedValue({
            ok: true,
            json: jest.fn().mockRejectedValue(new Error("Unexpected token")),
        });

        // Act & Assert
        await expect(
            getJson({ url: "http://localhost:5001", apiKey: "p4f_live_x", path: "/me", fetchImpl })
        ).rejects.toThrow(/non-JSON/);
    });
});

describe("origin of the MCP client calls", () => {
    it("the MCP client sends x-khala-source: mcp (GET and POST)", async () => {
        // Arrange
        const fetchImpl = jest.fn().mockResolvedValue({ ok: true, json: jest.fn().mockResolvedValue({}) });

        // Act
        await getJson({ url: "http://localhost:5001", apiKey: "p4f_live_x", path: "/me", fetchImpl });
        await postJson({ url: "http://localhost:5001", apiKey: "p4f_live_x", path: "/knowledge/search", body: { query: "q" }, fetchImpl });

        // Assert
        expect(fetchImpl.mock.calls[0][1].headers["x-khala-source"]).toBe("mcp");
        expect(fetchImpl.mock.calls[1][1].headers["x-khala-source"]).toBe("mcp");
    });
});
