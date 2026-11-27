"use strict";

// GATE DE CONFIANÇA "sharp / split" — a mesma régua de score do kNN para todo hook que injeta
// memória no turno (`memory-answer.js`, `error-recall.js`).
//
//   score ≥ sharp          → injeta a resposta (o fato, a correção);
//   split ≤ score < sharp  → injeta só o aviso: há memória possivelmente relacionada, consulte o MCP;
//   score < split          → silêncio.
//
// O aviso não afirma nada: quem decide buscar é o modelo, pelo MCP. É o meio-termo entre empurrar
// um fato duvidoso para o contexto e calar sobre algo que talvez importe.
//
// Calibração (2026-11-03, busca kNN no projeto do benchmark, sem LLM):
// perguntas sem relação e o controle ficaram em 0,645–0,701; resultados do benchmark SEM o fato
// chegaram a 0,750; os COM o fato, 0,717–0,820. Daí sharp 0,78 (acima de todo resultado sem o
// fato) e split 0,71 (logo acima do maior "sem relação"). Amostra pequena: ponto de partida.
//
// Só módulos nativos (o diretório hooks/ não tem node_modules).

const SPLIT_HINT = [
    "Khala: há memória do time possivelmente relacionada a isto, mas sem confiança para afirmar.",
    "Consulte o MCP do Khala (search_memory) antes de explorar o código do zero.",
].join("\n");

/** Um limiar válido do ambiente (0 < v ≤ 1), ou undefined. */
function thresholdFrom(value) {
    const v = Number.parseFloat(value);
    return Number.isFinite(v) && v > 0 && v <= 1 ? v : undefined;
}

/**
 * Os limiares do hook, lidos do ambiente: `<PREFIXO>_SHARP` (ou o nome antigo
 * `<PREFIXO>_MIN_SCORE`) e `<PREFIXO>_SPLIT`. O split nunca passa do sharp — com os dois
 * iguais, a faixa split fica fechada.
 * @param {object} env
 * @param {string} prefix - ex.: "KHALA_MEMORY_ANSWER"
 * @param {{ sharp: number, split: number }} defaults
 * @returns {{ sharp: number, split: number }}
 */
function readThresholds(env, prefix, defaults) {
    const sharp = thresholdFrom(env[`${prefix}_SHARP`]) ?? thresholdFrom(env[`${prefix}_MIN_SCORE`]) ?? defaults.sharp;
    const split = thresholdFrom(env[`${prefix}_SPLIT`]) ?? defaults.split;
    return { sharp, split: Math.min(split, sharp) };
}

/**
 * Em que faixa o score cai.
 * @param {unknown} score
 * @param {{ sharp: number, split: number }} thresholds
 * @returns {"sharp"|"split"|"silent"}
 */
function classify(score, { sharp, split }) {
    const s = Number(score);
    if (score === null || score === undefined || !Number.isFinite(s)) return "silent";
    if (s >= sharp) return "sharp";
    if (s >= split) return "split";
    return "silent";
}

module.exports = { readThresholds, classify, SPLIT_HINT };
