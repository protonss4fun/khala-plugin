"use strict";

/** Text `scripts/device-login.js` prints to a person (the `/khala:login` command shows it). */
module.exports = {
    en: {
        requesting: "Requesting an access code from Khala...",
        server: "Server: {url}",
        open: "Open: {uri}   (code: {code})",
        waiting: "Waiting for approval in the browser...",
        authenticated: "Signed in: {email} (org {org})",
        tokenSaved:
            "Token saved to {file} ({token}). It covers every project on this machine, starting with your next message (the opening summary arrives in the next session)",
        projectEnvOverride:
            "{file} has its own KHALA_API_KEY, which wins over the machine credential in this project. Delete that line to use this login here.",
        codeRequestFailed: "Could not request the access code (HTTP {status}).",
        codeUnexpected: "Unexpected backend response from POST /device/code.",
        statusFailed: "Could not check the login status (HTTP {status}).",
        statusUnexpected: "Unexpected backend response from POST /device/token.",
        timedOut: "Timed out: the code expired before it was approved. Run /khala:login again.",
        denied: "Login denied: the approval was refused in the browser.",
        expired: "Code expired. Run /khala:login again.",
        notLoginOutput: "Not a Khala login output file.",
        outputNotReady: "The login output is not there yet.",
    },
    "pt-BR": {
        requesting: "Solicitando código de acesso ao Khala...",
        server: "Servidor: {url}",
        open: "Abra: {uri}   (código: {code})",
        waiting: "Aguardando aprovação no navegador...",
        authenticated: "Autenticado: {email} (org {org})",
        tokenSaved:
            "Token salvo em {file} ({token}). Vale para todo projeto desta máquina, já na próxima mensagem (o resumo de abertura chega na próxima sessão)",
        projectEnvOverride:
            "{file} tem KHALA_API_KEY própria, que vence a credencial da máquina neste projeto. Apague essa linha para usar este login aqui.",
        codeRequestFailed: "Falha ao solicitar o código de acesso (HTTP {status}).",
        codeUnexpected: "Resposta inesperada do backend em POST /device/code.",
        statusFailed: "Falha ao consultar o status do login (HTTP {status}).",
        statusUnexpected: "Resposta inesperada do backend em POST /device/token.",
        timedOut: "Tempo esgotado: o código expirou antes da aprovação. Rode /khala:login novamente.",
        denied: "Login negado: a aprovação foi recusada no navegador.",
        expired: "Código expirado. Rode /khala:login novamente.",
        notLoginOutput: "Este não é um arquivo de saída de login do Khala.",
        outputNotReady: "A saída do login ainda não está lá.",
    },
    es: {
        requesting: "Solicitando un código de acceso a Khala...",
        server: "Servidor: {url}",
        open: "Abre: {uri}   (código: {code})",
        waiting: "Esperando la aprobación en el navegador...",
        authenticated: "Sesión iniciada: {email} (org {org})",
        tokenSaved:
            "Token guardado en {file} ({token}). Vale para todos los proyectos de esta máquina, desde tu próximo mensaje (el resumen de apertura llega en la próxima sesión)",
        projectEnvOverride:
            "{file} tiene su propia KHALA_API_KEY, que tiene prioridad sobre la credencial de la máquina en este proyecto. Borra esa línea para usar este inicio de sesión aquí.",
        codeRequestFailed: "No se pudo solicitar el código de acceso (HTTP {status}).",
        codeUnexpected: "Respuesta inesperada del backend en POST /device/code.",
        statusFailed: "No se pudo consultar el estado del inicio de sesión (HTTP {status}).",
        statusUnexpected: "Respuesta inesperada del backend en POST /device/token.",
        timedOut: "Tiempo agotado: el código expiró antes de ser aprobado. Ejecuta /khala:login de nuevo.",
        denied: "Inicio de sesión denegado: la aprobación se rechazó en el navegador.",
        expired: "Código expirado. Ejecuta /khala:login de nuevo.",
        notLoginOutput: "No es un archivo de salida de inicio de sesión de Khala.",
        outputNotReady: "La salida del inicio de sesión todavía no está disponible.",
    },
};
