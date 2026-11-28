#!/usr/bin/env node
"use strict";

// Hook SessionStart do Claude Code — a "superfície de consumo" da memória do Khala.
// Ao abrir uma sessão neste repo, chama GET /context/session-start no backend e
// imprime no stdout um DIGEST em pt-BR (Brasil): um resumo do que foi carregado (para a
// pessoa) e, só se `KHALA_SESSION_CONTEXT` pedir (`compact`/`full`), as observations recentes
// para o modelo. Por padrão (`none`) nada entra no prompt — ver `hookOutput`.
//
// Princípios:
//   - Zero dependência externa: usa o `fetch` global do Node 20.
//   - FALHA EM SILÊNCIO: serviço fora do ar, sem token, timeout ou 4xx/5xx → não
//     imprime nada e sai com 0. NUNCA quebra o início da sessão.
//   - Formato Brasil: milhar com ponto (Intl 'pt-BR'), data por extenso, hora 24h.
//   - NUNCA loga o token.

const envFallback = require("./env-fallback");
const { isInsideDistill, resolveProjectId, readStdin } = require("./session-capture");
const barState = require("./bar-state");
const { projectRoot } = require("./session-files");
const { classifyFreshness, FRESH, STALE } = require("./freshness");
const localStore = require("./local-store");

const { DEFAULT_URL } = require("./default-url");
const { cleanLine, cleanList } = require("./sanitize");
const privateTmp = require("./private-tmp");
const REQUEST_TIMEOUT_MS = 4000;

// Fuso do Brasil para exibir data/hora (o backend guarda tudo em UTC/ISO).
const TIME_ZONE = "America/Sao_Paulo";

// Metadados de apresentação por tipo REAL de observation (bate 1:1 com
// OBSERVATION_TYPES da API). Cada tipo tem um glifo
// (leitura visual rápida na timeline) e um rótulo pt-BR por extenso (clareza).
// Puramente visual — o backend guarda só o `type` cru; a legenda vive aqui.
// A ORDEM das chaves é a ordem canônica usada na legenda.
const TYPE_META = Object.freeze({
    feature: { glyph: "◆", label: "Feature" },
    bugfix: { glyph: "●", label: "Correção" },
    refactor: { glyph: "↻", label: "Refatoração" },
    change: { glyph: "✓", label: "Mudança" },
    security: { glyph: "⚠", label: "Segurança" },
    decision: { glyph: "⚖", label: "Decisão" },
    discovery: { glyph: "○", label: "Descoberta" },
});

// Fallback para um `type` que o backend passe a produzir e o hook ainda não conheça
// (nunca inventa rótulo: usa o próprio valor cru). Mantém o digest robusto.
const DEFAULT_TYPE_META = Object.freeze({ glyph: "•", label: "Outro" });

// Prefixo do sub-cabeçalho de projeto (agrupamento dentro de cada data).
const PROJECT_BULLET = "▸";

const numberFmt = new Intl.NumberFormat("pt-BR");
const dateFmt = new Intl.DateTimeFormat("pt-BR", {
    day: "numeric",
    month: "long",
    year: "numeric",
    timeZone: TIME_ZONE,
});
const timeFmt = new Intl.DateTimeFormat("pt-BR", {
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
    timeZone: TIME_ZONE,
});

/** Milhar em pt-BR: 169821 → "169.821". Entrada inválida → "0". */
function formatNumber(value) {
    const n = Number(value);
    return numberFmt.format(Number.isFinite(n) ? n : 0);
}

/** Data por extenso pt-BR: "2026-07-17T12:30:00Z" → "17 de julho de 2026". */
function formatDateLong(iso) {
    const date = new Date(iso);
    if (Number.isNaN(date.getTime())) return "";
    return dateFmt.format(date);
}

/** Hora 24h pt-BR: "2026-07-17T12:30:00Z" → "09:30" (fuso do Brasil). */
function formatTime(iso) {
    const date = new Date(iso);
    if (Number.isNaN(date.getTime())) return "";
    return timeFmt.format(date);
}

/** Metadados (glifo + rótulo) de um tipo, com fallback para tipo desconhecido. */
function typeMeta(type) {
    if (Object.prototype.hasOwnProperty.call(TYPE_META, type)) return TYPE_META[type];
    // Tipo desconhecido: glifo neutro + o próprio valor cru como rótulo (não inventa).
    return type ? { glyph: DEFAULT_TYPE_META.glyph, label: String(type) } : DEFAULT_TYPE_META;
}

/** Glifo da observation conforme o tipo REAL (◆ feature, ● bugfix, ⚠ security, …). */
function markerFor(type) {
    return typeMeta(type).glyph;
}

/** Rótulo pt-BR por extenso do tipo (ex.: "bugfix" → "Correção"). */
function typeLabel(type) {
    return typeMeta(type).label;
}

