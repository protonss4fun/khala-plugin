#!/usr/bin/env node
"use strict";

// Hook de CAPTURA DE MEMÓRIA por DESTILAÇÃO LOCAL (SessionEnd / PreCompact).
//
// A diferença para o `session-capture.js` é ONDE o LLM roda — e quem paga:
//
//   session-capture.js  → manda o TRANSCRIPT CRU ao backend, que chama a API da Anthropic
//                         por API KEY (medido por token, custo do SaaS).
//   session-distill.js  → destila AQUI, invocando o `claude` da ASSINATURA do dev
//                         (custo flat) e manda só a OBSERVAÇÃO PRONTA. Custo do SaaS ~0,
//                         e menos dado saindo da máquina (não sobe transcript cru).
//
// Ordem de preferência: destilar local; se não der (sem CLI, sem assinatura, timeout,
// saída ilegível), cai no caminho antigo — o `POST /observations/infer`. A memória é
// best-effort: nada aqui pode quebrar o fim da sessão ou a compactação.
//
// Só módulos nativos (o diretório hooks/ não tem node_modules).

const fs = require("fs");
const path = require("path");
const os = require("os");
const { execFileSync, spawn } = require("child_process");

const { positiveIntEnv } = require("./env-int");
const capture = require("./session-capture");
const files = require("./session-files");
const projectIds = require("./project-id");
const localStore = require("./local-store");
const sessionSeen = require("./session-seen");
const { privateTmpDir, ensurePrivateTmpDir } = require("./private-tmp");

// Name prefix of the event file the hook hands to the detached worker.
const DISTILL_EVENT_PREFIX = "khala-distill-";
const { ERROR_STATE_KIND, describeFailure, describeOutputFailure } = require("./error-signature");

// Teto de tempo da destilação local. O Claude Code espera o hook: passar disso atrasa o
// encerramento da sessão de quem está usando, e a memória não vale esse preço.
const DISTILL_TIMEOUT_MS = positiveIntEnv("KHALA_DISTILL_TIMEOUT_MS", 45000);
// Teto de saída do CLI (bytes) — protege contra resposta descontrolada.
const MAX_OUTPUT_BYTES = 1024 * 1024;
// Modelo da destilação: barato e rápido resolve resumo/extração.
// An alias, not a dated id: a retired dated id would make every local distillation fail and
// silently fall back to uploading the raw transcript.
const DISTILL_MODEL = process.env.KHALA_DISTILL_MODEL || "haiku";

// `-p` with no prompt argument reads the prompt from stdin. `--tools ""` disables every built-in
// tool and `--strict-mcp-config` with no `--mcp-config` loads no MCP server.
const DISTILL_ARGS = ["-p", "--model", DISTILL_MODEL, "--tools", "", "--strict-mcp-config"];

// Tipos aceitos pela API. Repetidos aqui porque o hook não
// importa da API — se divergirem, o backend rejeita e conta como `rejected`.
const OBSERVATION_TYPES = ["discovery", "feature", "change", "bugfix", "refactor", "decision", "security"];

const PROMPT = [
    "Você é um extrator de memória de engenharia. A partir do transcript de uma sessão de",
    "trabalho com um agente de IA, extraia as observações de MAIOR valor duradouro:",
    "decisões de arquitetura, features entregues, bugs corrigidos, refatorações e descobertas",
    "não-óbvias que economizariam tempo numa próxima sessão.",
    "",
    "Responda APENAS com um objeto JSON (sem cercas de código, sem texto fora dele):",
    '{ "request": string, "observations": [ { "type", "title", "subtitle"?, "facts"?: string[], "narrative"?, "files"?: string[] } ] }.',
    '"request": UMA frase dizendo o que a pessoa pediu na sessão e o que foi entregue (até 200 caracteres).',
    '"files": os arquivos que a observação explica — da lista de arquivos tocados. Preencha sempre que',
    "a observação vier de um arquivo dessa lista; deixe vazio só quando nenhum dela se aplica.",
    "Decisão, combinado ou descoberta tomados SÓ NA CONVERSA, sem arquivo nenhum, também valem: registre",
    'com "type" "decision" (ou "discovery") e "files": [] — a sessão pode não ter tocado arquivo algum.',
    `"type" ∈ ${JSON.stringify(OBSERVATION_TYPES)}. "title" curto e específico.`,
    "Registre SÓ o que a sessão VERIFICOU: lido no código, visto num teste ou comando, ou decidido",
    "pelo usuário. A resposta a uma pergunta NÃO é fato; conclusão que a sessão não conferiu também não.",
    "No máximo 5 observações. Se não houver nada de valor duradouro, devolva \"observations\": [].",
].join("\n");

/**
 * Onde está o binário do Claude Code. `CLAUDE_CODE_PATH` vence; senão tenta a instalação
 * local e o PATH. Retorna null quando não achou (o chamador cai no fallback).
 * @param {object} env
 * @returns {(string|null)}
 */
function resolveClaudeBinary(env) {
    if (env.CLAUDE_CODE_PATH && fs.existsSync(env.CLAUDE_CODE_PATH)) return env.CLAUDE_CODE_PATH;
    const local = path.join(os.homedir(), ".claude", "local", "claude");
    if (fs.existsSync(local)) return local;
    for (const dir of String(env.PATH || "").split(path.delimiter)) {
        const candidate = path.join(dir, "claude");
        try {
            if (fs.existsSync(candidate)) return candidate;
        } catch {
            // diretório ilegível no PATH: ignora e continua
        }
    }
    return null;
}

