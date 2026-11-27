#!/usr/bin/env node
"use strict";

// Hook SessionEnd / PreCompact do Claude Code — o lado da COLETA da memória do Khala
// (o par do session-start.js, que faz a INJEÇÃO). Ao ENCERRAR uma sessão (SessionEnd)
// ou ANTES de COMPACTAR (PreCompact), lê o transcript da sessão, extrai um texto
// legível (mensagens user/assistant) e o manda ao backend em POST /observations/infer,
// que resume POR INFERÊNCIA (LLM) em observations tipadas e as grava — sem o usuário
// fazer nada. Fecha o loop: escrever memória automaticamente ao fim de cada sessão.
//
// Princípios (iguais ao session-start.js):
//   - Zero dependência externa: usa o `fetch` global do Node 20.
//   - FALHA EM SILÊNCIO: serviço fora do ar, sem credencial, timeout, transcript
//     ilegível ou 4xx/5xx → não faz nada e sai com 0. NUNCA quebra o fim da sessão
//     (e NUNCA bloqueia a compactação — sempre exit 0).
//   - NUNCA loga o transcript nem a credencial.
//
// PRIVACIDADE: o transcript vai a um LLM externo no backend → o recurso é OPT-IN lá
// (só age com KHALA_INFERENCE_API_KEY configurada no backend). Aqui, o hook só age se
// houver a api-key do Khala (KHALA_API_KEY) — a auth headless é exclusivamente a api-key
// do device flow, atrelada ao usuário real.

const fs = require("node:fs");
const envFallback = require("./env-fallback");
const { projectIdForPath } = require("./project-id");

const { DEFAULT_URL } = require("./default-url");
// Timeout curto: o fim da sessão não pode ficar preso esperando a inferência. A
// inferência de fato roda no backend (assíncrona ao usuário); aqui só disparamos.
const REQUEST_TIMEOUT_MS = 8000;
// Teto de caracteres do transcript enviado (recorta o FINAL — mensagens recentes). O
// backend re-trunca ao seu próprio teto; este é só um limite de rede defensivo.
const MAX_TRANSCRIPT_CHARS = 48000;

/**
 * Extrai o texto legível de uma mensagem do transcript. `content` pode ser string
 * (mensagens de usuário) ou um array de blocos (assistente: text/tool_use/thinking).
 * Só aproveitamos os blocos `type=text` — tool calls e thinking viram ruído.
 * @param {object} message
 * @returns {string}
 */
function textFromMessage(message) {
    if (!message || typeof message !== "object") return "";
    const { content } = message;
    if (typeof content === "string") return content;
    if (Array.isArray(content)) {
        return content
            .filter((block) => block && block.type === "text" && typeof block.text === "string")
            .map((block) => block.text)
            .join("\n");
    }
    return "";
}

/**
 * Converte UMA linha do .jsonl na string `role: texto`, ou "" se a linha for
 * corrompida, de outro tipo, ou sem texto legível. Isola o parsing (mantém o
 * extractTranscript simples e a complexidade baixa).
 * @param {string} line
 * @returns {string}
 */
function lineToText(line) {
    const trimmed = line.trim();
    if (trimmed.length === 0) return "";
    let entry;
    try {
        entry = JSON.parse(trimmed);
    } catch {
        return ""; // linha corrompida/parcial (o transcript é escrito de forma assíncrona)
    }
    if (entry.type !== "user" && entry.type !== "assistant") return "";
    const role = entry.message?.role || entry.type;
    const text = textFromMessage(entry.message).trim();
    return text.length > 0 ? `${role}: ${text}` : "";
}

/**
 * Converte o conteúdo do transcript (.jsonl — uma mensagem por linha) num texto
 * legível `role: texto`, só com as mensagens user/assistant, e RECORTA o final ao
 * teto (mensagens mais recentes). Linhas não-JSON ou de outros tipos são ignoradas.
 * @param {string} jsonl - conteúdo bruto do arquivo
 * @param {number} [maxChars=MAX_TRANSCRIPT_CHARS]
 * @returns {string}
 */
