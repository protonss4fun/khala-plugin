"use strict";

/** Text `scripts/khala-audit.js` prints to a person (the `/khala:audit` command shows it). */
module.exports = {
    en: {
        header: "Last {count} steps of the Khala capture and read gate ({file}):",
        empty: "No step recorded yet ({file}). The trail starts at the next session end, compaction, or read the read gate answers with memory.",
        disabled: "The audit trail is off (KHALA_AUDIT=0).",
        invalidArgument: 'Invalid argument: "{arg}". Use a number from 1 to {max}, or no argument.',
    },
    "pt-BR": {
        header: "Últimos {count} passos da captura e do read-gate do Khala ({file}):",
        empty: "Nenhum passo registrado ainda ({file}). A trilha começa no próximo fim de sessão, compactação ou leitura que o read-gate responder com a memória.",
        disabled: "A trilha de auditoria está desligada (KHALA_AUDIT=0).",
        invalidArgument: 'Argumento inválido: "{arg}". Use um número de 1 a {max}, ou nenhum argumento.',
    },
};
