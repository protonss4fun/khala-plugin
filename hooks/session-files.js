"use strict";

// Quais arquivos uma sessão LEU e MODIFICOU — lido dos `tool_use` do transcript (.jsonl).
//
// É a matéria-prima do portão de leitura (`read-gate.js`): uma observation só pode cobrir
// um arquivo se a sessão de onde ela saiu tocou nele. O modelo que destila escolhe, para
// cada observation, arquivos DESTA lista — e `attachFiles` descarta qualquer caminho fora
// dela, para que um caminho inventado nunca faça a memória "cobrir" o arquivo errado.
//
// Só módulos nativos (o diretório hooks/ não tem node_modules).

const path = require("path");

const READ_TOOLS = new Set(["Read"]);
const WRITE_TOOLS = new Set(["Edit", "MultiEdit", "Write", "NotebookEdit"]);
// Teto da lista mostrada ao modelo: sessão longa toca centenas de arquivos.
const MAX_LISTED = 60;

/**
 * Caminho relativo ao projeto, com `/`. Fora do projeto (ou vazio) → null.
 * @param {unknown} file
 * @param {string} cwd
 * @returns {(string|null)}
 */
function toRelative(file, cwd) {
    if (typeof file !== "string" || !file || typeof cwd !== "string" || !cwd) return null;
    const abs = path.isAbsolute(file) ? file : path.resolve(cwd, file);
    const rel = path.relative(cwd, abs);
    if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) return null;
    return rel.split(path.sep).join("/");
}

/** Os blocos `tool_use` de uma linha do transcript (ou [] se não for JSON/assistente). */
function toolUsesOf(line) {
    let entry;
    try {
        entry = JSON.parse(line);
    } catch {
        return [];
    }
    const content = entry && entry.message && entry.message.content;
    if (!Array.isArray(content)) return [];
    return content.filter((block) => block && block.type === "tool_use");
}

/**
 * Os arquivos lidos e modificados na sessão, relativos ao projeto, em ordem de primeira aparição.
 * @param {string} jsonl - o transcript bruto
 * @param {string} cwd - a pasta do projeto
 * @returns {{ read: string[], modified: string[] }}
 */
function touchedFiles(jsonl, cwd) {
    const read = [];
    const modified = [];
    if (typeof jsonl !== "string") return { read, modified };
    for (const line of jsonl.split("\n")) {
        if (!line.trim()) continue;
        for (const use of toolUsesOf(line)) {
            const input = use.input || {};
            const rel = toRelative(input.file_path || input.notebook_path, cwd);
            if (!rel) continue;
            if (READ_TOOLS.has(use.name) && !read.includes(rel)) read.push(rel);
            if (WRITE_TOOLS.has(use.name) && !modified.includes(rel)) modified.push(rel);
        }
    }
    return { read, modified };
}

// Chave do grupo de arquivos que não estão em repositório nenhum nem dentro do cwd.
// String vazia (e não `null`) porque chave de objeto vira string: `null` viraria "null",
// que é um nome de pasta possível. Nesse grupo o caminho fica ABSOLUTO — não há raiz.
const NO_REPO = "";

/**
 * A raiz do repositório git que contém `absPath`: sobe diretórios até achar `.git`
 * (pasta, ou arquivo — worktree e submódulo têm `.git` como arquivo). Sem processo
 * externo: o hook roda a cada fim de sessão e `git rev-parse` por arquivo custaria caro.
 * @param {string} absPath
 * @param {{ existsSync: Function }} [fsImpl]
 * @returns {(string|null)} a raiz, ou null fora de qualquer repositório
 */
function findRepoRoot(absPath, fsImpl = require("fs")) {
    if (typeof absPath !== "string" || !path.isAbsolute(absPath)) return null;
    let dir = path.dirname(absPath);
    for (;;) {
        if (fsImpl.existsSync(path.join(dir, ".git"))) return dir;
        const parent = path.dirname(dir);
        if (parent === dir) return null;
        dir = parent;
    }
}

/** `abs` relativo a `root`, com `/`; null se `abs` não está dentro de `root`. */
function relativeInside(abs, root) {
    const rel = path.relative(root, abs);
    if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) return null;
    return rel.split(path.sep).join("/");
}

/**
 * Onde um arquivo mora: `{ root, rel }`. Ordem de decisão:
 *   1. o repositório dele (`rootOf`) — caminho relativo a essa raiz;
 *   2. sem repositório mas dentro do cwd → agrupado pelo cwd (o mesmo que `touchedFiles` daria);
 *   3. nenhum dos dois → `NO_REPO`, caminho absoluto. Nunca descartado.
 */
function locate(abs, cwd, rootOf) {
    const root = rootOf(abs);
    if (root) {
        const rel = relativeInside(abs, root);
        if (rel) return { root, rel };
    }
    const inCwd = relativeInside(abs, cwd);
    if (inCwd) return { root: cwd, rel: inCwd };
    return { root: NO_REPO, rel: abs.split(path.sep).join("/") };
}

