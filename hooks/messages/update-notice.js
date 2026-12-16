"use strict";

// The person's strings of `hooks/update-notice.js`.

const COMMAND = "claude plugin marketplace update khala && claude plugin update khala@khala";

module.exports = {
    en: {
        available: `Khala {latest} is available (you have {installed}). To update, run in a terminal:\n${COMMAND}\nThen open a new session.`,
    },
    "pt-BR": {
        available: `Khala {latest} disponível (você tem a {installed}). Para atualizar, rode no terminal:\n${COMMAND}\nDepois, abra uma sessão nova.`,
    },
    es: {
        available: `Khala {latest} disponible (tienes la {installed}). Para actualizar, ejecuta en la terminal:\n${COMMAND}\nDespués, abre una sesión nueva.`,
    },
};
