"use strict";

// Cliente REST do MCP de GESTÃO do Khala. Espelha `scripts/khala-share.js`: usa o
// `fetch` global do Node 20 (zero deps), timeout explícito (rule 09), e resolve
// KHALA_URL/KHALA_API_KEY do ambiente com fallback aos arquivos de `hooks/env-fallback.js` — o Claude Code
// NÃO carrega `.env` ao iniciar um server MCP (mesmo motivo dos hooks). NUNCA loga a
// api-key nem qualquer header de auth. stdout é o canal do protocolo MCP: este
// módulo nunca escreve em stdout/console — falhas viram `Error` com mensagem clara
// para o chamador (`mcp/tools.js`) embrulhar no resultado da tool.

const { configuredValue } = require("../hooks/plugin-options");
const envFallback = require("../hooks/env-fallback");

const { DEFAULT_URL } = require("../hooks/default-url");
const REQUEST_TIMEOUT_MS = 10000;

/**
 * Lê KHALA_URL/KHALA_API_KEY da opção do plugin e dos arquivos (o `.env` do projeto, só com
 * `KHALA_PROJECT_ENV=1`; a credencial da máquina `~/.khala/credentials` — onde o `/khala:login`
 * grava —; e o `.env` da raiz do plugin) quando ainda não estão no ambiente. Placeholder `${...}` cru vindo do `plugin.json` conta como ausente. Mesmo
 * fallback dos hooks (`hooks/env-fallback.js`). Silencioso quando nenhum arquivo é
 * legível — o chamador reporta a falta da chave.
 * @param {object} env - normalmente `process.env` (mutado in-place)
 */
function loadEnvFallback(env) {
    envFallback.loadEnvFallback(env);
}

/**
 * Resolve `{ url, apiKey }` do ambiente, com fallback ao `.env`. `apiKey` ausente
 * vira `null` (o chamador decide o erro — nunca lança aqui).
 *
 * Resolves on a COPY of the environment, on every call: the MCP server lives for the whole
 * session, and caching the first key in `process.env` would keep using it after a new
 * `/khala:login` (the hooks would already send the new one — two organizations in one session).
 * @param {object} [env=process.env] - never mutated
 * @returns {{ url: string, apiKey: (string|null), project: (string|undefined), strict: boolean }}
 */
function getConfig(env = process.env) {
    const resolved = { ...env };
    loadEnvFallback(resolved);
    return getConfigFrom(resolved);
}

/**
 * The config from an already-resolved environment. `project`/`strict` come from the same
 * resolution as the key, so a `KHALA_PROJECT` set in a file pins the MCP tools like the hooks.
 */
function getConfigFrom(env) {
    return {
        url: configuredValue(env.KHALA_URL) || DEFAULT_URL,
        apiKey: configuredValue(env.KHALA_API_KEY) || null,
        project: configuredValue(env.KHALA_PROJECT) || undefined,
        strict: configuredValue(env.KHALA_PROJECT_STRICT) === "1",
    };
}

/** Monta a URL final (base + path + querystring), ignorando valores vazios/undefined. */
function buildUrl(baseUrl, routePath, query) {
    const endpoint = `${String(baseUrl).replace(/\/+$/, "")}${routePath}`;
    const params = new URLSearchParams();
    for (const [key, value] of Object.entries(query || {})) {
        if (value !== undefined && value !== null && value !== "") params.set(key, String(value));
    }
    const qs = params.toString();
    return qs ? `${endpoint}?${qs}` : endpoint;
}

/**
 * Desembrulha uma resposta de OBJETO único (ex.: `GET /me`): tolera tanto o corpo
 * já "achatado" quanto um envelope `{ data: {...} }`. Nunca desembrulha um array
 * (isso é coleção, ver `unwrapCollection`).
 * @param {unknown} payload
 * @returns {(object|null)}
 */