/**
 * Monta a linha de legenda com os tipos REALMENTE presentes na timeline, em ordem
 * canônica (a de TYPE_META), tipos desconhecidos ao fim. Só mostra o que aparece —
 * legenda enxuta, não um dicionário de tipos ausentes. Vazio → string vazia.
 * @param {string[]} presentTypes - tipos distintos vistos na timeline
 * @returns {string}
 */
function buildLegend(presentTypes) {
    const present = new Set(presentTypes);
    const known = Object.keys(TYPE_META).filter((type) => present.has(type));
    const unknown = presentTypes.filter((type) => !Object.prototype.hasOwnProperty.call(TYPE_META, type));
    const ordered = [...known, ...unknown];
    if (ordered.length === 0) return "";
    const entries = ordered.map((type) => `${markerFor(type)} ${typeLabel(type)}`);
    return `Legenda: ${entries.join(" · ")}`;
}

// Contrato do GET /context/session-start. Desde a 0.4.8 do plugin as chaves são em inglês
// (`observations`, `type`, `title`, `projectId`, `files`, `sessionId`, `request`). A API
// anterior, e a cópia local gravada por um hook anterior em ~/.khala, usam as chaves em
// português (`observacoes`, `tipo`, `titulo`, `projeto`, `arquivos`, `sessao`, `pedido`).
// O hook lê as duas e trabalha só com a forma em inglês daqui para dentro.
const LEGACY_DIGEST_KEY = "observacoes";
// Caps for API text shown per observation (characters).
const TYPE_MAX = 40;
const TITLE_MAX = 200;
const FILE_MAX = 300;
const LEGACY_FIELDS = Object.freeze({
    type: "tipo",
    title: "titulo",
    projectId: "projeto",
    files: "arquivos",
    sessionId: "sessao",
    request: "pedido",
});

/** Uma observação do digest na forma em inglês, venha ela na forma nova ou na antiga. */
function toObservation(raw) {
    if (!raw || typeof raw !== "object") return null;
    const pick = (field) => (raw[field] !== undefined ? raw[field] : raw[LEGACY_FIELDS[field]]);
    // Every text field is written by other sessions: clean it before it reaches the screen or the model.
    const text = (field, max) => {
        const value = pick(field);
        return value === undefined || value === null ? value : cleanLine(value, max);
    };
    return {
        id: raw.id,
        type: text("type", TYPE_MAX),
        title: text("title", TITLE_MAX),
        projectId: text("projectId", TITLE_MAX),
        createdAt: raw.createdAt,
        tokens: raw.tokens,
        files: Array.isArray(pick("files")) ? cleanList(pick("files"), FILE_MAX) : pick("files"),
        sessionId: pick("sessionId"),
        request: text("request", TITLE_MAX),
    };
}

/** As observações de uma lista crua (forma nova ou antiga), sem itens inválidos. */
function toObservations(list) {
    return Array.isArray(list) ? list.map(toObservation).filter(Boolean) : [];
}

/** O corpo É um digest? Reconhece pela timeline, na chave nova ou na antiga. */
function isDigest(body) {
    return (
        Boolean(body) &&
        typeof body === "object" &&
        (Array.isArray(body.observations) || Array.isArray(body[LEGACY_DIGEST_KEY]))
    );
}

/** Normaliza o corpo da resposta (o gateway pode ou não envelopar em `data`) para `{ observations }`. */
function unwrapDigest(payload) {
    if (!payload || typeof payload !== "object") return null;
    const body = isDigest(payload) ? payload : isDigest(payload.data) ? payload.data : null;
    if (!body) return null;
    const list = Array.isArray(body.observations) ? body.observations : body[LEGACY_DIGEST_KEY];
    return { observations: toObservations(list) };
}

/**
 * Agrupa itens por uma chave, PRESERVANDO a ordem de primeira aparição das chaves
 * e a ordem dos itens dentro de cada grupo (estável). Devolve `[[chave, itens], …]`.
 */
function groupInOrder(items, keyOf) {
    const groups = new Map();
    items.forEach((item) => {
        const key = keyOf(item);
        if (!groups.has(key)) groups.set(key, []);
        groups.get(key).push(item);
    });
    return [...groups.entries()];
}

// A conta de tokens do resumo: medido em 18/10/2026, o contexto de 2.527 caracteres custou
// ~720 tokens (pt-BR com glifos rende ~3,5 caracteres por token, não os 4 do inglês).
const CHARS_PER_TOKEN = 3.5;

// Largura da coluna de rótulos do resumo ("Carregado" é o maior).
const SUMMARY_LABEL_WIDTH = 9;

// Cores ANSI do resumo — o console do Claude Code as pinta no `systemMessage` (o claude-mem faz
// o mesmo). Só o resumo da pessoa é colorido: o `additionalContext` vai ao modelo e fica limpo.
const ANSI = {
    reset: "\x1b[0m",
    bold: "\x1b[1m",
    dim: "\x1b[2m",
    cyan: "\x1b[36m",
    green: "\x1b[32m",
    yellow: "\x1b[33m",
    gray: "\x1b[90m",
};

