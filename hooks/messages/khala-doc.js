"use strict";

/** Text `scripts/khala-doc.js` prints to a person (the `/khala:doc` command shows it). */

const USAGE =
    "node scripts/khala-doc.js context <file> [--project <id>] [--refresh]\n  node scripts/khala-doc.js send <file> <reading.json> [--project <id>] [--replace]\n  node scripts/khala-doc.js compare <file> <reading.json> [--project <id>]";

module.exports = {
    en: {
        usage: `Invalid use. Use:\n  ${USAGE}`,
        noApiKey: "KHALA_API_KEY is not set. Run /khala:login first.",
        noProject: "Could not tell which project this is. Run it inside the project or pass --project <id>.",
        unsupportedFile: "Only .md, .markdown and .pdf files are accepted.",
        fileUnreadable: "The file could not be read: {file}",
        fileTooLarge: "The file is over 20 MB, the limit for a document.",
        contentMismatch: "The file's content does not match its extension: a .pdf must be a PDF, and a .md or .markdown must be UTF-8 text.",

        usingCopy: "Khala did not answer ({reason}). Using this machine's copy of the reading prompt, version {version}.",
        promptUnavailable: "Could not get the reading prompt from Khala ({reason}), and this machine has no copy of the last 7 days. Try again later.",
        promptOldApi: "This Khala server does not have the reading prompt: it is older than this command. Ask whoever runs it to update.",
        unexpectedAnswer: "unexpected answer",

        readingUnreadable: "The reading file could not be read: {file}",
        sourceProject: "This reading was made for another project ({read}), not for {project}. Nothing was sent. Run /khala:doc again for the project you want.",
        sourceChanged: "The file changed after it was read, or the record of what was read is gone: read it again. Nothing was sent. Run /khala:doc again.",
        readingNotJson: "The reading is not valid JSON. Nothing was sent.",
        readingTooLarge: "The reading is too large: the limit is 900 KB. Shorten the sections and send again.",
        readingInvalid: "The reading is invalid. Nothing was sent. Fix and send again:\n{problems}",
        placeTop: "field {field}: {problem}",
        placeSection: "section {section}, field {field}: {problem}",
        placeObservation: "observation {observation}, field {field}: {problem}",
        problemObject: "must be an object",
        problemUnknown: "has a field that is not accepted (accepted: {allowed})",
        problemText: "must be text and not blank",
        problemLong: "over {max} characters",
        problemInteger: "must be a whole number from 1",
        problemCount: "must be a list of {min} to {max} items",
        problemKind: "must be one of: {allowed}",
        problemOrder: "the first page comes after the last",

        sent: ({ project, version, sections, observations }) =>
            `Document sent to the project ${project}: version ${version}, ${sections} ${sections === 1 ? "section" : "sections"}${
                observations ? ` and ${observations} ${observations === 1 ? "observation" : "observations"}` : ""
            }.`,
        blocked: ({ project, sections }) =>
            `Document received in the project ${project} (${sections} ${sections === 1 ? "section" : "sections"}), but the content filter blocked it. An organization admin must release it in Alerts.`,
        blockedVersion: ({ project, version, sections }) =>
            `New version received in the project ${project} (${sections} ${sections === 1 ? "section" : "sections"}), but the content filter blocked it. An organization admin must release it in Alerts; until then, version ${version} stays in use.`,
        notConfirmed: "Khala answered, but not with the document. Check in the portal whether it arrived before sending again.",

        exists: ({ name, version, author }) =>
            `The project already has ${name}${version ? `, version ${version}` : ""}${author ? `, sent by ${author}` : ""}. To replace it, send again with --replace.`,
        nameTaken: "The document may have changed during the send: send again. If it is refused again, another person sent a document with this name: rename the file, or ask its author or an organization admin to replace it.",
        projectNameTaken: "This project name is not available. Nothing was sent. Use --project with the name of an existing project, or ask an organization admin.",
        projectRestricted: "This project is restricted and you do not have access. Ask an organization admin for access, then start a new session.",
        projectUnknown: "The project does not exist in Khala yet, or this Khala server is older than this command. Nothing was sent.",
        tooLarge: "The document is too large: the limits are 20 MB, 500 pages and 2,000,000 characters.",
        contentBlocked: "The content filter blocked this file. Nothing was saved. Remove the blocked part from the file and run /khala:doc again.",
        quotaExceeded: "The document does not fit the organization's monthly quota.",
        unsupportedType: "Khala did not accept the file: it must be a readable .md, .markdown or .pdf.",
        noText: "The document has no text.",
        readingRefused:
            "Khala refused the reading: it is out of the limits, or a secret (a key, for example) spans more than one section. Remove any secret from the reading and send again. If the reading has observations, this Khala server may be older than this command: send again without them.",
        badKey: "Khala did not accept the API key: it is invalid, expired or revoked. Run /khala:login again.",
        orgSuspended: "The organization is suspended. Contact Khala support.",
        orgDeactivated: "The organization was deactivated.",
        userSuspended: "Your access to the organization is suspended. Ask an organization admin.",
        noWriteAccess: "You do not have write access to send documents. Ask an organization admin.",
        tooManyRequests: ({ seconds }) => `Too many requests. Wait ${seconds ? `${seconds} seconds` : "a minute"} and try again.`,
        serverError: "Khala failed to process the request (HTTP {status}). Try again later.",
        refused: "Khala refused the request (HTTP {status}).",
        timeout: "Khala did not answer in time. The document may have arrived: check in the portal before sending again.",
        gatewayError: "Khala did not finish answering (HTTP {status}). The document may have arrived: check in the portal before sending again.",
        unreachable: "Could not reach Khala ({reason}). Try again.",
        compareUnavailable: "Could not compare with the version in Khala ({reason}). Nothing was changed. Try again later.",
        compareOldApi: "This Khala server cannot compare versions yet: ask whoever runs it to update Khala. Nothing was changed.",
        compareUnexpected: "Khala answered the comparison with something this command does not understand. Nothing was changed.",
        compareNeedsContext: "compare only compares a reading made by /khala:doc after send found a document with this name: the same readingPath. Nothing was sent.",
        unexpected: "Unexpected failure ({reason}).",
    },
    "pt-BR": {
        usage: `Uso inválido. Use:\n  ${USAGE}`,
        noApiKey: "KHALA_API_KEY não configurada. Rode /khala:login primeiro.",
        noProject: "Não deu para saber qual é o projeto. Rode dentro do projeto ou passe --project <id>.",
        unsupportedFile: "Só são aceitos arquivos .md, .markdown e .pdf.",
        fileUnreadable: "Não foi possível ler o arquivo: {file}",
        fileTooLarge: "O arquivo passa de 20 MB, o limite de um documento.",
        contentMismatch: "O conteúdo do arquivo não corresponde à extensão: um .pdf precisa ser um PDF, e um .md ou .markdown precisa ser texto em UTF-8.",

        usingCopy: "O Khala não respondeu ({reason}). Usando a cópia do prompt de leitura desta máquina, versão {version}.",
        promptUnavailable: "Não foi possível buscar o prompt de leitura no Khala ({reason}), e esta máquina não tem cópia dos últimos 7 dias. Tente mais tarde.",
        promptOldApi: "Este servidor do Khala não tem o prompt de leitura: é mais antigo que este comando. Peça a atualização a quem o mantém.",
        unexpectedAnswer: "resposta inesperada",

        readingUnreadable: "Não foi possível ler o arquivo da leitura: {file}",
        sourceProject: "Esta leitura foi feita para outro projeto ({read}), não para {project}. Nada foi enviado. Rode /khala:doc de novo para o projeto que você quer.",
        sourceChanged: "O arquivo mudou depois de lido, ou o registro do que foi lido sumiu: leia de novo. Nada foi enviado. Rode /khala:doc de novo.",
        readingNotJson: "A leitura não é um JSON válido. Nada foi enviado.",
        readingTooLarge: "A leitura é grande demais: o limite é 900 KB. Encurte as seções e envie de novo.",
        readingInvalid: "A leitura é inválida. Nada foi enviado. Corrija e envie de novo:\n{problems}",
        placeTop: "campo {field}: {problem}",
        placeSection: "seção {section}, campo {field}: {problem}",
        placeObservation: "observação {observation}, campo {field}: {problem}",
        problemObject: "precisa ser um objeto",
        problemUnknown: "tem um campo que não é aceito (aceitos: {allowed})",
        problemText: "precisa ser texto e não pode ficar em branco",
        problemLong: "passa de {max} caracteres",
        problemInteger: "precisa ser um número inteiro a partir de 1",
        problemCount: "precisa ser uma lista de {min} a {max} itens",
        problemKind: "precisa ser um destes: {allowed}",
        problemOrder: "a primeira página vem depois da última",

        sent: ({ project, version, sections, observations }) =>
            `Documento enviado para o projeto ${project}: versão ${version}, ${sections} ${sections === 1 ? "seção" : "seções"}${
                observations ? ` e ${observations} ${observations === 1 ? "observação" : "observações"}` : ""
            }.`,
        blocked: ({ project, sections }) =>
            `Documento recebido no projeto ${project} (${sections} ${sections === 1 ? "seção" : "seções"}), mas o filtro de conteúdo o bloqueou. Um admin da organização precisa liberar em Alertas.`,
        blockedVersion: ({ project, version, sections }) =>
            `Versão nova recebida no projeto ${project} (${sections} ${sections === 1 ? "seção" : "seções"}), mas o filtro de conteúdo a bloqueou. Um admin da organização precisa liberar em Alertas; até lá, vale a versão ${version}.`,
        notConfirmed: "O Khala respondeu, mas não com o documento. Confira no portal se ele chegou antes de enviar de novo.",

        exists: ({ name, version, author }) =>
            `O projeto já tem ${name}${version ? `, versão ${version}` : ""}${author ? `, enviado por ${author}` : ""}. Para trocar, envie de novo com --replace.`,
        nameTaken: "O documento pode ter mudado durante o envio: envie de novo. Se for recusado outra vez, outra pessoa enviou um documento com este nome: renomeie o arquivo, ou peça a troca ao autor ou a um admin da organização.",
        projectNameTaken: "Este nome de projeto não está disponível. Nada foi enviado. Use --project com o nome de um projeto que já existe, ou fale com um admin da organização.",
        projectRestricted: "Este projeto é restrito e você não tem acesso. Peça acesso a um admin da organização e abra uma sessão nova.",
        projectUnknown: "O projeto ainda não existe no Khala, ou este servidor do Khala é mais antigo que este comando. Nada foi enviado.",
        tooLarge: "O documento é grande demais: os limites são 20 MB, 500 páginas e 2.000.000 de caracteres.",
        contentBlocked: "O filtro de conteúdo bloqueou este arquivo e nada foi salvo. Tire o trecho bloqueado do arquivo e rode /khala:doc de novo.",
        quotaExceeded: "O documento não cabe na cota mensal da organização.",
        unsupportedType: "O Khala não aceitou o arquivo: ele precisa ser um .md, .markdown ou .pdf legível.",
        noText: "O documento não tem texto.",
        readingRefused:
            "O Khala recusou a leitura: está fora dos limites, ou um segredo (uma chave, por exemplo) atravessa mais de uma seção. Tire qualquer segredo da leitura e envie de novo. Se a leitura tem observações, este servidor do Khala pode ser mais antigo que este comando: envie de novo sem elas.",
        badKey: "O Khala não aceitou a chave de API: ela é inválida, expirou ou foi revogada. Rode /khala:login de novo.",
        orgSuspended: "A organização está suspensa. Fale com o suporte do Khala.",
        orgDeactivated: "A organização foi desativada.",
        userSuspended: "Seu acesso à organização está suspenso. Fale com um admin da organização.",
        noWriteAccess: "Você não tem acesso de escrita para enviar documentos. Fale com um admin da organização.",
        tooManyRequests: ({ seconds }) => `Requisições demais. Espere ${seconds ? `${seconds} segundos` : "um minuto"} e tente de novo.`,
        serverError: "O Khala falhou ao processar o pedido (HTTP {status}). Tente mais tarde.",
        refused: "O Khala recusou o pedido (HTTP {status}).",
        timeout: "O Khala não respondeu a tempo. O documento pode ter chegado: confira no portal antes de enviar de novo.",
        gatewayError: "O Khala não terminou de responder (HTTP {status}). O documento pode ter chegado: confira no portal antes de enviar de novo.",
        unreachable: "Não foi possível falar com o Khala ({reason}). Tente de novo.",
        compareUnavailable: "Não foi possível comparar com a versão do Khala ({reason}). Nada foi alterado. Tente de novo mais tarde.",
        compareOldApi: "Este servidor do Khala ainda não compara versões: peça a quem o mantém que atualize o Khala. Nada foi alterado.",
        compareUnexpected: "O Khala respondeu à comparação com algo que este comando não entende. Nada foi alterado.",
        compareNeedsContext: "O compare só compara uma leitura feita pelo /khala:doc depois que o send achou um documento com este nome: o mesmo readingPath. Nada foi enviado.",
        unexpected: "Falha inesperada ({reason}).",
    },
    es: {
        usage: `Uso no válido. Usa:\n  ${USAGE}`,
        noApiKey: "KHALA_API_KEY no está configurada. Ejecuta /khala:login primero.",
        noProject: "No se pudo saber cuál es el proyecto. Ejecútalo dentro del proyecto o pasa --project <id>.",
        unsupportedFile: "Solo se aceptan archivos .md, .markdown y .pdf.",
        fileUnreadable: "No se pudo leer el archivo: {file}",
        fileTooLarge: "El archivo supera los 20 MB, el límite de un documento.",
        contentMismatch: "El contenido del archivo no corresponde a su extensión: un .pdf debe ser un PDF, y un .md o .markdown debe ser texto en UTF-8.",

        usingCopy: "Khala no respondió ({reason}). Se usa la copia del prompt de lectura de esta máquina, versión {version}.",
        promptUnavailable: "No se pudo obtener el prompt de lectura de Khala ({reason}), y esta máquina no tiene una copia de los últimos 7 días. Inténtalo más tarde.",
        promptOldApi: "Este servidor de Khala no tiene el prompt de lectura: es más antiguo que este comando. Pide la actualización a quien lo mantiene.",
        unexpectedAnswer: "respuesta inesperada",

        readingUnreadable: "No se pudo leer el archivo de la lectura: {file}",
        sourceProject: "Esta lectura se hizo para otro proyecto ({read}), no para {project}. No se envió nada. Ejecuta /khala:doc de nuevo para el proyecto que quieres.",
        sourceChanged: "El archivo cambió después de leerlo, o se perdió el registro de lo que se leyó: léelo de nuevo. No se envió nada. Ejecuta /khala:doc de nuevo.",
        readingNotJson: "La lectura no es un JSON válido. No se envió nada.",
        readingTooLarge: "La lectura es demasiado grande: el límite es 900 KB. Acorta las secciones y envía de nuevo.",
        readingInvalid: "La lectura no es válida. No se envió nada. Corrige y envía de nuevo:\n{problems}",
        placeTop: "campo {field}: {problem}",
        placeSection: "sección {section}, campo {field}: {problem}",
        placeObservation: "observación {observation}, campo {field}: {problem}",
        problemObject: "debe ser un objeto",
        problemUnknown: "tiene un campo que no se acepta (aceptados: {allowed})",
        problemText: "debe ser texto y no puede quedar en blanco",
        problemLong: "supera los {max} caracteres",
        problemInteger: "debe ser un número entero a partir de 1",
        problemCount: "debe ser una lista de {min} a {max} elementos",
        problemKind: "debe ser uno de estos: {allowed}",
        problemOrder: "la primera página viene después de la última",

        sent: ({ project, version, sections, observations }) =>
            `Documento enviado al proyecto ${project}: versión ${version}, ${sections} ${sections === 1 ? "sección" : "secciones"}${
                observations ? ` y ${observations} ${observations === 1 ? "observación" : "observaciones"}` : ""
            }.`,
        blocked: ({ project, sections }) =>
            `Documento recibido en el proyecto ${project} (${sections} ${sections === 1 ? "sección" : "secciones"}), pero el filtro de contenido lo bloqueó. Un admin de la organización debe liberarlo en Alertas.`,
        blockedVersion: ({ project, version, sections }) =>
            `Versión nueva recibida en el proyecto ${project} (${sections} ${sections === 1 ? "sección" : "secciones"}), pero el filtro de contenido la bloqueó. Un admin de la organización debe liberarla en Alertas; hasta entonces, vale la versión ${version}.`,
        notConfirmed: "Khala respondió, pero no con el documento. Comprueba en el portal si llegó antes de enviar de nuevo.",

        exists: ({ name, version, author }) =>
            `El proyecto ya tiene ${name}${version ? `, versión ${version}` : ""}${author ? `, enviado por ${author}` : ""}. Para reemplazarlo, envía de nuevo con --replace.`,
        nameTaken: "El documento puede haber cambiado durante el envío: envía de nuevo. Si se rechaza otra vez, otra persona envió un documento con este nombre: cambia el nombre del archivo, o pide el reemplazo a su autor o a un admin de la organización.",
        projectNameTaken: "Este nombre de proyecto no está disponible. No se envió nada. Usa --project con el nombre de un proyecto que ya existe, o habla con un admin de la organización.",
        projectRestricted: "Este proyecto es restringido y no tienes acceso. Pide acceso a un admin de la organización y abre una sesión nueva.",
        projectUnknown: "El proyecto todavía no existe en Khala, o este servidor de Khala es más antiguo que este comando. No se envió nada.",
        tooLarge: "El documento es demasiado grande: los límites son 20 MB, 500 páginas y 2.000.000 de caracteres.",
        contentBlocked: "El filtro de contenido bloqueó este archivo y no se guardó nada. Quita la parte bloqueada del archivo y ejecuta /khala:doc de nuevo.",
        quotaExceeded: "El documento no cabe en la cuota mensual de la organización.",
        unsupportedType: "Khala no aceptó el archivo: debe ser un .md, .markdown o .pdf legible.",
        noText: "El documento no tiene texto.",
        readingRefused:
            "Khala rechazó la lectura: está fuera de los límites, o un secreto (una clave, por ejemplo) atraviesa más de una sección. Quita cualquier secreto de la lectura y envía de nuevo. Si la lectura tiene observaciones, este servidor de Khala puede ser más antiguo que este comando: envía de nuevo sin ellas.",
        badKey: "Khala no aceptó la clave de API: no es válida, venció o fue revocada. Ejecuta /khala:login de nuevo.",
        orgSuspended: "La organización está suspendida. Contacta al soporte de Khala.",
        orgDeactivated: "La organización fue desactivada.",
        userSuspended: "Tu acceso a la organización está suspendido. Habla con un admin de la organización.",
        noWriteAccess: "No tienes acceso de escritura para enviar documentos. Habla con un admin de la organización.",
        tooManyRequests: ({ seconds }) => `Demasiadas solicitudes. Espera ${seconds ? `${seconds} segundos` : "un minuto"} e inténtalo de nuevo.`,
        serverError: "Khala falló al procesar la solicitud (HTTP {status}). Inténtalo más tarde.",
        refused: "Khala rechazó la solicitud (HTTP {status}).",
        timeout: "Khala no respondió a tiempo. El documento puede haber llegado: compruébalo en el portal antes de enviar de nuevo.",
        gatewayError: "Khala no terminó de responder (HTTP {status}). El documento puede haber llegado: compruébalo en el portal antes de enviar de nuevo.",
        unreachable: "No se pudo conectar con Khala ({reason}). Inténtalo de nuevo.",
        compareUnavailable: "No se pudo comparar con la versión de Khala ({reason}). No se cambió nada. Inténtalo más tarde.",
        compareOldApi: "Este servidor de Khala todavía no compara versiones: pide a quien lo mantiene que actualice Khala. No se cambió nada.",
        compareUnexpected: "Khala respondió a la comparación con algo que este comando no entiende. No se cambió nada.",
        compareNeedsContext: "compare solo compara una lectura hecha por /khala:doc después de que send encontró un documento con este nombre: el mismo readingPath. No se envió nada.",
        unexpected: "Fallo inesperado ({reason}).",
    },
};