/**
 * Ambiente do subprocesso. O hook roda DENTRO do Claude Code do dev, então o env está
 * cheio de `CLAUDE_CODE_*` da sessão em curso — herdar isso faria a invocação aninhada
 * pensar que é a mesma sessão. Limpamos tudo e mantemos só o token de autenticação, que
 * é o que dá acesso à assinatura.
 * @param {object} env
 * @returns {object} env filtrado para o subprocesso
 */
function buildChildEnv(env) {
    const child = {};
    for (const [key, value] of Object.entries(env)) {
        if (key.startsWith("CLAUDE_CODE_") && key !== "CLAUDE_CODE_OAUTH_TOKEN") continue;
        child[key] = value;
    }
    // A sessão-filha carrega o Khala: a marca cala os hooks dele lá dentro (trava de recursão).
    child.KHALA_DISTILLING = "1";
    // No Khala setting, credential or worker role reaches the child: it only reads the prompt.
    for (const key of Object.keys(child)) {
        if (key.startsWith("KHALA_") && key !== "KHALA_DISTILLING") delete child[key];
    }
    return child;
}

/**
 * Extrai o array JSON de uma saída que pode vir com cercas de código ou texto em volta.
 * @param {string} text
 * @returns {Array<object>} vazio quando não há JSON utilizável
 */
function parseObservations(text) {
    return parseDistillation(text).observations;
}

// Chaves da saída antiga da destilação (19/10 a 18/11/2026), em português.
const LEGACY_KEYS = Object.freeze({ request: "pedido", observations: "observacoes" });

// Prefixo da assinatura de erro em `concepts` (vira `tags` no índice). Até 18/11/2026 era
// `erro:`; as observações gravadas antes continuam com ele.
const ERROR_CONCEPT_PREFIX = "error:";

// Teto do `request` da sessão — é uma linha no resumo, não um relatório.
const MAX_REQUEST_CHARS = 240;

/** O JSON entre o primeiro `open` e o último `close`, ou undefined. */
function sliceJson(raw, open, close) {
    const start = raw.indexOf(open);
    const end = raw.lastIndexOf(close);
    if (start < 0 || end <= start) return undefined;
    try {
        return JSON.parse(raw.slice(start, end + 1));
    } catch {
        return undefined;
    }
}

/**
 * Lê a saída da destilação: `{ request, observations }`. Aceita também as formas antigas —
 * `{ pedido, observacoes }` (19/10 a 18/11/2026) e o array puro —, que um modelo pode repetir.
 * O `request` é o que o claude-mem mostra como linha de sessão (`#S…`): o que a pessoa
 * pediu e o que saiu dali.
 * @param {string} text
 * @returns {{ request: string, observations: Array<object> }}
 */
function parseDistillation(text) {
    return readDistillation(text) || { request: "", observations: [] };
}

/**
 * Como `parseDistillation`, mas devolve `null` quando a saída não tem forma de destilação
 * (vazia ou sem JSON): é isso que separa "o modelo não achou nada" de "a destilação falhou".
 * @param {string} text
 * @returns {({ request: string, observations: Array<object> }|null)}
 */
function readDistillation(text) {
    const raw = String(text || "").trim();
    if (!raw) return null;
    const object = sliceJson(raw, "{", "}");
    const list = object && (Array.isArray(object.observations) ? object.observations : object[LEGACY_KEYS.observations]);
    if (Array.isArray(list)) {
        const said = object.request !== undefined ? object.request : object[LEGACY_KEYS.request];
        const request = typeof said === "string" ? said.trim().slice(0, MAX_REQUEST_CHARS) : "";
        return { request, observations: list };
    }
    // A forma antiga "nada durável" é a saída inteira ser `[]`.
    if (raw === "[]") return { request: "", observations: [] };
    const array = sliceJson(raw, "[", "]");
    return isObservationList(array) ? { request: "", observations: array } : null;
}

/**
 * Array puro (forma antiga) só conta com observações de verdade: um `[]` solto numa mensagem de
 * erro do CLI ("overloaded []") não pode passar por "nada durável".
 * @param {unknown} value
 * @returns {boolean}
 */
function isObservationList(value) {
    return Array.isArray(value) && value.length > 0 && value.every((item) => item && typeof item === "object" && !Array.isArray(item));
}

/**
 * Roda o `claude` em modo headless para destilar o transcript, SOB A ASSINATURA do dev.
 * Qualquer falha (binário ausente, timeout, saída ilegível) devolve `null` — o chamador
 * então cai no fallback server-side. `[]` quer dizer que a destilação rodou e não achou
 * nada durável: nesse caso a transcrição não sai da máquina.
 * @param {object} params
 * @param {string} params.transcript
 * @param {object} params.env
 * @param {Function} [params.exec] - injetado no teste (default: execFileSync)
 * @returns {(Array<object>|null)} observations cruas (o backend revalida o schema), ou null na falha
 */
function distillLocally({ transcript, env, exec, filesBlock = "", errorsBlock = "" }) {
    const runner = exec || execFileSync;
    const binary = resolveClaudeBinary(env);
    if (!binary) return null;

    try {
        // The transcript is untrusted text: the child gets no tools and no MCP server, so an
        // instruction hidden in it cannot read files or call anything. The prompt goes through
        // stdin, not argv, so it never shows up in `ps`.
        const stdout = runner(binary, DISTILL_ARGS, {
            env: buildChildEnv(env),
            input: `${PROMPT}${filesBlock}${errorsBlock}\n\n<transcript>\n${transcript}\n</transcript>`,
            timeout: DISTILL_TIMEOUT_MS,
            maxBuffer: MAX_OUTPUT_BYTES,
            encoding: "utf8",
            stdio: ["pipe", "pipe", "ignore"],
        });
        // O pedido viaja em cada observação da sessão: é assim que o resumo agrupa por sessão.
        const parsed = readDistillation(stdout);
        if (!parsed) return null;
        const { request, observations } = parsed;
        return request ? observations.map((obs) => ({ ...obs, request })) : observations;
    } catch {
        // CLI ausente, sem assinatura, rate-limit, timeout… → fallback server-side.
        return null;
    }
}

