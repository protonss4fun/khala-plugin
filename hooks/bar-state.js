"use strict";

// O QUE A BARRA DA SESSÃO MOSTRA E SÓ OS HOOKS DE COMANDO SABEM.
//
// A barra (`session-bar.tsx`) roda dentro do app; os hooks rodam cada um num processo novo. O
// projeto da sessão, o que a memória entregou no último pedido (`memory-answer.js`) e quanto o
// portão de leitura poupou (`read-gate.js`) só existem do lado dos hooks — este arquivo é a ponte.
//
// Um JSON por sessão em `~/.khala/bar/<sessão>.json` (mesma raiz do `local-store.js`):
//
//   { projectId, memory: { kind, at }, saved: { tokens, reads } }
//
//   memory.kind → "fact" (um fato verificado entrou), "hint" (só o aviso de memória possível),
//                 "none" (a busca rodou e nada era relevante). Só o ÚLTIMO pedido vale.
//   saved       → soma da sessão: tokens que o portão de leitura evitou (arquivo − resumo) e
//                 quantas leituras ele trocou por resumo. É ESTIMATIVA (chars / 3,5).
//
// Regras: nunca guarda segredo nem texto do usuário; dir 0700, arquivo 0600; escrita atômica
// (tmp + rename); arquivo ausente ou corrompido vale como vazio; nunca lança — errar aqui custa
// no máximo um número a menos na barra. Arquivos com mais de 7 dias são apagados no início de
// sessão (`prune`).
//
// Só módulos nativos (o diretório hooks/ não tem node_modules).

const fs = require("fs");
const os = require("os");
const path = require("path");
const { withLock } = require("./file-lock");

const DIR_MODE = 0o700;
const FILE_MODE = 0o600;
const WEEK_MS = 7 * 24 * 60 * 60 * 1000;
const MEMORY_KINDS = new Set(["fact", "hint", "none"]);

/** Diretório padrão: `~/.khala/bar`; `KHALA_BAR_DIR` troca (a suíte de testes aponta para o tmp). */
function defaultDir() {
    return process.env.KHALA_BAR_DIR || path.join(os.homedir(), ".khala", "bar");
}

/** Só letras, dígitos, `_` e `-` entram no nome do arquivo — o id vem de fora. */
function sanitize(value) {
    return String(value || "").replace(/[^A-Za-z0-9_-]/g, "_") || "nosession";
}

/** Caminho do estado de uma sessão. */
function statePath(sessionId, dir = defaultDir()) {
    return path.join(dir, `${sanitize(sessionId)}.json`);
}

function empty() {
    return { projectId: null, memory: null, saved: { tokens: 0, reads: 0 } };
}

function defaultReadFile(file) {
    return fs.readFileSync(file, "utf8");
}

function defaultWriteFile(file, text) {
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: DIR_MODE });
    const tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, text, { encoding: "utf8", mode: FILE_MODE });
    fs.renameSync(tmp, file);
    // `mode` só vale na criação: um arquivo antigo mais aberto é fechado aqui.
    fs.chmodSync(file, FILE_MODE);
}

/** Inteiro não negativo, ou 0. */
function count(value) {
    const n = Number(value);
    return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
}

/** Normaliza o que veio do disco: só os campos conhecidos, com os tipos certos. */
function normalize(raw) {
    const state = empty();
    if (!raw || typeof raw !== "object") return state;
    if (typeof raw.projectId === "string" && raw.projectId) state.projectId = raw.projectId;
    const memory = raw.memory;
    if (memory && MEMORY_KINDS.has(memory.kind)) state.memory = { kind: memory.kind, at: count(memory.at) };
    if (raw.saved && typeof raw.saved === "object") state.saved = { tokens: count(raw.saved.tokens), reads: count(raw.saved.reads) };
    return state;
}

/**
 * O estado da sessão. Qualquer problema → vazio.
 * @param {string} sessionId
 * @param {{ dir?: string, readFile?: Function }} [opts]
 */
function load(sessionId, opts = {}) {
    try {
        return normalize(JSON.parse((opts.readFile || defaultReadFile)(statePath(sessionId, opts.dir))));
    } catch {
        return empty();
    }
}

/** Lê, aplica `change` e grava. Nunca lança. @returns {boolean} se gravou */
function mutate(sessionId, change, opts = {}) {
    const apply = () => {
        const next = change(load(sessionId, opts));
        if (!next) return false;
        (opts.writeFile || defaultWriteFile)(statePath(sessionId, opts.dir), JSON.stringify(next));
        return true;
    };
    try {
        // Parallel tool calls run parallel hooks: without the lock, two reads of the same state
        // each add their own count and the second write drops the first one.
        if (opts.writeFile) return apply();
        const file = statePath(sessionId, opts.dir);
        fs.mkdirSync(path.dirname(file), { recursive: true, mode: DIR_MODE });
        return withLock(`${file}.lock`, apply);
    } catch {
        return false;
    }
}

const withProject = (state, projectId) => (typeof projectId === "string" && projectId ? { ...state, projectId } : state);

/**
 * O que a memória entregou no último pedido.
 * @param {string} sessionId
 * @param {{ projectId?: string, kind: "fact"|"hint"|"none" }} entry
 * @param {{ dir?: string, readFile?: Function, writeFile?: Function, now?: Function }} [opts]
 */
function recordMemory(sessionId, { projectId, kind }, opts = {}) {
    if (!MEMORY_KINDS.has(kind)) return false;
    const at = (opts.now || Date.now)();
    return mutate(sessionId, (state) => ({ ...withProject(state, projectId), memory: { kind, at } }), opts);
}

/**
 * Soma uma leitura trocada por resumo pelo portão de leitura.
 * @param {string} sessionId
 * @param {{ projectId?: string, tokens: number }} entry - tokens evitados (estimativa)
 */
function recordSaved(sessionId, { projectId, tokens }, opts = {}) {
    const n = count(tokens);
    if (n === 0) return false;
    return mutate(
        sessionId,
        (state) => ({ ...withProject(state, projectId), saved: { tokens: state.saved.tokens + n, reads: state.saved.reads + 1 } }),
        opts
    );
}

/** Só o projeto (início de sessão). */
function recordProject(sessionId, projectId, opts = {}) {
    if (typeof projectId !== "string" || !projectId) return false;
    return mutate(sessionId, (state) => withProject(state, projectId), opts);
}

/**
 * Apaga os estados de sessão com mais de 7 dias. Nunca lança.
 * @returns {number} quantos apagou
 */
function prune(opts = {}) {
    const dir = opts.dir || defaultDir();
    const now = (opts.now || Date.now)();
    let removed = 0;
    try {
        for (const name of fs.readdirSync(dir)) {
            // `.tmp` é sobra de uma escrita interrompida, `.lock` de um processo que morreu
            // segurando o lock: também saem depois de uma semana.
            if (!name.endsWith(".json") && !name.endsWith(".tmp") && !name.endsWith(".lock")) continue;
            const file = path.join(dir, name);
            try {
                if (now - fs.statSync(file).mtimeMs > WEEK_MS) {
                    fs.rmSync(file, { recursive: true, force: true });
                    removed += 1;
                }
            } catch {
                // um arquivo que some no meio não interrompe a limpeza
            }
        }
    } catch {
        return 0;
    }
    return removed;
}

module.exports = { statePath, load, recordMemory, recordSaved, recordProject, prune };
