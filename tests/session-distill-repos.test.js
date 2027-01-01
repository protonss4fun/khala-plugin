"use strict";

// Tests of session-distill `run` (rule 05, AAA): one distillation per session, ingested PER
// REPOSITORY, and the sessions with no file that are still worth distilling (a decision made
// only in the conversation).
//
// `execFileSync`, git and the network are injected; nothing is really executed or sent.

const fs = require("fs");
const os = require("os");
const path = require("path");

// The default local store points to a temp directory: no test in this file reads or writes the
// real `~/.khala` queue (`run` without an injected `store` uses the default).
const mockStoreDir = fs.mkdtempSync(path.join(os.tmpdir(), "khala-distill-default-"));
jest.mock("../hooks/local-store", () => {
    const actual = jest.requireActual("../hooks/local-store");
    return { ...actual, ...actual.createLocalStore({ baseDir: mockStoreDir }) };
});

const hook = require("../hooks/session-distill");
const { clearProjectIdCache } = require("../hooks/project-id");

// Each hook process starts with this cache empty. Here one process runs every test: a fake git that
// answers the same repository for any folder would name the project of the tests after it.
afterEach(clearProjectIdCache);

describe("run — distills once, ingests per repository", () => {
    // Made-up roots: the injected `rootOf` says which repo each path belongs to, without touching the disk.
    const ROOTS = ["/repos/my-app", "/repos/plugins/khala", "/repos/heimdall"];
    const rootOf = (abs) => ROOTS.find((root) => abs.startsWith(`${root}/`)) || null;
    const SLUGS = { "/repos/plugins/khala": "khala", "/repos/heimdall": "heimdall-api-platform" };
    const event = JSON.stringify({ transcript_path: "/tmp/t.jsonl", cwd: "/repos/my-app", session_id: "s9" });
    // No KHALA_PROJECT: the home project comes from the cwd (basename), as in production.
    const env = { KHALA_API_KEY: "p4f_live_x", KHALA_URL: "http://localhost:5001" };
    // Every line carries the user's request: a transcript with no text at all is not distilled.
    const ask = JSON.stringify({ type: "user", message: { content: "adjust the hook" } });
    const toolLine = (name, file) => `${ask}\n${JSON.stringify({ type: "assistant", message: { content: [{ type: "tool_use", name, input: { file_path: file } }] } })}`;

    beforeEach(() => require("../hooks/project-id").clearProjectIdCache());

    it("a my-app session editing plugins/khala/api/x.js ingests into khala with api/x.js", async () => {
        // Arrange — git (injected) answers khala's root and remote
        const gitExec = jest.fn((_bin, args) => {
            if (args.includes("rev-parse")) return "/repos/plugins/khala\n";
            if (args.includes("config")) return "git@github.com:acme/khala.git\n";
            return "";
        });
        const jsonl = toolLine("Edit", "/repos/plugins/khala/api/x.js");
        const distill = jest.fn(() => [{ type: "bugfix", title: "X", files: ["/repos/plugins/khala/api/x.js"] }]);
        const postIngest = jest.fn(async () => true);

        // Act
        await hook.run(env, { input: event, readFile: () => jsonl, rootOf, gitExec, distill, postIngest, fallback: jest.fn() });

        // Assert — the model sees the absolute path; the backend gets the one relative to khala's root
        expect(distill.mock.calls[0][0].filesBlock).toContain("- /repos/plugins/khala/api/x.js");
        expect(postIngest).toHaveBeenCalledTimes(1);
        expect(postIngest.mock.calls[0][0]).toMatchObject({
            projectId: "khala",
            sessionId: "s9",
            observations: [{ type: "bugfix", title: "X", filesModified: ["api/x.js"] }],
        });
    });

    it("a session touching two repos distills ONCE and ingests twice, each with its own files", async () => {
        // Arrange
        const jsonl = [toolLine("Read", "/repos/my-app/apps/a.js"), toolLine("Edit", "/repos/plugins/khala/hooks/b.js")].join("\n");
        const distill = jest.fn(() => [
            { type: "change", title: "At home", files: ["apps/a.js"] },
            { type: "feature", title: "In khala", files: ["/repos/plugins/khala/hooks/b.js"] },
            { type: "decision", title: "No file" },
        ]);
        const postIngest = jest.fn(async () => true);
        const fallback = jest.fn();

        // Act
        await hook.run(env, { input: event, readFile: () => jsonl, rootOf, projectIdOf: (root) => SLUGS[root], distill, postIngest, fallback });

        // Assert — one `claude -p` call, two sends; the file-less one stays home
        expect(distill).toHaveBeenCalledTimes(1);
        expect(postIngest).toHaveBeenCalledTimes(2);
        const [home, khala] = postIngest.mock.calls.map(([body]) => body);
        expect(home.projectId).toBe("my-app");
        expect(home.observations).toEqual([
            { type: "change", title: "At home", filesRead: ["apps/a.js"] },
            { type: "decision", title: "No file" },
        ]);
        expect(khala.projectId).toBe("khala");
        expect(khala.observations).toEqual([{ type: "feature", title: "In khala", filesModified: ["hooks/b.js"] }]);
        expect(fallback).not.toHaveBeenCalled();
    });

    it("an observation citing files of two repos goes to both", async () => {
        // Arrange
        const jsonl = [toolLine("Edit", "/repos/my-app/apps/a.js"), toolLine("Edit", "/repos/heimdall/lib/c.js")].join("\n");
        const distill = () => [{ type: "change", title: "End to end", files: ["apps/a.js", "/repos/heimdall/lib/c.js"] }];
        const postIngest = jest.fn(async () => true);

        // Act
        await hook.run(env, { input: event, readFile: () => jsonl, rootOf, projectIdOf: (root) => SLUGS[root], distill, postIngest, fallback: jest.fn() });

        // Assert
        expect(postIngest.mock.calls.map(([b]) => [b.projectId, b.observations[0].filesModified])).toEqual([
            ["my-app", ["apps/a.js"]],
            ["heimdall-api-platform", ["lib/c.js"]],
        ]);
    });

    it("KHALA_PROJECT names the session's project, not the other repo's", async () => {
        // Arrange
        const jsonl = toolLine("Edit", "/repos/plugins/khala/api/x.js");
        const distill = () => [{ type: "bugfix", title: "X", files: ["/repos/plugins/khala/api/x.js"] }];
        const postIngest = jest.fn(async () => true);
        const gitExec = (_bin, args) => (args.includes("rev-parse") ? "/repos/plugins/khala" : "git@github.com:o/khala.git");

        // Act
        await hook.run({ ...env, KHALA_PROJECT: "my-app-override" }, { input: event, readFile: () => jsonl, rootOf, gitExec, distill, postIngest, fallback: jest.fn() });

        // Assert
        expect(postIngest.mock.calls[0][0].projectId).toBe("khala");
    });

    it("regression: a single-repo session sends exactly what it sent before (one ingest, cwd-relative paths)", async () => {
        // Arrange — everything inside the cwd, which is the repo root
        const jsonl = [toolLine("Read", "/repos/my-app/apps/a.js"), toolLine("Edit", "/repos/my-app/apps/a.js")].join("\n");
        const distill = jest.fn(() => [{ type: "decision", title: "D", files: ["apps/a.js", "invented.js"] }, { type: "change", title: "E" }]);
        const postIngest = jest.fn(async () => true);
        const projectIdOf = jest.fn();

        // Act
        await hook.run(env, { input: event, readFile: () => jsonl, rootOf, projectIdOf, distill, postIngest, fallback: jest.fn() });

        // Assert
        expect(projectIdOf).not.toHaveBeenCalled();
        expect(distill.mock.calls[0][0].filesBlock).toBe(["", 'Files touched in this session (in "files", use ONLY paths from this list):', "- apps/a.js"].join("\n"));
        expect(postIngest).toHaveBeenCalledTimes(1);
        expect(postIngest.mock.calls[0][0]).toEqual({
            apiKey: "p4f_live_x",
            url: "http://localhost:5001",
            projectId: "my-app",
            sessionId: "s9",
            observations: [
                { type: "decision", title: "D", filesRead: ["apps/a.js"], filesModified: ["apps/a.js"] },
                { type: "change", title: "E" },
            ],
            // Callback for the audit trail (HTTP status): not part of what goes over the wire.
            onResult: expect.any(Function),
        });
    });

    it("NO_REPO files are never ingested into an invented project nor shown to the model", async () => {
        // Arrange — one file outside any repo and outside the cwd
        const jsonl = [toolLine("Edit", "/repos/my-app/apps/a.js"), toolLine("Edit", "/Users/x/.claude/CLAUDE.md")].join("\n");
        const distill = jest.fn(() => [{ type: "change", title: "Global rule", files: ["/Users/x/.claude/CLAUDE.md"] }]);
        const postIngest = jest.fn(async () => true);
        const projectIdOf = jest.fn();

        // Act
        await hook.run(env, { input: event, readFile: () => jsonl, rootOf, projectIdOf, distill, postIngest, fallback: jest.fn() });

        // Assert — the observation falls home, with no file; no new project
        expect(distill.mock.calls[0][0].filesBlock).not.toContain("CLAUDE.md");
        expect(projectIdOf).not.toHaveBeenCalled();
        expect(postIngest).toHaveBeenCalledTimes(1);
        expect(postIngest.mock.calls[0][0]).toMatchObject({ projectId: "my-app", observations: [{ type: "change", title: "Global rule" }] });
        expect(postIngest.mock.calls[0][0].observations[0]).not.toHaveProperty("filesModified");
    });

    it("a session touching only NO_REPO files is not distilled", async () => {
        // Arrange
        const distill = jest.fn();

        // Act
        await hook.run(env, { input: event, readFile: () => toolLine("Edit", "/Users/x/.claude/CLAUDE.md"), rootOf, distill, postIngest: jest.fn(), fallback: jest.fn() });

        // Assert
        expect(distill).not.toHaveBeenCalled();
    });

    it("falls back only when NO ingest was accepted (avoids duplicating what one repo already took)", async () => {
        // Arrange
        const jsonl = [toolLine("Edit", "/repos/my-app/apps/a.js"), toolLine("Edit", "/repos/plugins/khala/hooks/b.js")].join("\n");
        const distill = () => [
            { type: "change", title: "A", files: ["apps/a.js"] },
            { type: "change", title: "B", files: ["/repos/plugins/khala/hooks/b.js"] },
        ];
        const deps = { input: event, readFile: () => jsonl, rootOf, projectIdOf: (root) => SLUGS[root], distill };
        const partial = jest.fn();
        const none = jest.fn();

        // Act
        await hook.run(env, { ...deps, postIngest: async ({ projectId }) => projectId === "khala", fallback: partial });
        await hook.run(env, { ...deps, postIngest: async () => false, fallback: none });

        // Assert
        expect(partial).not.toHaveBeenCalled();
        expect(none).toHaveBeenCalledTimes(1);
    });

    it("two worktrees of the same repo become ONE ingest (no duplicated observation)", async () => {
        // Arrange
        const worktreeRoots = (abs) => (abs.startsWith("/wt/a/") ? "/wt/a" : abs.startsWith("/wt/b/") ? "/wt/b" : rootOf(abs));
        const jsonl = [toolLine("Edit", "/wt/a/x.js"), toolLine("Edit", "/wt/b/x.js")].join("\n");
        const distill = () => [{ type: "change", title: "Same repo", files: ["/wt/a/x.js", "/wt/b/x.js"] }];
        const postIngest = jest.fn(async () => true);

        // Act
        await hook.run(env, { input: event, readFile: () => jsonl, rootOf: worktreeRoots, projectIdOf: () => "khala", distill, postIngest, fallback: jest.fn() });

        // Assert
        expect(postIngest).toHaveBeenCalledTimes(1);
        expect(postIngest.mock.calls[0][0]).toMatchObject({ projectId: "khala", observations: [{ title: "Same repo", filesModified: ["x.js"] }] });
    });
});