/** Pintor do resumo; sem cor (NO_COLOR, ou o texto do modelo), devolve o texto intacto. */
const painter = (color) => (codes, text) => (color ? `${codes}${text}${ANSI.reset}` : text);
const PLAIN = painter(false);

// Largura da régua sob o cabeçalho do console (a mesma do claude-mem).
const RULE_WIDTH = 60;

/** Uma linha do resumo: rótulo alinhado (esmaecido) + valor. */
const summaryLine = (paint, label, value) => `${paint(ANSI.dim, label.padEnd(SUMMARY_LABEL_WIDTH))}  ${value}`;

/** Projetos por número de observações, do maior para o menor: "khala 10 · meu-app 5". */
function formatProjects(observations) {
    return groupInOrder(observations, (obs) => obs.projectId || "sem projeto")
        .map(([project, items]) => [project, items.length])
        .sort((a, b) => b[1] - a[1])
        .map(([project, count]) => `${project} ${count}`)
        .join(" · ");
}

/** Data e hora curtas pt-BR: "19/10/2026 16:18" (fuso do Brasil). */
const stampDateFmt = new Intl.DateTimeFormat("pt-BR", { day: "2-digit", month: "2-digit", year: "numeric", timeZone: TIME_ZONE });
function formatStamp(date) {
    return `${stampDateFmt.format(date)} ${timeFmt.format(date)}`;
}

/** O arquivo que encabeça a observação ("" sem arquivo) e quantos outros ela cita. */
function fileHead(obs) {
    const files = Array.isArray(obs.files) ? obs.files : [];
    return { head: files[0] || "", more: Math.max(files.length - 1, 0) };
}

/** Linha de uma observação: número, hora (só quando muda), glifo, rótulo, título e custo. */
function itemLine(obs, ctx) {
    const time = formatTime(obs.createdAt);
    const shownTime = time === ctx.lastTime ? " ".repeat(time.length) : ctx.paint(ANSI.dim, time);
    ctx.lastTime = time;
    const kind = ctx.paint(ANSI.yellow, `${markerFor(obs.type)} ${typeLabel(obs.type).padEnd(ctx.labelWidth)}`);
    const cost = ctx.showTokens && obs.tokens ? `  ${ctx.paint(ANSI.dim, `(~${formatNumber(obs.tokens)}t)`)}` : "";
    // Marcador discreto: algum arquivo citado mudou depois (ou sumiu) — o modelo não recebeu este item.
    const stale = ctx.stale.has(obs) ? `  ${ctx.paint(ANSI.dim, "desatualizada")}` : "";
    return `${ctx.indent}#${String(ctx.index).padEnd(ctx.indexWidth)} ${shownTime}  ${kind}  ${obs.title || "(sem título)"}${cost}${stale}`;
}

/** Cabeçalho de sessão (o pedido) quando ela muda — a linha `#S` do claude-mem. */
function sessionLines(obs, ctx) {
    const key = obs.sessionId || obs.request || "";
    if (!obs.request || key === ctx.lastSession) return [];
    ctx.lastSession = key;
    ctx.lastFile = null;
    return [`    ${ctx.paint(ANSI.yellow, `» ${obs.request}`)}`];
}

/** Cabeçalho de arquivo quando ele muda (só em projeto que tem arquivos). */
function fileLines(obs, ctx, withFiles) {
    if (!withFiles) return [];
    const { head, more } = fileHead(obs);
    if (head === ctx.lastFile) return [];
    ctx.lastFile = head;
    const extra = more > 0 ? ` +${more}` : "";
    return [`${ctx.fileIndent}${ctx.paint(ANSI.dim, `${head || "geral"}${extra}`)}`];
}

/** As linhas de um projeto dentro de uma data. */
function projectLines(project, items, ctx) {
    const withFiles = items.some((obs) => fileHead(obs).head);
    const lines = [`  ${ctx.paint(ANSI.bold, `${PROJECT_BULLET} ${project || "sem projeto"}`)}`];
    items.forEach((obs) => {
        const inSession = Boolean(obs.request);
        ctx.fileIndent = inSession ? "      " : "    ";
        ctx.indent = ctx.fileIndent + (withFiles ? "  " : "");
        ctx.index += 1;
        lines.push(...sessionLines(obs, ctx), ...fileLines(obs, ctx, withFiles), itemLine(obs, ctx));
    });
    return lines;
}

/**
 * A timeline (legenda + data → projeto → pedido da sessão → arquivo → itens); "" quando
 * vazia. A mesma função serve ao modelo (sem cor, sem custo por item) e à pessoa.
 * @param {Array} items
 * @param {{ paint?: Function, showTokens?: boolean, stale?: Set<object> }} [options] - `stale`: itens a marcar como desatualizados
 * @returns {string}
 */
