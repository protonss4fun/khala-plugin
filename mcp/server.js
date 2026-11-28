#!/usr/bin/env node
"use strict";

// Entry point do MCP server do Khala: 2 tools de CONSULTA (qualquer dev com api-key) e 4 de
// GESTÃO (admin-only), consumidas pelo Claude Code. Transporte **stdio** (padrão MCP): uma
// mensagem JSON-RPC 2.0 por linha. stdout é o CANAL do protocolo — este módulo só escreve
// nele as respostas; diagnóstico vai para stderr.
//
// SÓ MÓDULOS NATIVOS, como os hooks. O plugin instalado é uma cópia do repositório SEM
// `node_modules` (o `claude plugin install` não roda `npm install`): com o SDK do MCP, o
// servidor morria no `require` e o Claude Code mostrava o Khala como "failed to connect" —
// o dev ficava sem `search_memory`. O protocolo que o Claude Code usa aqui é pequeno
// (initialize, ping, tools/list, tools/call), e é tudo o que este arquivo implementa.
//
// Autenticação: api-key do `/khala:login` (`KHALA_API_KEY`, com fallback à credencial da
// máquina `~/.khala/credentials` e, com `KHALA_PROJECT_ENV=1`, ao `.env` do projeto — ver
// `hooks/env-fallback.js`).
// O papel do dono da chave é conferido em CADA chamada de tool de gestão (`mcp/tools.js`).

const fs = require("node:fs");
const path = require("node:path");
const readline = require("node:readline");
const { createTools } = require("./tools");

const SERVER_NAME = "khala-admin";
// The server announces the plugin version, so `initialize` tells which release is running.
const SERVER_VERSION = pluginVersion();

/** The version in `.claude-plugin/plugin.json`; "0.0.0" when the manifest cannot be read. */
function pluginVersion() {
    try {
        const manifest = JSON.parse(fs.readFileSync(path.join(__dirname, "..", ".claude-plugin", "plugin.json"), "utf8"));
        return typeof manifest.version === "string" && manifest.version ? manifest.version : "0.0.0";
    } catch {
        return "0.0.0";
    }
}

// Versões do protocolo MCP que este servidor fala. O cliente pede uma; se não for daqui,
// respondemos a mais nova e o cliente decide (regra do `initialize` na especificação).
const SUPPORTED_PROTOCOL_VERSIONS = Object.freeze(["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"]);

// Códigos de erro do JSON-RPC 2.0.
const PARSE_ERROR = -32700;
const INVALID_REQUEST = -32600;
const METHOD_NOT_FOUND = -32601;
const INVALID_PARAMS = -32602;
const INTERNAL_ERROR = -32603;

const text = (description) => ({ type: "string", description });
const count = (description) => ({ type: ["string", "number"], description });

