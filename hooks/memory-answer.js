#!/usr/bin/env node
"use strict";
// A MEMÓRIA RESPONDE ANTES DA EXPLORAÇÃO (UserPromptSubmit).
//
// O custo de uma sessão é voltas × contexto: cada volta de ferramenta reenvia 50–70 mil tokens
// (medido em 16/10/2026). Quando o time já VERIFICOU a resposta, o agente não precisa refazer o
// `grep → cat → sed` para chegar nela — basta conferir o arquivo que o fato aponta.
//
// O que separa isto do "contexto por mensagem" que o claude-mem evita (ruído a cada pedido):
//   1. UM fato só, e só com relevância ≥ DEFAULT_MIN_SCORE (0,78, calibrado abaixo);
//   2. só se NENHUM arquivo dele mudou depois do fato (mtime ≤ createdAt) — a mesma checagem do
//      portão de leitura. Fato sem arquivo não tem como ser conferido e fica de fora;
//   3. quando não há acerto, não injeta nada: o custo de calar é zero;
//   4. o mesmo fato não entra duas vezes na mesma sessão (chave = id da observação, guardada em
//      session-seen.js). A injeção fica no histórico — repeti-la só paga o texto de novo.
//
// LIGADO POR PADRÃO desde o benchmark pré-registrado de 2026-11-03: com ele (e o `compact` do
// SessionStart), o Khala acertou 55/56 perguntas de memória; o hook trouxe o fato em 32 delas.
// KHALA_MEMORY_ANSWER=0 desliga.
// Silencioso sem credencial, timeout curto, nunca lança. Só módulos nativos.

const fs = require("fs");
const path = require("path");
const { positiveIntEnv } = require("./env-int");
const capture = require("./session-capture");
const files = require("./session-files");
const sessionSeen = require("./session-seen");
const gate = require("./confidence-gate");
const barState = require("./bar-state");
const { cleanLine, cleanList } = require("./sanitize");

const SEEN_KIND = "memory-answer";

const REQUEST_TIMEOUT_MS = positiveIntEnv("KHALA_MEMORY_ANSWER_TIMEOUT_MS", 3000);
// Calibrado em 18/10/2026 com 12 perguntas contra as observations reais: as 6 SEM relação com
// o projeto tiveram o melhor acerto entre 0,61 e 0,734; 4 das 5 perguntas com observation certa
// vieram com 0,795–0,854. O corte fica no vão. Amostra pequena: é ponto de partida, não verdade
// (os 0,81–0,83 "sem relação" do contexto por mensagem eram trechos de CÓDIGO, outra escala).
const DEFAULT_MIN_SCORE = 0.78;
// Gate sharp/split (`confidence-gate.js`): sharp = o corte acima. A faixa split vem FECHADA
// (split = sharp) para não mudar o padrão medido em 03/11; KHALA_MEMORY_ANSWER_SPLIT=0.71 a abre
// — só vira padrão se o protocolo pré-registrado medir que vale.
const THRESHOLD_DEFAULTS = Object.freeze({ sharp: DEFAULT_MIN_SCORE, split: DEFAULT_MIN_SCORE });
const MIN_SCORE = gate.readThresholds(process.env, "KHALA_MEMORY_ANSWER", THRESHOLD_DEFAULTS).sharp;
// Chave do aviso split no estado da sessão: um por fato, para não repetir o mesmo aviso.
const HINT_PREFIX = "hint:";
// Candidatos buscados: o primeiro pode estar velho, o segundo não.
const CANDIDATES = 3;
const MIN_PROMPT_CHARS = 12;
// O texto do fato é cortado aqui — a injeção fica no histórico e é relida a cada pedido.
const MAX_CHARS = 600;
// Cap for the fact title (characters).
const TITLE_MAX = 200;

function isEnabled(env) {
    return env.KHALA_MEMORY_ANSWER !== "0";
}

