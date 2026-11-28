#!/usr/bin/env node
"use strict";
// PORTÃO DE LEITURA (PreToolUse em Read) — onde o Khala passa a ECONOMIZAR, e não a somar.
//
// O benchmark de 16/10/2026 deu empate: o Khala acrescentava contexto e não tirava nenhuma
// leitura. O claude-mem economiza fazendo o contrário — quando o agente vai ler um arquivo
// inteiro que a memória já cobre, ele NEGA a leitura e entrega o resumo no lugar.
// Este hook é a versão do Khala disso.
//
// Nega o `Read` SÓ quando tudo isto vale (em dúvida, deixa ler):
//   · leitura do arquivo inteiro (sem `offset` > 1 e sem `limit`) — trecho sempre passa;
//   · agente principal (subagente lê livre);
//   · arquivo dentro do projeto e com pelo menos MIN_BYTES (arquivo pequeno é barato de ler);
//   · há observations que cobrem o arquivo, e a mais nova é POSTERIOR à última mudança dele;
//   · é a primeira vez nesta sessão — repetir o mesmo Read passa (a válvula de escape, por
//     exemplo antes de um Edit, que exige o arquivo lido).
//
// Liga por padrão; KHALA_READ_GATE=0 desliga. Falha de rede, timeout, resposta torta →
// deixa ler. Um Read nunca pode falhar por causa da memória.
//
// Só módulos nativos (o diretório hooks/ não tem node_modules).

const fs = require("fs");
const path = require("path");
const { positiveIntEnv } = require("./env-int");
const capture = require("./session-capture");
const sessionSeen = require("./session-seen");
const { toRelative, projectRoot } = require("./session-files");
const { outline, formatOutline } = require("./file-outline");
const barState = require("./bar-state");
const { cleanLine } = require("./sanitize");

// O agente está parado esperando a ferramenta: consulta lenta é pior que nenhuma.
const REQUEST_TIMEOUT_MS = positiveIntEnv("KHALA_READ_GATE_TIMEOUT_MS", 2000);
// Abaixo disto, NEGAR SAI MAIS CARO que ler. Medido em 16/10/2026: cada negação força ao menos
// uma volta extra de ferramenta, e cada volta reenvia o contexto inteiro (~50–70 mil tokens, mesmo
// em cache). Num arquivo de 17,6 KB (~5 mil tokens) as execuções negadas ficaram MAIS longas
// (`cat → negado → sed → cat`). É o mesmo corte do claude-mem (32 KB) — agora com o porquê.
const MIN_BYTES = positiveIntEnv("KHALA_READ_GATE_MIN_BYTES", 32768);
// Quantas observations entram no motivo da negação.
const MAX_SHOWN = 5;
// Caps for each observation line in the deny reason (characters).
const PREVIEW_MAX = 240;
const TYPE_MAX = 40;
const TITLE_MAX = 200;
// A régua de tokens do Khala inteiro (hooks/session-start.js e a API).
const CHARS_PER_TOKEN = 3.5;

/** Ligado por padrão; só `KHALA_READ_GATE=0` desliga. */
function isEnabled(env) {
    return env.KHALA_READ_GATE !== "0";
}

/**
 * Subagente lê sem portão, salvo `KHALA_READ_GATE_SUBAGENTS=1`. Não foi medido: cada negação
 * custa ao menos uma volta extra, e no subagente essa conta ainda não foi feita.
 * @param {object} event
 * @param {{ subagents?: boolean }} [opts]
 * @returns {boolean}
 */
function skipsAgent(event, { subagents = false } = {}) {
    return Boolean(event.agent_id) && !subagents;
}

/**
 * O pedido é a leitura do arquivo INTEIRO, pelo agente principal (ou subagente, se ligado)?
 * @param {object} event - o evento PreToolUse
 * @param {{ subagents?: boolean }} [opts]
 * @returns {boolean}
 */
function isFullFileRead(event, opts = {}) {
    if (!event || event.tool_name !== "Read" || skipsAgent(event, opts)) return false;
    const input = event.tool_input || {};
    if (typeof input.file_path !== "string" || !input.file_path) return false;
    const offset = Number(input.offset);
    if (Number.isFinite(offset) && offset > 1) return false;
    return input.limit === undefined || input.limit === null;
}

