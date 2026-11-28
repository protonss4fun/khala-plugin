"use strict";

// Tools MCP do Khala. Dois grupos, com gates diferentes de propósito:
//
//   · CONSULTA (`search_memory`, `get_context`) — para QUALQUER dev com api-key válida.
//     É a razão de o produto existir: puxar o que o time já sabe em vez de reler arquivos.
//     O escopo por tenant e a ACL por projeto são aplicados pelo BACKEND (a api-key resolve
//     tenant e usuário) — aqui não há gate de papel, porque consultar a memória do próprio
//     time é o uso normal, não um privilégio de gestor.
//
//   · GESTÃO (`list_observations`, `memory_cost`, `dev_status`, `list_projects`) —
//     exclusivas para GESTORES/ADMINS (TENANT_ADMIN ou
// PLATFORM_ADMIN). Autenticadas pela api-key emitida no `/khala:login`
// (`KHALA_API_KEY`). Antes de qualquer ação, cada chamada confere o papel REAL do
// dono da chave via `GET /me` (fail-closed): api-key de MEMBER é recusada com erro
// MCP claro — o backend também é a fonte de verdade do papel (a chave herda o papel
// de quem a criou, ver `ApiKeyServices.authenticate`), mas o gate aqui evita expor
// dados de gestão a uma tool chamada por engano com uma chave de MEMBER.
//
// Sem `KHALA_API_KEY` configurada → erro MCP claro (nunca lança exceção não tratada
// nem crasha o server). Rede fora / HTTP não-2xx → idem. NUNCA loga a api-key.

const { getConfig, getJson, postJson, unwrapObject, unwrapCollection } = require("./client");

const ADMIN_ROLES = new Set(["TENANT_ADMIN", "PLATFORM_ADMIN"]);

const NO_API_KEY_MESSAGE = "KHALA_API_KEY não configurada — rode /khala:login primeiro.";
const NOT_ADMIN_MESSAGE = "O MCP do Khala é exclusivo para gestores/admins (TENANT_ADMIN ou PLATFORM_ADMIN).";
/** Mensagem do gate de PLANO das tools de gestão (as de consulta valem em qualquer plano). */
const PLAN_REQUIRED_MESSAGE = (planName) =>
    `As tools de gestão do MCP requerem o plano Pro ou superior (sua organização está no ${planName}). ` +
    "As tools de consulta (search_memory, get_context) continuam disponíveis.";

/** Formata o resultado de sucesso de uma tool MCP (bloco de texto JSON). */
function jsonResult(data) {
    return { content: [{ type: "text", text: JSON.stringify(data, null, 2) }] };
}

/** Formata o resultado de ERRO de uma tool MCP — nunca ecoa a api-key. */
function errorResult(message) {
    return { content: [{ type: "text", text: `✗ ${message}` }], isError: true };
}

/**
 * Campos ESTIMADOS que a tool nunca repassa (só fato medido).
 *
 * Desde o #42 o backend não calcula nem devolve `tokensSaved`. O filtro fica como DEFESA de
 * versão: este MCP roda na máquina do dev (vem com o plugin) e fala com um backend remoto
 * cujo deploy não acompanha o plugin — um backend anterior ao #42 ainda manda a estimativa,
 * e sem o filtro ela voltaria a aparecer para o assistente.
 */
const ESTIMATED_FIELDS = ["tokensSaved"];

/** Cópia do objeto sem os campos estimados (não muta a entrada). */
function omitEstimated(row) {
    if (!row || typeof row !== "object" || Array.isArray(row)) return row;
    return Object.fromEntries(Object.entries(row).filter(([key]) => !ESTIMATED_FIELDS.includes(key)));
}

/** Tira os campos estimados de cada linha (`data`) e dos `totals` do envelope de uso. */
function withoutEstimates(envelope) {
    if (!envelope || typeof envelope !== "object") return envelope;
    const result = { ...envelope };
    if (Array.isArray(result.data)) result.data = result.data.map(omitEstimated);
    if (result.totals) result.totals = omitEstimated(result.totals);
    return result;
}

/**
 * Cria as 4 tools de gestão, todas fechadas sobre as mesmas `deps` (injeção para
 * teste: `env`/`fetchImpl`; produção usa `process.env`/`fetch` globais).
 * @param {{ env?: object, fetchImpl?: Function }} [deps={}]
 * @returns {{ list_observations: Function, memory_cost: Function, dev_status: Function, list_projects: Function }}
 */