function formatTimeline(items, { paint = PLAIN, showTokens = false, stale = new Set() } = {}) {
    const observations = Array.isArray(items) ? items : [];
    if (observations.length === 0) return "";
    const presentTypes = groupInOrder(observations, (obs) => obs.type).map(([type]) => type);
    const legend = buildLegend(presentTypes);
    const lines = legend ? [paint(ANSI.dim, legend)] : [];
    // Alinha os rótulos de tipo pela maior largura presente (timeline "colunada").
    const labelWidth = presentTypes.reduce((max, type) => Math.max(max, typeLabel(type).length), 0);
    // Os números também alinham: com 18 itens, "#1 " ganha um espaço para casar com "#10".
    const indexWidth = String(observations.length).length;
    const ctx = { paint, showTokens, stale, labelWidth, indexWidth, index: 0, lastTime: null, lastSession: null, lastFile: null };

    groupInOrder(observations, (obs) => formatDateLong(obs.createdAt)).forEach(([dateLabel, dateItems]) => {
        if (lines.length > 0) lines.push("");
        lines.push(paint(ANSI.bold + ANSI.cyan, dateLabel));
        ctx.lastTime = null;
        groupInOrder(dateItems, (obs) => obs.projectId || "").forEach(([projectId, projItems]) => {
            ctx.lastSession = null;
            ctx.lastFile = null;
            lines.push(...projectLines(projectId, projItems, ctx));
        });
    });
    return lines.join("\n");
}

/**
 * O resumo que a PESSOA vê no console — do PROJETO onde a sessão abriu, no nível do
 * claude-mem: cabeçalho, como buscar mais, e a timeline inteira com o pedido de cada sessão,
 * os arquivos e o custo de ler cada observação. Só fatos medidos.
 *
 * Até 19/10/2026 ele dizia "Sua economia: 971.800 tokens (58% de redução por reuso)" e somava
 * o time inteiro. A economia era 600 tokens FIXOS por fonte devolvida, nunca medida; o
 * "investimento" era o que o Khala ENTREGOU (um custo); e o benchmark de 16 a 18/10 não achou
 * economia nenhuma. Um número que a nossa própria medição desmente não volta para a tela.
 * @param {Array} observations
 * @param {number} injectedChars - tamanho do contexto que vai para o modelo
 * @param {string} [projectId] - o projeto da sessão; vazio = memória do time
 * @param {{ color?: boolean, now?: Date, freshness?: { statuses: Map, counts: object } }} [options] - `color: false`
 *   quando o ambiente pede NO_COLOR; `freshness` = o resultado de `classifyFreshness` (contagens medidas)
 * @returns {string}
 */
function formatSummary(observations, injectedChars, projectId, { color = true, now = new Date(), freshness, offline } = {}) {
    const paint = painter(color);
    const items = Array.isArray(observations) ? observations : [];
    const scope = projectId ? `[${projectId}]` : "[time]";
    const header = [
        paint(ANSI.bold + ANSI.cyan, `${scope} memória do Khala · ${formatStamp(now)}`),
        paint(ANSI.gray, "─".repeat(RULE_WIDTH)),
    ];
    // API fora: a pessoa precisa saber que o que vê é a cópia guardada, e de quando.
    if (offline && offline.savedAt) {
        header.push(paint(ANSI.yellow, `Khala fora do ar · cópia local de ${formatDateLong(offline.savedAt)}, ${formatTime(offline.savedAt)}`));
    }
    if (items.length === 0) {
        const where = projectId ? "neste projeto" : "no time";
        return [...header, paint(ANSI.dim, `Ainda sem observações ${where} — elas nascem das sessões que mexem em arquivo.`)].join("\n");
    }
    const count = paint(ANSI.bold, `${formatNumber(items.length)} ${items.length === 1 ? "observação" : "observações"}`);
    // Modo `none`: nada foi ao modelo — diz isso, em vez de estimar tokens de um texto que não existe.
    const cost =
        injectedChars > 0
            ? paint(ANSI.green, `~${formatNumber(Math.ceil(injectedChars / CHARS_PER_TOKEN))} tokens no contexto`)
            : paint(ANSI.dim, "nada no contexto do modelo");
    const lines = [...header, summaryLine(paint, "Carregado", [count, ...freshnessCounts(freshness), cost].join(" · "))];
    // Sem projeto (sessão fora de um repo), a lista mistura projetos — aí vale dizer quais.
    if (!projectId) lines.push(summaryLine(paint, "Projetos", formatProjects(items)));
    lines.push(
        summaryLine(paint, "Buscar", paint(ANSI.dim, "peça ao Claude para procurar na memória (search_memory)")),
        "",
        formatTimeline(items, { paint, showTokens: true, stale: staleSet(freshness) })
    );
    return lines.join("\n");
}