/** `POST /knowledge/search` só em observations. `null` em qualquer falha. */
async function search({ url, apiKey, query, projectId, minScore, sessionId }) {
    try {
        const response = await fetch(`${url.replace(/\/+$/, "")}/knowledge/search`, {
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

/** Os arquivos do fato, como caminhos absolutos dentro da raiz; `null` se algum escapa dela. */
function absoluteFiles(item, root) {
    const rels = [...new Set([...(item.filesRead || []), ...(item.filesModified || [])])];
    const abs = rels.map((rel) => path.resolve(root, rel));
    return abs.every((p) => p.startsWith(root + path.sep)) ? abs : null;
}

/** Fresco = tem arquivo, todos existem e nenhum mudou depois do fato. */
function isFresh(item, root, stat) {
    const created = Date.parse(item.createdAt);
    const abs = absoluteFiles(item, root);
    if (!abs || abs.length === 0 || !Number.isFinite(created)) return false;
    try {
        return abs.every((p) => stat(p).mtimeMs <= created);
    } catch {
        return false; // arquivo sumiu → o fato não vale mais
    }
}

/** O texto injetado: um fato, seus arquivos, e o aviso de que é evidência. */
function formatAnswer(item) {
    // The date is cut, not capped: `cleanLine` would end a long timestamp with an ellipsis.
    const date = cleanLine(String(item.createdAt || "").slice(0, 10));
    const cut = cleanLine(item.text, MAX_CHARS + 1);
    const list = [...new Set([...cleanList(item.filesRead), ...cleanList(item.filesModified)])].join(", ");
    return [
        "Memória do Khala — um fato verificado por este time, sobre arquivos que NÃO mudaram desde então.",
        "É evidência, não fato: confira no arquivo apontado antes de afirmar, em vez de explorar o projeto do zero.",
        `${cleanLine(item.title, TITLE_MAX)} (${date})${cut ? ` — ${cut}` : ""}`,
        `Arquivos: ${list}`,
    ].join("\n");
}

/** Chave do fato na sessão: o id; sem id, título + data (melhor que repetir). */
function factKey(item) {
    return item.id ? String(item.id) : `${item.title || ""}@${item.createdAt || ""}`;
}

/**
 * @param {object} [deps] - `input`, `search`, `stat`, e para o estado da sessão `stateDir`,
 *   `readFile`, `writeFile` (teste)
 */
/**
 * O que injetar: o fato sharp, fresco e ainda não mostrado; senão, o aviso split do melhor fato
 * na faixa (uma vez por fato na sessão); senão, nada.
 * @returns {({ key: string, text: string }|null)}
 */
function chooseAnswer(hits, { thresholds, root, stat, seen }) {
    const unseen = (key) => !sessionSeen.hasSeen(seen.sessionId, SEEN_KIND, key, seen.opts);
    const sharp = hits.find((h) => gate.classify(h.score, thresholds) === "sharp" && isFresh(h, root, stat) && unseen(factKey(h)));
    if (sharp) return { key: factKey(sharp), text: formatAnswer(sharp) };
    const split = hits.find((h) => gate.classify(h.score, thresholds) === "split" && unseen(`${HINT_PREFIX}${factKey(h)}`));
    if (split) return { key: `${HINT_PREFIX}${factKey(split)}`, text: gate.SPLIT_HINT };
    return null;
}

/** O tipo da entrega para a barra: fato, aviso (split) ou nada. */
function memoryKind(answer) {
    if (!answer) return "none";
    return answer.key.startsWith(HINT_PREFIX) ? "hint" : "fact";
}

/**
 * Grava na barra o que este pedido recebeu. Busca que falhou (`hits` null) não grava: "nada
 * relevante" seria mentira — quem diz que o Khala está fora é o ponto de conexão da barra.
 * Falha aqui nunca cala o fato.
 */
function recordForBar(sessionId, projectId, hits, answer, deps) {
    if (!hits) return;
    try {
        (deps.barState || barState).recordMemory(sessionId, { projectId, kind: memoryKind(answer) });
    } catch {
        // a barra perde um número; o pedido segue
    }
}

async function run(env = process.env, out = process.stdout, deps = {}) {
    if (capture.isInsideDistill(env) || !isEnabled(env)) return;
    const auth = capture.resolveAuth(env);
    if (!auth) return;
    try {
        const raw = typeof deps.input === "string" ? deps.input : await capture.readStdin(process.stdin);
        const event = JSON.parse(raw);
        const prompt = String((event && event.prompt) || "").trim();
        if (prompt.length < MIN_PROMPT_CHARS) return;
        const root = path.resolve(files.projectRoot(event, env));
        const projectId = capture.resolveProjectId(root, env);
        if (!projectId) return;

        const thresholds = gate.readThresholds(env, "KHALA_MEMORY_ANSWER", THRESHOLD_DEFAULTS);
        const hits = await (deps.search || search)({ ...auth, query: prompt, projectId, minScore: thresholds.split, sessionId: event.session_id });
        const seen = { sessionId: event.session_id, opts: { dir: deps.stateDir, readFile: deps.readFile, writeFile: deps.writeFile } };
        const answer = chooseAnswer(hits || [], { thresholds, root, stat: deps.stat || fs.statSync, seen });
        recordForBar(event.session_id, projectId, hits, answer, deps);
        if (!answer) return;
        // Falha ao gravar custa no máximo uma repetição — não é motivo para calar o fato.
        sessionSeen.markSeen(seen.sessionId, SEEN_KIND, answer.key, seen.opts);
        out.write(`${JSON.stringify({ hookSpecificOutput: { hookEventName: "UserPromptSubmit", additionalContext: answer.text } })}\n`);
    } catch {
        // Silêncio: um prompt nunca falha por causa da memória.
    }
}

module.exports = { isEnabled, search, isFresh, formatAnswer, factKey, memoryKind, run, MIN_SCORE, MAX_CHARS };

if (require.main === module) {
    capture.loadEnvFallback(process.env);
    run();
}