function extractTranscript(jsonl, maxChars = MAX_TRANSCRIPT_CHARS) {
    if (typeof jsonl !== "string" || jsonl.length === 0) return "";
    const full = jsonl
        .split("\n")
        .map(lineToText)
        .filter((part) => part.length > 0)
        .join("\n\n");
    return full.length <= maxChars ? full : full.slice(full.length - maxChars);
}

/**
 * Deriva o projectId: projeto = REPOSITÓRIO, não a pasta de onde a sessão foi aberta.
 * Delega a `projectIdForPath` (hooks/project-id.js), na ordem:
 *   1. `env.KHALA_PROJECT` (override explícito);
 *   2. slug do remote `origin` da raiz git que contém `cwd` (subpasta do repo → nome do repo);
 *   3. basename da raiz git (repo sem remote);
 *   4. basename de `cwd` (fora de git) — o comportamento antigo;
 *   5. `cwd` vazio → "".
 * Nunca lança: erro/timeout do git cai no degrau seguinte.
 * Todos os hooks (session-start, session-distill, read-gate, prompt-context,
 * memory-answer) passam por aqui, então mudam juntos.
 * @param {string} cwd - diretório (ou arquivo) do evento
 * @param {object} [env=process.env]
 * @param {{ exec?: Function }} [opts] `exec` com a assinatura de `execFileSync` (teste)
 * @returns {string}
 */
function resolveProjectId(cwd, env = process.env, { exec } = {}) {
    const opts = { env: env || {} };
    if (exec) opts.exec = exec;
    return projectIdForPath(cwd, opts);
}

/**
 * Headers de auth do hook (mesmo esquema do session-start.js). A auth headless é
 * EXCLUSIVAMENTE a API KEY por tenant (`x-api-key`), emitida pelo device flow e atrelada
 * ao usuário — resolve o tenant sozinha. Nunca loga.
 */
function buildAuthHeaders({ apiKey }) {
    return { "x-api-key": apiKey, "x-khala-source": "hook" };
}

/**
 * Lê o stdin por completo (o Claude Code passa o JSON do evento por stdin).
 * @param {NodeJS.ReadableStream} stream
 * @returns {Promise<string>}
 */
function readStdin(stream) {
    return new Promise((resolve) => {
        let data = "";
        stream.setEncoding("utf8");
        stream.on("data", (chunk) => {
            data += chunk;
        });
        stream.on("end", () => resolve(data));
        stream.on("error", () => resolve("")); // erro de stdin → trata como vazio (silêncio)
    });
}

/**
 * Dispara a inferência no backend. Resolve sem valor em qualquer falha (fora do ar,
 * timeout, status != 2xx) — o chamador trata como no-op. Não lê/loga a resposta.
 * @returns {Promise<void>}
 */
