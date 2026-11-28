"use strict";

// ASSINATURA DE ERRO — o que identifica "a mesma falha" entre sessões e máquinas.
//
// A mensagem crua de uma falha carrega o que muda a cada vez: o caminho absoluto da máquina, a
// linha e a coluna, o horário, ids e durações. Tirando isso, sobra o que a falha É — e duas
// ocorrências do mesmo problema passam a ter o mesmo texto e o mesmo hash. É a chave do recall de
// erro repetido (`error-recall.js`) e do que a destilação grava (`session-distill.js`).
//
// Sem LLM, sem rede. Só módulos nativos (o diretório hooks/ não tem node_modules).

const crypto = require("crypto");

// Teto do texto normalizado: o começo do erro é o que o identifica; o resto é stack e ruído.
const MAX_NORMALIZED_CHARS = 600;
// Teto da ENTRADA das regex. Algumas (token longo, chave em blocos) custam O(n²) numa linha enorme
// sem quebra; 8 KB mantém o pior caso em dezenas de ms, bem abaixo dos 5 s do hook.
const MAX_INPUT_CHARS = 8000;

/** Corta em `max` sem deixar pedaço de palavra no fim (um segredo cortado escaparia da redação). */
function clip(text, max) {
    return text.length > max ? text.slice(0, max).replace(/\S*$/, "") : text;
}

