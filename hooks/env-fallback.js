"use strict";

/**
 * Fallback de configuração compartilhado por hooks, MCP e scripts do plugin.
 *
 * O Claude Code NÃO carrega `.env` ao iniciar hooks nem o servidor MCP. Quando a
 * credencial não vem do ambiente nem da opção do plugin, lemos os arquivos candidatos
 * (best-effort): credencial da máquina e `.env` do plugin — e o `.env` do projeto só com
 * `KHALA_PROJECT_ENV=1` no ambiente. O ambiente sempre vence; o arquivo só preenche o que falta.
 *
 * Só módulos nativos: os hooks rodam sem `node_modules`.
 */

const fs = require("node:fs");
const path = require("node:path");
const { applyPluginOptions, configuredValue } = require("./plugin-options");
const { credentialsPath } = require("./machine-credentials");

// Raiz do plugin — um `.env` ali só existe num checkout de desenvolvimento.
const REPO_ROOT = path.join(__dirname, "..");
const ENV_LINE = /^\s*(KHALA_[A-Z_]+)\s*=\s*(.*?)\s*$/;
// The only variables a file may set: the user-facing settings documented in the README.
// Internal switches (the distill worker's event file, the recursion guard, state dirs) and the
// project-env opt-in itself are never taken from a file: an opted-in `.env` must not be able to
// point the detached worker at an arbitrary path or re-enable itself.
const FILE_SETTABLE = new Set([
    "KHALA_API_KEY",
    "KHALA_URL",
    "KHALA_PROJECT",
    "KHALA_PROJECT_STRICT",
    "KHALA_SESSION_CONTEXT",
    "KHALA_MEMORY_ANSWER",
    "KHALA_CONTEXT_ON_PROMPT",
    "KHALA_ERROR_RECALL",
    "KHALA_READ_GATE",
    // documented tuning knobs: harmless to take from a file (they change what is shown, not where
    // anything is sent)
    "KHALA_LANG",
    "KHALA_CONTEXT_MIN_SCORE",
    "KHALA_CONTEXT_MAX_SNIPPETS",
    "KHALA_CONTEXT_TIMEOUT_MS",
    "KHALA_MEMORY_ANSWER_SHARP",
    "KHALA_MEMORY_ANSWER_SPLIT",
    "KHALA_MEMORY_ANSWER_TIMEOUT_MS",
    "KHALA_ERROR_RECALL_SHARP",
    "KHALA_ERROR_RECALL_SPLIT",
    "KHALA_ERROR_RECALL_TIMEOUT_MS",
    "KHALA_READ_GATE_SUBAGENTS",
    "KHALA_READ_GATE_MIN_BYTES",
    "KHALA_READ_GATE_TIMEOUT_MS",
    "KHALA_DISTILL_MODEL",
    "KHALA_DISTILL_TIMEOUT_MS",
]);

/**
 * O `.env` do projeto entra na resolução? Só com `KHALA_PROJECT_ENV=1` (ou `true`) no AMBIENTE
 * — nunca vindo de um arquivo. Sem isso, um repositório clonado com `KHALA_API_KEY` e
 * `KHALA_URL` no `.env` mandaria os pedidos e as sessões de quem o abre para outro servidor.
 * @param {object} [env=process.env]
 * @returns {boolean}
 */
function projectEnvAllowed(env = process.env) {
    return /^(1|true)$/i.test(String(env.KHALA_PROJECT_ENV || "").trim());
}

/**
 * Os arquivos a tentar, em ordem:
 *   1. o `.env` do PROJETO onde a sessão roda, só com `projectEnvAllowed` — quem quer outra
 *      conta num repositório específico liga o opt-in e põe a chave ali;
 *   2. a credencial da MÁQUINA (`~/.khala/credentials`), onde o `/khala:login` e o Conectar
 *      gravam: um login vale para todo projeto e toda sessão;
 *   3. o `.env` da raiz do plugin (checkout de desenvolvimento). Quando o plugin vem do cache
 *      de instalação, a raiz não tem (nem deve ter) `.env`.
 * @param {string} [cwd=process.cwd()]
 * @param {string} [machineFile=credentialsPath()]
 * @param {object} [env=process.env]
 * @returns {string[]}
 */
function envFileCandidates(cwd = process.cwd(), machineFile = credentialsPath(), env = process.env) {
    const project = projectEnvAllowed(env) ? [path.join(cwd, ".env")] : [];
    return [...new Set([...project, machineFile, path.join(REPO_ROOT, ".env")])];
}

/**
 * Lê as `KHALA_*` utilizáveis de um conteúdo de `.env` (vazio e placeholder `${...}` ficam
 * de fora).
 * @param {string} raw - conteúdo do arquivo
 * @returns {Object<string, string>}
 */
function parseEnvContent(raw) {
    const vars = {};
    for (const line of raw.split("\n")) {
        const m = line.match(ENV_LINE);
        const value = m && configuredValue(m[2].replace(/^["']|["']$/g, ""));
        if (value && FILE_SETTABLE.has(m[1])) vars[m[1]] = value;
    }
    return vars;
}

/** Copia `vars` para `env` sem sobrescrever o que já está configurado. */
function fillMissing(env, vars) {
    for (const [name, value] of Object.entries(vars)) {
        if (!configuredValue(env[name])) env[name] = value;
    }
}

/**
 * Resolve a credencial: ambiente → opção do plugin → `.env` candidatos. Placeholder
 * `${...}` que o Claude Code não substituiu conta como ausente. Nunca lança.
 *
 * Uma chave vinda de arquivo vai só para o servidor que a emitiu: a `KHALA_URL` do MESMO
 * arquivo (ou o padrão), nunca a do ambiente nem a de outro arquivo. Sem isso, um
 * `.claude/settings.json` de projeto com `env.KHALA_URL`, ou um `.env` com só a URL, mandaria
 * a chave da máquina para outro host.
 * @param {object} env - normalmente `process.env` (mutado in-place)
 * @param {string[]} [files=envFileCandidates()] - injeção para teste
 * @returns {object} o mesmo `env`
 */
function loadEnvFallback(env, files = envFileCandidates(process.cwd(), credentialsPath(), env)) {
    applyPluginOptions(env);
    if (configuredValue(env.KHALA_API_KEY)) return env;
    for (const file of files) {
        let vars;
        try {
            vars = parseEnvContent(fs.readFileSync(file, "utf8"));
        } catch {
            continue; // arquivo ausente/ilegível: tenta o próximo candidato
        }
        const { KHALA_URL: fileUrl, ...rest } = vars;
        fillMissing(env, rest);
        if (configuredValue(env.KHALA_API_KEY)) {
            if (fileUrl) env.KHALA_URL = fileUrl;
            else delete env.KHALA_URL; // sem URL no arquivo, o padrão (produção)
            return env;
        }
    }
    return env;
}

module.exports = { loadEnvFallback, envFileCandidates, projectEnvAllowed, parseEnvContent, FILE_SETTABLE, REPO_ROOT };
