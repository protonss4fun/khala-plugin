"use strict";

// Testes do hook hooks/session-start.js (rule 05, AAA). Foco: formatação Brasil
// (milhar com ponto, data por extenso, hora 24h) e FALHA EM SILÊNCIO (sem token,
// serviço fora do ar) — o hook nunca pode quebrar o início da sessão nem imprimir.

// A cópia local do digest vive em `~/.khala`: o teste nunca pode gravar lá. Falso em memória.
jest.mock("../hooks/local-store", () => ({
    saveDigest: jest.fn(() => true),
    loadDigest: jest.fn(() => null),
    clearDigest: jest.fn(() => true),
    ownerOf: jest.requireActual("../hooks/local-store").ownerOf,
}));

const localStore = require("../hooks/local-store");
const hook = require("../hooks/session-start");
const { DEFAULT_URL } = require("../hooks/default-url");

// Sem cópia local por padrão em todo teste: um teste que a configura não vaza para outro.
// Os testes que montam o ambiente a partir de `process.env` não podem herdar a superfície de quem
// os roda (no app desktop o processo traz `CLAUDE_CODE_ENTRYPOINT=claude-desktop`): o padrão
// aqui é o terminal; os casos fora dele pedem a superfície explicitamente.
const ENTRYPOINT = process.env.CLAUDE_CODE_ENTRYPOINT;
beforeEach(() => {
    localStore.loadDigest.mockReturnValue(null);
    delete process.env.CLAUDE_CODE_ENTRYPOINT;
});
afterAll(() => {
    if (ENTRYPOINT !== undefined) process.env.CLAUDE_CODE_ENTRYPOINT = ENTRYPOINT;
});

// Códigos de cor ANSI (ESC + "[…m"); montado por string porque `no-control-regex` recusa \x1b em regex literal.
const ANSI_CODES = new RegExp(`${String.fromCharCode(27)}\\[[0-9;]*m`, "g");

// `stat` falso em que todo arquivo é anterior a qualquer observação — tudo cita arquivo fresco.
const FRESH_STAT = () => ({ mtimeMs: 0 });

describe("session-start hook — formatação pt-BR (Brasil)", () => {
    it("formats thousands with a dot separator (169821 → 169.821)", () => {
        expect(hook.formatNumber(169821)).toBe("169.821");
        expect(hook.formatNumber(0)).toBe("0");
        expect(hook.formatNumber("abc")).toBe("0");
    });

    it("formats the date in full pt-BR (17 de julho de 2026)", () => {
        expect(hook.formatDateLong("2026-07-17T12:00:00.000Z")).toBe("17 de julho de 2026");
    });

    it("formats the time as 24h pt-BR in the Brazil timezone", () => {
        // 12:30 UTC → 09:30 em America/Sao_Paulo (UTC-3).
        expect(hook.formatTime("2026-07-17T12:30:00.000Z")).toBe("09:30");
    });

    it("maps each real observation type to its own glyph", () => {
        expect(hook.markerFor("feature")).toBe("◆");
        expect(hook.markerFor("bugfix")).toBe("●");
        expect(hook.markerFor("refactor")).toBe("↻");
        expect(hook.markerFor("change")).toBe("✓");
        expect(hook.markerFor("security")).toBe("⚠");
        expect(hook.markerFor("decision")).toBe("⚖");
        expect(hook.markerFor("discovery")).toBe("○");
    });

    it("spells out the type label in pt-BR and falls back for unknown types", () => {
        expect(hook.typeLabel("bugfix")).toBe("Correção");
        expect(hook.typeLabel("security")).toBe("Segurança");
        // Tipo desconhecido: glifo neutro + o próprio valor cru (não inventa rótulo).
        expect(hook.markerFor("wat")).toBe("•");
        expect(hook.typeLabel("wat")).toBe("wat");
    });

    it("builds a legend from only the present types, in canonical order", () => {
        // decision/discovery/feature chegam fora de ordem → legenda em ordem canônica.
        const legend = hook.buildLegend(["decision", "discovery", "feature"]);
        expect(legend).toBe("Legenda: ◆ Feature · ⚖ Decisão · ○ Descoberta");
        // Sem tipos → sem legenda (não polui).
        expect(hook.buildLegend([])).toBe("");
    });

    it("renders the timeline with a legend, date header and glyph+label items", () => {
        // Act
        const text = hook.formatTimeline([
            { id: "o1", type: "bugfix", title: "Corrige trace", projectId: "checkout", createdAt: "2026-07-17T12:00:00.000Z" },
        ]);

        // Assert
        expect(text).toContain("Legenda: ● Correção");
        expect(text).toContain("17 de julho de 2026");
        expect(text).toContain("▸ checkout"); // sub-cabeçalho de projeto
        expect(text).toContain("#1 09:00  ● Correção  Corrige trace");
    });

    it("groups items by project within a date and numbers across the timeline", () => {
        // Act — dois projetos no mesmo dia + tipos distintos.
        const text = hook.formatTimeline([
            { id: "o1", type: "feature", title: "Nova rota", projectId: "core", createdAt: "2026-07-17T12:00:00Z" },
            { id: "o2", type: "change", title: "Ajuste", projectId: "core", createdAt: "2026-07-17T11:00:00Z" },
            { id: "o3", type: "security", title: "Tapa buraco", projectId: "checkout", createdAt: "2026-07-17T10:00:00Z" },
        ]);

        // Assert — legenda com os 3 tipos, agrupamento por projeto, numeração contínua.
        expect(text).toContain("Legenda: ◆ Feature · ✓ Mudança · ⚠ Segurança");
        expect(text).toContain("▸ core");
        expect(text).toContain("▸ checkout");
        expect(text).toContain("#1 09:00  ◆ Feature");
        expect(text).toContain("#2 08:00  ✓ Mudança");
        expect(text).toContain("#3 07:00  ⚠ Segurança  Tapa buraco");
    });
});