async function postInference({ url, apiKey, projectId, transcript, sessionId }) {
    const endpoint = `${String(url).replace(/\/+$/, "")}/observations/infer`;
    const response = await fetch(endpoint, {
        method: "POST",
        headers: {
            ...buildAuthHeaders({ apiKey }),
            "content-type": "application/json",
            accept: "application/json",
        },
        body: JSON.stringify({ projectId, transcript, sessionId }),
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    // Não nos importa o corpo — a coleta é best-effort. Só drenamos p/ liberar o socket.
    if (!response.ok) return;
    try {
        await response.json();
    } catch {
        // corpo inesperado é irrelevante aqui
    }
}

/**
 * Resolve a credencial do hook a partir do ambiente. Retorna null quando não há a
 * api-key (`KHALA_API_KEY`) — o hook então não age (desabilitado).
 */
function resolveAuth(env) {
    const apiKey = env.KHALA_API_KEY;
    if (!apiKey) return null;
    return { apiKey, url: env.KHALA_URL || DEFAULT_URL };
}

/** Faz o parse do JSON do evento; corpo vazio/inválido → null (silêncio). */
function parseEvent(raw) {
    if (!raw || raw.trim().length === 0) return null;
    try {
        return JSON.parse(raw);
    } catch {
        return null; // stdin não-JSON → nada a fazer
    }
}

/**
 * Lê e extrai o transcript legível a partir do evento. Retorna "" (silêncio) quando
 * não há `transcript_path`, o arquivo é ilegível, ou não há mensagem aproveitável.
 */
function loadTranscript(event, readFile) {
    const transcriptPath = event.transcript_path;
    if (!transcriptPath) return "";
    let jsonl;
    try {
        jsonl = readFile(transcriptPath);
    } catch {
        return ""; // transcript ilegível → silêncio
    }
    return extractTranscript(jsonl);
}

/**
 * Ponto de entrada testável. Lê a config do ambiente e o evento do stdin, extrai o
 * transcript e dispara a inferência. Sem credencial → silêncio (não age). Qualquer
 * exceção é engolida — o fim da sessão nunca pode quebrar por causa do hook.
 * @param {object} [env=process.env]
 * @param {object} [deps]
 * @param {string} [deps.input] - JSON cru do evento (default: lê do stdin)
 * @param {Function} [deps.readFile] - leitor do transcript (default: fs.readFileSync)
 * @returns {Promise<void>}
 */
/**
 * TRAVA DE RECURSÃO. O `session-distill` roda `claude -p` para destilar a sessão — e essa
 * sessão-filha carrega o próprio Khala: o SessionEnd dela dispararia OUTRA destilação, que
 * abriria outra sessão, e assim por diante até o timeout matar a cadeia inteira (medido em
 * 16/10/2026: dezenas de SessionStart em 3 minutos, e a destilação original voltando vazia).
 * O destilador marca o ambiente da filha com `KHALA_DISTILLING=1`, e todo hook do Khala fica
 * quieto quando vê a marca.
 * @param {object} env
 * @returns {boolean}
 */
function isInsideDistill(env) {
    return Boolean(env && env.KHALA_DISTILLING === "1");
}

async function run(env = process.env, deps = {}) {
    if (isInsideDistill(env)) return;
    // Hook não configurado → silêncio total (não age em quem não usa a memória).
    const auth = resolveAuth(env);
    if (!auth) return;

    const readFile = deps.readFile || ((p) => fs.readFileSync(p, "utf8"));

    try {
        const raw = typeof deps.input === "string" ? deps.input : await readStdin(process.stdin);
        const event = parseEvent(raw);
        if (!event) return;

        const transcript = loadTranscript(event, readFile);
        if (transcript.length === 0) return; // nada legível → não dispara

        const projectId = resolveProjectId(event.cwd, env);
        if (!projectId) return; // sem projeto não há onde gravar

        await postInference({ ...auth, projectId, transcript, sessionId: event.session_id });
    } catch {
        // Falha em silêncio — NUNCA quebrar o fim da sessão / a compactação.
    }
}

module.exports = {
    isInsideDistill,
    textFromMessage,
    extractTranscript,
    resolveProjectId,
    buildAuthHeaders,
    readStdin,
    postInference,
    run,
    // Reusados pelo session-distill.js (destilação sob assinatura), que compartilha a
    // mesma credencial e o mesmo fallback de .env — duplicar convidaria a divergir.
    resolveAuth,
    loadEnvFallback,
};

// Fallback de config: o Claude Code NÃO carrega .env ao rodar hooks. A lógica (ordem
// dos arquivos, placeholder `${...}` cru) mora em hooks/env-fallback.js. O ambiente vence.
function loadEnvFallback(env) {
    // Ambiente → opção do plugin → `.env` do projeto (só com KHALA_PROJECT_ENV=1) → credencial
    // da máquina → `.env` da raiz do plugin, com placeholder `${...}` cru tratado como ausente.
    // Ver hooks/env-fallback.js.
    envFallback.loadEnvFallback(env);
}

// Execução direta (o Claude Code roda `node hooks/session-capture.js`).
if (require.main === module) {
    loadEnvFallback(process.env);
    run();
}