// Ordem importa: o que é mais específico sai primeiro (um caminho contém números; um horário
// ISO contém dígitos que a regra de id pegaria).
// Credenciais saem ANTES de tudo: o texto normalizado vai para o estado da sessão (disco), para
// a busca no Khala e para o prompt do destilador. Um `git`/`curl` que ecoe a credencial não pode
// levá-la a nenhum desses lugares.
//
// Regra ESTRUTURAL, não lista de formatos: uma lista de prefixos sempre deixa um de fora. Então
// (1) depois de um nome sensível com `:`/`=` some o RESTO DA LINHA; (2) cabeçalho de credencial
// some inteiro; (3) qualquer token longo com letras E dígitos some, conheça-se o formato ou não.
// Erra para o lado de redigir demais — a assinatura continua estável, só menos legível.
const REDACTED = "<redacted>";
const SENSITIVE_NAME = "[A-Za-z0-9_.-]*(?:pass(?:word|wd)?|pwd|senha|secret|token|api[_-]?key|access[_-]?key|private[_-]?key|credential)[A-Za-z0-9_.-]*";
const SECRET_RULES = [
    // usuário:senha@host em URL (usuário pode vir vazio: redis://:senha@host)
    [/([a-z][a-z0-9+.-]*:\/\/)[^\s/@:]*:[^\s/@]+@/gi, `$1${REDACTED}@`],
    // …e sem esquema (`app:senha@db.interno`, comum em mensagem de conexão)
    [/(?<=^|[\s'"(=])[^\s'"/@:]+:[^\s/@]+@(?=[A-Za-z0-9])/g, `${REDACTED}@`],
    // flag de senha/token com espaço ou `=` (--password x, --token=x) e -p<senha> colado (mysql)
    [/(--?(?:password|passwd|pass|token|secret|api-?key|apikey|auth)\b)(?:\s+|=)\S+/gi, `$1 ${REDACTED}`],
    [/(\s-p)(?=\S)\S+/g, `$1${REDACTED}`],
    // cabeçalho de credencial: o valor inteiro, até o fim da linha
    [/\b(proxy-authorization|authorization|x-api-key|api-key|cookie|set-cookie)\b\s*[:=]?[^\S\n]*[^\n]*/gi, `$1: ${REDACTED}`],
    // NOME_SENSÍVEL = valor (com ou sem aspas, várias palavras) → até o fim da linha
    // (o valor pode começar na linha seguinte: `password:\n<senha>`)
    // (a quoted key, as in JSON `{"password":"x"}`, may close its quote before the separator)
    [new RegExp(`\\b(${SENSITIVE_NAME})["']?\\s*[:=][^\\S\\n]*(?:\\n[^\\n]*|[^\\n]*)`, "gi"), `$1=${REDACTED}`],
    // signed-URL and query-string credentials (?sig=…, &signature=…, X-Amz-Signature=…, &key=…)
    [/([?&](?:sig|signature|x-amz-signature|x-amz-credential|key|access_token|code)=)[^&\s#]+/gi, `$1${REDACTED}`],
    // nome de senha/chave seguido do valor só com espaço (`password hunter2`): a palavra seguinte.
    // Nomes exatos — `pass` sozinho casaria `passed`/`passing` dos resumos de teste.
    [/\b(pass(?:word|wd|phrase)|senha|secret|api[_-]?key|access[_-]?key|private[_-]?key)\b[^\S\n]+\S+/gi, `$1 ${REDACTED}`],
    // Bearer/Basic/Token <valor> fora de cabeçalho
    [/\b(Bearer|Basic|Token)\s+[A-Za-z0-9._~+/=-]+/gi, `$1 ${REDACTED}`],
    // chaves com prefixo conhecido, mesmo curtas (Khala, Heimdall, Anthropic/OpenAI, GitHub, AWS, Slack)
    [/\b(?:p4f_(?:live|test)|hk_(?:live|test))_[A-Za-z0-9_]+/g, REDACTED],
    [/\bsk-[A-Za-z0-9_/+=-]{3,}/g, REDACTED],
    [/\b(?:sk|rk|pk)_(?:live|test)_[A-Za-z0-9]+/g, REDACTED],
    // JWT, mesmo curto (três segmentos base64url começando por eyJ)
    [/\beyJ[A-Za-z0-9_-]*\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]*/g, REDACTED],
    [/\bgh[pousr]_[A-Za-z0-9]{6,}/g, REDACTED],
    [/\bAKIA[0-9A-Z]{12,}/g, REDACTED],
    [/\bxox[abprs]-[A-Za-z0-9-]+/g, REDACTED],
    // personal data that error output often echoes: e-mail, CPF and CNPJ
    [/\b[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}\b/g, REDACTED],
    [/\b\d{3}\.\d{3}\.\d{3}-\d{2}\b/g, REDACTED],
    // an unformatted CPF (11 digits) named as one; a bare 11-digit number is too common to redact
    [/\b(cpf)\b([^\S\n]*[:=#]?[^\S\n]*)\d{11}\b/gi, `$1$2${REDACTED}`],
    [/\b\d{2}\.\d{3}\.\d{3}\/\d{4}-\d{2}\b/g, REDACTED],
    // qualquer token longo (24+) com letras e dígitos: base64, JWT, chave de formato desconhecido
    [/\b(?=[A-Za-z0-9_+/=]*\d)(?=[A-Za-z0-9_+/=]*[A-Za-z])[A-Za-z0-9_+/=]{24,}/g, REDACTED],
];

const RULES = [
    ...SECRET_RULES,
    // horário ISO-8601 e hora solta (21:37:06, 21:37:06.123)
    [/\b\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?/g, "<ts>"],
    [/\b\d{2}:\d{2}:\d{2}(?:\.\d+)?\b/g, "<ts>"],
    // caminho absoluto (Unix ou Windows) → só o nome do arquivo, sem linha/coluna
    // (só no começo de um "token": depois de espaço, aspas, parêntese ou `=` — nunca dentro de uma
    // URL como `https://host/a/b`, que não é caminho da máquina)
    [/(?<=^|[\s'"`(=])(?:[A-Za-z]:\\|\/)(?:[^\s'"`():,\\/]+[\\/]+)+([^\s'"`():,\\/]+?)(?::\d+)+(?=[\s'"`),]|$)/g, "$1"],
    [/(?<=^|[\s'"`(=])(?:[A-Za-z]:\\|\/)(?:[^\s'"`():,\\/]+[\\/]+)+([^\s'"`():,\\/]+)/g, "$1"],
    // linha:coluna que sobrou num nome relativo (x.js:42:7)
    [/(\.[A-Za-z0-9]+)(?::\d+)+\b/g, "$1"],
    // uuid e id hexadecimal longo (commit, hash, request id)
    [/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, "<id>"],
    [/\b[0-9a-f]{12,}\b/gi, "<id>"],
    // chave em blocos (depois do uuid, que tem o mesmo formato e vira <id>) com hífen (ABCD-1234-EFGH-5678): 3+ blocos, letras e dígitos
    [/\b(?=[A-Za-z0-9-]*\d)(?=[A-Za-z0-9-]*[A-Za-z])[A-Za-z0-9]{4,}(?:-[A-Za-z0-9]{4,}){2,}\b/g, REDACTED],
    // duração (1203 ms, 4.2s)
    [/\b\d+(?:\.\d+)?\s?(?:ms|s|sec|seconds)\b/g, "<dur>"],
];

/**
 * O erro sem o que muda a cada ocorrência, numa linha só, até `MAX_NORMALIZED_CHARS`.
 * @param {unknown} text - a mensagem crua (`error` do PostToolUseFailure)
 * @returns {string} "" quando não há texto utilizável
 */
function normalizeError(text) {
    if (typeof text !== "string") return "";
    let out = clip(text, MAX_INPUT_CHARS);
    for (const [pattern, replacement] of RULES) out = out.replace(pattern, replacement);
    return out.replace(/\s+/g, " ").trim().slice(0, MAX_NORMALIZED_CHARS);
}

/**
 * Hash curto (16 hex) da ferramenta + erro normalizado. Estável entre máquinas.
 * @param {string} tool - ex.: "Bash:npm", "Edit"
 * @param {string} normalized
 * @returns {string}
 */
function errorSignature(tool, normalized) {
    return crypto.createHash("sha256").update(`${tool}\n${normalized}`).digest("hex").slice(0, 16);
}

/** O programa de um comando Bash (`npm test` → "npm"), para separar falhas de ferramentas diferentes. */
// O nome do programa só entra na assinatura se for um nome simples. Qualquer coisa com aspas,
// `=` ou símbolo (pedaço de `VAR="a b"`, um segredo) faz cair no nome da ferramenta.
const PLAIN_PROGRAM = /^[A-Za-z0-9._-]+$/;

function programOf(command) {
    // `TOKEN=xyz npm test`: as atribuições do começo são ambiente (às vezes um segredo), não o programa.
    const tokens = String(command || "").trim().split(/\s+/);
    const first = tokens.find((t) => t && !/^[A-Za-z_][A-Za-z0-9_]*=/.test(t)) || "";
    const name = first.replace(/^.*[\\/]/, "");
    return PLAIN_PROGRAM.test(name) ? name : "";
}

/**
 * A falha descrita por um evento PostToolUseFailure. Interrupção, evento sem erro ou entrada
 * torta → null (não é uma falha a lembrar).
 * @param {unknown} event
 * @returns {({ tool: string, normalized: string, signature: string }|null)}
 */
function describeFailure(event) {
    if (!event || typeof event !== "object" || event.is_interrupt === true) return null;
    const normalized = normalizeError(event.error);
    if (!normalized) return null;
    const name = typeof event.tool_name === "string" && event.tool_name ? event.tool_name : "tool";
    const program = name === "Bash" ? programOf((event.tool_input || {}).command) : "";
    const tool = program ? `${name}:${program}` : name;
    return { tool, normalized, signature: errorSignature(tool, normalized) };
}

// FALHA ESCONDIDA NUMA SAÍDA DE SUCESSO — `npm test 2>&1 | tail -40` sai com o código do `tail` (0):
// o Claude Code chama PostToolUse, não PostToolUseFailure, e a falha passaria despercebida. Agentes
// rodam teste assim o tempo todo. Então, num Bash que chamou um executor de build/teste, as linhas
// da saída que anunciam falha viram o "erro" — com a mesma normalização e a mesma assinatura.

// Programas cuja saída com falha é uma falha do projeto (não um `grep error` ou um `cat log`).
// Também conta script de shell (`sh x.sh`, `./scripts/test.sh`, `bash -c 'npm test'`).
const RUNNERS = new Set([
    "npm", "npx", "yarn", "pnpm", "bun", "deno", "node", "jest", "vitest", "mocha", "tsc", "eslint", "ng", "nx",
    "turbo", "make", "mvn", "mvnw", "gradle", "gradlew", "ant", "sbt", "go", "cargo", "pytest", "python",
    "python3", "uv", "poetry", "pipenv", "tox", "ruby", "rspec", "rake", "bundle", "php", "phpunit",
    "composer", "dotnet", "java", "kotlin", "swift", "xcodebuild", "dart", "flutter", "sh", "bash", "zsh",
]);
const SHELL_SCRIPT = /\.sh$/;
// Uma linha anuncia falha quando COMEÇA com um marcador de falha — procurar "error" em qualquer
// ponto da linha casa nome de teste (`--- PASS: TestValidationError`), de crate
// (`Compiling error-chain`) e de caminho. Antes do marcador pode vir prefixo de log (horário,
// `[app]`). Cada marcador é o que um executor comum escreve quando falha:
const FAILURE_START = new RegExp(
    [
        "npm (?:ERR!|error\\b)", // npm
        "(?:FAIL(?:ED|URE)?|ERRO|FALHOU|FALHA)(?![\\w-])", // jest, pytest, go, gradle, scripts em pt-BR
        "(?:error|Error|ERROR)(?:\\[[\\w-]+\\])?(?::|\\s+TS\\d+|\\s+-)", // `Error: x`, `error[E0425]:` (cargo), `error TS2304`
        "[A-Za-z][A-Za-z0-9_.$]*(?:Error|Exception)(?::|$)", // `TypeError: x`, `java.lang.NullPointerException`
        "Exception in thread\\b", // java
        "Caused by:", // java
        "Traceback \\(most recent call last\\)", // python
        "E\\s+[A-Za-z_.]*(?:Error|Exception)\\b", // pytest
        "(?:panic|fatal):", // go, git
        "--- FAIL\\b", // go test
        "\\[(?:ERROR|FATAL)\\]", // maven
        "\\d+:\\d+\\s+error\\b", // eslint (linha:coluna error …)
        "[✕✗✖×]", // jest/mocha/eslint
        "Tests?(?: Suites)?:.*\\b[1-9]\\d*\\s+failed\\b", // resumo do jest/vitest
        "[1-9]\\d*\\s+(?:failing|failed)\\b", // resumo do mocha/pytest
        "BUILD FAILED\\b", // gradle
        "make(?:\\[\\d+\\])?: \\*\\*\\*", // make
        "ERROR in\\b", // webpack
        "failures:$", // cargo test
    ]
        .map((marker) => `^(?:${marker})`)
        .join("|"),
);
// O prefixo de log que pode vir antes do marcador: horário e `[etiqueta]` (menos `[ERROR]`/`[FATAL]`).
const LOG_PREFIX = /^\s*(?:(?:\[(?!ERROR\]|FATAL\])[^\]\n]*\]|\d[\d:.,T+Z/-]*)\s+)*/;
// `[✕✗✖×]` e o tsc vêm depois de um nome de arquivo: `src/a.ts(3,1): error TS2304`.
// gcc/clang e pytest curto também: `a.c:12:5: error:`, `test_x.py:12: AssertionError`.
const MID_LINE_MARKER = /:\s*error\s+TS\d+|\(\d+,\d+\):\s*error\b|:\d+(?::\d+)?:\s*(?:fatal )?error:|:\d+:\s*[A-Za-z_.]*(?:Error|Exception)\b/;
// …e as que só PARECEM: contagem zerada ("✖ 2 problems (0 errors, 2 warnings)", "no failures").
const NOT_FAILURE_LINE = /\b(?:0|no|zero|sem|nenhuma?)\s+(?:errors?|fail(?:ed|ures?|ing)?|erros?|falhas?)\b/i;
// Contagem de resumo (`Tests: 1 failed, 1264 passed`): um teste a mais não muda a falha. E a posição
// que sobra (`3:5 error` do eslint, `(3,1)` do tsc): mexer no arquivo não muda a falha.
const POSITION = /\(\d+,\d+\)|\b\d+:\d+\b/g;
const SUMMARY_COUNT = /\b\d+(?=\s+(?:passed|failed|failing|passing|total|skipped|pending|todo|errors?|warnings?|problems?|tests?|suites?|erros?|falhas?|aprovad[oa]s?)\b)/gi;
// Resumo de execução verde (jest/vitest/pytest/mocha): "N passed"/"N passing" sem nenhum "N failed".
// Aí o que parece falha é log do próprio teste (`console.error`, stderr de um caso de erro esperado),
// e a execução inteira conta como sucesso. Escolha de precisão: um crash sem contagem depois do
// "2 passing" fica de fora — perder um recall custa menos que injetar ruído numa execução verde.
// Maven/Gradle não escrevem "N passed": o verde é `Tests run: N, Failures: 0, Errors: 0` e `BUILD SUCCESS`.
const PASSED_SUMMARY = /\b\d+\s+(?:passed|passing)\b|\bTests run: \d+, Failures: 0, Errors: 0\b|\bBUILD SUCCESS(?:FUL)?\b/i;
const FAILED_SUMMARY = /\b[1-9]\d*\s+(?:failed|failing|errors?)\b|^\s*FAIL(?![\w-])|\b(?:Failures|Errors): [1-9]|\bBUILD FAIL(?:ED|URE)\b/im;
// O começo da falha a identifica; a saída inteira pode ter milhares de linhas.
const MAX_FAILURE_LINES = 5;
const MAX_OUTPUT_CHARS = 200000;

// Só lê a saída quando o comando ESCONDE o código de saída do executor: pipe (`| tail`), `|| …`
// (`|| true`, `|| echo x`) ou o executor antes de um `;`. Sem isso o 0 é do próprio executor e vale — uma falha de verdade
// já chega pelo PostToolUseFailure, e um script que loga `Error: …, retrying` e termina bem não é falha.
function masksExitCode(command, runner) {
    const text = String(command || "");
    if (/\|/.test(text)) return true; // pipe ou `|| …`
    const steps = text.split(/;|\n/).map(programOf);
    return steps.indexOf(runner) !== -1 && steps.indexOf(runner) < steps.length - 1;
}

/** O primeiro executor de build/teste do comando (`ls && npm test | tail` → "npm"), ou "". */
function runnerOf(command) {
    return (
        String(command || "")
            .split(/\|\||&&|[|;&\n]/)
            .map(programOf)
            .find((name) => RUNNERS.has(name) || SHELL_SCRIPT.test(name)) || ""
    );
}

/** A linha anuncia falha? Só pelo começo (depois do prefixo de log) ou pelo marcador do tsc. */
function announcesFailure(line) {
    // Testa com e sem o prefixo: `3:5 error` (eslint) e `1 failing` (mocha) começam com número.
    const starts = FAILURE_START.test(line.trimStart()) || FAILURE_START.test(line.replace(LOG_PREFIX, ""));
    return (starts || MID_LINE_MARKER.test(line)) && !NOT_FAILURE_LINE.test(line);
}

/** As primeiras linhas que anunciam falha. Execução verde → []. */
function failureLines(text) {
    const output = String(text || "").slice(0, MAX_OUTPUT_CHARS);
    const green = PASSED_SUMMARY.test(output) && !FAILED_SUMMARY.test(output);
    return output
        .split("\n")
        .map((line) => clip(line, MAX_INPUT_CHARS))
        .filter((line) => !green && announcesFailure(line))
        .slice(0, MAX_FAILURE_LINES);
}

/** A resposta e o comando de um Bash que terminou (não interrompido), ou null. */
function finishedBash(event) {
    if (!event || typeof event !== "object" || event.tool_name !== "Bash") return null;
    const response = event.tool_response && typeof event.tool_response === "object" ? event.tool_response : {};
    if (response.interrupted === true) return null;
    return { response, command: (event.tool_input || {}).command };
}

/** As linhas de falha de stdout + stderr, normalizadas. A contagem sai DEPOIS da normalização, que
 * já trocou o horário por <ts> (21:37:06 não é contagem). "" quando não há falha. */
function normalizeOutput(streams) {
    const output = streams.filter((s) => typeof s === "string").join("\n");
    return normalizeError(failureLines(output).join("\n"))
        .replace(POSITION, "<pos>")
        .replace(SUMMARY_COUNT, "<n>");
}

/**
 * A falha anunciada na saída de um Bash que TERMINOU com sucesso (evento PostToolUse). Ferramenta
 * que não é Bash, comando sem executor de build/teste, interrupção ou saída sem linha de falha → null.
 * O texto de entrada é a saída inteira (stdout e stderr); `tool_response` é o formato do hook.
 * @param {unknown} event - `{ tool_name, tool_input, tool_response: { stdout, stderr, interrupted } }`
 * @returns {({ tool: string, normalized: string, signature: string }|null)}
 */
function describeOutputFailure(event) {
    const run = finishedBash(event);
    if (!run) return null;
    const { response, command } = run;
    const runner = runnerOf(command);
    if (!runner || !masksExitCode(command, runner)) return null;
    const normalized = normalizeOutput([response.stdout, response.stderr]);
    if (!normalized) return null;
    const tool = `Bash:${runner}`;
    return { tool, normalized, signature: errorSignature(tool, normalized) };
}

// Tipo do estado por sessão onde o recall conta as falhas e a destilação as lê.
const ERROR_STATE_KIND = "error-recall";

module.exports = {
    normalizeError,
    errorSignature,
    describeFailure,
    describeOutputFailure,
    MAX_NORMALIZED_CHARS,
    MAX_FAILURE_LINES,
    ERROR_STATE_KIND,
};