// Fora do terminal (app desktop, celular espelhando a sessão, extensões) cada linha do
// `systemMessage` vira um balão "SessionStart says:" — régua, colunas e timeline viram ruído.
// Lá o resumo cabe em duas linhas. Só `cli` (ou nada, hook rodado à mão) é terminal.
const TERMINAL_ENTRYPOINTS = new Set(["", "cli"]);

// Quantos títulos recentes o resumo do app mostra, e até que tamanho cada um.
const APP_RECENT_ITEMS = 3;
const APP_TITLE_MAX = 60;

/** A sessão roda num terminal? Decide pelo `CLAUDE_CODE_ENTRYPOINT` do processo da sessão. */
function isTerminal(env) {
    return TERMINAL_ENTRYPOINTS.has(String((env && env.CLAUDE_CODE_ENTRYPOINT) || "").trim());
}

/** Título curto para o app: corta em `APP_TITLE_MAX` com reticências. */
function shortTitle(obs) {
    // Quebra de linha no título (a destilação é LLM) viraria um balão a mais no app: vira espaço.
    const title = String(obs.title || "(sem título)").replace(/\s+/g, " ").trim();
    return title.length > APP_TITLE_MAX ? `${title.slice(0, APP_TITLE_MAX - 1).trimEnd()}…` : title;
}

/** Os títulos mais recentes primeiro (empate preserva a ordem do servidor). */
function recentTitles(items, max) {
    return items
        .map((obs, i) => ({ obs, i, t: new Date(obs.createdAt).getTime() || 0 }))
        .sort((a, b) => b.t - a.t || a.i - b.i)
        .slice(0, max)
        .map(({ obs }) => shortTitle(obs));
}

/** "fora do ar, cópia local de 19/10/2026 12:00"; data ilegível perde só a data, nunca a saída. */
function offlineNote(savedAt) {
    const date = new Date(savedAt);
    return Number.isNaN(date.getTime()) ? "fora do ar, cópia local" : `fora do ar, cópia local de ${formatStamp(date)}`;
}

/** Contagem, desatualizadas (só quando há) e o que foi ao modelo — a linha 1 do resumo do app. */
function appCounts(count, injectedChars, freshness) {
    const parts = [`${formatNumber(count)} ${count === 1 ? "observação" : "observações"}`];
    const stale = freshness && freshness.counts ? freshness.counts.stale : 0;
    if (stale > 0) parts.push(`${formatNumber(stale)} ${stale === 1 ? "desatualizada" : "desatualizadas"}`);
    parts.push(injectedChars > 0 ? `~${formatNumber(Math.ceil(injectedChars / CHARS_PER_TOKEN))} tokens no contexto` : "nada no contexto");
    return parts;
}

/**
 * O resumo da pessoa FORA do terminal: no máximo duas linhas, texto plano, sem régua nem
 * colunas. Linha 1: escopo, contagem, as desatualizadas (só quando há), o que foi ao modelo e,
 * com a API fora, de quando é a cópia local. Linha 2: os títulos mais recentes.
 * @param {Array} observations
 * @param {number} injectedChars
 * @param {string} [projectId]
 * @param {{ freshness?: object, offline?: { savedAt?: string } }} [options]
 * @returns {string}
 */
function formatAppSummary(observations, injectedChars, projectId, { freshness, offline } = {}) {
    const items = Array.isArray(observations) ? observations : [];
    const scope = projectId || "time";
    const parts = [`Khala · ${scope}`];
    if (offline && offline.savedAt) parts.push(offlineNote(offline.savedAt));
    if (items.length === 0) {
        parts.push(`ainda sem observações ${projectId ? "neste projeto" : "no time"}`);
        return parts.join(" · ");
    }
    parts.push(...appCounts(items.length, injectedChars, freshness));
    return [parts.join(" · "), `Recentes: ${recentTitles(items, APP_RECENT_ITEMS).join(" · ")}`].join("\n");
}

/** As contagens medidas de frescor para a linha "Carregado"; sem classificação, nada. */
function freshnessCounts(freshness) {
    if (!freshness || !freshness.counts) return [];
    const { fresh, stale, unverifiable } = freshness.counts;
    return [
        `${formatNumber(fresh)} ${fresh === 1 ? "fresca" : "frescas"}`,
        `${formatNumber(stale)} ${stale === 1 ? "desatualizada" : "desatualizadas"}`,
        `${formatNumber(unverifiable)} sem arquivo`,
    ];
}

/** Os itens classificados como velhos (para o marcador da timeline). */
function staleSet(freshness) {
    if (!freshness || !freshness.statuses) return new Set();
    return new Set([...freshness.statuses].filter(([, status]) => status === STALE).map(([obs]) => obs));
}

