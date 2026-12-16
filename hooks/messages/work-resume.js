"use strict";

/**
 * What the session start shows a PERSON when the last session in the folder left work to pick up
 * (`hooks/work-resume.js`). The model's text is English only and lives there.
 */

module.exports = {
    en: {
        minutes: "{n} min",
        hours: "{n} h",
        days: "{n} days",
        stoppedLimit: "Khala · you stopped here {ago} ago, when the account reached its limit or lost access.",
        stopped: "Khala · you stopped here {ago} ago.",
        maybeOpen: "That session may still be open in another window.",
        left: ({ title, open, total, next }) => `${title}: ${open} of ${total} steps left. Next: ${next}.`,
        question: "{title}: a question was left open: {ask}",
        onlyTitle: "{title}",
        untitled: "Untitled work",
        hint: 'Write "continue" to pick it up, or go on with something else.',
    },
    "pt-BR": {
        minutes: "{n} min",
        hours: "{n} h",
        days: "{n} dias",
        stoppedLimit: "Khala · você parou aqui há {ago}, quando a conta bateu no limite ou perdeu o acesso.",
        stopped: "Khala · você parou aqui há {ago}.",
        maybeOpen: "Essa sessão pode ainda estar aberta em outra janela.",
        left: ({ title, open, total, next }) => `${title}: ${open === 1 ? "falta" : "faltam"} ${open} de ${total} passos. Próximo: ${next}.`,
        question: "{title}: ficou uma pergunta em aberto: {ask}",
        onlyTitle: "{title}",
        untitled: "Trabalho sem título",
        hint: 'Escreva "continue" para retomar, ou siga com outro assunto.',
    },
    es: {
        minutes: "{n} min",
        hours: "{n} h",
        days: "{n} días",
        stoppedLimit: "Khala · paraste aquí hace {ago}, cuando la cuenta llegó a su límite o perdió el acceso.",
        stopped: "Khala · paraste aquí hace {ago}.",
        maybeOpen: "Esa sesión puede seguir abierta en otra ventana.",
        left: ({ title, open, total, next }) => `${title}: ${open === 1 ? "falta" : "faltan"} ${open} de ${total} pasos. Siguiente: ${next}.`,
        question: "{title}: quedó una pregunta abierta: {ask}",
        onlyTitle: "{title}",
        untitled: "Trabajo sin título",
        hint: 'Escribe "continúa" para retomarlo, o sigue con otro tema.',
    },
};