// Desfecho de um envio ao `/observations/ingest`:
//   ACCEPTED → 2xx, gravado;
//   RETRY    → rede fora, timeout, 5xx, 408/429, 401/403 (servidor ou chave voltam) — vai para a fila;
//   REJECTED → outro 4xx: o servidor respondeu que o PAYLOAD não serve, e reenviar não muda isso.
const INGEST = Object.freeze({ ACCEPTED: "accepted", RETRY: "retry", REJECTED: "rejected" });
const RETRYABLE_STATUS = new Set([401, 403, 408, 429]);

/** Desfecho de uma resposta HTTP (ver INGEST). */
function outcomeOfStatus(status) {
    if (status >= 200 && status < 300) return INGEST.ACCEPTED;
    if (status >= 500 || RETRYABLE_STATUS.has(status)) return INGEST.RETRY;
    return INGEST.REJECTED;
}

/**
 * Normaliza o retorno do envio. O `postIngest` injetado nos testes antigos devolve boolean:
 * `true` é aceito e `false` é recusa definitiva — o comportamento de antes da fila.
 */
function outcomeOf(result) {
    if (result === true) return INGEST.ACCEPTED;
    if (result === INGEST.ACCEPTED || result === INGEST.RETRY) return result;
    return INGEST.REJECTED;
}

/**
 * Envia as observations prontas para `POST /observations/ingest`. Nunca lança.
 * @returns {Promise<string>} um dos valores de INGEST
 */
async function postIngest({ url, apiKey, projectId, observations, sessionId }) {
    try {
        const response = await fetch(`${url.replace(/\/+$/, "")}/observations/ingest`, {
            method: "POST",
            headers: {
                "Content-Type": "application/json",
                ...capture.buildAuthHeaders({ apiKey }),
            },
            body: JSON.stringify({ projectId, observations, sessionId }),
            signal: AbortSignal.timeout(15000),
        });
        return outcomeOfStatus(response.status);
    } catch {
        // Rede fora, DNS, timeout: a API (ou o OpenSearch atrás dela) volta — guarda para depois.
        return INGEST.RETRY;
    }
}

/**
 * Antes de destilar, reenvia o que ficou na fila dos projetos da sessão — em ordem, parando
 * no primeiro que ainda não entra. Um item RECUSADO (4xx de payload) sai da fila: reenviá-lo
 * nunca vai dar certo, e deixá-lo travaria todos os de trás para sempre.
 */
async function drainPending({ store, projectIds: ids, auth, send }) {
    // Só reenvia o que ESTA conta enfileirou (impressão de url + chave, nunca a chave).
    const owner = localStore.ownerOf(auth);
    for (const id of [...new Set(ids)]) {
        try {
            await store.drainQueue(id, async (payload) => outcomeOf(await send({ ...auth, ...payload })) !== INGEST.RETRY, { owner });
        } catch {
            // fila ilegível: segue — a destilação desta sessão vale mais
        }
    }
}

// ── Destilar UMA vez, ingerir POR REPOSITÓRIO ──────────────────────────────────────────
//
// Uma sessão aberta em `meu-app` que edita `~/work/khala/...` gravava a
// observação no projeto `meu-app` e SEM arquivo: `touchedFiles` descarta tudo que está fora
// do cwd. Agora cada repositório tocado vira um GRUPO, e as observações vão para o projeto
// do repositório dos arquivos que elas citam.
//
// Regras (a primeira linha é o caso de sempre, e ele não muda):
//   · o repo do cwd é o grupo "casa": projectId e caminhos IGUAIS aos de antes
//     (`resolveProjectId` + `touchedFiles` relativos ao cwd);
//   · outro repo vira um grupo com `projectIdForPath(raiz)` e caminhos relativos à raiz.
//     O `KHALA_PROJECT` NÃO vale para ele: o override nomeia o projeto da sessão, e aplicá-lo
//     ao outro repo o mandaria de volta para o projeto errado;
//   · no prompt, os arquivos do outro repo aparecem ABSOLUTOS — é assim que o modelo diz a
//     que repo cada observação pertence, sem uma segunda destilação;
//   · observação com arquivo de N repos vai para os N; sem arquivo nenhum, vai para a casa;
//   · o grupo `NO_REPO` (arquivo fora de qualquer repo e do cwd) não vira projeto: não há
//     raiz de onde tirar nome, e inventar um espalharia projetos-fantasma. Ele também não
//     entra no prompt — a observação sobre ele fica sem arquivo e cai na casa, como antes.

/** Os grupos da sessão: a casa primeiro, depois um por repositório de fora. */
function repoGroups({ jsonl, cwd, projectId, env, deps }) {
    const rootOf = deps.rootOf || files.findRepoRoot;
    // `findRepoRoot` começa do diretório do caminho dado — daí o filho fictício.
    const homeRoot = (cwd && rootOf(path.join(cwd, "_"))) || cwd;
    const home = { projectId, prefix: "", touched: files.touchedFiles(jsonl, cwd) };
    const byRepo = files.touchedFilesByRepo(jsonl, cwd, { rootOf });
    const foreign = Object.keys(byRepo)
        // A raiz da casa fica fora: o que está nela e fora do cwd segue descartado, como antes.
        .filter((root) => root !== files.NO_REPO && root !== homeRoot && root !== cwd)
        .map((root) => ({ projectId: foreignProjectId(root, env, deps), prefix: root, touched: byRepo[root] }))
        .filter((group) => group.projectId);
    return [home, ...foreign];
}