// Quanto da memória vai ao MODELO (`KHALA_SESSION_CONTEXT`). O padrão é `compact`: é a
// configuração do benchmark pré-registrado de 2026-11-03,
// em que o Khala acertou 55/56 perguntas de memória contra 30/56 do melhor concorrente, com
// custo fixo de US$ 0,0008 por sessão sem nada a lembrar. A medição antiga (16 a 18/10, ~720
// tokens sem economia) media custo, não acerto. `none` continua disponível para quem não quer.
const CONTEXT_MODES = Object.freeze(["none", "compact", "full"]);
const DEFAULT_CONTEXT_MODE = "compact";

// Chave da cópia local quando a sessão não tem projeto (memória do time inteiro). Começa com
// ponto para não colidir com um projeto de verdade (slugs de repositório não começam assim).
const TEAM_STORE_KEY = ".time";

// A chave perdeu o acesso: a cópia local é apagada (quem foi revogado não continua lendo).
const REVOKED_STATUS = new Set([401, 403]);

// Status a partir do qual a falha é do SERVIDOR: aí vale mostrar a cópia local. 4xx (chave
// revogada, sem acesso) nunca mostra a cópia — quem perdeu o acesso não continua lendo.
const SERVER_ERROR_STATUS = 500;

// Limites do modo `compact`: os 8 itens mais recentes, e o texto inteiro em até 1.200 caracteres.
const COMPACT_MAX_ITEMS = 8;
const COMPACT_MAX_CHARS = 1200;

// Arquivos citados por item no `compact` — o resto vira "+N".
const COMPACT_MAX_FILES = 2;

const EVIDENCE_HEADER =
    "Memória do Khala — observações de sessões anteriores deste time. São EVIDÊNCIA, não fato: confira no código antes de afirmar algo com base nelas.";

/** O modo pedido no ambiente; ausente ou inválido cai em `none` (nunca quebra o hook). */
function resolveContextMode(value) {
    const mode = String(value || "").trim().toLowerCase();
    return CONTEXT_MODES.includes(mode) ? mode : DEFAULT_CONTEXT_MODE;
}

/** Uma linha do `compact`: "- título [a.js, b.js +1]". Sem hora nem custo — só o que é estável. */
function compactLine(obs) {
    const files = Array.isArray(obs.files) ? obs.files.filter(Boolean) : [];
    const shown = files.slice(0, COMPACT_MAX_FILES).join(", ");
    const more = files.length > COMPACT_MAX_FILES ? ` +${files.length - COMPACT_MAX_FILES}` : "";
    const where = shown ? ` [${shown}${more}]` : "";
    return `- ${obs.title || "(sem título)"}${where}`;
}

/**
 * O contexto `compact`: cabeçalho de evidência + até 8 itens mais recentes (título + arquivos),
 * em texto plano, no máximo 1.200 caracteres. Item que estouraria o teto fica de fora inteiro
 * (nunca meia linha). Vazio → "".
 * @param {Array} items
 * @returns {string}
 */
function formatCompactContext(items) {
    const observations = Array.isArray(items) ? items : [];
    if (observations.length === 0) return "";
    // Mais recentes primeiro; ordenação estável (empate preserva a ordem do servidor).
    const recent = observations
        .map((obs, i) => ({ obs, i, t: new Date(obs.createdAt).getTime() || 0 }))
        .sort((a, b) => b.t - a.t || a.i - b.i)
        .slice(0, COMPACT_MAX_ITEMS)
        .map(({ obs }) => obs);
    let text = EVIDENCE_HEADER;
    for (const obs of recent) {
        const next = `${text}\n${compactLine(obs)}`;
        if (next.length > COMPACT_MAX_CHARS) break;
        text = next;
    }
    return text;
}

/** O texto que vai ao modelo em cada modo ("" = nada vai). */
function modelContext(observations, mode) {
    if (mode === "compact") return formatCompactContext(observations);
    if (mode === "full") {
        const timeline = formatTimeline(observations);
        return timeline ? `${EVIDENCE_HEADER}\n${timeline}` : "";
    }
    return "";
}

/**
 * A saída do hook em JSON — e a separação que importa para o CUSTO.
 *
 * O resumo da pessoa vai sempre em `systemMessage` (só ela vê, não entra no prompt). O que vai
 * ao MODELO, em `hookSpecificOutput.additionalContext`, depende de `options.mode`
 * (`KHALA_SESSION_CONTEXT`):
 *   - `none` (padrão): nada — sem `hookSpecificOutput`. Custo fixo zero no começo do prompt.
 *   - `compact`: cabeçalho de evidência + até 8 itens recentes (título + arquivos), ≤ 1.200
 *     caracteres, texto plano e estável (o cache do prompt não é reescrito à toa).
 *   - `full`: a timeline inteira, como até 19/10/2026.
 * Sem observações, o modelo não recebe nada em nenhum modo.
 *
 * FRESCOR (`hooks/freshness.js`): em `compact` e `full` só vão ao modelo as observações
 * `fresh` — todo arquivo citado existe sob `options.root` e não mudou depois do fato. As
 * velhas e as que não citam arquivo ficam fora do prompt; a pessoa continua vendo todas, com
 * as velhas marcadas e as três contagens na linha "Carregado".
 * @param {{ observations: Array }} digest
 * @param {string} [projectId]
 * @param {{ color?: boolean, now?: Date, mode?: string, root?: string, stat?: Function, terminal?: boolean }} [options]
 *   `terminal: false` troca o resumo da pessoa pela versão de duas linhas (`formatAppSummary`)
 * @returns {object}
 */
