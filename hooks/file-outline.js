"use strict";

// O MAPA de um arquivo — símbolos e a faixa de linhas de cada um — montado na hora, a partir
// do arquivo em disco. Vai junto da negação do portão de leitura: em vez de "não leia", o
// agente recebe "leia só `sed -n 225,264p`".
//
// Por que aqui, e não no índice ou num MCP como o `smart_outline` do claude-mem: o hook roda na
// máquina de quem trabalha, com o arquivo ali. Montar o mapa custa milissegundos, nunca está
// desatualizado e não acrescenta nenhuma ferramenta ao prompt (o custo fixo que o Khala já
// paga — ~745 tokens por pedido, medido em 16/10/2026).
//
// É heurística de linha, não AST: erra para o lado de MOSTRAR menos. Linguagem sem padrão
// conhecido devolve mapa vazio, e a negação segue só com a memória.
//
// Só módulos nativos (o diretório hooks/ não tem node_modules).

const path = require("path");

// Palavras que parecem chamada de método mas são controle de fluxo.
const NOT_METHODS = new Set(["if", "for", "while", "switch", "catch", "function", "return", "with", "else"]);

const JS_PATTERNS = [
    { kind: "class", re: /^\s*(?:export\s+(?:default\s+)?)?class\s+([A-Za-z_$][\w$]*)/ },
    { kind: "function", re: /^\s*(?:export\s+(?:default\s+)?)?(?:async\s+)?function\s*\*?\s*([A-Za-z_$][\w$]*)\s*\(/ },
    { kind: "function", re: /^\s*(?:export\s+)?(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*(?:async\s*)?(?:\([^)]*\)|[A-Za-z_$][\w$]*)\s*=>/ },
    { kind: "function", re: /^\s*(?:export\s+)?(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*(?:async\s+)?function\b/ },
    { kind: "method", re: /^\s{2,}(?:static\s+)?(?:async\s+)?\*?([A-Za-z_$][\w$]*)\s*\([^)]*\)\s*\{\s*$/ },
    { kind: "method", re: /^\s{2,}(?:static\s+)?(?:async\s+)?\*?([A-Za-z_$][\w$]*)\s*\(\{?[^)]*$/ },
];
const PY_PATTERNS = [
    { kind: "class", re: /^\s*class\s+([A-Za-z_]\w*)/ },
    { kind: "function", re: /^\s*(?:async\s+)?def\s+([A-Za-z_]\w*)\s*\(/ },
];
const BY_EXT = {
    ".js": JS_PATTERNS, ".cjs": JS_PATTERNS, ".mjs": JS_PATTERNS, ".jsx": JS_PATTERNS,
    ".ts": JS_PATTERNS, ".tsx": JS_PATTERNS, ".py": PY_PATTERNS,
};
// Teto do mapa: o motivo da negação precisa caber.
const MAX_SYMBOLS = 40;

/**
 * Os símbolos de um arquivo, cada um com a linha onde começa e onde termina (a linha antes do
 * próximo símbolo, ou o fim do arquivo).
 * @param {string} text - conteúdo do arquivo
 * @param {string} file - nome (a extensão escolhe os padrões)
 * @returns {Array<{ name: string, kind: string, start: number, end: number }>}
 */
function outline(text, file) {
    const patterns = BY_EXT[path.extname(String(file)).toLowerCase()];
    if (!patterns || typeof text !== "string") return [];
    const lines = text.split("\n");
    const found = [];
    lines.forEach((line, index) => {
        for (const { kind, re } of patterns) {
            const m = line.match(re);
            if (m && !NOT_METHODS.has(m[1])) {
                found.push({ name: m[1], kind, start: index + 1 });
                break;
            }
        }
    });
    // Each symbol ends before the NEXT symbol in the file, computed before the cap: otherwise the
    // last shown symbol would claim every line up to the end of a long file.
    const withEnds = found.map((sym, i) => ({ ...sym, end: i + 1 < found.length ? found[i + 1].start - 1 : lines.length }));
    const shown = withEnds.slice(0, MAX_SYMBOLS);
    // Not enumerable: the list stays a plain list of symbols for every other reader.
    Object.defineProperty(shown, "omitted", { value: withEnds.length - shown.length });
    return shown;
}

/**
 * O mapa em texto, uma linha por símbolo: `  225–264  listDocuments`. "" quando vazio. When the
 * outline was capped, a last line says how many symbols were left out.
 */
function formatOutline(symbols) {
    if (!symbols.length) return "";
    const lines = symbols.map((s) => `  ${String(s.start).padStart(4)}–${s.end}  ${s.name}`);
    if (symbols.omitted > 0) lines.push(`  +${symbols.omitted} símbolos`);
    return lines.join("\n");
}

module.exports = { outline, formatOutline, MAX_SYMBOLS };
