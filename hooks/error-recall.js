#!/usr/bin/env node
"use strict";

// RECALL DE ERRO REPETIDO (PostToolUseFailure e PostToolUse do Bash) — quando a mesma falha
// volta, o Khala diz como ela foi resolvida antes.
//
// Duas portas para a mesma falha: o PostToolUseFailure (a ferramenta saiu com erro) e o PostToolUse
// de um Bash que saiu com 0 mas cuja saída anuncia falha — `npm test 2>&1 | tail -40` sai com o
// código do `tail`. As duas usam a mesma normalização e a mesma contagem (`error-signature.js`).
//
// "Repetido" é entre sessões: na 1ª vez que a falha aparece nesta sessão, pergunta à memória do
// time se uma sessão anterior já a resolveu. Esperar a 2ª vez na mesma sessão não serve — o agente
// roda o teste uma vez e vai ler o código. Ruído (um typo, um teste que ainda não existe) não tem
// correção registrada e para no gate de score. A busca é kNN (sem LLM), filtrada pelo tenant da api-key e pelo
// projeto, e o que volta entra no turno como `additionalContext`, com os arquivos da correção.
//
// A assinatura vem de `error-signature.js` (o erro sem caminho, linha, horário, id nem credencial).
// A contagem fica no estado da sessão (`session-seen.js`, tipo "error-recall") — só assinatura,
// contagem e ferramenta, NUNCA o texto do erro. A destilação lê dali as assinaturas da sessão
// e tira o texto do próprio transcript (`session-distill.js`).
//
// Para onde o texto do erro vai: só para a busca no Khala (redigido, best-effort; a API não o
// registra em log). Disco e prompt do destilador não recebem nenhuma cópia nova dele.
//
// DESLIGADO POR PADRÃO: KHALA_ERROR_RECALL=1 liga. Ainda não foi medido.
// Silencioso sem credencial, timeout curto, nunca lança, nunca bloqueia.
// Só módulos nativos (o diretório hooks/ não tem node_modules).

const path = require("path");
const { positiveIntEnv } = require("./env-int");
const capture = require("./session-capture");
const files = require("./session-files");
const sessionSeen = require("./session-seen");
const { describeFailure, describeOutputFailure, ERROR_STATE_KIND } = require("./error-signature");
const gate = require("./confidence-gate");
const { cleanLine, cleanList } = require("./sanitize");

const STATE_KIND = ERROR_STATE_KIND;

// A busca acontece na 1ª ocorrência da falha na sessão. "Repetido" é ENTRE sessões: a correção só
// existe se uma sessão anterior a registrou, e o agente costuma rodar o teste uma vez e ir ler o
// código — esperar a 2ª ocorrência na mesma sessão chegaria tarde ou nunca (smoke de 06/11).
// Depois da 1ª, não repete (já foi dito). O gate sharp/split segura o ruído.
const SEARCH_AT = 1;

// O agente está parado esperando o resultado da ferramenta: busca lenta é pior que nenhuma.
const REQUEST_TIMEOUT_MS = positiveIntEnv("KHALA_ERROR_RECALL_TIMEOUT_MS", 3000);

// Gate sharp/split (`confidence-gate.js`, calibração lá): ≥ sharp injeta a correção; na faixa
// split, só o aviso para consultar o MCP. O recall já vem desligado, então a faixa vem aberta.
// KHALA_ERROR_RECALL_SHARP / _SPLIT (e o nome antigo _MIN_SCORE, como sharp) ajustam.
const THRESHOLD_DEFAULTS = Object.freeze({ sharp: 0.78, split: 0.71 });
const MIN_SCORE = gate.readThresholds(process.env, "KHALA_ERROR_RECALL", THRESHOLD_DEFAULTS).sharp;

// Candidatos buscados e teto do texto injetado (fica no histórico e é relido a cada pedido).
const CANDIDATES = 3;
const MAX_CHARS = 600;
const MAX_FILES = 4;
// Caps for the observation type and title shown in the recall (characters).
const TYPE_MAX = 40;
const TITLE_MAX = 200;

/** Ligado só por opção explícita. */
function isEnabled(env) {
    return env.KHALA_ERROR_RECALL === "1";
}

/**
 * `POST /knowledge/search` só em observations do projeto. `null` em qualquer falha.
 * @param {{ url: string, apiKey: string, query: string, projectId?: string, minScore?: number, fetchImpl?: Function }} params
 * @returns {Promise<(Array<object>|null)>}
 */
async function searchFixes({ url, apiKey, query, projectId, minScore = MIN_SCORE, sessionId, fetchImpl = fetch }) {
    try {
        const response = await fetchImpl(`${String(url).replace(/\/+$/, "")}/knowledge/search`, {
            method: "POST",
            headers: { "Content-Type": "application/json", ...capture.buildAuthHeaders({ apiKey }) },
            body: JSON.stringify({ query, projectId, kind: "observation", limit: CANDIDATES, minScore, ...(sessionId ? { sessionId } : {}) }),
            signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
        });
        if (!response.ok) return null;
        const body = await response.json();
        const data = body && body.data && !Array.isArray(body.data) ? body.data.data : body && body.data;
        return Array.isArray(data) ? data : null;
    } catch {
        return null;
    }
}

/**
 * O texto injetado: a correção como EVIDÊNCIA, com os arquivos para conferir.
 * @param {object} hit - observation devolvida pela busca
 * @param {{ tool: string, normalized: string }} failure
 * @returns {string}
 */
