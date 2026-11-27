"use strict";

// Testes das tools MCP de gestão (rule 05, AAA). Cobre o gate admin-only (sem
// api-key, api-key de MEMBER, api-key admin) e cada tool (list_observations,
// memory_cost, dev_status, list_projects) com fetch mockado — nunca aceita
// negócio de MEMBER, nunca vaza a api-key no resultado de erro.

jest.mock("../mcp/client", () => ({
    getConfig: jest.fn(),
    getJson: jest.fn(),
    postJson: jest.fn(),
    unwrapObject: jest.requireActual("../mcp/client").unwrapObject,
    unwrapCollection: jest.requireActual("../mcp/client").unwrapCollection,
}));

const { getConfig, getJson, postJson } = require("../mcp/client");
const { createTools, NO_API_KEY_MESSAGE, NOT_ADMIN_MESSAGE } = require("../mcp/tools");

const ADMIN_ME = { userId: "u1", role: "TENANT_ADMIN", tenantId: "aurora" };
const PLATFORM_ADMIN_ME = { userId: "u2", role: "PLATFORM_ADMIN", tenantId: null };
const MEMBER_ME = { userId: "u3", role: "MEMBER", tenantId: "aurora" };

beforeEach(() => {
    getConfig.mockReset();
    getJson.mockReset();
    postJson.mockReset();
});

/** Helper: monta as tools e resolve o /me com um papel dado para as próximas chamadas. */
function toolsWithMe(me) {
    getConfig.mockReturnValue({ url: "http://localhost:5001", apiKey: "p4f_live_x" });
    getJson.mockImplementation(async ({ path }) => {
        if (path === "/me") return me;
        return { data: [], pagination: { limit: 25, count: 0 } };
    });
    return createTools({ env: {}, fetchImpl: jest.fn() });
}

function parseResult(result) {
    return JSON.parse(result.content[0].text);
}

describe("admin gate (requireAdmin)", () => {
    it("refuses when KHALA_API_KEY is not configured", async () => {
        // Arrange
        getConfig.mockReturnValue({ url: "http://localhost:5001", apiKey: null });
        const tools = createTools();

        // Act
        const result = await tools.list_projects();

        // Assert
        expect(result.isError).toBe(true);
        expect(result.content[0].text).toContain(NO_API_KEY_MESSAGE);
        expect(getJson).not.toHaveBeenCalled();
    });

    it("refuses a MEMBER api-key", async () => {
        // Arrange
        const tools = toolsWithMe(MEMBER_ME);

        // Act
        const result = await tools.list_projects();

        // Assert
        expect(result.isError).toBe(true);
        expect(result.content[0].text).toContain(NOT_ADMIN_MESSAGE);
    });

    it("accepts TENANT_ADMIN and PLATFORM_ADMIN", async () => {
        for (const me of [ADMIN_ME, PLATFORM_ADMIN_ME]) {
            // Arrange
            const tools = toolsWithMe(me);

            // Act
            const result = await tools.list_projects();

            // Assert
            expect(result.isError).toBeUndefined();
        }
    });

    it("never echoes the api-key in an error result", async () => {
        // Arrange
        getConfig.mockReturnValue({ url: "http://localhost:5001", apiKey: "p4f_live_super_secret" });
        getJson.mockRejectedValue(new Error("Falha ao chamar /me (HTTP 401)."));
        const tools = createTools();

        // Act
        const result = await tools.list_projects();

        // Assert
        expect(result.isError).toBe(true);
        expect(result.content[0].text).not.toContain("p4f_live_super_secret");
    });
});

