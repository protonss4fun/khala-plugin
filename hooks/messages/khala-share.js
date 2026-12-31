"use strict";

/** Text `scripts/khala-share.js` prints to a person (the `/khala:share` command shows it). */
module.exports = {
    en: {
        statusOn: "Shared consciousness: ON. You contribute to and use the collective memory of {tenant}.",
        statusOff:
            "Shared consciousness: OFF. Your sessions start without the team summary, and what they learn on their own is discarded. The AI still searches the memory, and what you ask it to save still goes to the team.",
        noApiKey: "KHALA_API_KEY is not set. Run /khala:login first.",
        invalidArgument: 'Invalid argument: "{arg}". Use "on", "off" or no argument.',
        meFailed: "Could not read /me (HTTP {status}).",
        meUpdateFailed: "Could not update /me (HTTP {status}).",
        meGetUnexpected: "Unexpected backend response from GET /me.",
        mePatchUnexpected: "Unexpected backend response from PATCH /me.",
    },
    "pt-BR": {
        statusOn: "Consciência compartilhada: ATIVADA. Você contribui e consome a memória coletiva de {tenant}.",
        statusOff:
            "Consciência compartilhada: DESATIVADA. Suas sessões começam sem o resumo do time, e o que aprendem sozinhas é descartado. A IA continua consultando a memória, e o que você pede para guardar continua indo para o time.",
        noApiKey: "KHALA_API_KEY não configurada. Rode /khala:login primeiro.",
        invalidArgument: 'Argumento inválido: "{arg}". Use "on", "off" ou nenhum argumento.',
        meFailed: "Falha ao consultar /me (HTTP {status}).",
        meUpdateFailed: "Falha ao atualizar /me (HTTP {status}).",
        meGetUnexpected: "Resposta inesperada do backend em GET /me.",
        mePatchUnexpected: "Resposta inesperada do backend em PATCH /me.",
    },
    es: {
        statusOn: "Conciencia compartida: ACTIVADA. Contribuyes a la memoria colectiva de {tenant} y la usas.",
        statusOff:
            "Conciencia compartida: DESACTIVADA. Tus sesiones empiezan sin el resumen del equipo, y lo que aprenden por su cuenta se descarta. La IA sigue consultando la memoria, y lo que pides guardar sigue yendo al equipo.",
        noApiKey: "KHALA_API_KEY no está configurada. Ejecuta /khala:login primero.",
        invalidArgument: 'Argumento no válido: "{arg}". Usa "on", "off" o ningún argumento.',
        meFailed: "No se pudo consultar /me (HTTP {status}).",
        meUpdateFailed: "No se pudo actualizar /me (HTTP {status}).",
        meGetUnexpected: "Respuesta inesperada del backend en GET /me.",
        mePatchUnexpected: "Respuesta inesperada del backend en PATCH /me.",
    },
};