describe("formatSummary — o resumo da pessoa, no nível do claude-mem e só com fatos medidos", () => {
    const items = [
        { id: "o1", type: "feature", title: "Nova rota", projectId: "core", createdAt: "2026-10-16T12:00:00Z" },
        { id: "o2", type: "discovery", title: "Store ID na Adyen", projectId: "checkout", createdAt: "2026-10-17T03:30:00Z" },
        { id: "o3", type: "change", title: "Ajuste", projectId: "core", createdAt: "2026-10-15T12:00:00Z" },
    ];
    // 19/10/2026 19:40 no Brasil — fixo, para o cabeçalho não depender do relógio.
    const NOW = new Date("2026-10-19T22:40:00Z");

    // O conteúdo se confere sem cor; as cores têm casos próprios no fim do bloco.
    const plain = (obs, chars, projectId) => hook.formatSummary(obs, chars, projectId, { color: false, now: NOW });

    it("opens with the project, the time and a rule, like claude-mem's header", () => {
        const [first, second] = plain(items.slice(0, 1), 2527, "meu-app").split("\n");
        expect(first).toBe("[meu-app] memória do Khala · 19/10/2026 19:40");
        expect(second).toBe("─".repeat(60));
    });

    it("says what it costs in the context", () => {
        const text = plain(items.slice(0, 1), 2527, "meu-app");
        // Medido em 18/10/2026: 2.527 caracteres ≈ 720 tokens.
        expect(text).toMatch(/Carregado\s+1 observação · ~722 tokens no contexto/);
        expect(text).not.toContain("Projetos"); // um projeto só — a linha seria ruído
    });

    it("outside a project, falls back to the team memory and lists the projects", () => {
        const text = plain(items, 100, "");
        expect(text).toContain("[time] memória do Khala");
        expect(text).toMatch(/Projetos\s+core 2 · checkout 1/); // do maior para o menor
    });

    it("shows the whole timeline to the person, with the cost of reading each item", () => {
        const withCost = items.map((obs, i) => ({ ...obs, tokens: 100 * (i + 1) }));
        const text = plain(withCost, 100, "");
        expect(text).toContain("17 de outubro de 2026");
        expect(text).toMatch(/○ Descoberta\s+Store ID na Adyen {2}\(~200t\)/);
        expect(text).toMatch(/Nova rota {2}\(~100t\)/);
    });

    it("never shows the unmeasured 'economy' again", () => {
        // Até 19/10/2026: "Sua economia: 971.800 tokens (58% de redução por reuso)" — 600 tokens
        // fixos por fonte, que o benchmark desmentiu.
        const text = plain(items, 100);
        expect(text).not.toMatch(/economia|redução|investimento|%/i);
    });

    it("an empty memory says how it fills, in one line under the header", () => {
        expect(plain([], 0, "meu-app")).toBe(
            `[meu-app] memória do Khala · 19/10/2026 19:40\n${"─".repeat(60)}\nAinda sem observações neste projeto — elas nascem das sessões que mexem em arquivo.`
        );
    });

    it("paints the console summary like claude-mem: cyan header, dim labels, green cost", () => {
        const text = hook.formatSummary(items.slice(0, 1), 2527, "meu-app", { now: NOW });
        expect(text).toContain("\x1b[1m\x1b[36m[meu-app] memória do Khala · 19/10/2026 19:40\x1b[0m");
        expect(text).toContain("\x1b[2mCarregado\x1b[0m");
        expect(text).toContain("\x1b[32m~722 tokens no contexto\x1b[0m");
        // Tirando as cores, sobra exatamente o texto sem cor — a cor não muda o conteúdo.
        expect(text.replace(ANSI_CODES, "")).toBe(plain(items.slice(0, 1), 2527, "meu-app"));
    });

    it("color: false leaves no escape code behind", () => {
        expect(plain(items, 100, "meu-app")).not.toContain("\x1b[");
    });
});

