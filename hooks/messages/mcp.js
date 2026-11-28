"use strict";

/**
 * Error text the Khala MCP server returns inside a tool result. A person reads it (Claude Code
 * shows it, and the assistant relays it), so it follows the locale of the environment the tools
 * run with. Tool and parameter descriptions are NOT here: only the model reads them (English).
 */
module.exports = {
    en: {
        noApiKey: "KHALA_API_KEY is not set. Run /khala:login first.",
        notAdmin: "The Khala management tools are for admins only (TENANT_ADMIN or PLATFORM_ADMIN).",
        planRequired:
            "The MCP management tools require the Pro plan or higher (your organization is on {planName}). " +
            "The query tools (search_memory, get_context) are still available.",
        queryRequired: "Provide `query`: what you want to find.",
        contextQueryRequired: "Provide `query`: the topic you need context on.",
        networkError: "Network failure calling {route}: {reason}",
        httpError: "Call to {route} failed (HTTP {status}).",
        notJson: "Unexpected (non-JSON) response from {route}.",
    },
    "pt-BR": {
        noApiKey: "KHALA_API_KEY não configurada. Rode /khala:login primeiro.",
        notAdmin: "As tools de gestão do Khala são exclusivas para admins (TENANT_ADMIN ou PLATFORM_ADMIN).",
        planRequired:
            "As tools de gestão do MCP requerem o plano Pro ou superior (sua organização está no {planName}). " +
            "As tools de consulta (search_memory, get_context) continuam disponíveis.",
        queryRequired: "Informe `query`: o que você quer encontrar.",
        contextQueryRequired: "Informe `query`: o assunto do contexto.",
        networkError: "Falha de rede ao chamar {route}: {reason}",
        httpError: "Falha ao chamar {route} (HTTP {status}).",
        notJson: "Resposta inesperada (não-JSON) de {route}.",
    },
};