/** As 6 tools: nome, título, descrição e o JSON Schema dos argumentos. */
const TOOL_DEFINITIONS = Object.freeze([
    // ---- CONSULTA — qualquer dev com api-key (o backend aplica tenant + ACL) ----------
    {
        name: "search_memory",
        title: "Buscar na memória do time",
        description:
            "Busca semântica (kNN) no acervo do time: código, docs, ADRs e observations de sessões " +
            "anteriores (POST /knowledge/search). Use ANTES de reler arquivos ou refazer investigação — " +
            "é para isso que o Khala existe. Sem custo de token: o embedding é modelo local.",
        inputSchema: {
            type: "object",
            properties: {
                query: text("O que você quer encontrar (linguagem natural)"),
                projectId: text("Restringe a um projeto indexado"),
                kind: text("Filtra por tipo: code|doc|adr|claudemd|openapi|migration|config|observation"),
                limit: count("Máx. de trechos (default 25, teto 100)"),
            },
            required: ["query"],
        },
    },
    {
        name: "get_context",
        title: "Contexto compactado para o prompt",
        description:
            "Devolve o contexto relevante já COMPACTADO para injetar no raciocínio (POST /knowledge/context). " +
            "Diferente do search_memory, que devolve os trechos crus: aqui vem recortado para gastar poucos " +
            "tokens. Use quando quiser situar-se num assunto antes de agir.",
        inputSchema: {
            type: "object",
            properties: {
                query: text("Assunto/pergunta que precisa de contexto"),
                projectId: text("Restringe a um projeto indexado"),
                kind: text("Filtra por tipo de conteúdo"),
                limit: count("Máx. de trechos considerados"),
                minScore: count("Corte de similaridade (0–1)"),
            },
            required: ["query"],
        },
    },
    // ---- GESTÃO — só TENANT_ADMIN/PLATFORM_ADMIN ------------------------------------
    {
        name: "list_observations",
        title: "Listar observations",
        description:
            "[Admin-only] Lista as observations recentes do tenant (timeline de aprendizado de sessão, " +
            "GET /observations). Filtra por projeto; 'userId' ainda não é honrado pelo backend " +
            "(observations não são atribuídas por desenvolvedor hoje) — vem anotado no resultado.",
        inputSchema: {
            type: "object",
            properties: {
                projectId: text("Filtra pelo projeto indexado"),
                userId: text("Reservado — ainda não filtra server-side"),
                limit: count("Máx. de itens (default 25, teto 100)"),
            },
        },
    },
    {
        name: "memory_cost",
        title: "Custo da memória",
        description:
            "[Admin-only] O que a memória do Khala custou, medido (GET /metrics/usage): tokens de " +
            "contexto injetado, número de eventos e latência média. Sem 'userId', agrupa por " +
            "desenvolvedor (compara devs); com 'userId', mostra a quebra por ação daquele dev.",
        inputSchema: {
            type: "object",
            properties: {
                userId: text("Filtra por desenvolvedor (uuid)"),
                projectId: text("Filtra por projeto"),
            },
        },
    },
    {
        name: "dev_status",
        title: "Status por desenvolvedor",
        description:
            "[Admin-only] Combina observations recentes + custo medido da memória (tokens de contexto " +
            "injetado, eventos, latência) de um desenvolvedor num só resultado. Sem 'userId', devolve a " +
            "visão agregada do tenant (custo agrupado por dev).",
        inputSchema: {
            type: "object",
            properties: { userId: text("uuid do desenvolvedor") },
        },
    },
    {
        name: "list_projects",
        title: "Listar projetos",
        description: "[Admin-only] Lista os projetos indexados do tenant (GET /knowledge/projects).",
        inputSchema: { type: "object", properties: {} },
    },
]);

const success = (id, result) => ({ jsonrpc: "2.0", id, result });
const failure = (id, code, message) => ({ jsonrpc: "2.0", id, error: { code, message } });

/**
 * Monta o servidor: as tools de `createTools` + o despacho das mensagens JSON-RPC. `deps` é
 * injetável para teste (`env`/`fetchImpl`); em produção (`main()`) não passa nada.
 * @param {{ env?: object, fetchImpl?: Function }} [deps={}]
 * @returns {{ tools: ReadonlyArray<object>, handlers: object, handle: (msg: object) => Promise<(object|null)> }}
 */