describe("list_observations", () => {
    it("forwards projectId/limit to GET /observations", async () => {
        // Arrange
        const tools = toolsWithMe(ADMIN_ME);
        getJson.mockImplementation(async ({ path, query }) => {
            if (path === "/me") return ADMIN_ME;
            expect(query).toEqual({ projectId: "checkout", limit: "10" });
            return { data: [{ id: "obs1" }], pagination: { limit: 10, count: 1 } };
        });

        // Act
        const result = await tools.list_observations({ projectId: "checkout", limit: "10" });

        // Assert
        const parsed = parseResult(result);
        expect(parsed).toEqual({ data: [{ id: "obs1" }], pagination: { limit: 10, count: 1 } });
    });

    it("pins the observation list to KHALA_PROJECT under KHALA_PROJECT_STRICT=1", async () => {
        // Arrange — sem isso, o admin do braço do benchmark listaria as observações REAIS
        getConfig.mockReturnValue({ url: "http://localhost:5001", apiKey: "p4f_live_x" });
        const seen = [];
        getJson.mockImplementation(async ({ path, query }) => {
            if (path === "/me") return ADMIN_ME;
            seen.push(query.projectId);
            return { data: [], pagination: { limit: 25, count: 0 } };
        });
        const env = { KHALA_PROJECT: "bench-x", KHALA_PROJECT_STRICT: "1" };
        const tools = createTools({ env, fetchImpl: jest.fn() });

        // Act
        await tools.list_observations({});
        await tools.memory_cost({ projectId: "khala" });

        // Assert
        expect(seen).toEqual(["bench-x", "bench-x"]);
    });

    it("annotates the result with a warning when userId is requested (unsupported server-side)", async () => {
        // Arrange
        const tools = toolsWithMe(ADMIN_ME);

        // Act
        const result = await tools.list_observations({ userId: "dev-1" });

        // Assert
        const parsed = parseResult(result);
        expect(parsed.warning).toMatch(/userId="dev-1"/);
    });
});

describe("memory_cost", () => {
    it("groups by user when no userId is given (compare developers)", async () => {
        // Arrange
        const tools = toolsWithMe(ADMIN_ME);
        getJson.mockImplementation(async ({ path, query }) => {
            if (path === "/me") return ADMIN_ME;
            expect(query).toEqual({ userId: undefined, projectId: undefined, groupBy: "user" });
            return {
                data: [{ key: "dev-1", events: 4, contextTokens: 900, avgLatencyMs: 30 }],
                totals: {},
                pagination: { limit: 25, count: 1 },
            };
        });

        // Act
        const result = await tools.memory_cost({});

        // Assert
        const parsed = parseResult(result);
        expect(parsed.data).toEqual([{ key: "dev-1", events: 4, contextTokens: 900, avgLatencyMs: 30 }]);
    });

    it("returns the current backend payload (measured facts only) without any tokensSaved", async () => {
        // Arrange — a API atual não traz estimativa nenhuma na resposta.
        const tools = toolsWithMe(ADMIN_ME);
        const payload = {
            data: [{ key: "context", events: 10, contextTokens: 8000, avgLatencyMs: 12 }],
            totals: { events: 10, contextTokens: 8000, avgLatencyMs: 12 },
            pagination: { limit: 25, count: 1 },
        };
        getJson.mockImplementation(async ({ path }) => (path === "/me" ? ADMIN_ME : payload));

        // Act
        const result = await tools.memory_cost({ userId: "dev-1" });

        // Assert
        expect(result.content[0].text).not.toMatch(/tokensSaved|economi/i);
        expect(parseResult(result)).toEqual(payload);
    });

    it("drops a tokensSaved sent by a backend older than #42, from every row and from the totals", async () => {
        // Arrange — backend antigo ainda manda a estimativa; a tool não pode repassá-la.
        const tools = toolsWithMe(ADMIN_ME);
        getJson.mockImplementation(async ({ path }) => {
            if (path === "/me") return ADMIN_ME;
            return {
                data: [
                    { key: "context", events: 10, contextTokens: 8000, tokensSaved: 2000, avgLatencyMs: 12 },
                    { key: "search", events: 3, contextTokens: 400, tokensSaved: 3600, avgLatencyMs: 80 },
                ],
                totals: { events: 13, contextTokens: 8400, tokensSaved: 5600, avgLatencyMs: 27 },
                pagination: { limit: 25, count: 2 },
            };
        });

        // Act
        const result = await tools.memory_cost({ userId: "dev-1" });

        // Assert
        expect(result.content[0].text).not.toMatch(/tokensSaved/);
        const parsed = parseResult(result);
        expect(parsed.data).toEqual([
            { key: "context", events: 10, contextTokens: 8000, avgLatencyMs: 12 },
            { key: "search", events: 3, contextTokens: 400, avgLatencyMs: 80 },
        ]);
        expect(parsed.totals).toEqual({ events: 13, contextTokens: 8400, avgLatencyMs: 27 });
        expect(parsed.pagination).toEqual({ limit: 25, count: 2 });
    });

    it("filters by userId (keeps default groupBy=action) when a dev is given", async () => {
        // Arrange
        const tools = toolsWithMe(ADMIN_ME);
        getJson.mockImplementation(async ({ path, query }) => {
            if (path === "/me") return ADMIN_ME;
            expect(query).toEqual({ userId: "dev-1", projectId: undefined, groupBy: undefined });
            return { data: [], totals: {}, pagination: { limit: 25, count: 0 } };
        });

        // Act
        await tools.memory_cost({ userId: "dev-1" });

        // Assert
        expect(getJson).toHaveBeenCalledWith(expect.objectContaining({ path: "/metrics/usage" }));
    });

    it("no longer exposes token_savings", () => {
        // Arrange & Act
        const tools = toolsWithMe(ADMIN_ME);

        // Assert
        expect(tools.token_savings).toBeUndefined();
    });
});