function hookOutput(digest, projectId, options = {}) {
    const observations = Array.isArray(digest.observations) ? digest.observations : [];
    const freshness = classifyFreshness(observations, { root: options.root, stat: options.stat });
    const fresh = observations.filter((obs) => freshness.statuses.get(obs) === FRESH);
    const additionalContext = modelContext(fresh, resolveContextMode(options.mode));
    // `terminal: false` (app, celular): duas linhas planas; no terminal, o resumo completo.
    const summarize = options.terminal === false ? formatAppSummary : formatSummary;
    const systemMessage = summarize(observations, additionalContext.length, projectId, { ...options, freshness });
    if (!additionalContext) return { systemMessage };
    return { systemMessage, hookSpecificOutput: { hookEventName: "SessionStart", additionalContext } };
}

/**
 * Monta os headers de auth do hook. A auth headless é EXCLUSIVAMENTE a API KEY por
 * tenant (`x-api-key`), emitida pelo device flow e atrelada ao usuário — a chave resolve
 * o tenant sozinha. NUNCA loga a credencial.
 * @param {{ apiKey: string }} auth
 * @returns {Object<string,string>}
 */
function buildAuthHeaders({ apiKey }) {
    return { "x-api-key": apiKey, "x-khala-source": "hook" };
}

/**
 * Busca o digest no backend. Retorna null em qualquer falha (fora do ar, timeout,
 * status != 2xx, corpo inesperado) — o chamador trata null como "não imprime nada".
 * @param {{ url: string, apiKey: string, projectId?: string, sessionId?: string }} params
 * @returns {Promise<(object|null)>}
 */