describe("formatTimeline — o pedido da sessão e os arquivos, como no claude-mem", () => {
    const session = [
        { id: "a", type: "feature", title: "Cores no resumo", projectId: "khala", createdAt: "2026-10-19T19:00:00Z", sessionId: "s1", request: "Resumo colorido", files: ["hooks/session-start.js", "hooks/README.md"] },
        { id: "b", type: "change", title: "Teste das cores", projectId: "khala", createdAt: "2026-10-19T19:00:00Z", sessionId: "s1", request: "Resumo colorido", files: ["api/tests/session-start-hook.test.js"] },
        { id: "c", type: "decision", title: "Sem economia na tela", projectId: "khala", createdAt: "2026-10-19T18:00:00Z", sessionId: "s0", request: "Só fatos medidos", files: [] },
    ];

    it("opens each session with what was asked, once", () => {
        const text = hook.formatTimeline(session);
        expect(text.match(/» Resumo colorido/g)).toHaveLength(1);
        expect(text).toContain("» Só fatos medidos");
        expect(text.indexOf("» Resumo colorido")).toBeLessThan(text.indexOf("Cores no resumo"));
    });

    it("groups items under the file they explain, counting the other files", () => {
        const text = hook.formatTimeline(session);
        expect(text).toContain("hooks/session-start.js +1");
        expect(text).toContain("api/tests/session-start-hook.test.js");
        expect(text).toMatch(/ geral\n/); // a observação sem arquivo cai em "geral"
    });

    it("prints the time only when it changes", () => {
        const text = hook.formatTimeline(session);
        expect(text).toMatch(/#1 16:00/);
        expect(text).toMatch(/#2 {8}✓ Mudança/); // mesma hora: espaço no lugar da hora
        expect(text).toMatch(/#3 15:00/);
    });

    it("old observations, with no request nor files, keep the plain layout", () => {
        const text = hook.formatTimeline([{ id: "o", type: "bugfix", title: "X", projectId: "p", createdAt: "2026-10-19T19:00:00Z" }]);
        expect(text).not.toMatch(/»|geral/);
        expect(text).toContain("    #1 16:00  ● Correção  X");
    });

    it("pads the numbers so #1 and #10 line up", () => {
        const ten = Array.from({ length: 10 }, (_, i) => ({ id: `o${i}`, type: "change", title: `T${i}`, projectId: "p", createdAt: "2026-10-19T19:00:00Z" }));
        const text = hook.formatTimeline(ten);
        expect(text).toContain("#1  16:00");
        expect(text).toContain("#10        ✓");
    });

    it("the model's timeline has neither colors nor per-item cost", () => {
        const text = hook.formatTimeline(session.map((obs) => ({ ...obs, tokens: 300 })));
        expect(text).not.toContain("\x1b[");
        expect(text).not.toMatch(/~300t/);
    });
});


describe("session-start hook — falha em silêncio", () => {
    const OLD_ENV = process.env;
    let sink;

    beforeEach(() => {
        sink = { write: jest.fn() };
        process.env = { ...OLD_ENV };
    });

    afterEach(() => {
        process.env = OLD_ENV;
        delete global.fetch;
    });

    it("prints nothing when no api-key is configured (hook disabled)", async () => {
        // Arrange
        delete process.env.KHALA_API_KEY;
        global.fetch = jest.fn();

        // Act
        await hook.run(process.env, sink);

        // Assert
        expect(sink.write).not.toHaveBeenCalled();
        expect(global.fetch).not.toHaveBeenCalled();
    });

    it("asks for the session's project — the same one the distiller writes to", async () => {
        // Arrange — o cwd do evento é a pasta do repo; KHALA_PROJECT, quando existe, vence.
        process.env.KHALA_API_KEY = "p4f_live_abc";
        delete process.env.KHALA_PROJECT;
        delete process.env.CLAUDE_PROJECT_DIR;
        const items = [{ id: "o1", type: "feature", title: "Nova rota", projectId: "meu-app", createdAt: "2026-07-17T12:00:00Z" }];
        global.fetch = jest.fn().mockResolvedValue({ ok: true, status: 200, json: async () => ({ economia: {}, observations: items }) });

        // Act
        await hook.run(process.env, sink, { input: JSON.stringify({ cwd: "/Users/x/apps/meu-app" }) });

        // Assert
        expect(global.fetch.mock.calls[0][0]).toBe("https://console.khala.p4f.app/api/context/session-start?projectId=meu-app");
        expect(JSON.parse(sink.write.mock.calls[0][0]).systemMessage).toContain("[meu-app] memória do Khala");
    });

    it("KHALA_PROJECT wins over the folder name", async () => {
        process.env.KHALA_API_KEY = "p4f_live_abc";
        process.env.KHALA_PROJECT = "meu app";
        global.fetch = jest.fn().mockResolvedValue({ ok: false, status: 500, json: async () => ({}) });
        await hook.run(process.env, sink, { input: JSON.stringify({ cwd: "/Users/x/apps/meu-app" }) });
        expect(global.fetch.mock.calls[0][0]).toContain("?projectId=meu%20app");
    });

    it("prints nothing (no throw) when the service is down", async () => {
        // Arrange
        process.env.KHALA_API_KEY = "p4f_live_abc";
        global.fetch = jest.fn().mockRejectedValue(new Error("ECONNREFUSED"));

        // Act + Assert (não lança)
        await expect(hook.run(process.env, sink)).resolves.toBeUndefined();
        expect(sink.write).not.toHaveBeenCalled();
    });

    it("prints nothing on a non-2xx response", async () => {
        // Arrange
        process.env.KHALA_API_KEY = "p4f_live_abc";
        global.fetch = jest.fn().mockResolvedValue({ ok: false, status: 403, json: async () => ({}) });

        // Act
        await hook.run(process.env, sink);

        // Assert
        expect(sink.write).not.toHaveBeenCalled();
    });

    it("writes the formatted digest on success, sending only the x-api-key header", async () => {
        // Arrange
        process.env.KHALA_API_KEY = "p4f_live_abc";
        const digest = {
            economia: { observations: 1, tokensParaLer: 100, investimento: 8000, economia: 2000, reducaoPct: 20 },
            observations: [
                { id: "o1", type: "feature", title: "Nova rota", projectId: "core", createdAt: "2026-07-17T12:00:00Z" },
            ],
        };
        global.fetch = jest.fn().mockResolvedValue({ ok: true, status: 200, json: async () => digest });

        // Act
        await hook.run(process.env, sink, { input: "{}" });

        // Assert — auth headless é só a api-key; nenhum resquício de dev-token.
        expect(global.fetch).toHaveBeenCalledTimes(1);
        const [url, options] = global.fetch.mock.calls[0];
        expect(url).toMatch(/^https:\/\/console\.khala\.p4f\.app\/api\/context\/session-start/);
        expect(options.headers["x-api-key"]).toBe("p4f_live_abc");
        expect(options.headers["x-hook-token"]).toBeUndefined();
        expect(options.headers["x-hook-tenant"]).toBeUndefined();
        expect(sink.write).toHaveBeenCalledTimes(1);
        expect(sink.write.mock.calls[0][0]).toContain("Khala");
    });

    it("buildAuthHeaders marca a origem hook e fetchDigest leva sessionId na query", async () => {
        // Arrange
        global.fetch = jest.fn().mockResolvedValue({ ok: true, status: 200, json: async () => ({}) });

        // Act
        await hook.fetchDigest({ url: "http://k:5001/", apiKey: "p4f_live_abc", projectId: "core x", sessionId: "sess 1" });

        // Assert
        const [url, options] = global.fetch.mock.calls[0];
        expect(url).toBe("http://k:5001/context/session-start?projectId=core%20x&sessionId=sess%201");
        expect(options.headers).toMatchObject({ "x-api-key": "p4f_live_abc", "x-khala-source": "hook" });
    });

    it("run lê session_id do evento e manda na query do digest", async () => {
        // Arrange
        process.env.KHALA_API_KEY = "p4f_live_abc";
        global.fetch = jest.fn().mockResolvedValue({ ok: true, status: 200, json: async () => ({}) });

        // Act
        await hook.run(process.env, sink, { input: JSON.stringify({ session_id: "sess-9", cwd: "/repos/khala" }) });

        // Assert
        expect(global.fetch.mock.calls[0][0]).toContain("sessionId=sess-9");
    });

    it("evento sem session_id não manda o campo", async () => {
        // Arrange
        process.env.KHALA_API_KEY = "p4f_live_abc";
        global.fetch = jest.fn().mockResolvedValue({ ok: true, status: 200, json: async () => ({}) });

        // Act
        await hook.run(process.env, sink, { input: JSON.stringify({ cwd: "/repos/khala" }) });
        await hook.fetchDigest({ url: "http://k", apiKey: "p4f_live_abc" });

        // Assert
        expect(global.fetch.mock.calls[0][0]).not.toContain("sessionId");
        expect(global.fetch.mock.calls[1][0]).toBe("http://k/context/session-start");
    });

    it("the MODEL gets only the timeline — the person's summary never enters the prompt", async () => {
        // Arrange
        process.env.KHALA_API_KEY = "p4f_live_abc";
        process.env.KHALA_SESSION_CONTEXT = "full";
        const digest = {
            economia: { observations: 1, tokensParaLer: 100, investimento: 48159, economia: 89400, reducaoPct: 65 },
            observations: [
                { id: "o1", type: "feature", title: "Nova rota", projectId: "core", createdAt: "2026-07-17T12:00:00Z", files: ["src/a.js"] },
            ],
        };
        global.fetch = jest.fn().mockResolvedValue({ ok: true, status: 200, json: async () => digest });

        // Act
        await hook.run(process.env, sink, { input: JSON.stringify({ cwd: "/repo/core" }), stat: FRESH_STAT });
        const out = JSON.parse(sink.write.mock.calls[0][0]);

        // Assert
        expect(out.systemMessage.replace(ANSI_CODES, "")).toContain("1 observação ·");
        expect(out.systemMessage).toContain("\x1b["); // a pessoa vê colorido
        expect(out.hookSpecificOutput.additionalContext).not.toContain("\x1b["); // o modelo, não
        expect(out.hookSpecificOutput.hookEventName).toBe("SessionStart");
        expect(out.hookSpecificOutput.additionalContext).toContain("Nova rota");
        expect(out.hookSpecificOutput.additionalContext).toMatch(/EVIDÊNCIA, não fato/);
        expect(out.hookSpecificOutput.additionalContext).not.toMatch(/memória do time|Carregado|tokens no contexto/);
    });
});

describe("unwrapDigest — chaves em inglês e as antigas, em português", () => {
    const observations = [{ id: "o1", type: "feature", title: "Nova rota", projectId: "core", createdAt: "2026-07-17T12:00:00Z" }];

    it("accepts the current payload, with or without the data envelope", () => {
        expect(hook.unwrapDigest({ observations })).toEqual({ observations });
        expect(hook.unwrapDigest({ data: { observations } })).toEqual({ observations });
    });

    it("prefers the English keys when the API sends both forms", () => {
        // Arrange — a API em transição manda `observations` e `observacoes`
        const body = { observations, observacoes: [{ id: "velho", tipo: "bugfix", titulo: "Não usar" }] };

        // Act + Assert
        expect(hook.unwrapDigest(body)).toEqual({ observations });
    });

    it("turns the legacy Portuguese payload (API not yet deployed) into the English shape", () => {
        // Arrange
        const legacy = {
            observacoes: [
                {
                    id: "o1",
                    tipo: "bugfix",
                    titulo: "Corrige trace",
                    projeto: "checkout",
                    createdAt: "2026-07-17T12:00:00Z",
                    tokens: 100,
                    arquivos: ["b.js"],
                    sessao: "s1",
                    pedido: "Corrigir o trace",
                },
            ],
        };

        // Act
        const digest = hook.unwrapDigest({ data: legacy });

        // Assert
        expect(digest).toEqual({
            observations: [
                {
                    id: "o1",
                    type: "bugfix",
                    title: "Corrige trace",
                    projectId: "checkout",
                    createdAt: "2026-07-17T12:00:00Z",
                    tokens: 100,
                    files: ["b.js"],
                    sessionId: "s1",
                    request: "Corrigir o trace",
                },
            ],
        });
    });

    it("an empty timeline is still a digest", () => {
        expect(hook.unwrapDigest({ observations: [] })).toEqual({ observations: [] });
    });

    it("rejects bodies that are not a digest", () => {
        expect(hook.unwrapDigest(null)).toBeNull();
        expect(hook.unwrapDigest("oops")).toBeNull();
        expect(hook.unwrapDigest({})).toBeNull();
        expect(hook.unwrapDigest({ error: "forbidden" })).toBeNull();
        expect(hook.unwrapDigest({ data: { observations: "x" } })).toBeNull();
        expect(hook.unwrapDigest({ economia: { investimento: 8000 } })).toBeNull();
    });
});

describe("run — payload sem `economia`", () => {
    const saved = { ...process.env };
    afterEach(() => {
        process.env = { ...saved };
        delete global.fetch;
    });

    it("prints the summary when the backend no longer sends economia", async () => {
        // Arrange — o contrato novo: só a timeline
        process.env.KHALA_API_KEY = "p4f_live_abc";
        const digest = { observations: [{ id: "o1", type: "feature", title: "Nova rota", projectId: "core", createdAt: "2026-07-17T12:00:00Z" }] };
        global.fetch = jest.fn().mockResolvedValue({ ok: true, status: 200, json: async () => digest });
        const sink = { write: jest.fn() };

        // Act
        await hook.run(process.env, sink, { input: "{}" });

        // Assert
        expect(sink.write).toHaveBeenCalledTimes(1);
        const out = JSON.parse(sink.write.mock.calls[0][0]);
        expect(out.systemMessage.replace(ANSI_CODES, "")).toContain("1 observação ·");
    });
});

describe("run — NO_COLOR", () => {
    it("NO_COLOR turns the console summary plain", async () => {
        const digest = { economia: {}, observations: [{ id: "o1", type: "feature", title: "Nova rota", projectId: "core", createdAt: "2026-07-17T12:00:00Z" }] };
        global.fetch = jest.fn().mockResolvedValue({ ok: true, status: 200, json: async () => digest });
        const sink = { write: jest.fn() };

        await hook.run({ KHALA_API_KEY: "p4f_live_abc", NO_COLOR: "1" }, sink, { input: "{}" });

        expect(JSON.parse(sink.write.mock.calls[0][0]).systemMessage).not.toContain("\x1b[");
    });
});

describe("fora do terminal — o resumo cabe em duas linhas (app desktop e celular)", () => {
    const NOW = new Date("2026-10-19T22:40:00Z");
    const items = [
        { id: "o1", type: "feature", title: "Mais antiga", projectId: "core", createdAt: "2026-10-15T12:00:00Z", files: ["a.js"] },
        { id: "o2", type: "bugfix", title: "Mais nova", projectId: "core", createdAt: "2026-10-18T12:00:00Z", files: ["b.js"] },
        { id: "o3", type: "change", title: "Do meio", projectId: "core", createdAt: "2026-10-17T12:00:00Z" },
        { id: "o4", type: "decision", title: "Bem velha", projectId: "core", createdAt: "2026-10-01T12:00:00Z" },
    ];

    it.each([
        [undefined, true],
        ["", true],
        ["cli", true],
        ["claude-desktop", false],
        ["claude-vscode", false],
        ["sdk-ts", false],
    ])("CLAUDE_CODE_ENTRYPOINT=%p → terminal? %p", (entrypoint, expected) => {
        expect(hook.isTerminal({ CLAUDE_CODE_ENTRYPOINT: entrypoint })).toBe(expected);
    });

    it("two plain lines: the count, what reached the model, and the three most recent titles", () => {
        // Act
        const text = hook.formatAppSummary(items, 2527, "khala");

        // Assert
        expect(text).toBe("Khala · khala · 4 observações · ~722 tokens no contexto\nRecentes: Mais nova · Do meio · Mais antiga");
        expect(text).not.toMatch(/─|Legenda|Carregado/);
        expect(text).not.toMatch(ANSI_CODES);
    });

    it("says 'nada no contexto' when nothing went to the model, and counts the stale ones only when there are any", () => {
        const freshness = { counts: { fresh: 1, stale: 2, unverifiable: 1 } };
        expect(hook.formatAppSummary(items.slice(0, 1), 0, "khala", { freshness }).split("\n")[0]).toBe(
            "Khala · khala · 1 observação · 2 desatualizadas · nada no contexto"
        );
        const none = { counts: { fresh: 1, stale: 0, unverifiable: 0 } };
        expect(hook.formatAppSummary(items.slice(0, 1), 0, "khala", { freshness: none })).not.toContain("desatualizada");
    });

    it("an empty memory is one line, for the project or for the team", () => {
        expect(hook.formatAppSummary([], 0, "khala")).toBe("Khala · khala · ainda sem observações neste projeto");
        expect(hook.formatAppSummary([], 0, "")).toBe("Khala · time · ainda sem observações no time");
    });

    it("with the API down, says the copy is local and from when", () => {
        const text = hook.formatAppSummary(items.slice(0, 1), 0, "khala", { offline: { savedAt: "2026-10-19T15:00:00Z" } });
        expect(text.split("\n")[0]).toBe("Khala · khala · fora do ar, cópia local de 19/10/2026 12:00 · 1 observação · nada no contexto");
    });

    it("an unreadable saved date drops only the date, never the summary", () => {
        const text = hook.formatAppSummary(items.slice(0, 1), 0, "khala", { offline: { savedAt: "não é data" } });
        expect(text.split("\n")[0]).toBe("Khala · khala · fora do ar, cópia local · 1 observação · nada no contexto");
    });

    it("a title with line breaks stays on one line — the summary never grows a third balloon", () => {
        const broken = [{ ...items[0], title: "Primeira linha\nsegunda   linha" }];
        const text = hook.formatAppSummary(broken, 0, "khala");
        expect(text.split("\n")).toHaveLength(2);
        expect(text.split("\n")[1]).toBe("Recentes: Primeira linha segunda linha");
    });

    it("cuts a long title with an ellipsis instead of wrapping the line", () => {
        const long = [{ ...items[0], title: "x".repeat(80) }];
        const recent = hook.formatAppSummary(long, 0, "khala").split("\n")[1];
        expect(recent).toBe(`Recentes: ${"x".repeat(59)}…`);
    });

    it("hookOutput with terminal: false swaps only the person's summary — the model gets the same context", () => {
        const opts = { color: true, now: NOW, mode: "compact", root: "/repo", stat: FRESH_STAT };
        const app = hook.hookOutput({ observations: items }, "khala", { ...opts, terminal: false });
        const term = hook.hookOutput({ observations: items }, "khala", opts);

        expect(app.systemMessage.split("\n")).toHaveLength(2);
        expect(app.systemMessage).not.toContain("\x1b[");
        expect(term.systemMessage).toContain("─".repeat(60));
        expect(app.hookSpecificOutput).toEqual(term.hookSpecificOutput);
    });

    it("run in the desktop app prints the two-line summary; in the terminal, the full one", async () => {
        const digest = { observations: items };
        global.fetch = jest.fn().mockResolvedValue({ ok: true, status: 200, json: async () => digest });
        const app = { write: jest.fn() };
        const term = { write: jest.fn() };

        try {
            await hook.run({ KHALA_API_KEY: "p4f_live_abc", CLAUDE_CODE_ENTRYPOINT: "claude-desktop" }, app, { input: "{}" });
            await hook.run({ KHALA_API_KEY: "p4f_live_abc", CLAUDE_CODE_ENTRYPOINT: "cli" }, term, { input: "{}" });
        } finally {
            delete global.fetch;
        }

        expect(JSON.parse(app.write.mock.calls[0][0]).systemMessage).toMatch(/^Khala · .+ · 4 observações · .+\nRecentes: Mais nova · /);
        expect(JSON.parse(term.write.mock.calls[0][0]).systemMessage).toContain("Carregado");
    });
});

describe("hookOutput — o começo do prompt não muda quando só os contadores mudam", () => {
    const items = [{ id: "o1", type: "bugfix", title: "Corrige trace", projectId: "checkout", createdAt: "2026-07-17T12:00:00Z", files: ["src/trace.js"] }];

    it("two digests that differ only in the server counters inject the SAME model context", () => {
        // Arrange — medido em 16/10/2026: investimento 48.159 → 63.351 entre duas chamadas.
        const now = new Date("2026-10-19T22:40:00Z");
        for (const mode of ["compact", "full"]) {
            const opts = { now, mode, root: "/repo", stat: FRESH_STAT };
            const before = hook.hookOutput({ economia: { investimento: 48159 }, observations: items }, "", opts);
            const after = hook.hookOutput({ economia: { investimento: 63351 }, observations: items }, "", opts);

            // Assert — é isso que mantém o cache do prompt quente entre sessões.
            expect(after.hookSpecificOutput.additionalContext).toBe(before.hookSpecificOutput.additionalContext);
            expect(after.systemMessage).toBe(before.systemMessage);
        }
    });

    it("without observations, the model receives nothing at all, in any mode", () => {
        for (const mode of ["none", "compact", "full"]) {
            const out = hook.hookOutput({ economia: { investimento: 1 }, observations: [] }, "", { mode });
            expect(out.hookSpecificOutput).toBeUndefined();
            expect(out.systemMessage).toContain("Ainda sem observações");
        }
    });
});

describe("KHALA_SESSION_CONTEXT — quanto da memória vai ao modelo", () => {
    const NOW = new Date("2026-10-19T22:40:00Z");
    const HEADER = "Memória do Khala — observações de sessões anteriores deste time. São EVIDÊNCIA, não fato: confira no código antes de afirmar algo com base nelas.";
    // 12 observações, uma por hora; a #11 é a mais recente.
    const twelve = Array.from({ length: 12 }, (_, i) => ({
        id: `o${i}`,
        type: "change",
        title: `Item ${i}`,
        projectId: "khala",
        createdAt: new Date(Date.UTC(2026, 9, 19, i)).toISOString(),
        files: [`src/f${i}.js`, `src/g${i}.js`, `src/h${i}.js`],
    }));
    const plain = (obs, mode) => hook.hookOutput({ observations: obs }, "khala", { color: false, now: NOW, mode, root: "/repo", stat: FRESH_STAT });

    it("defaults to compact — the configuration measured in the 2026-11-03 benchmark", () => {
        const out = plain(twelve, undefined);
        expect(out.hookSpecificOutput.additionalContext).toBe(plain(twelve, "compact").hookSpecificOutput.additionalContext);
        expect(out.systemMessage).toContain("Item 11");
    });

    it("none still turns the model context off when asked explicitly", () => {
        const out = plain(twelve, "none");
        expect(out.hookSpecificOutput).toBeUndefined();
        expect(Object.keys(out)).toEqual(["systemMessage"]);
    });

    it("none: the summary line says nothing went to the model, with no token number", () => {
        const { systemMessage } = plain(twelve, "none");
        expect(systemMessage).toMatch(/Carregado\s+12 observações · 12 frescas · 0 desatualizadas · 0 sem arquivo · nada no contexto do modelo/);
        expect(systemMessage).not.toMatch(/tokens no contexto/);
    });

    it("an invalid value falls back to the default (compact), without throwing", () => {
        for (const value of ["bogus", "FULLL", "", "  ", 42, null]) {
            expect(hook.resolveContextMode(value)).toBe("compact");
        }
        expect(hook.resolveContextMode(" Compact ")).toBe("compact");
    });

    it("compact: evidence header + the 8 most recent items, title and files", () => {
        const ctx = plain(twelve, "compact").hookSpecificOutput.additionalContext;
        const lines = ctx.split("\n");
        expect(lines[0]).toBe(HEADER);
        expect(lines).toHaveLength(1 + 8);
        expect(lines[1]).toBe("- Item 11 [src/f11.js, src/g11.js +1]");
        expect(lines[8]).toBe("- Item 4 [src/f4.js, src/g4.js +1]");
        expect(ctx).not.toContain("Item 3 ");
        expect(ctx).not.toContain("\x1b[");
        expect(ctx).not.toMatch(/\d{2}:\d{2}/); // sem hora: texto estável para o cache
    });

    it("compact: never passes 1.200 characters, dropping whole items", () => {
        const long = twelve.map((obs) => ({ ...obs, title: `${obs.title} ${"x".repeat(300)}` }));
        const ctx = plain(long, "compact").hookSpecificOutput.additionalContext;
        expect(ctx.length).toBeLessThanOrEqual(1200);
        expect(ctx.startsWith(HEADER)).toBe(true);
        ctx.split("\n").slice(1).forEach((line) => expect(line).toMatch(/^- Item \d+ x{300} \[.+ \+1\]$/));
        expect(ctx.split("\n").length).toBeLessThan(1 + 8);
    });

    it("compact: the summary line reports the measured size of what went", () => {
        const out = plain(twelve, "compact");
        const tokens = Math.ceil(out.hookSpecificOutput.additionalContext.length / 3.5);
        expect(out.systemMessage).toContain(`~${hook.formatNumber(tokens)} tokens no contexto`);
    });

    it("full: identical to the previous behavior (header + whole timeline)", () => {
        const out = plain(twelve, "full");
        expect(out.hookSpecificOutput).toEqual({
            hookEventName: "SessionStart",
            additionalContext: `${HEADER}\n${hook.formatTimeline(twelve)}`,
        });
        const tokens = Math.ceil(out.hookSpecificOutput.additionalContext.length / 3.5);
        expect(out.systemMessage).toContain(`~${hook.formatNumber(tokens)} tokens no contexto`);
    });

    it("run reads KHALA_SESSION_CONTEXT from the environment", async () => {
        global.fetch = jest.fn().mockResolvedValue({ ok: true, status: 200, json: async () => ({ economia: {}, observations: twelve }) });
        const outFor = async (mode) => {
            const sink = { write: jest.fn() };
            const env = { KHALA_API_KEY: "p4f_live_abc", NO_COLOR: "1", ...(mode ? { KHALA_SESSION_CONTEXT: mode } : {}) };
            await hook.run(env, sink, { input: JSON.stringify({ cwd: "/repo/khala" }), stat: FRESH_STAT });
            return JSON.parse(sink.write.mock.calls[0][0]);
        };
        try {
            expect((await outFor()).hookSpecificOutput.additionalContext.split("\n")).toHaveLength(9);
            expect((await outFor("none")).hookSpecificOutput).toBeUndefined();
            expect((await outFor("compact")).hookSpecificOutput.additionalContext.split("\n")).toHaveLength(9);
            expect((await outFor("full")).hookSpecificOutput.additionalContext).toContain("Legenda:");
        } finally {
            delete global.fetch;
        }
    });
});

describe("frescor antes de injetar — o modelo nunca recebe fato velho nem não verificável", () => {
    const NOW = new Date("2026-10-19T22:40:00Z");
    const CREATED = "2026-10-19T12:00:00Z";
    const CREATED_MS = Date.parse(CREATED);
    // /repo/fresh.js antigo · /repo/changed.js editado depois · gone.js não existe.
    const stat = (abs) => {
        const mtimes = { "/repo/fresh.js": CREATED_MS - 1000, "/repo/changed.js": CREATED_MS + 1000 };
        if (!(abs in mtimes)) throw new Error("ENOENT");
        return { mtimeMs: mtimes[abs] };
    };
    const items = [
        { id: "f", type: "feature", title: "Fato fresco", projectId: "khala", createdAt: CREATED, files: ["fresh.js"] },
        { id: "s", type: "bugfix", title: "Fato velho", projectId: "khala", createdAt: CREATED, files: ["changed.js"] },
        { id: "g", type: "change", title: "Fato sumido", projectId: "khala", createdAt: CREATED, files: ["gone.js"] },
        { id: "u", type: "decision", title: "Fato sem arquivo", projectId: "khala", createdAt: CREATED },
    ];
    const out = (mode, extra = {}) => hook.hookOutput({ observations: items }, "khala", { color: false, now: NOW, mode, root: "/repo", stat, ...extra });

    it("compact and full inject only the fresh observation", () => {
        for (const mode of ["compact", "full"]) {
            const ctx = out(mode).hookSpecificOutput.additionalContext;
            expect(ctx).toContain("Fato fresco");
            expect(ctx).not.toMatch(/Fato velho|Fato sumido|Fato sem arquivo|desatualizada/);
        }
    });

    it("with nothing fresh, the model receives nothing — even in full", () => {
        const onlyOld = { observations: items.slice(1) };
        for (const mode of ["compact", "full"]) {
            expect(hook.hookOutput(onlyOld, "khala", { color: false, now: NOW, mode, root: "/repo", stat }).hookSpecificOutput).toBeUndefined();
        }
    });

    it("none stays without context, but still measures freshness for the person", () => {
        const result = out("none");
        expect(result.hookSpecificOutput).toBeUndefined();
        expect(result.systemMessage).toMatch(/Carregado\s+4 observações · 1 fresca · 2 desatualizadas · 1 sem arquivo · nada no contexto do modelo/);
    });

    it("the summary line carries the measured counts next to the measured cost", () => {
        const result = out("compact");
        const tokens = Math.ceil(result.hookSpecificOutput.additionalContext.length / 3.5);
        expect(result.systemMessage).toContain(`4 observações · 1 fresca · 2 desatualizadas · 1 sem arquivo · ~${hook.formatNumber(tokens)} tokens no contexto`);
    });

    it("the person still sees every observation, with only the stale ones marked", () => {
        const lines = out("full").systemMessage.split("\n");
        const line = (title) => lines.find((l) => l.includes(title));
        expect(line("Fato velho")).toMatch(/Fato velho {2}desatualizada$/);
        expect(line("Fato sumido")).toMatch(/desatualizada$/);
        expect(line("Fato fresco")).not.toContain("desatualizada");
        expect(line("Fato sem arquivo")).not.toContain("desatualizada");
    });

    it("the stale marker is dim with color, and NO_COLOR leaves no escape code", () => {
        const colored = out("compact", { color: true }).systemMessage;
        expect(colored).toContain("\x1b[2mdesatualizada\x1b[0m");
        expect(colored.replace(ANSI_CODES, "")).toBe(out("compact").systemMessage);
        expect(out("compact").systemMessage).not.toContain("\x1b[");
    });

    it("run resolves paths against the session's project root and honors NO_COLOR", async () => {
        global.fetch = jest.fn().mockResolvedValue({ ok: true, status: 200, json: async () => ({ observations: items }) });
        const sink = { write: jest.fn() };
        const seen = [];
        const spy = (abs) => {
            seen.push(abs);
            return stat(abs.replace("/work/khala", "/repo"));
        };
        try {
            const env = { KHALA_API_KEY: "p4f_live_abc", NO_COLOR: "1", KHALA_SESSION_CONTEXT: "full", CLAUDE_PROJECT_DIR: "/work/khala" };
            await hook.run(env, sink, { input: "{}", stat: spy });
        } finally {
            delete global.fetch;
        }
        const result = JSON.parse(sink.write.mock.calls[0][0]);
        expect(seen).toEqual(expect.arrayContaining(["/work/khala/fresh.js", "/work/khala/changed.js", "/work/khala/gone.js"]));
        expect(result.hookSpecificOutput.additionalContext).toContain("Fato fresco");
        expect(result.hookSpecificOutput.additionalContext).not.toContain("Fato velho");
        expect(result.systemMessage).not.toContain("\x1b[");
        expect(result.systemMessage).toContain("1 fresca · 2 desatualizadas · 1 sem arquivo");
    });
});


describe("session-start hook — cópia local quando a API cai", () => {
    const OLD_ENV = process.env;
    const items = [{ id: "o1", type: "decision", title: "Fila com NATS", projectId: "khala", createdAt: "2026-11-01T12:00:00Z" }];
    let sink;

    beforeEach(() => {
        sink = { write: jest.fn() };
        process.env = { ...OLD_ENV, KHALA_API_KEY: "p4f_live_abc", KHALA_PROJECT: "khala", KHALA_SESSION_CONTEXT: "none" };
        localStore.loadDigest.mockReturnValue(null);
    });

    afterEach(() => {
        process.env = OLD_ENV;
        delete global.fetch;
    });

    it("saves the digest locally after a successful fetch", async () => {
        // Arrange
        global.fetch = jest.fn().mockResolvedValue({ ok: true, status: 200, json: async () => ({ observations: items }) });

        // Act
        await hook.run(process.env, sink, { stat: FRESH_STAT });

        // Assert — com a impressão da conta, nunca a chave
        const owner = localStore.ownerOf({ url: "https://console.khala.p4f.app/api", apiKey: "p4f_live_abc" });
        expect(localStore.saveDigest).toHaveBeenCalledWith("khala", items, { owner });
    });

    it("shows the local copy, labelled as such, when the API is unreachable", async () => {
        // Arrange
        global.fetch = jest.fn().mockRejectedValue(new Error("ECONNREFUSED"));
        localStore.loadDigest.mockReturnValue({ savedAt: "2026-11-02T15:00:00.000Z", ageMs: 1, observations: items });

        // Act
        await hook.run(process.env, sink, { stat: FRESH_STAT });

        // Assert — pede a cópia da MESMA conta
        const owner = localStore.ownerOf({ url: "https://console.khala.p4f.app/api", apiKey: "p4f_live_abc" });
        expect(localStore.loadDigest).toHaveBeenCalledWith("khala", { owner });
        const out = JSON.parse(sink.write.mock.calls[0][0]);
        expect(out.systemMessage).toContain("Fila com NATS");
        expect(out.systemMessage).toMatch(/Khala fora do ar · cópia local de 2 de novembro de 2026, 12:00/);
    });

    it("reads a local copy saved by an older hook, with the Portuguese keys", async () => {
        // Arrange — ~/.khala gravado pelo plugin ≤ 0.4.7
        global.fetch = jest.fn().mockRejectedValue(new Error("ECONNREFUSED"));
        const legacy = [{ id: "o1", tipo: "decision", titulo: "Fila com NATS", projeto: "khala", createdAt: "2026-11-01T12:00:00Z" }];
        localStore.loadDigest.mockReturnValue({ savedAt: "2026-11-02T15:00:00.000Z", ageMs: 1, observations: legacy });

        // Act
        await hook.run(process.env, sink, { stat: FRESH_STAT });

        // Assert
        const out = JSON.parse(sink.write.mock.calls[0][0]);
        expect(out.systemMessage).toContain("Fila com NATS");
        expect(out.systemMessage).not.toContain("(sem título)");
    });

    it("uses the local copy on a 5xx too", async () => {
        global.fetch = jest.fn().mockResolvedValue({ ok: false, status: 503, json: async () => ({}) });
        localStore.loadDigest.mockReturnValue({ savedAt: "2026-11-02T15:00:00.000Z", ageMs: 1, observations: items });
        await hook.run(process.env, sink, { stat: FRESH_STAT });
        expect(JSON.parse(sink.write.mock.calls[0][0]).systemMessage).toContain("cópia local");
    });

    it("never shows the copy on a 4xx — a revoked key must not keep reading memory", async () => {
        // Arrange
        global.fetch = jest.fn().mockResolvedValue({ ok: false, status: 401, json: async () => ({}) });
        localStore.loadDigest.mockReturnValue({ savedAt: "2026-11-02T15:00:00.000Z", ageMs: 1, observations: items });

        // Act
        await hook.run(process.env, sink, { stat: FRESH_STAT });

        // Assert — e apaga a cópia: se a rede cair depois, a chave revogada não lê nada
        expect(sink.write).not.toHaveBeenCalled();
        expect(localStore.loadDigest).not.toHaveBeenCalled();
        const owner = localStore.ownerOf({ url: process.env.KHALA_URL || DEFAULT_URL, apiKey: process.env.KHALA_API_KEY });
        expect(localStore.clearDigest).toHaveBeenCalledWith("khala", { owner });
    });

    it("keeps the copy on a 404 — only 401/403 mean the key lost access", async () => {
        global.fetch = jest.fn().mockResolvedValue({ ok: false, status: 404, json: async () => ({}) });
        await hook.run(process.env, sink, { stat: FRESH_STAT });
        expect(sink.write).not.toHaveBeenCalled();
        expect(localStore.clearDigest).not.toHaveBeenCalled();
    });

    it("with the default (compact), the copy also reaches the model as evidence", async () => {
        // Arrange
        delete process.env.KHALA_SESSION_CONTEXT;
        global.fetch = jest.fn().mockRejectedValue(new Error("ECONNREFUSED"));
        // `compact` só manda fato com arquivo conferido (frescor) — o item cita um.
        const withFile = [{ ...items[0], files: ["hooks/fila.js"] }];
        localStore.loadDigest.mockReturnValue({ savedAt: "2026-11-02T15:00:00.000Z", ageMs: 1, observations: withFile });

        // Act
        await hook.run(process.env, sink, { stat: FRESH_STAT });

        // Assert
        const out = JSON.parse(sink.write.mock.calls[0][0]);
        expect(out.systemMessage).toContain("cópia local");
        expect(out.hookSpecificOutput.additionalContext).toContain("Fila com NATS");
        expect(out.hookSpecificOutput.additionalContext).toContain("EVIDÊNCIA");
    });

    it("stays silent when the API is down and there is no usable copy", async () => {
        global.fetch = jest.fn().mockRejectedValue(new Error("ECONNREFUSED"));
        await expect(hook.run(process.env, sink, { stat: FRESH_STAT })).resolves.toBeUndefined();
        expect(sink.write).not.toHaveBeenCalled();
    });
});

describe("session-start hook — o projeto para a barra da sessão", () => {
    const OLD_ENV = process.env;
    let sink;

    beforeEach(() => {
        sink = { write: jest.fn() };
        process.env = { ...OLD_ENV, KHALA_API_KEY: "p4f_live_abc", KHALA_PROJECT: "khala" };
    });

    afterEach(() => {
        process.env = OLD_ENV;
        delete global.fetch;
    });

    it("records the project and prunes old sessions even when the Khala is down", async () => {
        // Arrange
        global.fetch = jest.fn().mockRejectedValue(new Error("ECONNREFUSED"));
        const barState = { prune: jest.fn(), recordProject: jest.fn() };
        const store = { loadDigest: () => null, saveDigest: jest.fn(), drainQueue: jest.fn(async () => 0) };
        const privateTmp = { pruneOld: jest.fn() };

        // Act
        await hook.run(process.env, sink, { input: JSON.stringify({ session_id: "s9", cwd: "/repos/khala" }), barState, store, privateTmp });

        // Assert
        expect(barState.prune).toHaveBeenCalled();
        expect(privateTmp.pruneOld).toHaveBeenCalledWith("khala-");
        expect(privateTmp.pruneOld).toHaveBeenCalledWith("login-");
        expect(barState.recordProject).toHaveBeenCalledWith("s9", "khala");
    });

    it("skips the project without a session id, and never breaks when the bar write throws", async () => {
        global.fetch = jest.fn().mockResolvedValue({ ok: true, status: 200, json: async () => ({}) });
        const quiet = { prune: jest.fn(), recordProject: jest.fn() };
        const broken = { prune: () => { throw new Error("EACCES"); }, recordProject: jest.fn() };

        await hook.run(process.env, sink, { input: JSON.stringify({ cwd: "/repos/khala" }), barState: quiet });
        await expect(hook.run(process.env, sink, { input: JSON.stringify({ session_id: "s9", cwd: "/repos/khala" }), barState: broken })).resolves.toBeUndefined();

        expect(quiet.recordProject).not.toHaveBeenCalled();
    });
});
