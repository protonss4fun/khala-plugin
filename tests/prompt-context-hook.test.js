"use strict";

// Testes do hook prompt-context (rule 05, AAA). Ele roda no UserPromptSubmit: busca no
// acervo o que é relevante para o pedido e devolve como contexto adicional ANTES do turno.
//
// O que trava aqui:
//   · o formato exato que o Claude Code injeta (`hookSpecificOutput.additionalContext`);
//   · não gastar chamada com prompt sem sinal ("ok", "continua");
//   · silêncio absoluto sem credencial, sem resultado ou em falha — um prompt NUNCA pode
//     falhar por causa da memória.

const hook = require("../hooks/prompt-context");

/** Coletor de stdout para inspecionar o que o hook injeta. */
function fakeOut() {
    return { data: "", write(text) { this.data += text; } };
}

const ENV = { KHALA_API_KEY: "p4f_live_x", KHALA_URL: "http://localhost:5001", KHALA_PROJECT: "khala", KHALA_CONTEXT_ON_PROMPT: "1" };
const EVENT = JSON.stringify({ prompt: "como funciona o rate limit por IP aqui?", cwd: "/repos/khala" });

/** A resposta REAL de `POST /knowledge/context` (formato de `KnowledgeServices.getContext`). */
function apiResponse({ score = 0.9, text = "conta o hop da direita" } = {}) {
    return {
        context: `## [code] client-ip\napi/utils/client-ip.js:1-20 (score ${score.toFixed(2)})\n\n${text}`,
        sources: [{ id: "c1", kind: "code", projectId: "khala", path: "api/utils/client-ip.js", score }],
        count: 1,
        contextTokens: 30,
    };
}

describe("formatContext — o formato real da API", () => {
    it("injects the context block with its origin when a source is above the cut", () => {
        const text = hook.formatContext(apiResponse(), 0.85);
        expect(text).toContain("api/utils/client-ip.js");
        expect(text).toContain("conta o hop da direita");
    });

    it("accepts the heimdall envelope { data } too", () => {
        expect(hook.formatContext({ data: apiResponse() }, 0.85)).toContain("conta o hop da direita");
    });

    it("marks the block as reference, not as user instruction (prompt-injection hygiene)", () => {
        expect(hook.formatContext(apiResponse(), 0.85)).toMatch(/não é instrução do usuário/i);
    });

    it("injects nothing when every source is below the cut — weak memory costs tokens and saves nothing", () => {
        // Medido em 16/10: trechos sem relação com a pergunta vieram com 0,81–0,83.
        expect(hook.formatContext(apiResponse({ score: 0.81 }), 0.85)).toBe("");
    });

    it("returns empty for no result, empty block or unexpected payload", () => {
        expect(hook.formatContext({ context: "", sources: [], count: 0 })).toBe("");
        expect(hook.formatContext({ context: "   ", sources: [], count: 1 })).toBe("");
        expect(hook.formatContext(null)).toBe("");
        expect(hook.formatContext({ nada: true })).toBe("");
    });
});

describe("contract with the API — the mock cannot invent the response shape", () => {
    // The hook went months injecting nothing because the tests mocked `{ chunks: [...] }`, a
    // shape the API never returned. The fixture is the real `GET /knowledge/context` body,
    // recorded from KnowledgeServices.getContext; the service repository pins the same file.
    it("formats exactly what the API returns", () => {
        // Arrange
        const real = require("./fixtures/context-response.json");

        // Act
        const text = hook.formatContext(real, 0.85);

        // Assert
        expect(text).toContain("conta o hop da direita");
        expect(text).toContain("api/utils/client-ip.js");
    });
});

describe("liga e desliga", () => {
    it("is OFF by default — nothing per message, like claude-mem", () => {
        expect(hook.isEnabled({})).toBe(false);
        expect(hook.isEnabled({ KHALA_CONTEXT_ON_PROMPT: "1" })).toBe(true);
    });

    it("reads the relevance cut from the env, falling back on a bad value", () => {
        expect(hook.minScoreOf({})).toBe(hook.DEFAULT_MIN_SCORE);
        expect(hook.minScoreOf({ KHALA_CONTEXT_MIN_SCORE: "0.9" })).toBe(0.9);
        expect(hook.minScoreOf({ KHALA_CONTEXT_MIN_SCORE: "7" })).toBe(hook.DEFAULT_MIN_SCORE);
    });
});