function createTools(deps = {}) {
    /**
     * O projeto que a consulta usa. `KHALA_PROJECT` é o mesmo override que os hooks honram
     * (ver hooks/project-id.js): sem ele, o MCP buscava no TENANT inteiro enquanto os hooks
     * da mesma sessão olhavam só o projeto da sessão — duas memórias diferentes na mesma
     * conversa. Pedido explícito do modelo vence, exceto com `KHALA_PROJECT_STRICT=1`, que
     * prende tudo ao projeto (o braço do benchmark não pode alcançar a memória real).
     * @param {string} [requested] - o `projectId` que o modelo passou
     * @returns {(string|undefined)}
     */
    function scopedProjectId(requested) {
        // Resolved like the key (env → plugin option → files), not read from the raw process env.
        const { project: pinned, strict } = getConfig(deps.env || process.env);
        if (pinned && strict) return pinned;
        return requested || pinned;
    }

    /**
     * Config para as tools de CONSULTA: exige api-key, mas NÃO checa papel. Quem tem chave
     * válida é membro do tenant — e ler a memória do próprio time é o fluxo normal.
     * @returns {{ url: string, apiKey: string }}
     */
    function requireApiKey() {
        const { url, apiKey } = getConfig(deps.env || process.env);
        if (!apiKey) throw new Error(NO_API_KEY_MESSAGE);
        return { url, apiKey };
    }
    /**
     * Resolve config + confere que o papel do dono da api-key é admin. Lança
     * `Error` (capturado pelo wrapper da tool) em qualquer falha — sem
     * KHALA_API_KEY, rede fora, api-key inválida/revogada ou papel não-admin.
     * @returns {Promise<{ url: string, apiKey: string, me: object }>}
     */
    async function requireAdmin() {
        const { url, apiKey } = getConfig(deps.env || process.env);
        if (!apiKey) throw new Error(NO_API_KEY_MESSAGE);

        const raw = await getJson({ url, apiKey, path: "/me", fetchImpl: deps.fetchImpl });
        const me = unwrapObject(raw);
        if (!me || !ADMIN_ROLES.has(me.role)) throw new Error(NOT_ADMIN_MESSAGE);
        // As tools de GESTÃO são feature de plano (Pro+). O papel diz "pode"; o plano diz
        // "está contratado". Plano ausente na resposta (org sem tenant, /me antigo) não
        // bloqueia — o backend continua sendo a fonte de verdade de cada endpoint.
        if (me.plan && me.plan.features && me.plan.features.mcpAdmin === false) {
            throw new Error(PLAN_REQUIRED_MESSAGE(me.plan.name));
        }

        return { url, apiKey, me };
    }

    /**
     * GET /observations — timeline de observations do tenant/projeto. `userId` é
     * aceito mas AINDA NÃO filtra server-side: observations hoje não carregam
     * atribuição por desenvolvedor (só `tenantId`/`projectId`/`sessionId`) — fica
     * anotado no resultado em vez de fingir um filtro que não existe.
     */
    async function fetchObservations({ projectId, userId, limit } = {}, ctx) {
        const raw = await getJson({
            url: ctx.url,
            apiKey: ctx.apiKey,
            path: "/observations",
            query: { projectId: scopedProjectId(projectId), limit },
            fetchImpl: deps.fetchImpl,
        });
        const envelope = unwrapCollection(raw);
        if (!userId) return envelope;
        return {
            ...envelope,
            warning:
                "GET /observations ainda não filtra por userId no backend (observations não são " +
                "atribuídas por desenvolvedor hoje) — a lista abaixo é do tenant/projeto inteiro, não só de " +
                `userId="${userId}".`,
        };
    }

    /**
     * GET /metrics/usage — custo MEDIDO da memória: tokens de contexto injetado, eventos e
     * latência. Sem `userId`, agrupa por dev (`groupBy=user`) para comparar desenvolvedores;
     * com `userId`, mantém o agrupamento default (por ação) filtrado àquele dev.
     *
     * Os benchmarks mostraram que o Khala não economiza tokens, e o backend parou de
     * estimar isso (#42). Se um backend antigo ainda mandar `tokensSaved`, o campo é
     * removido aqui, em cada linha e nos totais (ver `ESTIMATED_FIELDS`).
     */
    async function fetchMemoryCost({ userId, projectId } = {}, ctx) {
        const raw = await getJson({
            url: ctx.url,
            apiKey: ctx.apiKey,
            path: "/metrics/usage",
            query: { userId, projectId: scopedProjectId(projectId), groupBy: userId ? undefined : "user" },
            fetchImpl: deps.fetchImpl,
        });
        return withoutEstimates(unwrapCollection(raw));
    }

    /** GET /knowledge/projects — projetos indexados do tenant. */
    async function fetchProjects(_args, ctx) {
        const raw = await getJson({
            url: ctx.url,
            apiKey: ctx.apiKey,
            path: "/knowledge/projects",
            // Sem limit a API devolveria só 25 (rule 22); 100 é o teto e cobre o maior tenant.
            query: { limit: 100 },
            fetchImpl: deps.fetchImpl,
        });
        return unwrapCollection(raw);
    }

    /**
     * Status por desenvolvedor: combina observations + custo medido da memória do mesmo
     * dev num único resultado (reusa o `ctx` já resolvido — só 1 chamada a `/me`).
     * Sem `userId`, devolve a visão agregada (observations do tenant + custo agrupado
     * por dev).
     */
    async function fetchDevStatus({ userId } = {}, ctx) {
        const [observations, memoryCost] = await Promise.all([
            fetchObservations({ userId }, ctx),
            fetchMemoryCost({ userId }, ctx),
        ]);
        return { userId: userId || null, observations, memoryCost };
    }

    /**
     * POST /knowledge/search — busca semântica (kNN) no acervo do tenant. Sem LLM: o
     * embedding é o modelo local do OpenSearch, então consultar não gera custo por token.
     */
    async function searchMemory({ query, projectId, kind, limit } = {}, ctx) {
        if (!query || !String(query).trim()) throw new Error("Informe `query` — o que você quer encontrar.");
        const raw = await postJson({
            url: ctx.url,
            apiKey: ctx.apiKey,
            path: "/knowledge/search",
            body: { query, projectId: scopedProjectId(projectId), kind, limit },
            fetchImpl: deps.fetchImpl,
        });
        return unwrapCollection(raw);
    }

    /**
     * POST /knowledge/context — contexto COMPACTADO para injetar num prompt. Diferente do
     * `search_memory`: já vem recortado e pronto para consumo do agente, otimizado para
     * gastar poucos tokens (é o mesmo endpoint que o hook de retrieval usa).
     */
    async function getContext({ query, projectId, kind, limit, minScore } = {}, ctx) {
        if (!query || !String(query).trim()) throw new Error("Informe `query` — o assunto do contexto.");
        const raw = await postJson({
            url: ctx.url,
            apiKey: ctx.apiKey,
            path: "/knowledge/context",
            body: { query, projectId: scopedProjectId(projectId), kind, limit, minScore },
            fetchImpl: deps.fetchImpl,
        });
        return unwrapObject(raw) || raw;
    }

    /** Embrulha uma implementação "crua" (lança em erro) no formato de resultado MCP. */
    function wrap(rawImpl) {
        return async (args = {}) => {
            try {
                const ctx = await requireAdmin();
                const data = await rawImpl(args, ctx);
                return jsonResult(data);
            } catch (error) {
                return errorResult(error.message);
            }
        };
    }

    /** Igual ao `wrap`, mas sem gate de papel — para as tools de consulta. */
    function wrapOpen(rawImpl) {
        return async (args = {}) => {
            try {
                const data = await rawImpl(args, requireApiKey());
                return jsonResult(data);
            } catch (error) {
                return errorResult(error.message);
            }
        };
    }

    return {
        // Consulta — qualquer dev com api-key.
        search_memory: wrapOpen(searchMemory),
        get_context: wrapOpen(getContext),
        // Gestão — só TENANT_ADMIN/PLATFORM_ADMIN.
        list_observations: wrap(fetchObservations),
        memory_cost: wrap(fetchMemoryCost),
        dev_status: wrap(fetchDevStatus),
        list_projects: wrap(fetchProjects),
    };
}

module.exports = { createTools, ADMIN_ROLES, NO_API_KEY_MESSAGE, NOT_ADMIN_MESSAGE, PLAN_REQUIRED_MESSAGE };
