"use strict";

// O QUE ESTA SESSÃO JÁ VIU — estado por sessão, comum aos hooks.
//
// Cada hook roda num processo novo, então "já mostrei isto nesta sessão?" só tem resposta se
// ficar gravado em algum lugar. O portão de leitura guardava isso sozinho; a resposta da memória
// precisava do mesmo (não injetar o mesmo fato duas vezes). Um módulo só, para as duas cópias não
// divergirem na primeira correção.
//
// Um arquivo por (sessão, tipo) no tmp do sistema: `khala-<kind>-<sessão>.json`, contendo a lista
// de chaves já vistas. Permissão 0600 — o conteúdo diz o que a pessoa leu e perguntou.
//
// Tolerante: arquivo ausente, corrompido ou ilegível vale como "nada visto"; falha ao gravar é
// engolida. Errar aqui custa no máximo uma repetição, e um hook nunca pode quebrar por isso.
//
// Só módulos nativos (o diretório hooks/ não tem node_modules).

const fs = require("fs");
const os = require("os");
const path = require("path");

/** Só letras, dígitos, `_` e `-` entram no nome do arquivo — o id vem de fora. */
function sanitize(value, fallback) {
    const text = String(value || "").replace(/[^A-Za-z0-9_-]/g, "_");
    return text || fallback;
}

/**
 * Caminho do estado de um tipo, nesta sessão.
 * @param {string} sessionId
 * @param {string} kind - ex.: "read-gate", "memory-answer"
 * @param {string} [dir=os.tmpdir()]
 */
function seenPath(sessionId, kind, dir = os.tmpdir()) {
    return path.join(dir, `khala-${sanitize(kind, "seen")}-${sanitize(sessionId, "nosession")}.json`);
}

function defaultReadFile(file) {
    return fs.readFileSync(file, "utf8");
}

function defaultWriteFile(file, text) {
    fs.writeFileSync(file, text, { encoding: "utf8", mode: 0o600 });
    // `mode` só vale na criação: um arquivo antigo mais aberto é fechado aqui.
    fs.chmodSync(file, 0o600);
}

/**
 * As chaves já vistas. Qualquer problema → lista vazia.
 * @param {string} sessionId
 * @param {string} kind
 * @param {{ dir?: string, readFile?: Function }} [opts]
 * @returns {string[]}
 */
function loadSeen(sessionId, kind, opts = {}) {
    try {
        const list = JSON.parse((opts.readFile || defaultReadFile)(seenPath(sessionId, kind, opts.dir)));
        return Array.isArray(list) ? list.filter((k) => typeof k === "string") : [];
    } catch {
        return [];
    }
}

/** A chave já foi vista nesta sessão? */
function hasSeen(sessionId, kind, key, opts = {}) {
    return loadSeen(sessionId, kind, opts).includes(String(key));
}

/**
 * Registra a chave. Idempotente; nunca lança.
 * @returns {boolean} se gravou
 */
function markSeen(sessionId, kind, key, opts = {}) {
    try {
        const seen = loadSeen(sessionId, kind, opts);
        const k = String(key);
        if (seen.includes(k)) return true;
        (opts.writeFile || defaultWriteFile)(seenPath(sessionId, kind, opts.dir), JSON.stringify([...seen, k]));
        return true;
    } catch {
        return false;
    }
}

/**
 * As contagens por chave desta sessão (`{ chave: { count, ...dados } }`). Arquivo ausente,
 * corrompido ou que não seja um objeto → `{}`. Usa o mesmo arquivo por (sessão, tipo) que as
 * chaves vistas, num tipo próprio (ex.: "error-recall").
 * @param {string} sessionId
 * @param {string} kind
 * @param {{ dir?: string, readFile?: Function }} [opts]
 * @returns {Object<string, { count: number }>}
 */
function loadCounts(sessionId, kind, opts = {}) {
    try {
        const value = JSON.parse((opts.readFile || defaultReadFile)(seenPath(sessionId, kind, opts.dir)));
        return value && typeof value === "object" && !Array.isArray(value) ? value : {};
    } catch {
        return {};
    }
}

/**
 * Soma uma ocorrência da chave e guarda `data` (os dados mais recentes) junto. Nunca lança.
 * @param {string} sessionId
 * @param {string} kind
 * @param {string} key
 * @param {object} [data]
 * @param {{ dir?: string, readFile?: Function, writeFile?: Function }} [opts]
 * @returns {number} a contagem nova; 0 quando não conseguiu gravar (o chamador não age)
 */
function bumpCount(sessionId, kind, key, data = {}, opts = {}) {
    try {
        const counts = loadCounts(sessionId, kind, opts);
        const k = String(key);
        const previous = counts[k] && Number.isInteger(counts[k].count) ? counts[k].count : 0;
        const next = { ...counts, [k]: { ...data, count: previous + 1 } };
        (opts.writeFile || defaultWriteFile)(seenPath(sessionId, kind, opts.dir), JSON.stringify(next));
        return previous + 1;
    } catch {
        return 0;
    }
}

module.exports = { seenPath, loadSeen, hasSeen, markSeen, loadCounts, bumpCount };