// Comandos que despejam o ARQUIVO INTEIRO. `sed -n A,Bp`, `head`, `tail` e `grep` leem
// pedaço — e é exatamente o que o portão quer que o agente faça — então passam.
const WHOLE_FILE_COMMANDS = new Set(["cat", "bat", "less", "more", "nl"]);

/** Quebra um trecho de shell em palavras, respeitando aspas simples e duplas (o bastante para isto). */
function words(segment) {
    return (segment.match(/'[^']*'|"[^"]*"|\S+/g) || []).map((w) => w.replace(/^['"]|['"]$/g, ""));
}

/**
 * Splits a shell command at `separators` that sit OUTSIDE quotes, and drops heredoc bodies.
 *
 * - A newline inside `git commit -m "…"` is part of the message, not a new command.
 * - A backslash escapes the next character (`\"` does not close a string, `\;` is no separator).
 * - A heredoc (`cat > f <<'EOF'` … `EOF`) is data written somewhere: its body is skipped, so a
 *   line inside it such as `cat big.js` never counts as a read. `<<<` (a here-string) and `<<`
 *   inside quotes are not heredocs.
 * @param {string} text
 * @param {string[]} separators - longest first (`&&` before `&`)
 * @returns {string[]}
 */
function splitOutsideQuotes(text, separators) {
    const parts = [];
    const pendingHeredocs = [];
    let current = "";
    for (let i = 0; i < text.length; i += 1) {
        const literal = literalLength(text, i);
        if (literal > 0) {
            current += text.slice(i, i + literal);
            i += literal - 1;
            continue;
        }
        const opaque = opaqueLength(text, i, pendingHeredocs);
        if (opaque > 0) {
            i += opaque - 1;
            continue;
        }
        if (text[i] === "\n" && pendingHeredocs.length) i = skipHeredocBodies(text, i, pendingHeredocs.splice(0));
        const sep = separators.find((candidate) => text.startsWith(candidate, i));
        if (sep) {
            parts.push(current);
            current = "";
            i += sep.length - 1;
        } else if (i < text.length) {
            current += text[i];
        }
    }
    parts.push(current);
    return parts;
}

/**
 * How many characters at `i` are literal text that no separator can split: an escaped character
 * (`\;`) or a whole quoted string (`"a; b"`, `'x'`, with `\"` not closing a double-quoted one).
 * 0 when `i` starts neither. An unclosed quote runs to the end of the text.
 */
function literalLength(text, i) {
    const ch = text[i];
    if (ch === "\\") return Math.min(2, text.length - i);
    // `$(( 1 << n ))` is arithmetic: its `<<` is a shift, not a heredoc.
    if (text.startsWith("$((", i)) {
        const end = text.indexOf("))", i + 3);
        return end === -1 ? text.length - i : end + 2 - i;
    }
    if (ch !== "'" && ch !== '"') return 0;
    for (let j = i + 1; j < text.length; j += 1) {
        if (ch === '"' && text[j] === "\\") j += 1;
        else if (text[j] === ch) return j - i + 1;
    }
    return text.length - i;
}

/**
 * How many characters at `i` are neither kept nor split: a comment (`# don't …` to the end of
 * the line — its quote opens nothing, its words run nothing) or a heredoc operator, whose
 * delimiter is queued in `pendingHeredocs` so the body is skipped at the next newline.
 * 0 when `i` starts neither.
 */
function opaqueLength(text, i, pendingHeredocs) {
    if (startsComment(text, i)) {
        const end = text.indexOf("\n", i);
        return (end === -1 ? text.length : end) - i;
    }
    const heredoc = heredocAt(text, i);
    if (!heredoc) return 0;
    pendingHeredocs.push(heredoc.delimiter);
    return heredoc.length;
}

/** True when a shell comment starts at `i`: a `#` at the start of a word. */
function startsComment(text, i) {
    return text[i] === "#" && (i === 0 || /\s/.test(text[i - 1]));
}