/** projectId de um repo de fora — sem o override da sessão (ver as regras acima). */
function foreignProjectId(root, env, deps) {
    if (deps.projectIdOf) return deps.projectIdOf(root);
    const { KHALA_PROJECT: _ignored, ...withoutOverride } = env || {};
    return projectIds.projectIdForPath(root, { env: withoutOverride, exec: deps.gitExec });
}

/** Os arquivos do grupo como o modelo os vê: relativos na casa, absolutos fora dela. */
function displayTouched(group) {
    if (!group.prefix) return group.touched;
    const show = (rel) => `${group.prefix}/${rel}`;
    return { read: group.touched.read.map(show), modified: group.touched.modified.map(show) };
}

/** A lista única de arquivos do prompt, juntando todos os grupos. */
function promptTouched(groups) {
    const shown = groups.map(displayTouched);
    return { read: shown.flatMap((t) => t.read), modified: shown.flatMap((t) => t.modified) };
}

/** Volta os caminhos exibidos (absolutos) para relativos à raiz do grupo. Não muta. */
function stripPrefix(observations, prefix) {
    if (!prefix) return observations;
    const cut = (list) => list && list.map((f) => f.slice(prefix.length + 1));
    return observations.map((obs) => ({
        ...obs,
        ...(obs.filesRead ? { filesRead: cut(obs.filesRead) } : {}),
        ...(obs.filesModified ? { filesModified: cut(obs.filesModified) } : {}),
    }));
}

function hasFiles(obs) {
    return Boolean((obs.filesRead && obs.filesRead.length) || (obs.filesModified && obs.filesModified.length));
}

/** Junta os arquivos de duas cópias da mesma observação (dois grupos, mesmo projeto). */
function mergeFiles(a, b) {
    const union = (x = [], y = []) => [...new Set([...x, ...y])];
    const filesRead = union(a.filesRead, b.filesRead);
    const filesModified = union(a.filesModified, b.filesModified);
    return { ...a, ...(filesRead.length ? { filesRead } : {}), ...(filesModified.length ? { filesModified } : {}) };
}

/**
 * Distribui as observações destiladas pelos projetos. Grupos com o MESMO projectId (dois
 * worktrees do mesmo repo, por exemplo) viram um envio só — senão a observação entraria duas vezes.
 * @returns {Array<{ projectId: string, observations: Array<object> }>} só projetos com observação
 */
function assignToRepos(distilled, groups) {
    const list = Array.isArray(distilled) ? distilled : [];
    const attached = groups.map((group) => stripPrefix(files.attachFiles(list, displayTouched(group)), group.prefix));
    const buckets = new Map(groups.map((group) => [group.projectId, new Map()]));
    list.forEach((_, i) => {
        const owners = groups.map((_group, k) => k).filter((k) => hasFiles(attached[k][i]));
        // Sem arquivo nenhum → o projeto do cwd (o comportamento de sempre).
        for (const k of owners.length ? owners : [0]) {
            const bucket = buckets.get(groups[k].projectId);
            bucket.set(i, bucket.has(i) ? mergeFiles(bucket.get(i), attached[k][i]) : attached[k][i]);
        }
    });
    return [...buckets]
        .filter(([, byIndex]) => byIndex.size > 0)
        .map(([id, byIndex]) => ({ projectId: id, observations: [...byIndex.values()] }));
}

/**
 * Envia cada lote; o que falha por rede/5xx vai para a fila local em vez de se perder.
 * A fila guarda só o payload — a API key e a URL ficam de fora.
 * @returns {Promise<number>} quantos lotes entraram ou ficaram guardados
 */
async function ingestBatches({ batches, auth, send, store, sessionId }) {
    let kept = 0;
    for (const batch of batches) {
        const payload = { ...batch, sessionId };
        const outcome = outcomeOf(await send({ ...auth, ...payload }));
        if (outcome === INGEST.ACCEPTED) kept += 1;
        else if (outcome === INGEST.RETRY && store.enqueueIngest(batch.projectId, payload, { owner: localStore.ownerOf(auth) })) kept += 1;
    }
    return kept;
}

// ── Sessão SEM arquivo: destilar só quando a pessoa registrou algo ─────────────────────
//
// Uma decisão tomada só na conversa ("a retenção passa a ser de 180 dias") não toca arquivo
// e se perdia. Mas destilar TODA sessão sem arquivo traria de volta o ruído de 16/10 (perguntas
// respondidas por grep virando "fato") e um `claude -p` por "oi". O filtro é barato, local e
// só olha o que a PESSOA escreveu (não o assistente, que repete as palavras da pergunta):
//   · alguma fala do usuário tem um marcador explícito de registro (pt-BR ou inglês), e
//   · o texto do usuário somado tem pelo menos MIN_CONVERSATION_CHARS — "ok, combinado"
//     sozinho não é decisão de ninguém.
// Sessão sem arquivo e sem marcador continua sem chamada nenhuma (custo zero).

// Piso de texto do usuário (soma das falas) para uma sessão sem arquivo valer destilação.
const MIN_CONVERSATION_CHARS = 60;

// Marcadores de "isto é para lembrar". Comparados sem acento e em minúsculas.
const REMEMBER_MARKERS = [
    /\bdecid/, // decidi, decidimos, decidido
    /\bdecis(ao|oes)\b/, // decisão, decisões
    /\bregistr(e|a|ar|em)\b/, // registre esta decisão
    /\bcombinad[oa]s?\b/, // fica combinado
    /\bcombinamos\b/,
    /\ba partir de agora\b/,
    /\bdaqui (pra|para) frente\b/,
    /\bpassa(m)? a ser\b/,
    /\bdecision\b/,
    /\bdecided\b/,
    /\bfrom now on\b/,
    /\bgoing forward\b/,
    /\bwe agreed\b/,
];