function buildServer(deps = {}) {
    const handlers = createTools(deps);
    const byName = new Map(TOOL_DEFINITIONS.map((tool) => [tool.name, tool]));

    async function callTool(id, rawParams) {
        const params = rawParams ?? {};
        const tool = byName.get(params.name);
        if (!tool) return failure(id, INVALID_PARAMS, `Tool desconhecida: ${params.name}`);
        const args = params.arguments && typeof params.arguments === "object" ? params.arguments : {};
        const missing = (tool.inputSchema.required || []).filter((field) => args[field] === undefined);
        if (missing.length) return failure(id, INVALID_PARAMS, `Faltam argumentos: ${missing.join(", ")}`);
        // As tools nunca lançam: erro de negócio volta como resultado com `isError` (mcp/tools.js).
        return success(id, await handlers[tool.name](args));
    }

    function initialize(id, params) {
        const requested = params?.protocolVersion;
        const protocolVersion = SUPPORTED_PROTOCOL_VERSIONS.includes(requested)
            ? requested
            : SUPPORTED_PROTOCOL_VERSIONS[0];
        return success(id, {
            protocolVersion,
            capabilities: { tools: { listChanged: false } },
            serverInfo: { name: SERVER_NAME, version: SERVER_VERSION },
        });
    }

    /**
     * Responde UMA mensagem. Notificação (sem `id`) não tem resposta: devolve `null`.
     * @param {object} message - a mensagem JSON-RPC já decodificada
     * @returns {Promise<(object|null)>}
     */
    async function handle(message) {
        if (!message || message.jsonrpc !== "2.0" || typeof message.method !== "string") {
            return failure(message && message.id !== undefined ? message.id : null, INVALID_REQUEST, "Mensagem JSON-RPC inválida");
        }
        const { id, method, params } = message;
        if (id === undefined) return null;
        const route = Object.hasOwn(routes, method) ? routes[method] : null;
        return route ? route(id, params) : failure(id, METHOD_NOT_FOUND, `Método não suportado: ${method}`);
    }

    // Os métodos MCP que o Claude Code chama num servidor só de tools.
    const routes = Object.freeze({
        initialize,
        ping: (id) => success(id, {}),
        "tools/list": (id) => success(id, { tools: TOOL_DEFINITIONS }),
        "tools/call": callTool,
    });

    return { tools: TOOL_DEFINITIONS, handlers, handle };
}

/**
 * Liga o servidor a um par de streams: lê uma mensagem por linha de `input` e escreve cada
 * resposta, uma por linha, em `output`. Devolve uma Promise que resolve quando `input` fecha
 * e as respostas pendentes saíram.
 * @param {{ handle: Function }} server
 * @param {{ input: NodeJS.ReadableStream, output: NodeJS.WritableStream, log?: (line: string) => void }} io
 * @returns {Promise<void>}
 */
function serve(server, { input, output, log = (line) => process.stderr.write(`${line}\n`) }) {
    const pending = new Set();
    const send = (response) => {
        if (response) output.write(`${JSON.stringify(response)}\n`);
    };

    const lines = readline.createInterface({ input, crlfDelay: Infinity });
    lines.on("line", (line) => {
        if (!line.trim()) return;
        let message;
        try {
            message = JSON.parse(line);
        } catch {
            send(failure(null, PARSE_ERROR, "JSON inválido"));
            return;
        }
        const work = server
            .handle(message)
            .then(send)
            .catch((error) => {
                // Nunca ecoa argumentos (podem carregar a api-key): só a mensagem do erro.
                log(`[khala-mcp] erro em ${message.method}: ${error.message}`);
                if (message.id !== undefined) send(failure(message.id, INTERNAL_ERROR, "Erro interno do servidor MCP"));
            })
            .finally(() => pending.delete(work));
        pending.add(work);
    });

    return new Promise((resolve) => {
        lines.on("close", () => Promise.allSettled([...pending]).then(() => resolve()));
    });
}

/** Sobe o server no stdio (o Claude Code fala com ele por stdin/stdout). */
function main() {
    return serve(buildServer(), { input: process.stdin, output: process.stdout });
}

module.exports = { buildServer, serve, TOOL_DEFINITIONS, SUPPORTED_PROTOCOL_VERSIONS };

if (require.main === module) {
    main().catch((error) => {
        // stdout é o canal MCP — diagnóstico só em stderr (nunca loga a api-key).
        process.stderr.write(`[khala-mcp] fatal: ${error.message}\n`);
        process.exitCode = 1;
    });
}