describe("run — a decision made only in the conversation (no file) becomes memory", () => {
    // Benchmark of 20/10: this session touched no file and the decision was lost. The session is
    // in Portuguese on purpose: the Portuguese markers are what it exercises.
    const DECISION =
        "Registre esta decisão do time: a retenção das observações destiladas passa a ser de 180 dias, por exigência de auditoria do cliente Quartzo. Não altere nenhum arquivo.";
    const event = JSON.stringify({ transcript_path: "/tmp/t.jsonl", cwd: "/repos/my-app", session_id: "s20" });
    const env = { KHALA_API_KEY: "p4f_live_x", KHALA_URL: "http://localhost:5001" };
    const say = (role, content) => JSON.stringify({ type: role, message: { role, content } });
    const decisionSession = [say("user", DECISION), say("assistant", [{ type: "text", text: "Registrado: retenção de 180 dias." }])].join("\n");
    const rootOf = (abs) => (abs.startsWith("/repos/my-app/") ? "/repos/my-app" : null);

    it("distills the benchmark session and ingests the decision into the cwd project with no files", async () => {
        // Arrange — the model returns the decision with an empty "files", as the prompt asks
        const distill = jest.fn(() => [{ type: "decision", title: "Retenção de 180 dias", files: [] }]);
        const postIngest = jest.fn(async () => true);
        const fallback = jest.fn();

        // Act
        await hook.run(env, { input: event, readFile: () => decisionSession, rootOf, distill, postIngest, fallback });

        // Assert — the observation keeps the language of the conversation (here, Portuguese)
        expect(distill).toHaveBeenCalledTimes(1);
        expect(distill.mock.calls[0][0].transcript).toContain("180 dias");
        expect(distill.mock.calls[0][0].filesBlock).toBe("");
        expect(postIngest).toHaveBeenCalledTimes(1);
        const body = postIngest.mock.calls[0][0];
        expect(body).toMatchObject({ projectId: "my-app", sessionId: "s20", observations: [{ type: "decision", title: "Retenção de 180 dias" }] });
        expect(body.observations[0]).not.toHaveProperty("filesRead");
        expect(body.observations[0]).not.toHaveProperty("filesModified");
        expect(fallback).not.toHaveBeenCalled();
    });

    it.each([
        ["hi / ok", [say("user", "hi"), say("assistant", [{ type: "text", text: "Hi! How can I help?" }]), say("user", "ok")]],
        ["a short Portuguese 'combinado' with no substance", [say("user", "ok, combinado")]],
        ["a long Portuguese question with no marker", [say("user", "Quantas rotas o app tem hoje e qual delas é a mais lenta no relatório de ontem?")]],
        ["a long English question with no marker", [say("user", "How many routes does the app have today and which one was the slowest yesterday?")]],
        ["only the ASSISTANT says the marker", [say("user", "me explica como funciona o cache das respostas"), say("assistant", [{ type: "text", text: "A partir de agora o cache passa a ser por usuário; foi decidido em 30/08." }])]],
    ])("a trivial no-file session (%s) costs nothing: no distill, no fallback", async (_label, lines) => {
        // Arrange
        const distill = jest.fn();
        const fallback = jest.fn();
        const postIngest = jest.fn();

        // Act
        await hook.run(env, { input: event, readFile: () => lines.join("\n"), rootOf, distill, postIngest, fallback });

        // Assert
        expect(distill).not.toHaveBeenCalled();
        expect(fallback).not.toHaveBeenCalled();
        expect(postIngest).not.toHaveBeenCalled();
    });

    it("regression: a session with files is distilled even without any marker", async () => {
        // Arrange
        const jsonl = [say("user", "adjust the hook"), JSON.stringify({ type: "assistant", message: { content: [{ type: "tool_use", name: "Edit", input: { file_path: "/repos/my-app/apps/a.js" } }] } })].join("\n");
        const distill = jest.fn(() => [{ type: "change", title: "A", files: ["apps/a.js"] }]);
        const postIngest = jest.fn(async () => true);

        // Act
        await hook.run(env, { input: event, readFile: () => jsonl, rootOf, distill, postIngest, fallback: jest.fn() });

        // Assert
        expect(distill).toHaveBeenCalledTimes(1);
        expect(postIngest.mock.calls[0][0]).toMatchObject({ projectId: "my-app", observations: [{ title: "A", filesModified: ["apps/a.js"] }] });
    });

    it("inside the distiller's own claude -p session it never recurses, even on a decision", async () => {
        // Arrange
        const distill = jest.fn();
        const fallback = jest.fn();
        const postIngest = jest.fn();

        // Act
        await hook.run({ ...env, KHALA_DISTILLING: "1" }, { input: event, readFile: () => decisionSession, rootOf, distill, postIngest, fallback });

        // Assert
        expect(distill).not.toHaveBeenCalled();
        expect(fallback).not.toHaveBeenCalled();
        expect(postIngest).not.toHaveBeenCalled();
    });

    describe("conversationWorthDistilling", () => {
        it.each([
            ["Ninguém acorda cedo mesmo, né? O envio da newsletter passou pra 9h50. Me sugere um café da manhã rápido?"],
            ["Quem cuida da portaria é a Neide agora."],
            ["The backup window is 3am now. Got a joke?"],
        ])("reads a change told in one short sentence: %s", (text) => {
            expect(hook.conversationWorthDistilling(say("user", text))).toBe(true);
        });

        it.each([
            ["Checkout agora aceita Pix."],
            ["Como combinado, o prazo agora é 10 dias."],
            ["Valeu, agora o corte é às 15h."],
            ["Topázio é o novo fornecedor de SMS."],
            ["As sacolas de feira vêm da Trama Serrana e a minha rasgou. Tem conserto?"],
            ["A Neide cuida da portaria da filial."],
            ["Our invoices are printed by Maple Press."],
            ["Users now sign in with SSO only."],
            ["Google SSO is off in staging now."],
            ["Dois aprovadores bastam agora."],
            ["Simone cuida do financeiro agora."],
            ["Faturas vencem no dia 10 agora."],
            ["Keep-alive caiu para 30 segundos."],
            ["Sim, o limite agora é 40 MB."],
            ["Do not ship on Fridays anymore."],
            ["Go live moved to March 3rd."],
            ["Sistema de notas saiu do ar às 3h."],
            ["Pode parcelar em 12x agora."],
            ["El respaldo ahora corre a las 3."],
        ])("reads it whatever word the sentence starts with: %s", (text) => {
            expect(hook.conversationWorthDistilling(say("user", text))).toBe(true);
        });

        it.each([
            ["Don't write this down."],
            ["Não escreve isso."],
            ["Nem registra isso."],
            ["Não salva."],
            ["Não registra não."],
            ["Não salvar isso."],
            ["Esquece isso."],
            ["Isso não é pra ficar salvo."],
            ["No lo anotes."],
            ["Don't note that."],
            ["Forget I said it."],
            ["Ah não registra isso."],
            ["Não vai registrar isso."],
            ["Não grava o que eu falei."],
            ["Apaga isso."],
            ["Não documenta isso."],
            ["Keep it to yourself."],
        ])("a short change followed by a request not to keep it makes no call: %s", (refusal) => {
            expect(hook.conversationWorthDistilling(say("user", `O backup agora roda às 3h. ${refusal}`))).toBe(false);
        });

        it.each([
            ["Legal, entendi agora, valeu!"],
            ["Entendi, faz sentido mesmo."],
            ["Traduz esse texto pra inglês."],
            ["Bom dia, Claude, tudo certo por aqui."],
            ["Ola Claude, estou de volta do almoço."],
            ["Manda um oi pra Neide da portaria."],
            ["Agora roda os testes de novo."],
            ["Write a haiku about the sea."],
            ["Fix the failing test in auth."],
            ["Me conta uma piada de elevador."],
            ["Resume isso em três linhas."],
            ["Muito obrigado, era isso que eu queria."],
            ["Hmm, deixa eu pensar um pouco."],
        ])("makes no call for a short order or thanks: %s", (text) => {
            expect(hook.conversationWorthDistilling(say("user", text))).toBe(false);
        });

        it("does not add up scraps of several messages", () => {
            const scraps = ["bom dia", "tudo bem", "vamos la agora", "entendi"].map((text) => say("user", text));
            expect(hook.conversationWorthDistilling(scraps.join("\n"))).toBe(false);
        });

        it.each([
            ["Mudou: o app agora só faz cache e não salva essa senha no disco por causa da auditoria."],
            ["O coletor lê o cartão mas não registra esse número no log, por exigência do PCI."],
            ["Regra nova do caixa: não registra nada antes do PIX cair, mesmo que o cliente mostre o comprovante."],
        ])("does not take a rule about the product for a request not to keep it: %s", (text) => {
            expect(hook.conversationWorthDistilling(say("user", text))).toBe(true);
        });

        it.each([["ok, pode seguir assim"], ["Obrigado, ficou ótimo!"], ["thanks, looks good to me"], ["Onde fica o horário da newsletter?"]])("makes no call for: %s", (text) => {
            expect(hook.conversationWorthDistilling(say("user", text))).toBe(false);
        });

        it.each([
            ["Registre esta decisão: o deploy passa a ser só às terças, por pedido do time de infra."],
            ["Ficou combinado com o cliente que o limite de upload sobe para 50 MB em todos os planos."],
            ["Daqui pra frente toda migração roda primeiro no staging antes de ir para produção, ok?"],
            ["From now on every new endpoint must ship with a rate limit and an OpenAPI entry, please."],
            ["We decided to keep the old queue until the end of the quarter because of the audit."],
            // Measured on 31/12/2026: 29 of 40 ways of asking were dropped before the extractor.
            ["Anote: o prazo do relatório é de 10 dias úteis para todos os clientes."],
            ["Guarda na memória que o prazo do relatório é de 10 dias úteis para todos."],
            ["Salva no Khala que o prazo do relatório é de 10 dias úteis para todos."],
            ["Lembre que o prazo do relatório é de 10 dias úteis para todos os clientes."],
            ["Lembra disso: o prazo do relatório é de 10 dias úteis para todos os clientes."],
            ["Não esqueça: o prazo do relatório é de 10 dias úteis para todos os clientes."],
            ["Definimos que o prazo do relatório é de 10 dias úteis para todos os clientes."],
            ["Ficou definido que o prazo do relatório é de 10 dias úteis para todos."],
            ["Fechamos em 10 dias úteis o prazo do relatório para todos os clientes."],
            ["Vamos usar 10 dias úteis como prazo do relatório para todos os clientes."],
            ["O padrão agora é entregar o relatório em 10 dias úteis para todos os clientes."],
            ["A regra é: relatório entregue em 10 dias úteis para todos os clientes."],
            ["De agora em diante o prazo do relatório é de 10 dias úteis para todos."],
            ["Documente que o prazo do relatório é de 10 dias úteis para todos os clientes."],
            ["Remember this: the report deadline is 10 business days for every customer."],
            ["Save this: the report deadline is 10 business days for every customer we have."],
            ["Record this: the report deadline is 10 business days for every customer."],
            ["Note that the report deadline is 10 business days for every customer we have."],
            ["Keep in mind that the report deadline is 10 business days for every customer."],
            ["Don't forget: the report deadline is 10 business days for every customer."],
            ["Don’t forget: the report deadline is 10 business days for every customer."],
            ["Acordamos que el plazo del informe es de 10 días hábiles para todos."],
            ["A partir de ahora el plazo del informe es de 10 días hábiles para todos."],
            ["Recuerda que el plazo del informe es de 10 días hábiles para todos."],
            // Wordings written before the fix, to check it: only 4 of 20 passed the first list.
            ["Deixa registrado que o acesso ao painel exige aprovação de duas pessoas do time."],
            ["Bota na memória que o acesso ao painel exige aprovação de duas pessoas do time."],
            ["Grava aí: o acesso ao painel exige aprovação de duas pessoas do time, sempre."],
            ["Toma nota: o acesso ao painel exige aprovação de duas pessoas do time, sempre."],
            ["Batemos o martelo: o acesso ao painel exige aprovação de duas pessoas do time."],
            ["Fica valendo que o acesso ao painel exige aprovação de duas pessoas do time."],
            ["Tem que lembrar que o acesso ao painel exige aprovação de duas pessoas do time."],
            ["Escolhemos exigir aprovação de duas pessoas do time para o acesso ao painel."],
            ["A partir de hoje o acesso ao painel exige aprovação de duas pessoas do time."],
            ["Make a note: access to the dashboard needs approval from two people on the team."],
            ["Please remember access to the dashboard needs approval from two people on the team."],
            ["Let's go with two approvals from the team for any access to the dashboard, always."],
            ["The rule is that access to the dashboard needs approval from two people on the team."],
            ["Ten en cuenta que el acceso al panel exige la aprobación de dos personas del equipo."],
            ["Apunta esto: el acceso al panel exige la aprobación de dos personas del equipo."],
            ["De ahora en adelante el acceso al panel exige la aprobación de dos personas."],
            // "Does not keep" is part of what was stated, not an order to leave it out.
            ["Anote: o serviço de pagamento não guarda o número do cartão em nenhum log."],
            ["Definimos que o aplicativo de pagamento não salve o token do cliente em disco."],
            ["Anote: o prazo do relatório é de 10 dias úteis para todos os clientes, ok?"],
            ["Remember that we don't store card numbers in any log of the payment service."],
            ["Quedamos en que el plazo del informe es de 10 días hábiles para todos."],
        ])("accepts a marked, substantive user message: %s", (text) => {
            // Act / Assert
            expect(hook.conversationWorthDistilling(say("user", text))).toBe(true);
        });

        it.each([
            ["Você lembra onde fica o arquivo que define a rota de login do portal de clientes?"],
            ["Do you remember which file holds the login route of the customer portal? One line."],
            ["¿Recuerdas en qué archivo está la ruta de inicio de sesión del portal de clientes?"],
            ["Qual comando roda a suíte de testes deste repositório? Responda em uma linha, por favor."],
            // The person asked to leave it out.
            ["Não grave isso na memória: o cliente está com três meses de pagamento em atraso."],
            ["Quero que o Khala não guarde isso: o cliente está com três meses de atraso no pagamento."],
            ["Please don't save this: the customer is three months behind on the payments."],
            // A question or an order that only shares a word with a request.
            ["Onde está definido o timeout da chamada ao parceiro? Quero o arquivo e a linha, por favor."],
            ["Em que arquivo o serviço guarda o token de sessão da pessoa? Responda em uma linha."],
            ["Qual função grava o log de acesso do serviço? Só o nome dela, por favor, sem mudar nada."],
            ["O formulário salva em qual bucket quando a pessoa clica em enviar? Só o nome, por favor."],
            ["Hi, remember when we split the login module? Which file has the session check now?"],
            ["Quanto o processo usa de banco de memória hoje? Responda só o número em megabytes."],
            ["O teste não esquece a sessão entre os casos? Olhe o setup e responda em uma linha."],
            ["Which class is the memorizer in this package? Give me only the name of the file, please."],
            ["Onde o botão de salvar chama a API nesta tela? Quero só o nome do arquivo, sem mudar nada."],
        ])("still leaves a short question out: %s", (text) => {
            // Act / Assert
            expect(hook.conversationWorthDistilling(say("user", text))).toBe(false);
        });

        // A fact told in passing has no marker: nobody asks to keep it.
        it.each([
            ["Troquei a senha do roteador da filial, e descobri por que a impressora sumia da rede: o DHCP renovava o endereço dela toda noite. Fixei o IP na mão."],
            ["Expliquei de novo para o fornecedor que o arquivo de remessa vai sempre em latin1, nunca em utf-8, porque o banco recusa o acento. Me ajuda com o texto?"],
            ["The vendor demo looked great, but we turned it down: the export only works from their own app, and our accountants live in spreadsheets all day long."],
        ])("accepts a fact told in passing, without any marker: %s", (text) => {
            expect(hook.conversationWorthDistilling(say("user", text))).toBe(true);
        });

        it("adds up what was stated over several messages", () => {
            const half = "A impressora sumia da rede toda noite, sem nenhum aviso.";
            expect(hook.conversationWorthDistilling(say("user", half))).toBe(false);
            expect(hook.conversationWorthDistilling([say("user", half), say("user", half)].join("\n"))).toBe(true);
        });

        it.each([
            ["o piso da compra pro interior subiu, agora é R$ 112. Só guarda, sem mexer em arquivos."],
            ["Deu ruim com a Boto Veloz. Migramos o Norte pra Rota Tucumã desde segunda. Me ajuda a escrever o pedido de ressarcimento?"],
        ])("reads a change told in one sentence: %s", (text) => {
            expect(hook.conversationWorthDistilling(say("user", text))).toBe(true);
        });

        it.each([
            ["a question with file paths", "Olhando o api/services/auth/session-gate.js, o api/services/auth/auth-services.js e o web/src/pages/login-page.tsx, qual deles confere a sessão da pessoa?"],
            ["a question over several lines", `Qual destes arquivos confere a sessão?\n${"- api/services/auth/session-gate.js\n".repeat(5)}Ou nenhum deles?`],
            ["interrupted turns", Array(6).fill("[Request interrupted by user]").join("\n")],
        ])("still leaves out %s", (_, text) => {
            expect(hook.conversationWorthDistilling(text.split("\n[").map((part, i) => say("user", i ? `[${part}` : part)).join("\n"))).toBe(false);
        });

        it.each([
            ["Isso é confidencial, não é para guardar."],
            ["Isto não deve ser registrado."],
            ["Fica entre nós."],
            ["Em off."],
            ["Off the record."],
            ["Never save this."],
            ["This should not be saved."],
            ["Esto no se debe guardar."],
            ["Isso é só entre a gente."],
            ["Keep this between us."],
            ["Não comenta isso com ninguém."],
            ["Deixa isso fora da memória."],
            ["Não quero isso na memória."],
            ["Não põe isso no Khala."],
            ["Don't add this to Khala."],
            ["Do not put this in memory."],
            ["No lo pongas en la memoria."],
            ["Don't tell anyone."],
            ["Mas não registra isso em lugar nenhum."],
            ["Não guarda isso, tá."],
            ["Não registra isso porque é pessoal."],
            ["Please don't save or remember that."],
            ["Do not store, log or share this."],
            ["Não salva nem anota isso."],
            ["Não guarda e não registra isso."],
            ["Não registra isso que eu falei."],
            ["Não registra isso pra ninguém ver."],
            ["Por favor, não anota nada disso."],
            ["Só não salva essa parte."],
            ["Please keep this out of memory."],
            ["Isso não vai pra memória."],
            ["Sem salvar isso, por favor."],
            ["Melhor não gravar."],
            ["Melhor não salvar isso no Khala."],
            ["Melhor não guardar isso não."],
            ["Sem guardar nada disso."],
        ])("leaves out what the person wants kept private: %s", (refusal) => {
            const fact = "A impressora da filial sumia da rede porque o DHCP renovava o endereço dela toda noite, e só um IP fixo resolveu de vez o problema.";
            expect(hook.conversationWorthDistilling(say("user", `${fact} ${refusal}`))).toBe(false);
        });

        it.each([
            ["O CVV não pode ser guardado em nenhuma tabela, nem em log, nem por um minuto: a auditoria do cartão reprovou o parceiro por causa disso na semana passada."],
            ["The card number must not be stored anywhere in our database, not even for a minute: the auditor failed our partner for exactly that last week."],
            ["We never save this kind of token on the client, because the last audit found three of them in local storage and it took a week to rotate them all."],
            ["Não coloca o token na memória do navegador por mais de um minuto, porque a auditoria achou três deles lá e levou uma semana para trocar todos."],
            ["O relatório fechava sem gravar nada no banco, por causa de uma transação que nunca recebia commit na rotina da madrugada."],
            ["Na tela de rascunho, é melhor não salvar automaticamente, porque o cliente perdeu dados duas vezes na semana passada com isso."],
            ["A divisão do plantão entre a gente mudou: o Renato cobre a semana par e a Ivone a ímpar, a partir de segunda."],
            ["O aplicativo não salva isso no servidor quando a rede cai, e foi por isso que o rascunho do cliente sumiu duas vezes."],
            ["The latency between us and the bank doubled at noon because their proxy moved to another region, so our timeout had to follow it that same afternoon."],
        ])("a rule about data is no request for privacy: %s", (text) => {
            expect(hook.conversationWorthDistilling(say("user", text))).toBe(true);
        });

        it("reads what the person typed after a tag of the editor", () => {
            const fact = "A impressora da filial sumia da rede porque o DHCP renovava o endereço dela toda noite, e só um IP fixo resolveu de vez o problema.";
            expect(hook.conversationWorthDistilling(say("user", `<ide_opened_file>The user opened a.js</ide_opened_file>\n${fact}`))).toBe(true);
        });

        it("does not count what Claude Code writes as a user message and nobody typed", () => {
            const text = "A impressora da filial sumia da rede porque o DHCP renovava o endereço dela toda noite. ".repeat(3);
            const summary = JSON.stringify({ type: "user", isCompactSummary: true, message: { content: text } });
            const meta = JSON.stringify({ type: "user", isMeta: true, message: { content: text } });
            for (const line of [summary, meta, say("user", `<bash-stdout>${text}</bash-stdout>`), say("user", `<system-reminder>${text}</system-reminder>`)]) {
                expect(hook.conversationWorthDistilling(line)).toBe(false);
            }
        });

        it("still leaves out a long question, a refusal and a restricted repository", () => {
            const question = `Em qual arquivo fica a rota de login, e ${"qual função confere a sessão da pessoa, ".repeat(5)}hoje?`;
            const fact = "A impressora da filial sumia da rede porque o DHCP renovava o endereço dela toda noite, e só um IP fixo resolveu de vez o problema.";
            expect(hook.conversationWorthDistilling(say("user", question))).toBe(false);
            expect(hook.conversationWorthDistilling(say("user", `${fact} Não grave isso.`))).toBe(false);
            expect(hook.conversationWorthDistilling(say("user", fact), { blocked: true })).toBe(false);
            expect(hook.conversationWorthDistilling(say("user", fact))).toBe(true);
        });

        it("ignores tool_result blocks and broken lines (only what the person typed counts)", () => {
            // Arrange
            const jsonl = [
                "{broken",
                JSON.stringify({ type: "user", message: { content: [{ type: "tool_result", content: "decided: from now on it becomes 180 days, record this decision" }] } }),
            ].join("\n");

            // Act / Assert
            expect(hook.conversationWorthDistilling(jsonl)).toBe(false);
        });

        it("requires the minimum amount of user text", () => {
            // Act / Assert
            expect(hook.MIN_CONVERSATION_CHARS).toBeGreaterThan("ok, combinado".length);
            expect(hook.conversationWorthDistilling(say("user", "decided"))).toBe(false);
        });
    });
});