/** Normaliza para comparar: minúsculas, sem acento. */
function foldText(text) {
    return String(text || "")
        .normalize("NFD")
        .replace(/[̀-ͯ]/g, "")
        .toLowerCase();
}

/** As falas da PESSOA no transcript (.jsonl), só texto — tool_result e afins ficam de fora. */
function userUtterances(jsonl) {
    if (typeof jsonl !== "string") return [];
    return jsonl
        .split("\n")
        .map((line) => {
            try {
                const entry = JSON.parse(line);
                return entry && entry.type === "user" ? capture.textFromMessage(entry.message).trim() : "";
            } catch {
                return "";
            }
        })
        .filter((text) => text.length > 0);
}

/**
 * Uma sessão que não tocou arquivo vale destilação? Sim só quando a pessoa escreveu um
 * marcador de registro e o texto dela passa do piso (ver o bloco acima).
 * @param {string} jsonl
 * @returns {boolean}
 */
function conversationWorthDistilling(jsonl) {
    const said = userUtterances(jsonl);
    const total = said.reduce((sum, text) => sum + text.length, 0);
    if (total < MIN_CONVERSATION_CHARS) return false;
    return said.some((text) => {
        const folded = foldText(text);
        return REMEMBER_MARKERS.some((marker) => marker.test(folded));
    });
}

/** Tocou arquivo, ou registrou algo na conversa? Só então vale um `claude -p`. */
function sessionWorthDistilling(groups, jsonl) {
    return groups.some((group) => files.touchedAny(group.touched)) || conversationWorthDistilling(jsonl);
}

// Erros da sessão (recall de erro, hooks/error-recall.js): no máximo tantos vão ao prompt, os mais
// frequentes primeiro, e o exemplo de cada um é cortado — o destilador só precisa reconhecer o erro
// no transcript. Uma ocorrência só já vale: a próxima sessão que bater no mesmo erro busca na 1ª vez,
// então a correção desta sessão precisa estar registrada com a assinatura.
const MAX_SESSION_ERRORS = 5;
// Um erro SOZINHO só paga um `claude -p` quando se repetiu: com uma ocorrência basta um `grep` sem
// resultado (exit 1) para disparar destilação em toda sessão. Numa sessão que já vai ser destilada,
// o erro de uma ocorrência entra no prompt.
const ERROR_ALONE_WORTH_AT = 2;
const MAX_ERROR_SAMPLE_CHARS = 300;
const SIGNATURE_PATTERN = /^[0-9a-f]{16}$/;

/**
 * O texto normalizado de cada falha de ferramenta do transcript, por assinatura. É a mesma conta
 * do `error-recall.js` (`describeFailure` / `describeOutputFailure`), feita sobre os `tool_result` — assim o
 * estado da sessão não precisa guardar o texto. Linha torta é ignorada.
 * @param {string} jsonl
 * @returns {Map<string, string>} assinatura → erro normalizado
 */
function errorSamplesFromTranscript(jsonl) {
    const uses = new Map();
    const samples = new Map();
    for (const content of contentBlocks(jsonl)) {
        for (const block of content) collectFailure(block, uses, samples);
    }
    return samples;
}

/** Os arrays `message.content` de cada linha legível do transcript. */
function contentBlocks(jsonl) {
    const out = [];
    for (const line of String(jsonl || "").split("\n")) {
        try {
            const content = JSON.parse(line).message.content;
            if (Array.isArray(content)) out.push(content);
        } catch {
            // linha vazia ou torta: ignora
        }
    }
    return out;
}

/**
 * Guarda o `tool_use` e, num `tool_result`, a falha normalizada por assinatura: a do erro (com
 * `is_error`) ou a anunciada na saída de um Bash que saiu com 0 — as duas portas do recall.
 */
function collectFailure(block, uses, samples) {
    if (!block) return;
    if (block.type === "tool_use" && block.id) uses.set(block.id, block);
    if (block.type !== "tool_result") return;
    const use = uses.get(block.tool_use_id);
    if (!use) return;
    const text = typeof block.content === "string" ? block.content : "";
    const failure =
        block.is_error === true
            ? describeFailure({ tool_name: use.name, tool_input: use.input, error: text })
            : describeOutputFailure({ tool_name: use.name, tool_input: use.input, tool_response: { stdout: text } });
    if (failure && !samples.has(failure.signature)) samples.set(failure.signature, failure.normalized);
}

/**
 * Os erros de ferramenta desta sessão, os mais frequentes primeiro: as assinaturas vêm do estado que o
 * `error-recall.js` grava; o texto, do próprio transcript. Estado ausente ou ilegível → []. Nunca lança.
 * @param {string} sessionId
 * @param {{ loadErrorCounts?: Function }} [deps]
 * @param {string} [jsonl] - o transcript da sessão
 * @returns {Array<{ signature: string, tool: string, count: number, sample: string }>}
 */
function sessionErrors(sessionId, deps = {}, jsonl = "") {
    let counts;
    try {
        counts = (deps.loadErrorCounts || ((id) => sessionSeen.loadCounts(id, ERROR_STATE_KIND)))(sessionId) || {};
    } catch {
        return [];
    }
    const seen = Object.entries(counts)
        .filter(([signature, entry]) => SIGNATURE_PATTERN.test(signature) && entry && entry.count >= 1)
        .sort(([, a], [, b]) => b.count - a.count)
        .slice(0, MAX_SESSION_ERRORS);
    if (seen.length === 0) return [];
    const samples = errorSamplesFromTranscript(jsonl);
    return seen.map(([signature, entry]) => ({
        signature,
        tool: String(entry.tool || "tool"),
        count: Number(entry.count) || 1,
        sample: String(samples.get(signature) || "").slice(0, MAX_ERROR_SAMPLE_CHARS),
    }));
}

