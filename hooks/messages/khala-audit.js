"use strict";

/** Text `scripts/khala-audit.js` prints to a person (the `/khala:audit` command shows it). */
module.exports = {
    en: {
        header: "Last {count} steps of the Khala capture ({file}):",
        empty: "No capture step recorded yet ({file}). The trail starts at the next session end or compaction.",
        disabled: "The audit trail is off (KHALA_AUDIT=0).",
        invalidArgument: 'Invalid argument: "{arg}". Use a number from 1 to {max}, or no argument.',
    },
    "pt-BR": {
        header: "Últimos {count} passos da captura do Khala ({file}):",
        empty: "Nenhum passo da captura registrado ainda ({file}). A trilha começa no próximo fim de sessão ou compactação.",
        disabled: "A trilha de auditoria está desligada (KHALA_AUDIT=0).",
        invalidArgument: 'Argumento inválido: "{arg}". Use um número de 1 a {max}, ou nenhum argumento.',
    },
};