describe("list_projects", () => {
    it("returns the projects collection", async () => {
        // Arrange
        const tools = toolsWithMe(ADMIN_ME);
        getJson.mockImplementation(async ({ path }) => {
            if (path === "/me") return ADMIN_ME;
            if (path === "/knowledge/projects") return { data: ["checkout", "core"] };
            throw new Error(`unexpected path ${path}`);
        });

        // Act
        const result = await tools.list_projects();

        // Assert
        expect(parseResult(result)).toEqual({ data: ["checkout", "core"] });
    });

    it("MCP pede limit 100", async () => {
        // Arrange
        const tools = toolsWithMe(ADMIN_ME);
        getJson.mockImplementation(async ({ path }) => (path === "/me" ? ADMIN_ME : { data: [] }));

        // Act
        await tools.list_projects();

        // Assert
        const call = getJson.mock.calls.find(([arg]) => arg.path === "/knowledge/projects");
        expect(call[0].query).toEqual({ limit: 100 });
    });
});

describe("dev_status", () => {
    it("combines observations + measured memory cost for the given dev with a single /me check, without savings", async () => {
        // Arrange
        const tools = toolsWithMe(ADMIN_ME);
        let meCalls = 0;
        getJson.mockImplementation(async ({ path, query }) => {
            if (path === "/me") {
                meCalls += 1;
                return ADMIN_ME;
            }
            if (path === "/observations") return { data: [{ id: "obs1" }], pagination: { limit: 25, count: 1 } };
            if (path === "/metrics/usage") {
                expect(query.userId).toBe("dev-1");
                return {
                    data: [{ key: "context", events: 2, contextTokens: 300, tokensSaved: 200 }],
                    totals: { events: 2, contextTokens: 300, tokensSaved: 200 },
                    pagination: { limit: 25, count: 1 },
                };
            }
            throw new Error(`unexpected path ${path}`);
        });

        // Act
        const result = await tools.dev_status({ userId: "dev-1" });

        // Assert
        const parsed = parseResult(result);
        expect(parsed.userId).toBe("dev-1");
        expect(parsed.observations.data).toEqual([{ id: "obs1" }]);
        expect(parsed.memoryCost.data).toEqual([{ key: "context", events: 2, contextTokens: 300 }]);
        expect(parsed.memoryCost.totals).toEqual({ events: 2, contextTokens: 300 });
        expect(parsed).not.toHaveProperty("tokenSavings");
        expect(result.content[0].text).not.toMatch(/tokensSaved|savings/i);
        expect(meCalls).toBe(1);
    });

    it("returns the aggregated view (no userId)", async () => {
        // Arrange
        const tools = toolsWithMe(ADMIN_ME);

        // Act
        const result = await tools.dev_status({});

        // Assert
        const parsed = parseResult(result);
        expect(parsed.userId).toBeNull();
    });
});