function formatRecall(hit, failure) {
    const fileList = [...new Set([...cleanList(hit.filesModified), ...cleanList(hit.filesRead)])].slice(0, MAX_FILES);
    const body = cleanLine(hit.text, MAX_CHARS);
    return [
        `Khala: este erro (${failure.tool}) já foi visto neste projeto. O time registrou uma correção`,
        "para algo parecido — é EVIDÊNCIA, confira antes de aplicar:",
        `- [${cleanLine(hit.type, TYPE_MAX) || "observação"}] ${cleanLine(hit.title, TITLE_MAX) || "(sem título)"}${body ? ` — ${body}` : ""}`,
        ...(fileList.length ? [`Arquivos da correção: ${fileList.join(", ")}`] : []),
    ].join("\n");
}

// Evento de sucesso: a falha, se houver, está na saída. Qualquer outro é o PostToolUseFailure.
const SUCCESS_EVENT = "PostToolUse";

/** A falha que o evento descreve, pela porta por onde ele chegou. */
function describeEvent(event) {
    return event.hook_event_name === SUCCESS_EVENT ? describeOutputFailure(event) : describeFailure(event);
}

/** O nome do evento na resposta do hook: o mesmo que o disparou. */
function responseEventName(event) {
    return event && event.hook_event_name === SUCCESS_EVENT ? SUCCESS_EVENT : "PostToolUseFailure";
}

/**
 * Conta a falha desta sessão e devolve-a SÓ quando atinge a ocorrência de busca. Subagente,
 * interrupção, evento sem erro ou estado que não grava → null.
 * @param {object} event
 * @param {object} deps
 * @returns {({ tool: string, normalized: string, signature: string }|null)}
 */
function failureAtSearch(event, deps) {
    // Subagente fica de fora, como no portão de leitura: não medido.
    if (!event || event.agent_id) return null;
    const failure = describeEvent(event);
    if (!failure) return null;
    const stateOpts = { dir: deps.stateDir, readFile: deps.readFile, writeFile: deps.writeFile };
    // Só a assinatura, a contagem e a ferramenta: o texto do erro já está no transcript, e o
    // estado da sessão não guarda cópia dele (a destilação o recalcula de lá).
    const data = { tool: failure.tool };
    const count = sessionSeen.bumpCount(event.session_id, STATE_KIND, failure.signature, data, stateOpts);
    return count === SEARCH_AT ? failure : null;
}

/**
 * Busca a correção da falha no projeto da sessão e decide pelo gate: o texto da correção (sharp),
 * o aviso para consultar o MCP (split) ou null.
 * @returns {Promise<(string|null)>}
 */
async function findFix({ event, env, auth, failure, deps }) {
    const root = path.resolve(files.projectRoot(event, env));
    const projectId = capture.resolveProjectId(root, env);
    if (!projectId) return null;
    const thresholds = gate.readThresholds(env, "KHALA_ERROR_RECALL", THRESHOLD_DEFAULTS);
    const query = `${failure.tool}: ${failure.normalized}`;
    const hits = (await (deps.search || searchFixes)({ ...auth, query, projectId, minScore: thresholds.split, sessionId: event.session_id })) || [];
    const sharp = pickFix(hits, thresholds);
    if (sharp) return formatRecall(sharp, failure);
    return hits.some((h) => gate.classify(h.score, thresholds) === "split") ? gate.SPLIT_HINT : null;
}

// Tipo de observation que registra uma correção. Entre os hits que passam no sharp, ele vence os
// outros mesmo com nota menor: a distância entre eles é ruído do kNN, e o recall só serve se trouxer
// a correção. No smoke de 09/11 uma `discovery` que citava o mesmo script do erro venceu o `bugfix`
// com o lote por 0,009 (0,869 x 0,860), e o agente recebeu a dica sem o lote.
const FIX_TYPE = "bugfix";

/**
 * O hit a injetar: o 1º `bugfix` entre os que passam no sharp; sem nenhum, o 1º sharp. Só olha a
 * faixa sharp — um `bugfix` na faixa split não vence um sharp de outro tipo.
 * @param {Array<object>} hits - na ordem da busca (nota decrescente)
 * @param {{ sharp: number, split: number }} thresholds
 * @returns {(object|null)}
 */
function pickFix(hits, thresholds) {
    const sharp = hits.filter((h) => gate.classify(h.score, thresholds) === "sharp");
    return sharp.find((h) => h.type === FIX_TYPE) || sharp[0] || null;
}

/**
 * Ponto de entrada: conta a falha; na 1ª ocorrência da sessão, busca e injeta a correção. Nunca lança.
 * @param {object} [env=process.env]
 * @param {{ write: Function }} [out=process.stdout]
 * @param {object} [deps] - `input`, `search`, `stateDir`, `readFile`, `writeFile` (teste)
 * @returns {Promise<void>}
 */
async function run(env = process.env, out = process.stdout, deps = {}) {
    if (capture.isInsideDistill(env) || !isEnabled(env)) return;
    const auth = capture.resolveAuth(env);
    if (!auth) return;
    try {
        const raw = typeof deps.input === "string" ? deps.input : await capture.readStdin(process.stdin);
        const event = JSON.parse(raw);
        const failure = failureAtSearch(event, deps);
        if (!failure) return;
        const text = await findFix({ event, env, auth, failure, deps });
        if (!text) return;
        const hookEventName = responseEventName(event);
        out.write(`${JSON.stringify({ hookSpecificOutput: { hookEventName, additionalContext: text } })}\n`);
    } catch {
        // Silêncio: uma falha de ferramenta nunca piora por causa da memória.
    }
}

module.exports = { isEnabled, searchFixes, formatRecall, pickFix, run, STATE_KIND, SEARCH_AT, MIN_SCORE, MAX_CHARS, FIX_TYPE };

if (require.main === module) {
    capture.loadEnvFallback(process.env);
    run();
}