/** A heredoc operator at `i` (`<<EOF`, `<<-'EOF'`), or null. `<<<` is a here-string, not one. */
function heredocAt(text, i) {
    if (text[i] !== "<" || text[i - 1] === "<" || text[i + 2] === "<") return null;
    const match = /^<<-?[ \t]*(['"]?)([A-Za-z_][A-Za-z0-9_]*)\1/.exec(text.slice(i, i + 80));
    return match ? { delimiter: match[2], length: match[0].length } : null;
}

/**
 * Skips the bodies of the heredocs opened on the line that ends at `newlineAt`, one delimiter
 * after the other. Returns the index of the newline that ends the last delimiter line (or the
 * end of the text when a body is never closed).
 */
function skipHeredocBodies(text, newlineAt, delimiters) {
    let at = newlineAt;
    for (const delimiter of delimiters) {
        const closing = new RegExp(`\\n[ \\t]*${delimiter}[ \\t]*(?=\\n|$)`, "g");
        closing.lastIndex = at;
        const found = closing.exec(text);
        if (!found) return text.length;
        at = found.index + found[0].length;
    }
    return at;
}

// A redirect of standard output to a FILE (`> f`, `>> f`, `1> f`, `&> f`): the output does not
// reach the agent. `2>` only moves the errors, and `>&2` / `1>&2` move the output to another
// stream the agent still sees: neither counts.
const STDOUT_REDIRECT = /^(?:1|&)?>>?(?!&)/;
// An input redirect (`< f`, `<f`, `0< f`): the command reads the WHOLE file from stdin.
const INPUT_REDIRECT = /^0?<(?![<&])/;
// Any redirect token (`<`, `2>`, `>>`), with or without its target glued on.
const REDIRECT_TOKEN = /^\d*[<>]|^&>/;

/**
 * The files one pipeline stage hands WHOLE to the agent, or [] when the stage redirects its
 * standard output elsewhere.
 * @param {string[]} stageWords
 * @returns {string[]}
 */
function wholeFileArgs(stageWords) {
    const [cmd, ...args] = stageWords;
    if (!WHOLE_FILE_COMMANDS.has(cmd)) return [];
    if (args.some((arg) => STDOUT_REDIRECT.test(arg))) return [];
    const files = [];
    for (let i = 0; i < args.length; ) {
        const redirect = redirectAt(args, i);
        if (redirect) {
            if (redirect.reads) files.push(redirect.reads);
            i += redirect.words;
            continue;
        }
        if (!args[i].startsWith("-")) files.push(args[i]);
        i += 1;
    }
    return files;
}

/**
 * A redirect at `args[i]`: the file it reads whole (`< f`, `<f`), if any, and how many words it
 * takes (a bare `2>` or `<` takes the next word as its target). null when it is no redirect.
 * @returns {({ reads: (string|undefined), words: number }|null)}
 */
function redirectAt(args, i) {
    const arg = args[i];
    if (INPUT_REDIRECT.test(arg)) {
        const glued = arg.replace(INPUT_REDIRECT, "");
        return glued ? { reads: glued, words: 1 } : { reads: args[i + 1], words: 2 };
    }
    if (!REDIRECT_TOKEN.test(arg)) return null;
    return { reads: undefined, words: /^\d*[<>]+&?$|^&>$/.test(arg) ? 2 : 1 };
}

/**
 * Os arquivos que um comando Bash lê INTEIROS (`cat -n X`, `less X`…), já resolvidos para
 * caminho absoluto — acompanhando um `cd` anterior no mesmo comando. Medido em 16/10/2026: nas
 * tarefas de exploração o agente leu TODOS os arquivos por `wc -l X && cat -n X`, e o portão,
 * que só vigiava `Read`, foi contornado em 100% das execuções.
 * @param {string} command
 * @param {string} cwd - pasta onde o comando começa
 * @returns {string[]}
 */
function bashWholeFileReads(command, cwd) {
    if (typeof command !== "string" || !command) return [];
    let dir = cwd;
    const found = [];
    for (const pipeline of splitOutsideQuotes(command, ["&&", "||", ";", "\n"])) {
        const stages = splitOutsideQuotes(pipeline, ["|"]);
        const firstWords = words(stages[0].trim());
        if (firstWords[0] === "cd") dir = path.resolve(dir, firstWords[1] || ".");
        // Só o ÚLTIMO estágio despeja no agente: `cat X | grep y` lê pedaço, não o arquivo.
        for (const file of wholeFileArgs(words(stages[stages.length - 1].trim()))) found.push(path.resolve(dir, file));
    }
    return found;
}

/**
 * O arquivo candidato do evento: o `Read` inteiro, ou o 1º arquivo que um Bash lê inteiro.
 * @returns {({ file: string, via: "Read"|"Bash" }|null)}
 */
function candidateOf(event, opts = {}) {
    if (!event || skipsAgent(event, opts)) return null;
    if (isFullFileRead(event, opts)) return { file: event.tool_input.file_path, via: "Read" };
    if (event.tool_name === "Bash") {
        const [file] = bashWholeFileReads((event.tool_input || {}).command, event.cwd || "");
        return file ? { file, via: "Bash" } : null;
    }
    return null;
}

// O estado "já mostrado nesta sessão" mora em session-seen.js, comum aos hooks.
const SEEN_KIND = "read-gate";

/** Onde ficam os arquivos já mostrados nesta sessão (um por sessão, no tmp do sistema). */
function seenPath(sessionId, dir) {
    return sessionSeen.seenPath(sessionId, SEEN_KIND, dir);
}

/**
 * A mais nova das observations é posterior à última mudança do arquivo? Só então a memória
 * descreve o arquivo como ele está agora.
 * @param {Array<{createdAt: string}>} items
 * @param {number} mtimeMs
 * @returns {boolean}
 */
function memoryIsFresh(items, mtimeMs) {
    const newest = Math.max(...items.map((o) => Date.parse(o.createdAt)).filter(Number.isFinite));
    return Number.isFinite(newest) && newest >= mtimeMs;
}

/**
 * O motivo da negação: o que a memória sabe, o MAPA do arquivo e como ler só o necessário.
 * @param {string} rel - caminho relativo ao projeto
 * @param {Array<object>} items - observations que cobrem o arquivo
 * @param {Array<object>} [symbols] - o mapa (`file-outline`)
 * @param {"Read"|"Bash"} [via]
 */
function denyReason(rel, items, symbols = [], via = "Read") {
    const shown = items.slice(0, MAX_SHOWN).map((o) => {
        const preview = cleanLine(o.text, PREVIEW_MAX);
        return `- [${cleanLine(o.type, TYPE_MAX) || "observação"}] ${cleanLine(o.title, TITLE_MAX) || "(sem título)"}${preview ? ` — ${preview}` : ""}`;
    });
    const map = formatOutline(symbols);
    const howTo = via === "Bash" ? `leia só as faixas que importam (\`sed -n INÍCIO,FIMp ${rel}\`)` : "leia só as faixas que importam (Read com offset/limit)";
    return [
        `Khala: ${rel} já tem ${items.length} observação(ões) do time, mais novas que a última mudança do arquivo. Use isto em vez de ler o arquivo inteiro:`,
        ...shown,
        ...(map ? ["", `Mapa de ${rel} (linhas):`, map, ""] : []),
        // A instrução vai SEMPRE — sem mapa (linguagem desconhecida), ela é tudo que resta.
        `${map ? "Com o mapa, l" : "L"}${howTo.slice(1)}.`,
        "É memória de sessões anteriores — evidência, não fato. Para afirmar algo ou editar, confira o trecho; repetir o mesmo comando passa: o aviso aparece uma vez por arquivo nesta sessão.",
    ].join("\n");
}

/** GET /observations/by-file. Qualquer falha → null (deixa ler). */
async function fetchByFile({ url, apiKey, projectId, file }) {
    try {
        const query = new URLSearchParams({ projectId, path: file, limit: String(MAX_SHOWN) });
        const response = await fetch(`${url.replace(/\/+$/, "")}/observations/by-file?${query}`, {
            headers: { accept: "application/json", ...capture.buildAuthHeaders({ apiKey }) },
            signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
        });
        if (!response.ok) return null;
        const body = await response.json();
        const data = (body && body.data) || [];
        return Array.isArray(data) ? data : null;
    } catch {
        return null;
    }
}

/**
 * Tokens que a negação evitou: o arquivo inteiro menos o resumo entregue no lugar. Estimativa,
 * pela mesma régua do resto do Khala (chars / 3,5; o tamanho em bytes vale como chars).
 * @param {number} fileBytes
 * @param {string} reason - o texto que substitui a leitura
 * @returns {number} ≥ 0
 */
function savedTokens(fileBytes, reason) {
    const file = Math.ceil((Number(fileBytes) || 0) / CHARS_PER_TOKEN);
    const summary = Math.ceil(String(reason || "").length / CHARS_PER_TOKEN);
    return Math.max(0, file - summary);
}

/** Soma na barra o que esta negação poupou. Falha aqui nunca muda a decisão. */
function recordForBar(sessionId, projectId, tokens, deps) {
    try {
        (deps.barState || barState).recordSaved(sessionId, { projectId, tokens });
    } catch {
        // a barra perde um número; a negação vale do mesmo jeito
    }
}

/**
 * Fluxo do hook. Escreve a negação no formato do Claude Code, ou nada (deixa ler).
 * @param {object} [env=process.env]
 * @param {{ write: Function }} [out=process.stdout]
 * @param {object} [deps] - `input`, `fetchByFile`, `stat`, `readFile`, `writeFile`, `stateDir` (teste; os três últimos vão para o session-seen), `barState` (teste da barra)
 */
async function run(env = process.env, out = process.stdout, deps = {}) {
    if (capture.isInsideDistill(env)) return;
    if (!isEnabled(env)) return;
    const auth = capture.resolveAuth(env);
    if (!auth) return;
    const seenOpts = { dir: deps.stateDir, readFile: deps.readFile, writeFile: deps.writeFile };
    const stat = deps.stat || fs.statSync;
    try {
        const raw = typeof deps.input === "string" ? deps.input : await capture.readStdin(process.stdin);
        const event = raw ? JSON.parse(raw) : null;
        const candidate = candidateOf(event, { subagents: env.KHALA_READ_GATE_SUBAGENTS === "1" });
        if (!candidate) return;
        const root = projectRoot(event, env);
        const rel = toRelative(candidate.file, root);
        if (!rel) return;
        const info = stat(path.resolve(root, rel));
        if (!info.isFile() || info.size < MIN_BYTES) return;

        // já mostrado nesta sessão → a repetição passa
        if (sessionSeen.hasSeen(event.session_id, SEEN_KIND, rel, seenOpts)) return;

        const projectId = capture.resolveProjectId(root, env);
        if (!projectId) return;
        const items = await (deps.fetchByFile || fetchByFile)({ ...auth, projectId, file: rel });
        if (!items || items.length === 0 || !memoryIsFresh(items, info.mtimeMs)) return;

        let symbols = [];
        try {
            symbols = outline((deps.readSource || ((p) => fs.readFileSync(p, "utf8")))(path.resolve(root, rel)), rel);
        } catch {
            symbols = []; // sem mapa, a negação segue só com a memória
        }
        // Sem gravar, a repetição também seria negada e o arquivo ficaria ilegível: deixa ler.
        if (!sessionSeen.markSeen(event.session_id, SEEN_KIND, rel, seenOpts)) return;
        const reason = denyReason(rel, items, symbols, candidate.via);
        out.write(
            `${JSON.stringify({
                hookSpecificOutput: {
                    hookEventName: "PreToolUse",
                    permissionDecision: "deny",
                    permissionDecisionReason: reason,
                },
            })}\n`
        );
        recordForBar(event.session_id, projectId, savedTokens(info.size, reason), deps);
    } catch {
        // Silêncio: deixa ler.
    }
}

module.exports = { isEnabled, isFullFileRead, bashWholeFileReads, candidateOf, seenPath, memoryIsFresh, denyReason, fetchByFile, savedTokens, run, MIN_BYTES };

// Execução direta (o Claude Code roda `node hooks/read-gate.js`).
if (require.main === module) {
    capture.loadEnvFallback(process.env);
    run();
}
