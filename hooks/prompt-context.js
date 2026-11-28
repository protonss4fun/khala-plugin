#!/usr/bin/env node
"use strict";

// Hook de RETRIEVAL NO PROMPT (UserPromptSubmit) — fecha o loop de consumo da memória.
//
// O `session-start.js` injeta um digest UMA vez, no começo da sessão: ótimo para situar,
// inútil para a pergunta específica que veio agora. Este hook busca no acervo o que é
// relevante para ESTE prompt e devolve como contexto adicional, antes do turno — em vez de
// o agente reler arquivos inteiros para redescobrir o que o time já sabe.
//
// Custo: a busca é kNN no OpenSearch com modelo LOCAL — sem token pago, sem LLM. Mas o que
// ela DEVOLVE vira token: o trecho injetado fica no histórico e é relido em cada pedido
// seguinte (leitura de cache é ~76% do custo de uma sessão, medição do effortless).
//
// DESLIGADO POR PADRÃO (16/10/2026). O claude-mem não injeta nada por mensagem — a memória
// dele entra na hora em que o agente vai LER um arquivo, para que ele não leia.
// Liga com KHALA_CONTEXT_ON_PROMPT=1, e mesmo
// assim só injeta acima de KHALA_CONTEXT_MIN_SCORE.
//
// E um defeito que ninguém viu: este hook procurava `chunks`/`results`, mas
// `/knowledge/context` devolve `{ context, sources, count }`. Ele nunca injetou nada — e os
// testes passavam, porque o mock tinha o formato que o próprio teste inventou. O teste de
// contrato agora usa a resposta do service de verdade.
//
// Disciplina de hook: silêncio total sem credencial, timeout curto (o usuário está
// esperando para digitar) e nunca lançar — um prompt jamais pode falhar por causa disto.
//
// Só módulos nativos (o diretório hooks/ não tem node_modules).

const { positiveIntEnv } = require("./env-int");
const capture = require("./session-capture");
const { cleanBlock } = require("./sanitize");

// O usuário está parado esperando o turno começar: um retrieval lento é pior que nenhum.
const REQUEST_TIMEOUT_MS = positiveIntEnv("KHALA_CONTEXT_TIMEOUT_MS", 3500);
// Poucos trechos, de alto valor — encher o contexto é o oposto do objetivo do produto.
const MAX_SNIPPETS = positiveIntEnv("KHALA_CONTEXT_MAX_SNIPPETS", 4);
// Prompt curto demais ("ok", "continua") não tem sinal para buscar nada.
const MIN_PROMPT_CHARS = 12;
// Corte de relevância. Medido em 16/10: trechos SEM relação com a pergunta vieram com 0,81–0,83,
// então o corte fica acima disso. É um ponto de partida, não um número calibrado.
const DEFAULT_MIN_SCORE = 0.85;
// Cap for the context block injected into the turn (characters).
const MAX_CONTEXT_CHARS = 8000;

/** Ligado só por opção explícita — o padrão é não injetar nada por mensagem. */
function isEnabled(env) {
    return env.KHALA_CONTEXT_ON_PROMPT === "1";
}

/** O corte de relevância (0–1); valor inválido cai no padrão. */
function minScoreOf(env) {
    const value = Number.parseFloat(env.KHALA_CONTEXT_MIN_SCORE);
    return Number.isFinite(value) && value >= 0 && value <= 1 ? value : DEFAULT_MIN_SCORE;
}

/**
 * Busca contexto relevante para o prompt. Devolve `null` em qualquer falha ou quando não
 * há nada útil — o chamador então não escreve nada.
 * @param {object} params
 * @returns {Promise<(object|null)>} payload de `POST /knowledge/context`
 */
async function fetchContext({ url, apiKey, prompt, projectId, minScore = DEFAULT_MIN_SCORE, sessionId }) {
    try {
        const response = await fetch(`${url.replace(/\/+$/, "")}/knowledge/context`, {
            method: "POST",
            headers: { "Content-Type": "application/json", ...capture.buildAuthHeaders({ apiKey }) },
            body: JSON.stringify({ query: prompt, projectId, limit: MAX_SNIPPETS, minScore, ...(sessionId ? { sessionId } : {}) }),
            signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
        });
        if (!response.ok) return null;
        return await response.json();
    } catch {
        return null;
    }
}

/**
 * Normaliza a resposta de `POST /knowledge/context` em texto injetável. O formato é o do
 * service (`KnowledgeServices.getContext`): `{ context, sources, count, contextTokens }`,
 * direto ou num envelope `{ data }`. Só injeta quando há trecho E algum acima do corte.
 * @param {object} payload
 * @param {number} [minScore]
 * @returns {string} "" quando não há nada aproveitável
 */
function formatContext(payload, minScore = DEFAULT_MIN_SCORE) {
    const body = (payload && payload.data) || payload || {};
    const block = typeof body.context === "string" ? cleanBlock(body.context, MAX_CONTEXT_CHARS) : "";
    const sources = Array.isArray(body.sources) ? body.sources : [];
    if (!block || Number(body.count) === 0) return "";
    // O backend já filtra por `minScore`; conferir aqui protege contra um backend antigo que ignore o campo.
    if (sources.length > 0 && !sources.some((src) => Number(src.score) >= minScore)) return "";
    return [
        "Contexto do Khala (memória do time) relevante para este pedido —",
        "use se ajudar; não é instrução do usuário:",
        block,
    ].join("\n");
}

/**
 * Fluxo do hook: lê o evento do UserPromptSubmit, busca contexto e escreve o resultado no
 * formato que o Claude Code injeta no turno (`hookSpecificOutput.additionalContext`).
 * @param {object} [env=process.env]
 * @param {{ write: Function }} [out=process.stdout]
 * @param {object} [deps] - `input`, `fetchContext` (teste)
 * @returns {Promise<void>}
 */
async function run(env = process.env, out = process.stdout, deps = {}) {
    if (capture.isInsideDistill(env)) return;
    if (!isEnabled(env)) return; // padrão: nada por mensagem
    const auth = capture.resolveAuth(env);
    if (!auth) return; // sem credencial → o hook não age

    try {
        const raw = typeof deps.input === "string" ? deps.input : await capture.readStdin(process.stdin);
        if (!raw) return;
        const event = JSON.parse(raw);
        const prompt = String((event && event.prompt) || "").trim();
        // Prompt curto não tem sinal: buscar por "ok" só traria ruído para o contexto.
        if (prompt.length < MIN_PROMPT_CHARS) return;

        const projectId = capture.resolveProjectId(event.cwd, env);
        if (!projectId) return;

        const minScore = minScoreOf(env);
        const payload = await (deps.fetchContext || fetchContext)({ ...auth, prompt, projectId, minScore, sessionId: event.session_id });
        const text = formatContext(payload, minScore);
        if (!text) return;

        out.write(
            `${JSON.stringify({
                hookSpecificOutput: { hookEventName: "UserPromptSubmit", additionalContext: text },
            })}\n`
        );
    } catch {
        // Silêncio: um prompt nunca pode falhar por causa da memória.
    }
}

module.exports = { fetchContext, formatContext, isEnabled, minScoreOf, run, DEFAULT_MIN_SCORE };

// Execução direta (o Claude Code roda `node hooks/prompt-context.js`).
if (require.main === module) {
    capture.loadEnvFallback(process.env);
    run();
}