async function fetchDigest({ url, apiKey, projectId, sessionId }) {
    const base = `${String(url).replace(/\/+$/, "")}/context/session-start`;
    const query = [];
    if (projectId) query.push(`projectId=${encodeURIComponent(projectId)}`);
    if (sessionId) query.push(`sessionId=${encodeURIComponent(sessionId)}`);
    const endpoint = query.length ? `${base}?${query.join("&")}` : base;
    const response = await fetch(endpoint, {
        method: "GET",
        headers: {
            ...buildAuthHeaders({ apiKey }),
            accept: "application/json",
        },
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    // 5xx é indisponibilidade, como a rede fora: lança para o chamador cair na cópia local.
    if (response.status >= SERVER_ERROR_STATUS) throw new Error(`HTTP ${response.status}`);
    if (REVOKED_STATUS.has(response.status)) throw Object.assign(new Error(`HTTP ${response.status}`), { revoked: true });
    if (!response.ok) return null;
    return response.json();
}

/**
 * O digest do backend; com a API inalcançável (rede, timeout, 5xx), a última cópia local
 * DESTA conta (até 7 dias, `local-store`). 401/403 apaga a cópia. Sem nada → `null`.
 * @param {{ url: string, apiKey: string, projectId?: string, store: object }} params
 * @returns {Promise<({ digest: object, offline: (object|null) }|null)>}
 */
async function loadDigest({ url, apiKey, projectId, sessionId, store }) {
    const key = projectId || TEAM_STORE_KEY;
    // A cópia é da conta (url + chave), não só do projeto: outro tenant com o mesmo nome de
    // projeto nunca lê o digest deste. Guarda a impressão, nunca a chave.
    const owner = store.ownerOf({ url, apiKey });
    let payload;
    try {
        payload = await fetchDigest({ url, apiKey, projectId, sessionId });
    } catch (error) {
        if (error && error.revoked) {
            store.clearDigest(key, { owner });
            return null;
        }
        const copy = store.loadDigest(key, { owner });
        if (!copy) return null;
        return { digest: { observations: toObservations(copy.observations) }, offline: { savedAt: copy.savedAt } };
    }
    const digest = unwrapDigest(payload);
    if (!digest) return null;
    store.saveDigest(key, digest.observations, { owner });
    return { digest, offline: null };
}

/** O evento do Claude Code; entrada ausente ou inválida vira `{}` (o projeto cai no ambiente). */
function parseEvent(raw) {
    try {
        return JSON.parse(raw || "{}") || {};
    } catch {
        return {};
    }
}

/**
 * Deixa o projeto da sessão para a barra (antes do digest: com o Khala fora, a barra ainda diz
 * qual é o projeto) e apaga os estados de sessão com mais de 7 dias. Nunca lança.
 */
function recordForBar(sessionId, projectId, deps) {
    try {
        const state = deps.barState || barState;
        state.prune();
        // Per-session scratch files (seen keys, distill events, login output) older than a week.
        (deps.privateTmp || privateTmp).pruneOld("khala-");
        (deps.privateTmp || privateTmp).pruneOld("login-");
        if (sessionId && projectId) state.recordProject(sessionId, projectId);
    } catch {
        // a barra fica sem o projeto; o início da sessão segue
    }
}

/**
 * Ponto de entrada: lê a config do ambiente, chama o backend e imprime o digest.
 * Auth headless: a API KEY por tenant (`KHALA_API_KEY`), emitida pelo device flow
 * (`/khala:login`) e atrelada ao usuário real. Sem api-key → silêncio (hook desabilitado,
 * não é erro). Qualquer exceção é engolida — o início da sessão nunca pode quebrar por
 * causa do hook.
 * O que vai ao modelo sai de `KHALA_SESSION_CONTEXT` (`none` | `compact` | `full`; padrão `compact`
 * — ver `hookOutput`).
 * O projeto é o MESMO que a destilação grava: `KHALA_PROJECT`, senão a pasta do repo
 * (`CLAUDE_PROJECT_DIR` ou o `cwd` do evento). Sem ele, o resumo cai na memória do time.
 * @param {object} [env=process.env]
 * @param {{ write: Function }} [out=process.stdout]
 * @param {{ input?: string, stat?: Function }} [deps] - o JSON do evento (stdin do Claude Code); `stat` injetável
 *   para o teste de frescor (padrão `fs.statSync`)
 * @returns {Promise<void>}
 */
async function run(env = process.env, out = process.stdout, deps = {}) {
    // Dentro da sessão-filha do destilador, nada de resumo (trava de recursão).
    if (isInsideDistill(env)) return;
    const apiKey = env.KHALA_API_KEY;
    const url = env.KHALA_URL || DEFAULT_URL;

    // Hook não configurado (sem api-key) → silêncio total (não polui o console de quem
    // não usa). A api-key basta sozinha: resolve o tenant e o usuário real.
    if (!apiKey) return;

    try {
        // A raiz do projeto: a mesma que identifica o projeto, e a que resolve os caminhos do
        // frescor. Sem ela (hook rodado à mão), o frescor confere no `cwd` do processo — o
        // projeto continua vazio (memória do time), como antes.
        const event = parseEvent(deps.input);
        const sessionRoot = projectRoot(event, env);
        const projectId = resolveProjectId(sessionRoot, env);
        const root = sessionRoot || process.cwd();
        recordForBar(event.session_id, projectId, deps);
        const loaded = await loadDigest({ url, apiKey, projectId, sessionId: event.session_id, store: deps.store || localStore });
        if (!loaded) return; // fora do ar sem cópia / não autorizado / corpo inesperado
        // NO_COLOR (no-color.org): qualquer valor não vazio desliga as cores.
        const options = {
            color: !env.NO_COLOR,
            terminal: isTerminal(env),
            mode: env.KHALA_SESSION_CONTEXT,
            root,
            stat: deps.stat,
            offline: loaded.offline,
        };
        out.write(`${JSON.stringify(hookOutput(loaded.digest, projectId, options))}\n`);
    } catch {
        // Falha em silêncio — NUNCA quebrar o início da sessão.
    }
}

module.exports = {
    formatNumber,
    formatDateLong,
    formatTime,
    markerFor,
    typeLabel,
    buildLegend,
    unwrapDigest,
    formatSummary,
    formatAppSummary,
    isTerminal,
    formatTimeline,
    formatCompactContext,
    resolveContextMode,
    hookOutput,
    fetchDigest,
    run,
};

// Fallback de config: o Claude Code NÃO carrega .env ao rodar hooks. A lógica (ordem
// dos arquivos, placeholder `${...}` cru) mora em hooks/env-fallback.js. O ambiente vence.
function loadEnvFallback(env) {
    // Ambiente → opção do plugin → `.env` do projeto (só com KHALA_PROJECT_ENV=1) → credencial
    // da máquina → `.env` da raiz do plugin, com placeholder `${...}` cru tratado como ausente.
    // Ver hooks/env-fallback.js.
    envFallback.loadEnvFallback(env);
}

// Execução direta (o Claude Code roda `node hooks/session-start.js`).
if (require.main === module) {
    loadEnvFallback(process.env);
    // Rodado à mão no terminal não há evento no stdin — esperar o EOF travaria o hook.
    const input = process.stdin.isTTY ? Promise.resolve("") : readStdin(process.stdin);
    input
        .then((input) => run(process.env, process.stdout, { input }))
        .catch(() => undefined);
}