/**
 * Os arquivos lidos e modificados, AGRUPADOS POR REPOSITÓRIO — sem descartar o que está
 * fora do cwd. `touchedFiles` joga fora tudo que não está sob o cwd: trabalho no repo B
 * feito com a sessão aberta no repo A vira observação sem arquivo nenhum. Aqui cada
 * arquivo vai para o grupo da raiz dele, com caminho relativo a ela.
 *
 * Aditivo: `touchedFiles` continua com o mesmo contrato para quem já o consome.
 * @param {string} jsonl - o transcript bruto
 * @param {string} cwd - a pasta do projeto (resolve caminho relativo e agrupa o que não tem repo)
 * @param {{ rootOf?: (absPath: string) => (string|null) }} [options] - `rootOf` injetável nos testes
 * @returns {Object<string, { read: string[], modified: string[] }>} raiz → arquivos; `NO_REPO` ("") para o que não tem raiz
 */
function touchedFilesByRepo(jsonl, cwd, { rootOf = findRepoRoot } = {}) {
    const groups = {};
    if (typeof jsonl !== "string" || typeof cwd !== "string" || !cwd) return groups;
    const cachedRootOf = cachePerDirectory(rootOf);
    for (const line of jsonl.split("\n")) {
        if (!line.trim()) continue;
        for (const use of toolUsesOf(line)) addToGroups(groups, fileTouch(use, cwd), cwd, cachedRootOf);
    }
    return groups;
}

/** Uma subida de diretórios por pasta, não por arquivo: sessão longa toca centenas. */
function cachePerDirectory(rootOf) {
    const cache = new Map();
    return (abs) => {
        const dir = path.dirname(abs);
        if (!cache.has(dir)) cache.set(dir, rootOf(abs) || null);
        return cache.get(dir);
    };
}

/** `{ abs, isRead, isWrite }` de um tool_use que lê/escreve arquivo; null para o resto. */
function fileTouch(use, cwd) {
    const isRead = READ_TOOLS.has(use.name);
    const isWrite = WRITE_TOOLS.has(use.name);
    if (!isRead && !isWrite) return null;
    const input = use.input || {};
    const file = input.file_path || input.notebook_path;
    if (typeof file !== "string" || !file) return null;
    const abs = path.isAbsolute(file) ? path.normalize(file) : path.resolve(cwd, file);
    return { abs, isRead, isWrite };
}

/** Põe o arquivo no grupo da raiz dele, sem repetir. Muta só o acumulador local. */
function addToGroups(groups, touch, cwd, rootOf) {
    if (!touch) return;
    const { root, rel } = locate(touch.abs, cwd, rootOf);
    const group = groups[root] || (groups[root] = { read: [], modified: [] });
    if (touch.isRead && !group.read.includes(rel)) group.read.push(rel);
    if (touch.isWrite && !group.modified.includes(rel)) group.modified.push(rel);
}

/** O trecho do prompt de destilação que lista os arquivos tocados ("" quando não há). */
function filesPromptBlock(touched) {
    const all = [...new Set([...touched.modified, ...touched.read])].slice(0, MAX_LISTED);
    if (all.length === 0) return "";
    return ["", "Arquivos tocados nesta sessão (em \"files\", use SÓ caminhos desta lista):", ...all.map((f) => `- ${f}`)].join("\n");
}

/**
 * Troca o `files` que o modelo devolveu por `filesRead`/`filesModified`, mantendo só os
 * caminhos que a sessão de fato tocou. Não muta a entrada.
 * @param {Array<object>} observations
 * @param {{ read: string[], modified: string[] }} touched
 * @returns {Array<object>}
 */
function attachFiles(observations, touched) {
    return observations.map((obs) => {
        const { files, ...rest } = obs || {};
        const wanted = Array.isArray(files) ? files.map((f) => String(f).trim().replace(/^\.\//, "")) : [];
        const filesRead = wanted.filter((f) => touched.read.includes(f));
        const filesModified = wanted.filter((f) => touched.modified.includes(f));
        return {
            ...rest,
            ...(filesRead.length ? { filesRead } : {}),
            ...(filesModified.length ? { filesModified } : {}),
        };
    });
}

/**
 * A raiz do projeto para calcular caminhos relativos. O `cwd` do evento é a pasta em que o
 * agente ESTÁ — e ela muda com um `cd` no Bash: medido em 16/10/2026, uma observação gravou
 * `services/opensearch/…` sem o `api/`, e o portão de leitura nunca a acharia. O Claude Code
 * dá a raiz em `CLAUDE_PROJECT_DIR`; o `cwd` fica de reserva.
 * @param {object} event
 * @param {object} env
 * @returns {string}
 */
function projectRoot(event, env) {
    return (env && env.CLAUDE_PROJECT_DIR) || (event && event.cwd) || "";
}

/** A sessão leu ou editou algum arquivo do projeto? Só então vale destilar. */
function touchedAny(touched) {
    return touched.read.length + touched.modified.length > 0;
}

module.exports = {
    toRelative,
    touchedFiles,
    touchedFilesByRepo,
    findRepoRoot,
    NO_REPO,
    touchedAny,
    projectRoot,
    filesPromptBlock,
    attachFiles,
    MAX_LISTED,
};
