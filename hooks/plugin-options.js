"use strict";

/**
 * As opções do plugin (`userConfig` no `.claude-plugin/plugin.json`) viram as variáveis
 * que hooks e MCP já leem.
 *
 * O Claude Code guarda a `api_key` no armazenamento seguro dele (é `sensitive`) e a
 * entrega aos hooks como `CLAUDE_PLUGIN_OPTION_API_KEY` — o nome da chave vai em
 * MAIÚSCULAS. Ao servidor MCP, o `plugin.json` repassa o mesmo nome via
 * `${user_config.api_key}`. Assim um helper só serve aos três leitores.
 *
 * Precedência: ambiente (`KHALA_API_KEY`) → opção do plugin → arquivos (`env-fallback.js`). Quem já
 * exporta a variável continua mandando; a opção só preenche o que falta. Placeholder
 * `${...}` não substituído conta como ausente em qualquer degrau.
 */

const OPTIONS = Object.freeze({ API_KEY: "KHALA_API_KEY", URL: "KHALA_URL" });
const OPTIONS_KEY = "API_KEY";
const OPTIONS_URL = "URL";

// `${VAR}` que o Claude Code não substituiu. O `plugin.json` repassa ao MCP
// `"KHALA_URL": "${KHALA_URL}"`; sem a variável no ambiente, o texto chega CRU ao processo.
const UNRESOLVED_PLACEHOLDER = /^\$\{[^}]+\}$/;

// Tudo o que o `plugin.json` repassa ao MCP — e que, portanto, pode chegar cru.
const FORWARDED_VARS = Object.freeze([
    ...Object.values(OPTIONS),
    ...Object.keys(OPTIONS).map((option) => `CLAUDE_PLUGIN_OPTION_${option}`),
]);

/**
 * Diz se o valor é um placeholder `${...}` que ninguém substituiu.
 * @param {unknown} value
 * @returns {boolean}
 */
function isUnresolvedPlaceholder(value) {
    return typeof value === "string" && UNRESOLVED_PLACEHOLDER.test(value.trim());
}

/**
 * Valor utilizável: string não vazia e que não seja placeholder cru. Senão, `undefined`.
 * @param {unknown} value
 * @returns {(string|undefined)}
 */
function configuredValue(value) {
    if (typeof value !== "string" || !value.trim() || isUnresolvedPlaceholder(value)) return undefined;
    return value.trim();
}

/**
 * Remove do ambiente as variáveis repassadas que ainda são placeholder cru. Sem isso,
 * `env.KHALA_URL || DEFAULT_URL` nunca cai no padrão e o fallback do `.env` é pulado.
 * @param {object} env - normalmente `process.env` (mutado in-place)
 * @returns {object} o mesmo `env`
 */
function dropUnresolvedPlaceholders(env) {
    for (const name of FORWARDED_VARS) {
        if (isUnresolvedPlaceholder(env[name])) delete env[name];
    }
    return env;
}

/**
 * Copia as opções do plugin para `KHALA_*` quando o ambiente ainda não tem a chave. A chave da
 * opção vai só para a URL da opção (ou, sem ela, o padrão): nunca para uma `KHALA_URL` do
 * ambiente, que um `.claude/settings.json` de projeto pode definir. Com a chave no ambiente, a
 * URL da opção só preenche a que faltar.
 * @param {object} env - normalmente `process.env` (mutado in-place)
 * @returns {object} o mesmo `env`
 */
function applyPluginOptions(env) {
    dropUnresolvedPlaceholders(env);
    const optionKey = configuredValue(env[`CLAUDE_PLUGIN_OPTION_${OPTIONS_KEY}`]);
    const optionUrl = configuredValue(env[`CLAUDE_PLUGIN_OPTION_${OPTIONS_URL}`]);
    if (configuredValue(env[OPTIONS.API_KEY])) {
        if (!configuredValue(env[OPTIONS.URL]) && optionUrl) env[OPTIONS.URL] = optionUrl;
        return env;
    }
    if (!optionKey) return env;
    env[OPTIONS.API_KEY] = optionKey;
    if (optionUrl) env[OPTIONS.URL] = optionUrl;
    else delete env[OPTIONS.URL];
    return env;
}

/**
 * De onde veio a credencial — para o `/khala debug` dizer, sem mostrar o valor.
 * @param {object} env
 * @returns {"ambiente"|"opção do plugin"|"nenhuma"}
 */
function credentialSource(env) {
    if (configuredValue(env.KHALA_API_KEY)) return "ambiente";
    if (configuredValue(env.CLAUDE_PLUGIN_OPTION_API_KEY)) return "opção do plugin";
    return "nenhuma";
}

module.exports = {
    applyPluginOptions,
    credentialSource,
    configuredValue,
    dropUnresolvedPlaceholders,
    isUnresolvedPlaceholder,
    OPTIONS,
};