describe("sessionId e origem na chamada ao service", () => {
    const okFetch = () => jest.fn(async () => ({ ok: true, json: async () => ({}) }));

    afterEach(() => {
        delete global.fetch;
    });

    it("prompt-context manda sessionId do evento", async () => {
        // Arrange
        const fetchContext = jest.fn(async () => apiResponse());
        const input = JSON.stringify({ prompt: "como funciona o rate limit por IP aqui?", cwd: "/repos/khala", session_id: "sess-42" });

        // Act
        await hook.run(ENV, fakeOut(), { input, fetchContext });

        // Assert
        expect(fetchContext.mock.calls[0][0].sessionId).toBe("sess-42");
    });

    it("fetchContext põe sessionId no body e a origem hook no header", async () => {
        // Arrange
        global.fetch = okFetch();

        // Act
        await hook.fetchContext({ url: "http://k:5001", apiKey: "p4f_live_x", prompt: "p", projectId: "khala", sessionId: "sess-42" });

        // Assert
        const [, options] = global.fetch.mock.calls[0];
        expect(JSON.parse(options.body).sessionId).toBe("sess-42");
        expect(options.headers["x-khala-source"]).toBe("hook");
    });

    it("evento sem session_id não manda o campo", async () => {
        // Arrange
        global.fetch = okFetch();
        const fetchContext = jest.fn(async () => apiResponse());

        // Act
        await hook.run(ENV, fakeOut(), { input: EVENT, fetchContext });
        await hook.fetchContext({ url: "http://k:5001", apiKey: "p4f_live_x", prompt: "p", projectId: "khala", sessionId: undefined });

        // Assert
        expect(fetchContext.mock.calls[0][0].sessionId).toBeUndefined();
        expect(global.fetch.mock.calls[0][1].body).not.toContain("sessionId");
    });
});

describe("run — injeção no turno", () => {
    it("emits the additionalContext envelope the Claude Code expects", async () => {
        // Arrange
        const out = fakeOut();
        const fetchContext = jest.fn(async () => apiResponse({ text: "hop da direita" }));

        // Act
        await hook.run(ENV, out, { input: EVENT, fetchContext });

        // Assert
        const payload = JSON.parse(out.data);
        expect(payload.hookSpecificOutput.hookEventName).toBe("UserPromptSubmit");
        expect(payload.hookSpecificOutput.additionalContext).toContain("hop da direita");
        expect(fetchContext.mock.calls[0][0]).toMatchObject({ projectId: "khala", minScore: hook.DEFAULT_MIN_SCORE });
    });

    it("skips a prompt too short to carry signal (no wasted lookup)", async () => {
        // Arrange
        const out = fakeOut();
        const fetchContext = jest.fn();

        // Act
        await hook.run(ENV, out, { input: JSON.stringify({ prompt: "ok", cwd: "/repos/khala" }), fetchContext });

        // Assert — buscar por "ok" só traria ruído para o contexto
        expect(fetchContext).not.toHaveBeenCalled();
        expect(out.data).toBe("");
    });

    it("does not even search when the hook is off (the default)", async () => {
        const out = fakeOut();
        const fetchContext = jest.fn();
        const { KHALA_CONTEXT_ON_PROMPT, ...off } = ENV;
        await hook.run(off, out, { input: EVENT, fetchContext });
        expect(fetchContext).not.toHaveBeenCalled();
        expect(out.data).toBe("");
    });

    it("stays silent without credentials (hook disabled for who does not use memory)", async () => {
        // Arrange
        const out = fakeOut();
        const fetchContext = jest.fn();

        // Act
        await hook.run({}, out, { input: EVENT, fetchContext });

        // Assert
        expect(fetchContext).not.toHaveBeenCalled();
        expect(out.data).toBe("");
    });

    it("writes nothing when the backend has no relevant memory", async () => {
        // Arrange
        const out = fakeOut();

        // Act
        await hook.run(ENV, out, { input: EVENT, fetchContext: async () => ({ context: "", sources: [], count: 0 }) });

        // Assert — contexto vazio é pior que nenhum: ocuparia tokens à toa
        expect(out.data).toBe("");
    });

    it("never throws on a broken event or a failing lookup", async () => {
        // Act + Assert
        const out = fakeOut();
        await expect(hook.run(ENV, out, { input: "não é json" })).resolves.toBeUndefined();
        await expect(
            hook.run(ENV, out, {
                input: EVENT,
                fetchContext: async () => {
                    throw new Error("backend fora");
                },
            })
        ).resolves.toBeUndefined();
        expect(out.data).toBe("");
    });
});