/** O bloco do prompt com os erros da sessão; vazio quando não houve nenhum. */
function errorsPromptBlock(errors) {
    if (errors.length === 0) return "";
    return [
        "",
        "",
        "Erros de ferramenta desta sessão (assinatura → erro sem caminho, linha nem horário):",
        ...errors.map((e) => `- ${ERROR_CONCEPT_PREFIX}${e.signature} (${e.tool})${e.sample ? ` → ${e.sample}` : ""}`),
        'Se a sessão RESOLVEU algum deles, registre uma observação "bugfix" com a causa e a correção,',
        `ponha o erro em "facts" e a assinatura em "concepts" (ex.: ["${ERROR_CONCEPT_PREFIX}<assinatura>"]). Erro que`,
        'não foi resolvido não vira observação.',
    ].join("\n");
}

/**
 * Deixa em `concepts` só as assinaturas dos erros que de fato aconteceram nesta sessão — o modelo não pode
 * inventar uma (ela seria a chave errada para a próxima busca). Sem nenhuma, remove o campo.
 * @param {Array<object>} observations
 * @param {Array<{ signature: string }>} errors
 * @returns {Array<object>}
 */
function keepKnownConcepts(observations, errors) {
    const allowed = new Set(errors.map((e) => `${ERROR_CONCEPT_PREFIX}${e.signature}`));
    return (Array.isArray(observations) ? observations : []).map((obs) => {
        const { concepts, ...rest } = obs || {};
        const kept = Array.isArray(concepts) ? concepts.filter((c) => allowed.has(c)) : [];
        return kept.length ? { ...rest, concepts: kept } : rest;
    });
}

// Onde o Claude Code guarda os transcripts dos subagentes: `<sessão>/subagents/agent-*.jsonl`,
// ao lado do `<sessão>.jsonl` do agente principal.
const SUBAGENT_DIR = "subagents";
const SUBAGENT_FILE = /^agent-.*\.jsonl$/;
// Teto por transcript de subagente: acima disso, ler a lista de arquivos custaria mais que vale.
const MAX_SUBAGENT_BYTES = 8 * 1024 * 1024;
// The main transcript is read up to its last 32 MB: a long session must not load a file of
// hundreds of megabytes into the hook. The distillation itself uses far less (see
// MAX_TRANSCRIPT_CHARS in session-capture.js); the rest feeds the touched-file list.
const MAX_TRANSCRIPT_BYTES = 32 * 1024 * 1024;

/**
 * The last `maxBytes` of a JSONL file, starting at a whole line. A smaller file is read whole.
 * @param {string} file
 * @param {number} [maxBytes=MAX_TRANSCRIPT_BYTES]
 * @param {typeof fs} [fsImpl=fs]
 * @returns {string}
 */
function readTail(file, maxBytes = MAX_TRANSCRIPT_BYTES, fsImpl = fs) {
    return readTranscriptFrom(file, 0, { maxBytes, fsImpl }).text;
}

/**
 * The transcript from byte `fromByte` on (where the previous distillation of this session
 * stopped), at most its last `maxBytes`, starting at a whole line. A file shorter than
 * `fromByte` was replaced: it is read from the start.
 * @param {string} file
 * @param {number} fromByte
 * @param {{ maxBytes?: number, fsImpl?: typeof fs }} [opts]
 * @returns {{ text: string, size: number }} `size` is the file size this read covers up to
 */
function readTranscriptFrom(file, fromByte, { maxBytes = MAX_TRANSCRIPT_BYTES, fsImpl = fs } = {}) {
    const size = fsImpl.statSync(file).size;
    const from = Number.isInteger(fromByte) && fromByte > 0 && fromByte <= size ? fromByte : 0;
    const start = Math.max(from, size - maxBytes);
    if (start === 0) {
        // The file may grow between the stat and the read: the offset is what was actually read.
        const whole = fsImpl.readFileSync(file);
        return { text: whole.toString("utf8"), size: whole.length };
    }
    const length = size - start;
    const fd = fsImpl.openSync(file, "r");
    try {
        const buffer = Buffer.alloc(length);
        const read = fsImpl.readSync(fd, buffer, 0, length, start);
        const text = buffer.subarray(0, read).toString("utf8");
        const end = start + read;
        // Starting where the last distillation stopped is a line boundary; a cut for size is not.
        if (start === from) return { text, size: end };
        const firstBreak = text.indexOf("\n");
        return { text: firstBreak === -1 ? "" : text.slice(firstBreak + 1), size: end };
    } finally {
        fsImpl.closeSync(fd);
    }
}

// Session state kind that remembers how far each session's transcript was already distilled.
const DISTILLED_KIND = "distilled";

/** The byte offset this session was already distilled up to (0 when never). */
function distilledOffset(sessionId, deps = {}) {
    const offset = sessionSeen.loadCounts(sessionId, DISTILLED_KIND, deps.seenOpts || {}).transcript;
    return offset && Number.isInteger(offset.bytes) ? offset.bytes : 0;
}

/** Records that this session's transcript was distilled up to `bytes`. Never throws. */
function recordDistilled(sessionId, bytes, deps = {}) {
    if (!sessionId || !Number.isInteger(bytes)) return;
    sessionSeen.bumpCount(sessionId, DISTILLED_KIND, "transcript", { bytes }, deps.seenOpts || {});
}