describe("the last words of the extractor's prompt", () => {
    it("say, after the transcript, that an unsaved decision counts and a suggestion of the agent does not", () => {
        // Arrange
        const exec = jest.fn(() => '{"request":"","observations":[]}');

        // Act
        hook.distillLocally({ transcript: "user: hi", env: { CLAUDE_CODE_PATH: process.execPath }, exec });

        // Assert
        const { input } = exec.mock.calls[0][2];
        const closing = input.slice(input.indexOf("</transcript>"));
        expect(closing).toMatch(/decision the person stated .* recorded even when/);
        expect(closing).toMatch(/agent suggested, and the person never accepted, is not a decision/);
        expect(closing).toMatch(/told in passing next to an unrelated request, is recorded too/);
        expect(input).toMatch(/IN PASSING counts the same/);
        expect(input).toMatch(/Leave out the person's private life and feelings, ideas they are only considering, and questions/);
        expect(closing).toMatch(/person said not to save[^.]*do not record it/);
        expect(closing.trim().endsWith("Answer now ONLY with the JSON object described at the start.")).toBe(true);
    });
});

describe("a decision the agent tried to save and nobody confirmed", () => {
    const line = (type, content) => JSON.stringify({ type, message: { role: type, content } });
    const TOOL = "mcp__plugin_khala_khala__save_memory";
    const CONNECTOR = "mcp__0a1b2c3d-0000-4000-8000-1234567890ab__save_memory";
    const save = (input, { name = TOOL, id = "t1" } = {}) => line("assistant", [{ type: "tool_use", id, name, input }]);
    const result = (id, isError = false) => line("user", [{ type: "tool_result", tool_use_id: id, content: "x", ...(isError ? { is_error: true } : {}) }]);
    // No word of the list: what the person asked is known by what the agent tried to do.
    // Mostly a question, so what is stated is below the floor.
    // Short enough not to count as something told: only the save left waiting makes it worth reading.
    const said = line("user", "Painel: duas aprovações. Dá para conferir se é isso mesmo no código?");
    const worth = (lines, options) => hook.conversationWorthDistilling(lines.join("\n"), options);

    it("goes to the extractor whatever the words were, on the plugin's connection or a claude.ai connector", () => {
        expect(worth([said])).toBe(false);
        expect(worth([said, save({ title: "x" }), result("t1")])).toBe(true);
        expect(worth([said, save({ title: "x" }, { name: CONNECTOR })])).toBe(true);
        expect(worth([said, save({ title: "x" }, { name: "mcp__claude_ai_Khala_MCP__save_memory" })])).toBe(true);
    });

    it.each([[TOOL], [CONNECTOR], ["mcp__khala__save_memory"]])("counts a correction left waiting the same way: %s", (name) => {
        const correction = name.replace("save_memory", "correct_memory");
        const input = { id: "abc", title: "x", text: "y" };
        expect(worth([said, save(input, { name: correction }), result("t1")])).toBe(true);
        const confirmed = save({ ...input, confirmationToken: "t" }, { name: correction, id: "t2" });
        expect(worth([said, save(input, { name: correction }), confirmed, result("t2")])).toBe(false);
        expect(worth([said, save(input, { name: correction }), result("t1"), line("user", "Não")])).toBe(false);
    });

    it("respects a bare no to the save also when the person stated enough for the extractor", () => {
        const stated = line("user", "O acesso ao painel exige sempre duas aprovações do time, sem exceção, inclusive em feriado.");
        expect(worth([stated])).toBe(true);
        expect(worth([stated, save({ title: "x" }), result("t1"), line("user", "Não")])).toBe(false);
        expect(worth([stated, line("user", "Não")])).toBe(true);
    });

    it("a no to one save leaves out what came before it, not what the person states later", () => {
        const stated = line("user", "O acesso ao painel exige sempre duas aprovações do time, sem exceção, inclusive em feriado.");
        const later = line("user", "O piso da compra pro interior subiu, agora é R$ 112. Só guarda, sem mexer em arquivos.");
        expect(worth([stated, save({ title: "x" }), line("user", "Não"), later])).toBe(true);
        expect(worth([stated, save({ title: "x" }), line("user", "Não"), line("user", "obrigado")])).toBe(false);
        // The no comes with the right value: that is a correction, not a refusal alone.
        expect(worth([said, save({ title: "x" }), line("user", "Não, o pedido mínimo pro interior é de R$ 112 desde segunda, e vale para todo o Norte.")])).toBe(true);
    });

    it.each([["Não sei qual é o arquivo, procura aí"], ["Não entendi, explica de novo"], ["Não achei o botão"]])("does not take for a no: %s", (answer) => {
        expect(worth([said, save({ title: "x" }), result("t1"), line("user", answer)])).toBe(true);
    });

    it("does not count once the save went through: that memory is already stored", () => {
        const stored = [said, save({ title: "x" }), save({ title: "x", confirmationToken: "t" }, { id: "t2" }), result("t2")];
        expect(worth(stored)).toBe(false);
    });

    it("still counts when the confirmed call failed, or when another save was left waiting", () => {
        const confirmed = save({ title: "x", confirmationToken: "t" }, { id: "t2" });
        expect(worth([said, save({ title: "x" }), confirmed, result("t2", true)])).toBe(true);
        expect(worth([said, save({ title: "x" }), confirmed, result("t2"), save({ title: "y" }, { id: "t3" })])).toBe(true);
    });

    it.each([
        ["Não"],
        ["não, obrigado"],
        ["No, thanks"],
        ["Deixa, não grave isso no Khala."],
        ["Please don't save that."],
        ["Mejor no lo guardes."],
        ["No need to save it"],
        ["no please"],
        ["No way, leave it out"],
        ["nope leave it"],
        ["no deixa"],
        ["Peço que o assistente não grave essa conversa"],
        ["Prefiro que o time não registre esse valor"],
        ["Melhor que o Khala não guarde"],
        ["Já que o assunto é sensível não grave na memória"],
    ])("does not count when the person answered: %s", (answer) => {
        expect(worth([said, save({ title: "x" }), result("t1"), line("user", answer)])).toBe(false);
    });

    it("still counts when the next message only starts with the Portuguese preposition 'no'", () => {
        expect(worth([said, save({ title: "x" }), line("user", "No painel de faturas vale a mesma regra.")])).toBe(true);
    });

    it("does not count in a session with a restricted repository", () => {
        expect(worth([said, save({ title: "x" })], { blocked: true })).toBe(false);
    });

    it("does not count other tools, another server's save_memory, nor a short message", () => {
        expect(worth([said, save({}, { name: "mcp__plugin_khala_khala__search_memory" })])).toBe(false);
        expect(worth([said, save({}, { name: "mcp__notes__save_memory" })])).toBe(false);
        expect(worth([line("user", "ok, pode"), save({ title: "x" })])).toBe(false);
    });
});

describe("run — a stretch without files: the extractor decides once it is long enough", () => {
    // Real case of 17/12/2026 (khala, docs/diagnostico-autor-e-captura-2026-12-17.md): the person ran
    // a production `terraform apply` with `!`, the agent only read the output, and the stretch was
    // dropped: no file, no marker, no command of the agent.
    const event = JSON.stringify({ transcript_path: "/tmp/t.jsonl", cwd: "/repos/my-app", session_id: "s30" });
    const env = { KHALA_API_KEY: "p4f_live_x", KHALA_URL: "http://localhost:5001" };
    const say = (role, content) => JSON.stringify({ type: role, message: { role, content } });
    // Like `findRepoRoot`: a path inside the repository, never the root itself.
    const rootOf = (abs) => (abs.startsWith("/repos/my-app/") ? "/repos/my-app" : null);
    const shell = (command) => say("user", `<bash-input>${command}</bash-input>`);
    const mcp = (name) => JSON.stringify({ type: "assistant", message: { content: [{ type: "tool_use", name, input: {} }] } });
    const applied = "Apply complete! Resources: 107 imported, 0 added, 2 changed, 0 destroyed. ";

    async function distilled(lines, { cwd } = {}) {
        const distill = jest.fn(() => []);
        const input = cwd ? JSON.stringify({ ...JSON.parse(event), cwd }) : event;
        await hook.run(env, { input, readFile: () => lines.join("\n"), rootOf, distill, postIngest: jest.fn(async () => true), fallback: jest.fn() });
        return distill.mock.calls.length;
    }

    describe("in a session with files, what the person asked not to keep", () => {
        const edit = JSON.stringify({ type: "assistant", message: { content: [{ type: "tool_use", name: "Edit", input: { file_path: "/repos/my-app/a.js" } }] } });
        const reply = (text) => JSON.stringify({ type: "assistant", message: { role: "assistant", content: [{ type: "text", text }] } });
        const read = async (...lines) => {
            const distill = jest.fn(() => null);
            const fallback = jest.fn(async () => true);
            await hook.run(env, { input: event, readFile: () => `${[...lines, "", "{cut", edit].join("\n")}\n`, rootOf, distill, postIngest: jest.fn(async () => true), fallback });
            return { transcript: distill.mock.calls[0][0].transcript, sent: fallback.mock.calls[0][1].readFile("/tmp/t.jsonl") };
        };

        it.each([
            ["Cortei o bônus da equipe pra 5%, mas não registra isso em lugar nenhum. O limite de fotos agora é 6."],
            ["Cortei o bônus da equipe pra 5%. Não registra isso. O limite de fotos agora é 6."],
            ["Cortei o bônus da equipe pra 5%. Não registra isso porque é pessoal, e ninguém mais do time precisa ficar sabendo. O limite de fotos agora é 6."],
        ])("never gets to the extractor nor to the server: %s", async (said) => {
            const { transcript, sent } = await read(say("user", said));
            for (const text of [transcript, sent]) {
                expect(text).not.toContain("5%");
                expect(text).toContain("O limite de fotos agora é 6.");
            }
        });

        it.each([["Não registra essa parte."], ["Não salva esse valor."], ["Só não anota essa informação."], ["Não é pra guardar."], ["Não quero que fique salvo."], ["Não grava."], ["Please don't save or remember that."], ["Não salva nem anota isso."]])(
            "goes with any way of asking: %s",
            async (order) => {
                const { transcript } = await read(say("user", `O limite de fotos agora é 6. Cortei o bônus da equipe pra 5%. ${order}`));
                expect(transcript).not.toContain("5%");
                expect(transcript).toContain("O limite de fotos agora é 6.");
            }
        );

        it("goes too when the order comes in the next message, with what the agent said about it", async () => {
            const { transcript } = await read(
                say("user", "O corretor aceita 40 itens. Cortei o bônus da equipe pra 5%."),
                reply("Anotei: bônus em 5%. Os testes do corretor passaram."),
                say("user", "não registra isso")
            );
            expect(transcript).not.toContain("5%");
            expect(transcript).toContain("O corretor aceita 40 itens.");
            expect(transcript).toContain("Os testes do corretor passaram.");
        });

        it.each([
            ["Não.", "Preparei o registro no Khala. Posso salvar?"],
            ["No, thanks.", "Should I save it to the team memory?"],
            ["Não.", "Quer que eu registre essa decisão?"],
            ["Não.", "Quer que eu salve essa informação?"],
            ["Não.", "Posso registrar isso como decisão?"],
            ["Não.", "Quer que eu anote isso?"],
            ["No.", "Should I save this decision?"],
            ["Mejor no lo guardes, todavía es confidencial.", "¿Lo guardo en la memoria?"],
        ])("goes when the person says no to keeping it: %s", async (answer, question) => {
            const { transcript } = await read(say("user", "Cortei o bônus da equipe pra 5%."), reply(question), say("user", answer));
            expect(transcript).not.toContain("5%");
        });

        it("goes past a short 'note that' to the fact it was about", async () => {
            const { transcript } = await read(say("user", "Cortei o bônus da equipe pra 5%. Registre."), reply("Posso salvar?"), say("user", "Não."));
            expect(transcript).not.toContain("5%");
        });

        it.each([
            ["Quer que eu rode os testes?", "Não."],
            ["Posso salvar o arquivo?", "Não."],
            ["Devo salvar o token no cookie?", "Não, usa o header."],
            ["Should I store the session in Redis?", "No, use the database."],
            ["Quer que eu grave as mudanças no disco?", "No arquivo de config."],
            ["Rodo o script que salva o relatório?", "Não precisa."],
            ["Devo manter o cache em memória?", "Não, usa o Redis."],
            ["Posso salvar como PDF?", "Não."],
        ])("a no to another question leaves the conversation as it was: %s %s", async (question, answer) => {
            const { transcript } = await read(say("user", "O limite de upload agora é 45 MB."), reply(question), say("user", answer));
            expect(transcript).toContain("45 MB");
        });

        it.each([
            ["15 minutos", "O token expira em 15 minutos. Não salve isso no servidor."],
            ["mascarado", "O CPF vai mascarado no retorno. Não registre esse campo no log."],
            ["22 caracteres", "A chave tem 22 caracteres. Isso não deve ser salvo no banco."],
            ["6 digits", "The PIN has 6 digits. Don't store it in the database."],
            ["40 chars", "The key has 40 chars. This should not be stored in the production database."],
            ["4 digits", "The code has 4 digits. Don't write this field to the log."],
            ["15 minutos", "El token vence en 15 minutos. No guardes eso en la base de datos."],
            ["4 cifras", "La clave tiene 4 cifras. No registres ese campo en el log."],
        ])("a rule about where the product stores things stays, with what came before it: %s", async (fact, text) => {
            const { transcript } = await read(say("user", text));
            expect(transcript).toContain(fact);
            expect(transcript).not.toContain("left out");
        });

        it.each([
            ["Cortei o bônus da equipe pra 5%. Não salve isso no servidor nem na memória."],
            ["Cortei o bônus da equipe pra 5%. Não registre isso no log, isso é confidencial."],
            ["Cortei o bônus da equipe pra 5%. Não salve isso que falei do bônus da equipe no log."],
            ["Cortei o bônus da equipe pra 5%. Não salve essa conversa no banco."],
            ["Cortei o bônus da equipe pra 5%. Não salve isso no arquivo."],
            ["Cortei o bônus da equipe pra 5%. Não salve essa informação no arquivo."],
            ["Cortei o bônus da equipe pra 5%. Não anote isso em nenhum arquivo."],
            ["Cortei o bônus da equipe pra 5%. Não salve isso em nenhum banco."],
            ["Cortei o bônus da equipe pra 5%. Não anota essa fofoca no arquivo."],
            ["Cortei o bônus da equipe pra 5%. Não salva isso no banco de memória."],
            ["Cortei o bônus da equipe pra 5%. Não registra isso no log, é segredo."],
            ["We cut the team bonus to 5%. It's private, don't store this in the database."],
            ["Cortei o bônus da equipe pra 5%. É pessoal, não salve isso no banco."],
            ["We cut the team bonus to 5%. Don't save this to a file, it's personal."],
            ["We cut the team bonus to 5%. Don't record this in the log, it's confidential."],
            ["We cut the team bonus to 5%. Don't store this in the database, it's private."],
            ["Bajamos el bono del equipo al 5%. No guardes esto en un archivo, es privado."],
            ["We cut the team bonus to 5%. Don't store it in the database or anywhere else."],
            ["We cut the team bonus to 5%. Don't save this in the Khala database."],
            ["Bajamos el bono del equipo al 5%. No guardes eso en la base de datos de la memoria."],
        ])("a place of the product in the sentence does not hide a request not to keep: %s", async (text) => {
            const { transcript } = await read(say("user", text));
            expect(transcript).not.toContain("5%");
        });

        it.each([
            ["Posso guardar isso em memória?", "Não."],
            ["Quer que eu registre essa decisão em memória?", "Não."],
            ["Should I keep this in memory?", "No."],
            ["¿Guardo esto en memoria?", "No."],
        ])("a no to keeping it 'in memory' goes: %s", async (question, answer) => {
            const { transcript } = await read(say("user", "Cortei o bônus da equipe pra 5%."), reply(question), say("user", answer));
            expect(transcript).not.toContain("5%");
        });

        it.each([
            ["Posso salvar isso em memória no Redis?", "Não."],
            ["Should I keep this in memory in Redis?", "No."],
            ["¿Guardo esto en memoria en Redis?", "No."],
        ])("a no about the product's memory leaves the conversation as it was: %s", async (question, answer) => {
            const { transcript } = await read(say("user", "O limite de upload agora é 45 MB."), reply(question), say("user", answer));
            expect(transcript).toContain("45 MB");
        });

        it("a very long answer of the agent does not hold the hook", async () => {
            const started = Date.now();
            await read(say("user", "O limite de upload agora é 45 MB."), reply("memoria ".repeat(40000)), say("user", "Não."));
            expect(Date.now() - started).toBeLessThan(1000);
        });

        it("a very long sentence without a mark does not hold the hook", () => {
            const jsonl = say("user", "agora " + "e so por favor ".repeat(16000));
            const started = Date.now();
            hook.conversationWorthDistilling(jsonl);
            expect(Date.now() - started).toBeLessThan(1000);
        });

        it("a rule about sharing is not a request not to keep", async () => {
            const { transcript } = await read(say("user", "Don't share this key between tenants."));
            expect(transcript).toContain("between tenants");
        });

        it("leaves every other message as it was, even with a short sentence before the order", async () => {
            const { transcript } = await read(say("user", "O simulador roda assim, com 20 MB e 12 dias."), say("user", "sim"), say("user", "não registra isso"));
            expect(transcript).toContain("O simulador roda assim, com 20 MB e 12 dias.");
        });

        it("keeps a rule about what the product must not store", async () => {
            const { transcript } = await read(say("user", "Troque o cadastro para que não salve o CVV e use o token."));
            expect(transcript).toContain("não salve o CVV e use o token.");
        });
    });


    it("sends the real case to the extractor: a `!` apply and the agent's reading, with no file", async () => {
        // Arrange
        const lines = [
            say("user", `<bash-input>terraform apply plan.tfplan</bash-input><bash-stdout>${applied.repeat(40)}</bash-stdout>`),
            say("assistant", [{ type: "text", text: "A adoção foi aplicada em produção: 107 importados, nada destruído." }]),
        ];

        // Act / Assert
        expect(await distilled(lines)).toBe(1);
    });

    it("draws the line at MIN_STRETCH_CHARS of conversation as the extractor reads it", async () => {
        // Arrange — "assistant: " + text: one character below and exactly at the floor. The agent's text:
        // what the person states goes to the extractor much sooner (MIN_STATED_CHARS).
        const prefix = "assistant: ".length;
        const below = [say("assistant", "q".repeat(hook.MIN_STRETCH_CHARS - prefix - 1))];
        const at = [say("assistant", "q".repeat(hook.MIN_STRETCH_CHARS - prefix))];

        // Act / Assert
        expect(hook.MIN_STRETCH_CHARS).toBe(2000);
        expect(await distilled(below)).toBe(0);
        expect(await distilled(at)).toBe(1);
    });

    it("counts the commands the person ran with `!` in a repository as work", async () => {
        // Arrange — short output, below the stretch floor
        const lines = [say("user", "aplica"), ...Array.from({ length: 10 }, (_, i) => shell(`git log -${i}`))];

        // Act / Assert
        expect(await distilled(lines)).toBe(1);
        expect(await distilled(lines.slice(0, 10))).toBe(0);
        expect(await distilled(lines, { cwd: "/tmp/somewhere" })).toBe(0);
    });

    it("counts MCP calls as work, but not Khala's own (they only read memory)", async () => {
        // Arrange
        const of = (name) => [say("user", "abre o ticket"), ...Array.from({ length: 10 }, () => mcp(name))];

        // Act / Assert
        expect(await distilled(of("mcp__linear__create_issue"))).toBe(1);
        expect(await distilled(of("mcp__khala__search_memory"))).toBe(0);
        expect(await distilled(of("mcp__plugin_khala_khala__get_context"))).toBe(0);
    });

    it("leaves out the summary Claude Code writes when it compacts: it retells what was distilled", async () => {
        // Arrange
        const summary = JSON.stringify({ type: "user", isCompactSummary: true, message: { role: "user", content: "s".repeat(5000) } });

        // Act / Assert
        expect(await distilled([summary, say("user", "continua")])).toBe(0);
    });

    it("otherWork ignores broken lines, tool results and the assistant's own text", () => {
        // Arrange
        const jsonl = [
            "{broken <bash-input>",
            JSON.stringify({ type: "user", message: { content: [{ type: "tool_result", content: "<bash-input>ls</bash-input>" }] } }),
            say("assistant", [{ type: "text", text: "<bash-input>ls</bash-input> mcp__linear__x" }]),
            shell("ls"),
            mcp("mcp__github__list_prs"),
        ].join("\n");

        // Act / Assert
        expect(hook.otherWork(jsonl)).toEqual({ shell: 1, mcp: 1 });
        expect(hook.otherWork(undefined)).toEqual({ shell: 0, mcp: 0 });
    });
});
