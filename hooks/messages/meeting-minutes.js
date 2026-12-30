"use strict";

// The person's strings of `hooks/meeting-minutes.js`.

module.exports = {
    en: {
        failed: "Khala could not write the meeting minutes you asked for ({reason}). Check that Claude Code is up to date. Then ask for them again in the Khala console, or choose another Claude there.",
        failedLogin: "Khala could not write the meeting minutes you asked for ({reason}). In a terminal, update Claude Code and run `claude auth login` (the desktop app has its own login). Then ask for the minutes again in the Khala console.",
    },
    "pt-BR": {
        failed: "O Khala não conseguiu escrever a ata que você pediu ({reason}). Confira se o Claude Code está atualizado. Depois, peça a ata de novo no console do Khala ou escolha outro Claude lá.",
        failedLogin: "O Khala não conseguiu escrever a ata que você pediu ({reason}). Num terminal, atualize o Claude Code e rode `claude auth login` (o app tem um login separado). Depois, peça a ata de novo no console do Khala.",
    },
    es: {
        failed: "Khala no pudo escribir el acta que pediste ({reason}). Comprueba que Claude Code esté actualizado. Después, pide el acta de nuevo en la consola de Khala o elige otro Claude allí.",
        failedLogin: "Khala no pudo escribir el acta que pediste ({reason}). En una terminal, actualiza Claude Code y ejecuta `claude auth login` (la app tiene su propio inicio de sesión). Después, pide el acta de nuevo en la consola de Khala.",
    },
};