/**
 * Os transcripts dos subagentes desta sessão. Servem só para a LISTA de arquivos tocados: o
 * subagente de exploração é quem mais lê arquivo, e sem isto a memória nunca cobria o que ele
 * leu (o portão de leitura não tinha o que oferecer). A conversa destilada continua sendo a do
 * agente principal — o que o subagente concluiu chega lá pela resposta dele.
 * Pasta ausente ou arquivo ilegível → ignora; nunca lança.
 * @param {string} transcriptPath - o `.jsonl` do agente principal
 * @param {{ readdir?: Function, readFile?: Function }} [deps]
 * @returns {string[]} o conteúdo de cada transcript de subagente
 */
function subagentTranscripts(transcriptPath, deps = {}) {
    const readdir = deps.readdir || fs.readdirSync;
    const readFile = deps.readFile || ((p) => fs.readFileSync(p, "utf8"));
    const stat = deps.stat || fs.statSync;
    const dir = path.join(path.dirname(transcriptPath), path.basename(transcriptPath, ".jsonl"), SUBAGENT_DIR);
    let names;
    try {
        names = readdir(dir);
    } catch {
        return [];
    }
    const contents = [];
    for (const name of names.filter((n) => SUBAGENT_FILE.test(n))) {
        try {
            const file = path.join(dir, name);
            if (stat(file).size > MAX_SUBAGENT_BYTES) continue;
            contents.push(readFile(file));
        } catch {
            // arquivo ilegível: segue com os outros
        }
    }
    return contents;
}

/**
 * Fluxo do hook: lê o evento, extrai o transcript, destila LOCAL e envia o resultado.
 * Sem destilação utilizável, delega ao `session-capture` (transcript cru → LLM do
 * servidor), preservando o comportamento de quem não tem assinatura.
 * @param {object} [env=process.env]
 * @param {object} [deps] - `input`, `readFile`, `exec`, `postIngest`, `fallback`, `store` (teste)
 * @returns {Promise<void>}
 */
async function run(env = process.env, deps = {}) {
    if (capture.isInsideDistill(env)) return undefined;
    const auth = capture.resolveAuth(env);
    // Transcripts are read up to their last MAX_TRANSCRIPT_BYTES (also on the fallback path).
    const readFile = deps.readFile || ((p) => readTail(p));
    const fallback = deps.fallback || capture.run;

    let processed;
    let sessionId;
    try {
        const raw = typeof deps.input === "string" ? deps.input : await capture.readStdin(process.stdin);
        const event = raw ? JSON.parse(raw) : null;
        if (!event || !event.transcript_path) return fallback(env, { input: raw, readFile });
        sessionId = event.session_id;

        // PreCompact and SessionEnd both distill: the second one only reads what came after the
        // first, or the same conversation would be ingested twice.
        const { text: jsonl, size } = deps.readFile
            ? { text: readFile(event.transcript_path), size: undefined }
            : readTranscriptFrom(event.transcript_path, distilledOffset(event.session_id, deps));
        const transcript = capture.extractTranscript(jsonl);
        if (!transcript) return;
        // From here on every path ends the work for this part of the transcript (sent, queued,
        // handed to the server fallback or found not worth keeping). Only a throw leaves it to retry.
        processed = size;
        // The server fallback reads the transcript itself: hand it the same new part, not the file.
        const readNew = (file) => (file === event.transcript_path ? jsonl : readFile(file));
        // The fallback swallows its own failures: the part counts as done only when it delivered,
        // or the next run (SessionEnd after PreCompact) would skip a part the server never got.
        const handOff = async () => {
            if ((await fallback(env, { input: raw, readFile: readNew })) !== true) processed = undefined;
        };

        const cwd = files.projectRoot(event, env);
        const projectId = capture.resolveProjectId(cwd, env);
        if (!projectId || !auth) return await handOff();

        // Os arquivos que a sessão tocou, POR REPOSITÓRIO: o modelo atribui cada observation
        // a alguns deles, e `attachFiles` descarta qualquer caminho fora da lista (é a chave
        // do portão de leitura).
        const withSubagents = [jsonl, ...subagentTranscripts(event.transcript_path, { readdir: deps.readdir, readFile, stat: deps.stat })].join("\n");
        const groups = repoGroups({ jsonl: withSubagents, cwd, projectId, env, deps });
        const send = deps.postIngest || postIngest;
        const store = deps.store || localStore;
        // O que a API não aceitou da última vez sai ANTES — a fila mantém a ordem das sessões.
        await drainPending({ store, projectIds: groups.map((group) => group.projectId), auth, send });
        // Sessão que não leu nem editou arquivo nenhum (uma pergunta respondida por grep) não
        // vira memória: medido em 16/10, cada uma gerava 1–2 observações quase iguais, e uma
        // resposta ambígua ("40") virou "fato" que realimentou as respostas seguintes.
        // EXCETO quando a pessoa registrou algo na conversa (ver `conversationWorthDistilling`):
        // o benchmark de 20/10 perdeu uma decisão de retenção que nunca encostou em arquivo.
        // Só o agente PRINCIPAL decide se vale destilar: o que um subagente leu amplia a lista
        // de arquivos, mas sozinho não paga um `claude -p` (não medido).
        // Um erro que se repetiu também vale: é ele que o recall de erro precisa achar depois.
        const errors = sessionErrors(event.session_id, deps, jsonl);
        const errorAloneWorth = errors.some((e) => e.count >= ERROR_ALONE_WORTH_AT);
        if (!sessionWorthDistilling(repoGroups({ jsonl, cwd, projectId, env, deps }), jsonl) && !errorAloneWorth) return undefined;
        // UMA destilação para a sessão inteira, não uma por repositório: cada `claude -p` custa.
        const filesBlock = files.filesPromptBlock(promptTouched(groups));
        const errorsBlock = errorsPromptBlock(errors);
        const local = (deps.distill || distillLocally)({ transcript, env, exec: deps.exec, filesBlock, errorsBlock });
        // A destilação falhou (sem CLI, sem assinatura, timeout) → caminho antigo (LLM do servidor).
        if (!Array.isArray(local)) return await handOff();
        // Rodou e não achou nada durável: a transcrição não sai da máquina.
        if (local.length === 0) return undefined;
        const batches = assignToRepos(keepKnownConcepts(local, errors), groups);
        if (batches.length === 0) return await handOff();

        const kept = await ingestBatches({ batches, auth, send, store, sessionId: event.session_id });
        // Fallback só quando NADA entrou nem ficou guardado: se um repo aceitou (ou foi para a
        // fila), reenviar o transcript cru ao projeto do cwd duplicaria o que já foi gravado.
        if (kept === 0) return await handOff();
    } catch {
        // Silêncio: o fim da sessão nunca pode quebrar por causa da memória.
        processed = undefined;
    } finally {
        if (processed !== undefined) recordDistilled(sessionId, processed, deps);
    }
    return undefined;
}

