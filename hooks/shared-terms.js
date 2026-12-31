"use strict";

// THE WORDS TWO TEXTS SHARE, to tell a memory about the request from one that only sounds like it.
//
// The score alone does not: with 100 real decisions, 5 of 23 unrelated prompts had one above the
// 0.78 cut, and asking for two shared words left none (measured 2026-12-31; see memory-answer.js).

const MIN_WORD = 4;
// Compared by the first letters, so that plurals and verb endings match. A crude stem, on purpose: it
// also takes "controller" for "control".
const STEM = 6;

/** Words too common, in the three languages of the product, to say what a text is about. Compared by the stem too. */
const COMMON = [
    "about after also anterior before code does each earlier every file files from have implement into just make more must only other project session should some team test tests that their them then there these they this those were what when where which will with would write your decided decision error errors function",
    "agora ainda antes aqui arquivo arquivos cada como decidiu decisao decisoes depois deve essa esse esta este faca foram implemente erro erros funcao funcoes isso jest mais menos muito mude nova novo numa onde para pela pelas pelo pelos pode projeto quais qual quando quem rode seus sessao sessoes suas tambem teste testes time toda todas todo todos entre escreva sobre khala utils",
    "ahora antes aqui archivo archivos cada como cuando cual cuales decidio decision deben despues desde donde equipo escribe esta este esto funcion haga hasta implementa nueva nuevo otra otro para pero porque prueba pruebas proyecto puede quien sesion sobre tambien tiene toda todas todo todos",
];

const plain = (text) =>
    String(text || "")
        .normalize("NFD")
        .replace(/\p{M}/gu, "")
        .toLowerCase();

const stem = (word) => word.slice(0, STEM);

const COMMON_STEMS = new Set(COMMON.join(" ").split(" ").map(stem));

function termsOf(text) {
    const words = plain(text).match(/[a-z0-9]+/g) || [];
    return new Set(words.filter((word) => word.length >= MIN_WORD).map(stem).filter((term) => !COMMON_STEMS.has(term)));
}

/**
 * @param {string} a
 * @param {string} b
 * @returns {string[]} the stems present in both, each once
 */
function sharedTerms(a, b) {
    const other = termsOf(b);
    return [...termsOf(a)].filter((term) => other.has(term));
}

module.exports = { sharedTerms };
