#!/usr/bin/env node
"use strict";

// CLI de "Consciência compartilhada" (Khala) — /khala:share. Consulta ou alterna o
// toggle POR USUÁRIO: ativado (default), o dev CONTRIBUI (SessionEnd/PreCompact
// grava observations) e CONSOME (SessionStart injeta o digest) a memória coletiva
// do tenant; desativado ("Dark Templar"), fica ISOLADO — sem digest coletivo e sem
// captura por inferência.
//
// Uso:
//   node scripts/khala-share.js         # mostra o estado atual (GET /me)
//   node scripts/khala-share.js on      # ativa (PATCH /me)
//   node scripts/khala-share.js off     # desativa (PATCH /me)
//
// Zero dependências externas: usa o `fetch` global do Node 20. Lê KHALA_URL/
// KHALA_API_KEY do ambiente, com fallback à opção do plugin e aos `.env` (mesmo
// fallback dos hooks, `hooks/env-fallback.js` — o Claude Code não carrega .env ao
// rodar hooks/scripts). NUNCA loga a api-key completa.

const { configuredValue } = require("../hooks/plugin-options");
const envFallback = require("../hooks/env-fallback");

const { DEFAULT_URL } = require("../hooks/default-url");
const REQUEST_TIMEOUT_MS = 10000;

/**
 * Normaliza o corpo de uma resposta HTTP (o gateway pode ou não envelopar em `data`).
 * @param {unknown} payload
 * @returns {(object|null)}
 */
function unwrapBody(payload) {
    if (!payload || typeof payload !== "object") return null;
    if (payload.data && typeof payload.data === "object") return payload.data;
    return payload;
}

/**
 * GET /me — consulta o perfil + preferências do usuário autenticado (api-key).
 * @param {{ url: string, apiKey: string, fetchImpl: Function }} params
 * @returns {Promise<object>}
 */
async function getMe({ url, apiKey, fetchImpl }) {
    const endpoint = `${String(url).replace(/\/+$/, "")}/me`;
    const response = await fetchImpl(endpoint, {
        method: "GET",
        headers: { "x-api-key": apiKey, accept: "application/json" },
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    if (!response.ok) {
        throw new Error(`Falha ao consultar /me (HTTP ${response.status}).`);
    }
    const body = unwrapBody(await response.json());
    if (!body) throw new Error("Resposta inesperada do backend em GET /me.");
    return body;
}

/**
 * PATCH /me — atualiza o toggle `sharedConsciousness`.
 * @param {{ url: string, apiKey: string, fetchImpl: Function, sharedConsciousness: boolean }} params
 * @returns {Promise<object>}
 */
async function patchMe({ url, apiKey, fetchImpl, sharedConsciousness }) {
    const endpoint = `${String(url).replace(/\/+$/, "")}/me`;
    const response = await fetchImpl(endpoint, {
        method: "PATCH",
        headers: {
            "x-api-key": apiKey,
            "content-type": "application/json",
            accept: "application/json",
        },
        body: JSON.stringify({ sharedConsciousness }),
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    if (!response.ok) {
        throw new Error(`Falha ao atualizar /me (HTTP ${response.status}).`);
    }
    const body = unwrapBody(await response.json());
    if (!body) throw new Error("Resposta inesperada do backend em PATCH /me.");
    return body;
}

/** Linha de status legível em pt-BR a partir da projeção de /me. */
function statusLine(me) {
    return me.sharedConsciousness
        ? `🧠 Consciência compartilhada: ATIVADA — você contribui e consome a memória coletiva de ${me.tenantId || "-"}.`
        : "🧠 Consciência compartilhada: DESATIVADA — sua sessão está isolada (Dark Templar): não injeta nem grava no coletivo.";
}

/**
 * Interpreta o argumento de linha de comando ("on"/"off"/ausente). Qualquer outro
 * valor é USO INVÁLIDO (lança erro claro).
 * @param {string[]} argv - normalmente process.argv.slice(2)
 * @returns {(boolean|null)} true/false para on/off; null quando não informado
 */
function parseArg(argv) {
    const raw = String((argv && argv[0]) || "")
        .trim()
        .toLowerCase();
    if (!raw) return null;
    if (raw === "on") return true;
    if (raw === "off") return false;
    throw new Error(`Argumento inválido: "${argv[0]}". Use "on", "off" ou nenhum argumento.`);
}

/**
 * Ponto de entrada do CLI. Todas as dependências externas são injetáveis via
 * `deps` — usado pelos testes pra mockar rede.
 * @param {string[]} [argv=process.argv.slice(2)]
 * @param {object} [env=process.env]
 * @param {{ write: Function }} [out=process.stdout]
 * @param {{ write: Function }} [errOut=process.stderr]
 * @param {{ fetchImpl?: Function }} [deps={}]
 * @returns {Promise<number>} código de saída (0 = sucesso)
 */
async function run(
    argv = process.argv.slice(2),
    env = process.env,
    out = process.stdout,
    errOut = process.stderr,
    deps = {}
) {
    const fetchImpl = deps.fetchImpl || fetch;
    // Placeholder `${...}` não substituído conta como ausente (ver hooks/plugin-options.js).
    const url = configuredValue(env.KHALA_URL) || DEFAULT_URL;
    const apiKey = configuredValue(env.KHALA_API_KEY);

    if (!apiKey) {
        errOut.write("\n✗ KHALA_API_KEY não configurada — rode /khala:login primeiro.\n");
        return 1;
    }

    let desired;
    try {
        desired = parseArg(argv);
    } catch (error) {
        errOut.write(`\n✗ ${error.message}\n`);
        return 1;
    }

    try {
        const me =
            desired === null
                ? await getMe({ url, apiKey, fetchImpl })
                : await patchMe({ url, apiKey, fetchImpl, sharedConsciousness: desired });
        out.write(`\n${statusLine(me)}\n`);
        return 0;
    } catch (error) {
        errOut.write(`\n✗ ${error.message}\n`);
        return 1;
    }
}

module.exports = { unwrapBody, getMe, patchMe, statusLine, parseArg, run };

// Execução direta (o slash command roda `node scripts/khala-share.js [on|off]`).
if (require.main === module) {
    envFallback.loadEnvFallback(process.env);
    run().then((code) => process.exit(code));
}