module.exports = {
    errorSamplesFromTranscript,
    sessionErrors,
    errorsPromptBlock,
    keepKnownConcepts,
    subagentTranscripts,
    MAX_SUBAGENT_BYTES,
    MAX_TRANSCRIPT_BYTES,
    readTail,
    readTranscriptFrom,
    distilledOffset,
    dispatch,
    readEventFile,
    resolveClaudeBinary,
    buildChildEnv,
    parseObservations,
    parseDistillation,
    distillLocally,
    postIngest,
    outcomeOfStatus,
    INGEST,
    run,
    conversationWorthDistilling,
    MIN_CONVERSATION_CHARS,
    PROMPT,
};

/**
 * O HOOK SÓ DESPACHA — quem destila é um processo DESTACADO.
 *
 * O Claude Code dá ao SessionEnd 1,5 s por padrão (`CLAUDE_CODE_SESSIONEND_HOOKS_TIMEOUT_MS`)
 * e mata o hook depois. A destilação leva ~25 s (um `claude -p`): ela NUNCA terminava, e a
 * memória do fim de sessão não era gravada. Medido em 16/10/2026: a mesma sessão, com o limite
 * em 90 s, gravou a observação; com o padrão, nada.
 *
 * O hook grava o evento num arquivo temporário, dispara `node session-distill.js` destacado
 * (`KHALA_DISTILL_WORKER=1`) e volta na hora. O processo destacado sobrevive ao fim do Claude
 * Code e faz o trabalho de sempre (`run`). É o desenho do claude-mem: o hook enfileira, outro
 * processo trabalha.
 * @param {string} raw - o evento cru do hook
 * @param {object} [deps] - `spawn`, `writeFile`, `tmpDir` (teste)
 * @returns {(string|null)} o arquivo do evento, ou null quando não despachou
 */
function dispatch(raw, deps = {}) {
    if (!raw) return null;
    // `wx`: never follow or overwrite a file someone else planted under the same name.
    const writeFile = deps.writeFile || ((p, text) => fs.writeFileSync(p, text, { encoding: "utf8", mode: 0o600, flag: "wx" }));
    const dir = deps.tmpDir || ensurePrivateTmpDir();
    const file = path.join(dir, `${DISTILL_EVENT_PREFIX}${process.pid}-${Date.now()}.json`);
    writeFile(file, raw);
    const child = (deps.spawn || spawn)(process.execPath, [__filename], {
        detached: true,
        stdio: "ignore",
        env: { ...process.env, KHALA_DISTILL_WORKER: "1", KHALA_DISTILL_EVENT_FILE: file },
    });
    if (child && typeof child.unref === "function") child.unref();
    return file;
}

/**
 * True when `file` is an event file this hook could have written: directly inside the private
 * scratch directory, with the distill prefix. The worker reads and then deletes the file, so it
 * must never act on any other path.
 */
function isEventFile(file, dir = privateTmpDir()) {
    if (typeof file !== "string" || !file) return false;
    const resolved = path.resolve(file);
    return path.dirname(resolved) === path.resolve(dir) && path.basename(resolved).startsWith(DISTILL_EVENT_PREFIX);
}

/** O processo destacado lê o evento do arquivo (e o apaga). */
function readEventFile(file, deps = {}) {
    if (!isEventFile(file, deps.tmpDir)) return "";
    const readFile = deps.readFile || ((p) => fs.readFileSync(p, "utf8"));
    const remove = deps.remove || ((p) => fs.rmSync(p, { force: true }));
    try {
        return readFile(file);
    } finally {
        try {
            remove(file);
        } catch {
            // arquivo já sumiu: nada a fazer
        }
    }
}

// Execução direta (o Claude Code roda `node hooks/session-distill.js`). O fallback de
// .env é o mesmo do session-capture: hooks não recebem o ambiente do repo.
if (require.main === module) {
    // The worker inherits the credential the hook already resolved: resolving again over the
    // mutated environment could pair a key with a URL from another source.
    if (process.env.KHALA_DISTILL_WORKER !== "1") capture.loadEnvFallback(process.env);
    if (capture.isInsideDistill(process.env)) {
        // Sessão-filha do próprio destilador: nada (trava de recursão).
    } else if (process.env.KHALA_DISTILL_WORKER === "1") {
        // Processo destacado: faz o trabalho, sem prazo do Claude Code.
        let input = "";
        try {
            input = readEventFile(process.env.KHALA_DISTILL_EVENT_FILE);
        } catch {
            input = "";
        }
        if (input) run(process.env, { input });
    } else {
        // Hook: só despacha e volta — o SessionEnd tem 1,5 s.
        capture.readStdin(process.stdin).then((raw) => dispatch(raw)).catch(() => undefined);
    }
}