// As tools de CONSULTA são o produto para o dev comum: puxar o que o time já sabe. Elas
// NÃO passam pelo gate de papel — quem tem api-key válida é membro do tenant, e o backend
// aplica escopo por tenant e ACL por projeto.
describe("tools de consulta — search_memory / get_context", () => {
    /** Tools com api-key válida, sem estipular papel (as de consulta não consultam /me). */
    function openTools() {
        getConfig.mockReturnValue({ url: "http://localhost:5001", apiKey: "p4f_live_x" });
        return createTools({ env: {}, fetchImpl: jest.fn() });
    }

    it("search_memory posts the query and returns the collection WITHOUT the admin gate", async () => {
        // Arrange
        postJson.mockResolvedValue({ data: [{ text: "hop da direita" }], pagination: { limit: 25, count: 1 } });

        // Act
        const result = await openTools().search_memory({ query: "rate limit por IP", projectId: "khala" });

        // Assert — nenhuma chamada a /me: consultar a memória do time não é privilégio
        expect(result.isError).toBeUndefined();
        expect(result.content[0].text).toContain("hop da direita");
        expect(getJson).not.toHaveBeenCalled();
        expect(postJson.mock.calls[0][0]).toMatchObject({
            path: "/knowledge/search",
            body: { query: "rate limit por IP", projectId: "khala" },
        });
    });

    it("get_context hits the compacted-context endpoint", async () => {
        // Arrange
        postJson.mockResolvedValue({ data: { chunks: [{ text: "resumo" }] } });

        // Act
        const result = await openTools().get_context({ query: "como funciona o throttle" });

        // Assert
        expect(result.isError).toBeUndefined();
        expect(postJson.mock.calls[0][0].path).toBe("/knowledge/context");
    });

    it("asks for a query instead of firing a useless search", async () => {
        // Act
        const result = await openTools().search_memory({});

        // Assert
        expect(result.isError).toBe(true);
        expect(result.content[0].text).toMatch(/query/i);
        expect(postJson).not.toHaveBeenCalled();
    });

    it("still requires an api-key (no key, no tenant to scope to)", async () => {
        // Arrange
        getConfig.mockReturnValue({ url: "http://localhost:5001", apiKey: "" });

        // Act
        const result = await createTools({ env: {}, fetchImpl: jest.fn() }).search_memory({ query: "x" });

        // Assert
        expect(result.isError).toBe(true);
        expect(result.content[0].text).toContain("KHALA_API_KEY");
    });

    it("scopes a search without projectId to KHALA_PROJECT, like the hooks do", async () => {
        // Arrange — sem o escopo, o MCP buscava no tenant inteiro enquanto os hooks olhavam o projeto
        getConfig.mockReturnValue({ url: "http://localhost:5001", apiKey: "p4f_live_x" });
        postJson.mockResolvedValue({ data: [] });
        const tools = createTools({ env: { KHALA_PROJECT: "bench-x" }, fetchImpl: jest.fn() });

        // Act
        await tools.search_memory({ query: "retenção" });
        await tools.get_context({ query: "retenção" });

        // Assert
        expect(postJson.mock.calls[0][0].body.projectId).toBe("bench-x");
        expect(postJson.mock.calls[1][0].body.projectId).toBe("bench-x");
    });

    it("lets an explicit projectId win over KHALA_PROJECT when not strict", async () => {
        // Arrange
        getConfig.mockReturnValue({ url: "http://localhost:5001", apiKey: "p4f_live_x" });
        postJson.mockResolvedValue({ data: [] });
        const tools = createTools({ env: { KHALA_PROJECT: "bench-x" }, fetchImpl: jest.fn() });

        // Act
        await tools.search_memory({ query: "x", projectId: "khala" });

        // Assert
        expect(postJson.mock.calls[0][0].body.projectId).toBe("khala");
    });

    it("pins every query to KHALA_PROJECT under KHALA_PROJECT_STRICT=1 (the bench arm cannot reach real memory)", async () => {
        // Arrange
        getConfig.mockReturnValue({ url: "http://localhost:5001", apiKey: "p4f_live_x" });
        postJson.mockResolvedValue({ data: [] });
        const env = { KHALA_PROJECT: "bench-x", KHALA_PROJECT_STRICT: "1" };
        const tools = createTools({ env, fetchImpl: jest.fn() });

        // Act
        await tools.search_memory({ query: "x", projectId: "khala" });
        await tools.get_context({ query: "x", projectId: "meu-app" });

        // Assert
        expect(postJson.mock.calls.map((c) => c[0].body.projectId)).toEqual(["bench-x", "bench-x"]);
    });

    it("leaves projectId empty when neither the model nor the env names one", async () => {
        // Arrange
        postJson.mockResolvedValue({ data: [] });

        // Act
        await openTools().search_memory({ query: "x" });

        // Assert
        expect(postJson.mock.calls[0][0].body.projectId).toBeUndefined();
    });

    it("surfaces a backend failure as a clean MCP error (never a raw stack)", async () => {
        // Arrange
        postJson.mockRejectedValue(new Error("Falha ao chamar /knowledge/search (HTTP 503)."));

        // Act
        const result = await openTools().search_memory({ query: "x" });

        // Assert
        expect(result.isError).toBe(true);
        expect(result.content[0].text).toContain("HTTP 503");
    });
});
