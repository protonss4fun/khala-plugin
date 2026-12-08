"use strict";

/**
 * Text `hooks/machine-credentials.js` prints on stderr when run by hand (the bar's Connect only
 * checks its exit code and shows its own message).
 * Never contains the key.
 */
module.exports = {
    en: {
        inputNotJson: "input is not JSON",
        invalidApiKey: "missing or invalid api-key",
        invalidUrl: "invalid URL",
    },
    "pt-BR": {
        inputNotJson: "a entrada não é JSON",
        invalidApiKey: "api-key ausente ou inválida",
        invalidUrl: "URL inválida",
    },
    es: {
        inputNotJson: "la entrada no es JSON",
        invalidApiKey: "api-key ausente o no válida",
        invalidUrl: "URL no válida",
    },
};