function unwrapObject(payload) {
    if (!payload || typeof payload !== "object") return null;
    if (payload.data && typeof payload.data === "object" && !Array.isArray(payload.data)) return payload.data;
    return payload;
}

/**
 * Desembrulha uma resposta de COLEÇÃO (rule 22 — `{ data, pagination }` ou `{ data: [] }`).
 * Se `payload.data` já é array, o payload JÁ é o envelope final — devolve como está
 * (preserva `pagination`/`totals`). Só desembrulha quando há um wrap adicional
 * (`{ data: { data: [...], pagination } }`).
 * @param {unknown} payload
 * @returns {object}
 */
function unwrapCollection(payload) {
    if (!payload || typeof payload !== "object") return { data: [], pagination: { limit: 0, count: 0 } };
    if (Array.isArray(payload.data)) return payload;
    if (payload.data && typeof payload.data === "object") return payload.data;
    return payload;
}

/**
 * GET autenticado por api-key contra o backend do Khala. Timeout explícito (rule
 * 09); qualquer falha (rede, timeout, HTTP não-2xx, corpo não-JSON) vira `Error` com
 * mensagem clara — NUNCA ecoa a api-key.
 * @param {object} params
 * @param {string} params.url - base URL do Khala (`KHALA_URL`)
 * @param {string} params.apiKey - api-key em claro (`x-api-key`)
 * @param {string} params.path - path do endpoint (ex.: `/observations`)
 * @param {object} [params.query] - query params (valores vazios/undefined são omitidos)
 * @param {Function} [params.fetchImpl] - injeção para teste (default: `fetch` global)
 * @returns {Promise<unknown>} corpo JSON parseado
 */
async function getJson({ url, apiKey, path: routePath, query, fetchImpl = fetch }) {
    const endpoint = buildUrl(url, routePath, query);
    let response;
    try {
        response = await fetchImpl(endpoint, {
            method: "GET",
            headers: { "x-api-key": apiKey, "x-khala-source": "mcp", accept: "application/json" },
            signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
        });
    } catch (error) {
        throw new Error(`Falha de rede ao chamar ${routePath}: ${error.message}`);
    }
    if (!response.ok) {
        throw new Error(`Falha ao chamar ${routePath} (HTTP ${response.status}).`);
    }
    try {
        return await response.json();
    } catch {
        throw new Error(`Resposta inesperada (não-JSON) de ${routePath}.`);
    }
}

/**
 * POST com corpo JSON. Existe porque as rotas de CONSULTA do acervo (`/knowledge/search`,
 * `/knowledge/context`) recebem a query no body — não dava para reusar o `getJson`.
 * Mesmo contrato de erro: mensagem clara, nunca ecoa a api-key.
 * @param {{ url: string, apiKey: string, path: string, body: object, fetchImpl?: Function }} params
 * @returns {Promise<object>}
 */
async function postJson({ url, apiKey, path: routePath, body, fetchImpl = fetch }) {
    const endpoint = buildUrl(url, routePath);
    let response;
    try {
        response = await fetchImpl(endpoint, {
            method: "POST",
            headers: { "x-api-key": apiKey, "x-khala-source": "mcp", accept: "application/json", "content-type": "application/json" },
            body: JSON.stringify(body || {}),
            signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
        });
    } catch (error) {
        throw new Error(`Falha de rede ao chamar ${routePath}: ${error.message}`);
    }
    if (!response.ok) {
        throw new Error(`Falha ao chamar ${routePath} (HTTP ${response.status}).`);
    }
    try {
        return await response.json();
    } catch {
        throw new Error(`Resposta inesperada (não-JSON) de ${routePath}.`);
    }
}

module.exports = {
    DEFAULT_URL,
    REQUEST_TIMEOUT_MS,
    loadEnvFallback,
    getConfig,
    getConfigFrom,
    buildUrl,
    unwrapObject,
    unwrapCollection,
    postJson,
    getJson,
};
