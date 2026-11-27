"use strict";

// Frescor por arquivo de uma observação — a peça central da tese do Khala: o modelo só
// recebe um fato da memória se TODO arquivo que ele cita continua igual a quando o fato
// nasceu. Arquivo que mudou depois, ou que sumiu, torna o fato velho; fato que não cita
// arquivo nenhum não tem como ser conferido.
//
// Zero dependência externa e zero rede: só `stat` no disco (injetável para teste).
// A ideia é a mesma do `isFresh` de `hooks/memory-answer.js`; este módulo é a versão
// compartilhada, para que os hooks passem a usar uma régua só.

const fs = require("node:fs");
const path = require("node:path");

const FRESH = "fresh";
const STALE = "stale";
const UNVERIFIABLE = "unverifiable";

/**
 * Os arquivos que a observação cita, sem repetição e sem vazio. Aceita o formato do digest
 * do `SessionStart` (`arquivos`) e o das observações cruas (`files`, `filesRead`,
 * `filesModified`).
 * @param {object} observation
 * @returns {string[]}
 */
function citedFiles(observation) {
    if (!observation || typeof observation !== "object") return [];
    const lists = [observation.files, observation.filesRead, observation.filesModified];
    const all = lists.filter(Array.isArray).flat();
    return [...new Set(all.filter((file) => typeof file === "string" && file.trim() !== ""))];
}

/** Caminho absoluto do arquivo sob a raiz; `null` se ele escapa dela (`../fora`). */
function resolveUnder(root, file) {
    const abs = path.resolve(root, file);
    return abs === root || abs.startsWith(root + path.sep) ? abs : null;
}

/**
 * O frescor de UMA observação.
 *   - `fresh`: cita arquivo, todos existem sob `root` e nenhum tem `mtime` depois do `createdAt`.
 *   - `stale`: algum arquivo mudou depois, sumiu, não pôde ser lido ou fica fora de `root`.
 *   - `unverifiable`: não cita arquivo (ou falta `root`/`createdAt` válido para conferir).
 * @param {object} observation - item do digest (`arquivos`, `createdAt`)
 * @param {{ root?: string, stat?: Function }} [options] - `stat` padrão = `fs.statSync`
 * @returns {"fresh"|"stale"|"unverifiable"}
 */
function checkFreshness(observation, { root, stat = fs.statSync } = {}) {
    const files = citedFiles(observation);
    const created = Date.parse(observation && observation.createdAt);
    if (files.length === 0 || !root || !Number.isFinite(created)) return UNVERIFIABLE;
    const base = path.resolve(root);
    for (const file of files) {
        const abs = resolveUnder(base, file);
        if (!abs) return STALE;
        try {
            if (!(stat(abs).mtimeMs <= created)) return STALE;
        } catch {
            return STALE; // arquivo sumiu (ou ilegível) → o fato não vale mais
        }
    }
    return FRESH;
}

/**
 * Classifica uma lista inteira e conta cada estado — as contagens que o resumo mostra.
 * @param {Array} observations
 * @param {{ root?: string, stat?: Function }} [options]
 * @returns {{ statuses: Map<object, string>, counts: { fresh: number, stale: number, unverifiable: number } }}
 */
function classifyFreshness(observations, options = {}) {
    const items = Array.isArray(observations) ? observations : [];
    const statuses = new Map(items.map((obs) => [obs, checkFreshness(obs, options)]));
    const counts = { fresh: 0, stale: 0, unverifiable: 0 };
    statuses.forEach((status) => {
        counts[status] += 1;
    });
    return { statuses, counts };
}

module.exports = { FRESH, STALE, UNVERIFIABLE, citedFiles, checkFreshness, classifyFreshness };
