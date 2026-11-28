"use strict";

// Testes do hook session-distill (rule 05, AAA). O hook destila o transcript LOCALMENTE,
// sob a assinatura do Claude Code, e manda a observação pronta — o que tira o custo de LLM
// do SaaS. O que trava aqui:
//   · higiene de ambiente (não vazar a sessão do pai para a invocação aninhada);
//   · parsing tolerante da saída do modelo;
//   · FALLBACK para o caminho antigo em toda falha — quem não tem assinatura continua
//     capturando memória como antes;
//   · silêncio absoluto: o fim da sessão nunca pode quebrar por causa do hook.
//
// `execFileSync` e a rede são injetados; nada é executado nem enviado de verdade.

const fs = require("fs");
const os = require("os");
const path = require("path");

// A cópia local padrão aponta para um diretório temporário: nenhum teste deste arquivo lê
// ou escreve a fila do `~/.khala` de verdade (o `run` sem `store` injetado usa o padrão).
const mockStoreDir = fs.mkdtempSync(path.join(os.tmpdir(), "khala-distill-default-"));
jest.mock("../hooks/local-store", () => {
    const actual = jest.requireActual("../hooks/local-store");
    return { ...actual, ...actual.createLocalStore({ baseDir: mockStoreDir }) };
});

const hook = require("../hooks/session-distill");
const { createLocalStore } = require("../hooks/local-store");

describe("buildChildEnv", () => {
    it("drops the parent CLAUDE_CODE_* but keeps the OAuth token (the subscription access)", () => {
        // Arrange — env como o hook o recebe: cheio da sessão em curso
        const env = {
            CLAUDE_CODE_SESSION_ID: "sessao-do-pai",
            CLAUDE_CODE_ENTRYPOINT: "cli",
            CLAUDE_CODE_OAUTH_TOKEN: "token-da-assinatura",
            PATH: "/usr/bin",
        };

        // Act
        const child = hook.buildChildEnv(env);

        // Assert — sem isto a invocação aninhada herdaria o contexto da sessão do dev
        expect(child.CLAUDE_CODE_SESSION_ID).toBeUndefined();
        expect(child.CLAUDE_CODE_ENTRYPOINT).toBeUndefined();
        expect(child.CLAUDE_CODE_OAUTH_TOKEN).toBe("token-da-assinatura");
        expect(child.PATH).toBe("/usr/bin");
    });

    it("passes no Khala credential, setting or worker role to the child", () => {
        // Arrange
        const env = { KHALA_API_KEY: "p4f_live_x", KHALA_URL: "https://k.example", KHALA_DISTILL_WORKER: "1", KHALA_DISTILL_EVENT_FILE: "/tmp/e", PATH: "/usr/bin" };

        // Act
        const child = hook.buildChildEnv(env);

        // Assert
        expect(Object.keys(child).filter((k) => k.startsWith("KHALA_"))).toEqual(["KHALA_DISTILLING"]);
        expect(child.PATH).toBe("/usr/bin");
    });
});

describe("parseObservations", () => {
    it("the prompt forbids turning an answer or an unchecked conclusion into fact", () => {
        expect(hook.PROMPT).toMatch(/SÓ o que a sessão VERIFICOU/);
        expect(hook.PROMPT).toMatch(/resposta a uma pergunta NÃO é fato/);
    });

    it("reads a plain JSON array", () => {
        expect(hook.parseObservations('[{"type":"decision","title":"X"}]')).toEqual([
            { type: "decision", title: "X" },
        ]);
    });

    it("survives code fences and chatter around the array (models do that)", () => {
        const noisy = 'Claro! Aqui está:\n```json\n[{"type":"bugfix","title":"Y"}]\n```\nEspero ter ajudado.';
        expect(hook.parseObservations(noisy)).toEqual([{ type: "bugfix", title: "Y" }]);
    });

    it("returns [] for empty, malformed or non-array output (never throws)", () => {
        expect(hook.parseObservations("")).toEqual([]);
        expect(hook.parseObservations("desculpe, não consegui")).toEqual([]);
        expect(hook.parseObservations("[{quebrado")).toEqual([]);
        expect(hook.parseObservations('{"type":"decision"}')).toEqual([]);
    });
});

describe("parseDistillation — o pedido da sessão (a linha #S do claude-mem)", () => {
    it("reads the object format: the request plus the observations", () => {
        const out = 'Pronto:\n{"request":"Deixar o resumo relativo ao projeto — entregue no PR #30","observations":[{"type":"change","title":"Z"}]}';
        expect(hook.parseDistillation(out)).toEqual({
            request: "Deixar o resumo relativo ao projeto — entregue no PR #30",
            observations: [{ type: "change", title: "Z" }],
        });
    });

    it("still reads the Portuguese keys a model may repeat (until 18/11/2026)", () => {
        const out = '{"pedido":"Cores no resumo","observacoes":[{"type":"feature","title":"A"}]}';
        expect(hook.parseDistillation(out)).toEqual({ request: "Cores no resumo", observations: [{ type: "feature", title: "A" }] });
    });

    it("still reads the old plain array, with no request", () => {
        expect(hook.parseDistillation('[{"type":"bugfix","title":"Y"}]')).toEqual({ request: "", observations: [{ type: "bugfix", title: "Y" }] });
    });

    it("caps the request at one line's worth (240 chars)", () => {
        const long = "a".repeat(500);
        expect(hook.parseDistillation(`{"request":"${long}","observations":[]}`).request).toHaveLength(240);
    });

    it("the prompt asks for the request and insists on files", () => {
        expect(hook.PROMPT).toMatch(/"request"/);
        expect(hook.PROMPT).not.toMatch(/"pedido"|"observacoes"/);
        expect(hook.PROMPT).toMatch(/Preencha sempre/);
    });
});

describe("distillLocally", () => {
    it("carries the session request on every observation it returns", () => {
        const exec = jest.fn(() => '{"request":"Cores no resumo","observations":[{"type":"feature","title":"A"},{"type":"change","title":"B"}]}');
        const result = hook.distillLocally({ transcript: "x", env: { CLAUDE_CODE_PATH: __filename }, exec });
        expect(result).toEqual([
            { type: "feature", title: "A", request: "Cores no resumo" },
            { type: "change", title: "B", request: "Cores no resumo" },
        ]);
    });

    it("invokes the CLI with the prompt + transcript and parses the result", () => {
        // Arrange
        const exec = jest.fn(() => '[{"type":"feature","title":"Login passwordless"}]');
        const env = { CLAUDE_CODE_PATH: __filename }; // arquivo que existe = binário "achado"

        // Act
        const result = hook.distillLocally({ transcript: "user: oi", env, exec });

        // Assert
        expect(result).toEqual([{ type: "feature", title: "Login passwordless" }]);
        const [, args, options] = exec.mock.calls[0];
        expect(args[0]).toBe("-p");
        // No tools and no MCP server for the child: the transcript is untrusted text.
        expect(args).toEqual(expect.arrayContaining(["--tools", "", "--strict-mcp-config"]));
        // The prompt travels on stdin, never in argv (visible in `ps`).
        expect(args.join(" ")).not.toContain("user: oi");
        expect(options.input).toContain("<transcript>");
        expect(options.input).toContain("user: oi");
        // Teto de tempo: o Claude Code ESPERA o hook — sem timeout, o fim da sessão trava.
        expect(options.timeout).toBeGreaterThan(0);
    });

    it("returns null when the CLI is not installed (no subscription path available)", () => {
        // Arrange — sem CLAUDE_CODE_PATH e com PATH vazio, não há binário a achar
        const exec = jest.fn();

        // Act
        const result = hook.distillLocally({ transcript: "x", env: { PATH: "" }, exec });

        // Assert — nem tenta executar; o chamador cai no fallback
        expect(result).toBeNull();
        expect(exec).not.toHaveBeenCalled();
    });

    it("returns null when the CLI fails (timeout, rate limit, no subscription)", () => {
        // Arrange
        const exec = jest.fn(() => {
            throw new Error("ETIMEDOUT");
        });

        // Act + Assert — falha vira fallback, não exceção
        expect(hook.distillLocally({ transcript: "x", env: { CLAUDE_CODE_PATH: __filename }, exec })).toBeNull();
    });

    it("returns null on unreadable output and [] when the model found nothing", () => {
        // Arrange
        const env = { CLAUDE_CODE_PATH: __filename };

        // Act + Assert — sem JSON é falha; lista vazia é resposta
        expect(hook.distillLocally({ transcript: "x", env, exec: () => "rate limited, try later" })).toBeNull();
        expect(hook.distillLocally({ transcript: "x", env, exec: () => "overloaded []" })).toBeNull();
        expect(hook.distillLocally({ transcript: "x", env, exec: () => "[1, 2]" })).toBeNull();
        expect(hook.distillLocally({ transcript: "x", env, exec: () => "[]" })).toEqual([]);
        expect(hook.distillLocally({ transcript: "x", env, exec: () => '{"request":"","observations":[]}' })).toEqual([]);
    });
});

// Transcript pequeno, abaixo do teto de MAX_SUBAGENT_BYTES.
const SMALL = () => ({ size: 10 });

describe("subagentTranscripts — arquivos lidos pelos subagentes", () => {
    it("reads every agent-*.jsonl next to the main transcript", () => {
        // Arrange
        const files = { "/p/s1/subagents/agent-a.jsonl": "A", "/p/s1/subagents/agent-b.jsonl": "B" };
        const readdir = jest.fn(() => ["agent-a.jsonl", "agent-b.jsonl", "notes.txt"]);

        // Act
        const result = hook.subagentTranscripts("/p/s1.jsonl", { readdir, readFile: (f) => files[f], stat: SMALL });

        // Assert
        expect(readdir).toHaveBeenCalledWith("/p/s1/subagents");
        expect(result).toEqual(["A", "B"]);
    });

    it("returns nothing when the session had no subagent (no folder)", () => {
        const readdir = () => {
            throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
        };
        expect(hook.subagentTranscripts("/p/s1.jsonl", { readdir, readFile: () => "" })).toEqual([]);
    });

    it("skips a subagent transcript above the size cap", () => {
        const stat = (f) => ({ size: f.endsWith("agent-big.jsonl") ? hook.MAX_SUBAGENT_BYTES + 1 : 10 });
        const result = hook.subagentTranscripts("/p/s1.jsonl", { readdir: () => ["agent-big.jsonl", "agent-ok.jsonl"], readFile: () => "OK", stat });
        expect(result).toEqual(["OK"]);
    });

    it("skips an unreadable subagent file and keeps the others", () => {
        const readFile = (f) => {
            if (f.endsWith("agent-a.jsonl")) throw new Error("EACCES");
            return "B";
        };
        expect(hook.subagentTranscripts("/p/s1.jsonl", { readdir: () => ["agent-a.jsonl", "agent-b.jsonl"], readFile, stat: SMALL })).toEqual(["B"]);
    });
});

describe("run — orquestração e fallback", () => {
    const event = JSON.stringify({ transcript_path: "/tmp/t.jsonl", cwd: "/repos/khala", session_id: "s1" });
    // Uma sessão que EDITOU um arquivo (sessão sem arquivo nenhum não é destilada).
    const jsonl = [
        JSON.stringify({ type: "user", message: { content: "corrigi o rate-limit" } }),
        JSON.stringify({ type: "assistant", message: { content: [{ type: "tool_use", name: "Edit", input: { file_path: "/repos/khala/api/utils/client-ip.js" } }] } }),
    ].join("\n");
    const env = { KHALA_API_KEY: "p4f_live_x", KHALA_URL: "http://localhost:5001", KHALA_PROJECT: "khala" };

    describe("erros repetidos na sessão (recall de erro)", () => {
        const { describeFailure } = require("../hooks/error-signature");
        const ERROR_TEXT = "Exit code 1\nError: Cannot find module '/Users/ana/repo/x.js'";
        const failing = { tool_name: "Bash", tool_input: { command: "npm test" }, error: ERROR_TEXT };
        const SIG = describeFailure(failing).signature;
        // A falha como o Claude Code a grava no transcript: tool_use + tool_result com is_error.
        const withError = [
            jsonl,
            JSON.stringify({ type: "assistant", message: { content: [{ type: "tool_use", id: "tu1", name: "Bash", input: { command: "npm test" } }] } }),
            JSON.stringify({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "tu1", is_error: true, content: ERROR_TEXT }] } }),
        ].join("\n");
        const counts = () => ({ [SIG]: { count: 2, tool: "Bash:npm" }, fedcba9876543210: { count: 1, tool: "Bash:node" } });

        it("takes the error text from the transcript (no copy on disk) and keeps only known signatures as concepts", async () => {
            // Arrange — o modelo devolve a assinatura certa, uma inventada e um conceito qualquer
            const distill = jest.fn(() => [
                { type: "bugfix", title: "Módulo x.js ausente", concepts: [`error:${SIG}`, "error:ffffffffffffffff", "build"] },
            ]);
            const postIngest = jest.fn(async () => true);

            // Act
            await hook.run(env, { input: event, readFile: () => withError, readdir: () => [], loadErrorCounts: counts, distill, postIngest, fallback: jest.fn() });

            // Assert
            const { errorsBlock } = distill.mock.calls[0][0];
            expect(errorsBlock).toContain(`error:${SIG}`);
            expect(errorsBlock).toContain("Cannot find module 'x.js'");
            expect(postIngest.mock.calls[0][0].observations[0].concepts).toEqual([`error:${SIG}`]);
        });

        it("lists errors seen once too, most frequent first (the next session searches on the 1st hit)", async () => {
            // Arrange
            const distill = jest.fn(() => [{ type: "bugfix", title: "X", concepts: ["error:fedcba9876543210"] }]);
            const postIngest = jest.fn(async () => true);

            // Act
            await hook.run(env, { input: event, readFile: () => withError, readdir: () => [], loadErrorCounts: counts, distill, postIngest, fallback: jest.fn() });

            // Assert
            const { errorsBlock } = distill.mock.calls[0][0];
            expect(errorsBlock).toContain("error:fedcba9876543210 (Bash:node)");
            expect(errorsBlock.indexOf(`error:${SIG}`)).toBeLessThan(errorsBlock.indexOf("error:fedcba9876543210"));
            expect(postIngest.mock.calls[0][0].observations[0].concepts).toEqual(["error:fedcba9876543210"]);
        });

        it("keeps at most 5 errors, the most frequent ones (a count-3 error beats earlier count-1 ones)", async () => {
            // Arrange — 5 assinaturas com 1 ocorrência antes de uma com 3
            const many = {};
            for (let i = 0; i < 5; i += 1) many[`${i}`.repeat(16)] = { count: 1, tool: "Bash:grep" };
            many.abcdefabcdefabcd = { count: 3, tool: "Bash:npm" };
            const distill = jest.fn(() => []);

            // Act
            await hook.run(env, { input: event, readFile: () => withError, readdir: () => [], loadErrorCounts: () => many, distill, postIngest: jest.fn(), fallback: jest.fn() });

            // Assert
            const { errorsBlock } = distill.mock.calls[0][0];
            expect(errorsBlock.match(/error:[0-9a-f]{16}/g)).toHaveLength(5);
            expect(errorsBlock.indexOf("error:abcdefabcdefabcd")).toBeLessThan(errorsBlock.indexOf("error:0000000000000000"));
            expect(errorsBlock).not.toContain("error:4444444444444444");
        });

        it("an error seen twice is, alone, worth a distillation (the threshold is 2)", async () => {
            // Arrange — sem arquivo tocado e sem nada registrado na conversa
            const talk = JSON.stringify({ type: "user", message: { content: "roda os testes" } });
            const distill = jest.fn(() => []);

            // Act
            await hook.run(env, { input: event, readFile: () => talk, readdir: () => [], loadErrorCounts: () => ({ fedcba9876543210: { count: 2, tool: "Bash:npm" } }), distill, postIngest: jest.fn(), fallback: jest.fn() });

            // Assert
            expect(distill).toHaveBeenCalledTimes(1);
        });

        it("an error seen once is not, alone, worth a distillation (a grep with no match exits 1)", async () => {
            // Arrange — sem arquivo tocado, nada registrado na conversa, um erro de uma ocorrência
            const talk = JSON.stringify({ type: "user", message: { content: "procura x" } });
            const distill = jest.fn(() => []);

            // Act
            await hook.run(env, { input: event, readFile: () => talk, readdir: () => [], loadErrorCounts: () => ({ fedcba9876543210: { count: 1, tool: "Bash:grep" } }), distill, postIngest: jest.fn(), fallback: jest.fn() });

            // Assert
            expect(distill).not.toHaveBeenCalled();
        });

        it("takes the text of a failure announced by a Bash that exited 0 (piped test run)", async () => {
            // Arrange — `npm test | tail` sai com 0: o tool_result vem sem is_error, com a falha na saída
            const { describeOutputFailure } = require("../hooks/error-signature");
            const command = "npm test 2>&1 | tail -40";
            const stdout = "> test\nFALHOU: checksum 828e770d0d6f ≠ esperado 42edb54d8526";
            const sig = describeOutputFailure({ tool_name: "Bash", tool_input: { command }, tool_response: { stdout } }).signature;
            const piped = [
                jsonl,
                JSON.stringify({ type: "assistant", message: { content: [{ type: "tool_use", id: "tu2", name: "Bash", input: { command } }] } }),
                JSON.stringify({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "tu2", content: stdout }] } }),
            ].join("\n");
            const distill = jest.fn(() => []);

            // Act
            await hook.run(env, { input: event, readFile: () => piped, readdir: () => [], loadErrorCounts: () => ({ [sig]: { count: 2, tool: "Bash:npm" } }), distill, postIngest: jest.fn(), fallback: jest.fn() });

            // Assert
            const { errorsBlock } = distill.mock.calls[0][0];
            expect(errorsBlock).toContain(`error:${sig}`);
            expect(errorsBlock).toContain("FALHOU: checksum <id> ≠ esperado <id>");
        });

        it("lists a repeated error by signature and tool when the transcript has no matching text", async () => {
            const distill = jest.fn(() => []);
            await hook.run(env, { input: event, readFile: () => jsonl, readdir: () => [], loadErrorCounts: counts, distill, postIngest: jest.fn(), fallback: jest.fn() });
            const { errorsBlock } = distill.mock.calls[0][0];
            expect(errorsBlock).toContain(`error:${SIG} (Bash:npm)`);
        });

        it("drops every concept when no error repeated (the prompt has no errors block)", async () => {
            const distill = jest.fn(() => [{ type: "bugfix", title: "X", concepts: [`error:${SIG}`] }]);
            const postIngest = jest.fn(async () => true);
            await hook.run(env, { input: event, readFile: () => withError, readdir: () => [], loadErrorCounts: () => ({}), distill, postIngest, fallback: jest.fn() });
            expect(distill.mock.calls[0][0].errorsBlock).toBe("");
            expect(postIngest.mock.calls[0][0].observations[0].concepts).toBeUndefined();
        });

        it("a session whose only signal is a repeated error is still distilled", async () => {
            // Arrange — sem arquivo tocado e sem nada registrado na conversa
            const talk = JSON.stringify({ type: "user", message: { content: "roda os testes" } });
            const distill = jest.fn(() => []);

            // Act
            await hook.run(env, { input: event, readFile: () => talk, readdir: () => [], loadErrorCounts: counts, distill, postIngest: jest.fn(), fallback: jest.fn() });

            // Assert
            expect(distill).toHaveBeenCalledTimes(1);
        });

        it("a broken error state never stops the distillation", async () => {
            const distill = jest.fn(() => []);
            const loadErrorCounts = () => {
                throw new Error("EACCES");
            };
            await hook.run(env, { input: event, readFile: () => jsonl, readdir: () => [], loadErrorCounts, distill, postIngest: jest.fn(), fallback: jest.fn() });
            expect(distill.mock.calls[0][0].errorsBlock).toBe("");
        });
    });

    it("sends the distilled observations to /observations/ingest (no server-side LLM)", async () => {
        // Arrange
        const postIngest = jest.fn(async () => true);
        const fallback = jest.fn();

        // Act
        await hook.run(env, {
            input: event,
            readFile: () => jsonl,
            distill: () => [{ type: "bugfix", title: "Rate-limit por IP" }],
            postIngest,
            fallback,
        });

        // Assert — caminho barato: o transcript CRU não sai da máquina
        expect(postIngest).toHaveBeenCalledTimes(1);
        expect(postIngest.mock.calls[0][0]).toMatchObject({
            projectId: "khala",
            sessionId: "s1",
            observations: [{ type: "bugfix", title: "Rate-limit por IP" }],
        });
        expect(fallback).not.toHaveBeenCalled();
    });

    it("offers the model the files a subagent read, while distilling only the main conversation", async () => {
        // Arrange — o principal editou client-ip.js; um subagente leu hooks/big.js
        const subagent = JSON.stringify({ type: "assistant", message: { content: [{ type: "tool_use", name: "Read", input: { file_path: "/repos/khala/hooks/big.js" } }] } });
        const distill = jest.fn(() => [{ type: "discovery", title: "Portão", files: ["hooks/big.js"] }]);
        const postIngest = jest.fn(async () => true);
        const readFile = (f) => (f === "/tmp/t/subagents/agent-x.jsonl" ? subagent : jsonl);

        // Act
        await hook.run(env, { input: event, readFile, readdir: () => ["agent-x.jsonl"], stat: SMALL, distill, postIngest, fallback: jest.fn() });

        // Assert
        expect(distill.mock.calls[0][0].filesBlock).toContain("- hooks/big.js");
        expect(distill.mock.calls[0][0].transcript).not.toContain("big.js");
        expect(postIngest.mock.calls[0][0].observations[0].filesRead).toEqual(["hooks/big.js"]);
    });

    it("a session where ONLY a subagent touched files is not distilled for that alone", async () => {
        // Arrange — o principal não tocou arquivo nem registrou nada; só o subagente leu
        const talk = JSON.stringify({ type: "user", message: { content: "oi" } });
        const subagent = JSON.stringify({ type: "assistant", message: { content: [{ type: "tool_use", name: "Read", input: { file_path: "/repos/khala/hooks/big.js" } }] } });
        const distill = jest.fn(() => []);
        const readFile = (f) => (f === "/tmp/t/subagents/agent-x.jsonl" ? subagent : talk);

        // Act
        await hook.run(env, { input: event, readFile, readdir: () => ["agent-x.jsonl"], stat: SMALL, distill, postIngest: jest.fn(), fallback: jest.fn() });

        // Assert — sem medição, o subagente sozinho não paga um `claude -p`
        expect(distill).not.toHaveBeenCalled();
    });

    it("drains and enqueues with the account fingerprint, never the key", async () => {
        // Arrange
        const store = { drainQueue: jest.fn(async () => ({ sent: 0, remaining: 0 })), enqueueIngest: jest.fn(() => true) };
        const postIngest = jest.fn(async () => "retry");

        // Act
        await hook.run(env, { input: event, readFile: () => jsonl, readdir: () => [], distill: () => [{ type: "bugfix", title: "X" }], postIngest, fallback: jest.fn(), store });

        // Assert
        const { ownerOf } = require("../hooks/local-store");
        const owner = ownerOf({ url: "http://localhost:5001", apiKey: "p4f_live_x" });
        expect(store.drainQueue.mock.calls[0][2]).toEqual({ owner });
        expect(JSON.stringify(store.drainQueue.mock.calls)).not.toContain("p4f_live_x");
    });

    it("tells the model which files the session touched and records them on the observation", async () => {
        // Arrange — a sessão leu e editou hooks/a.js; o modelo atribui a observation a ele (e inventa outro)
        const withTools = [
            JSON.stringify({ type: "user", message: { content: "ajusta o corte" } }),
            JSON.stringify({ type: "assistant", message: { content: [{ type: "tool_use", name: "Read", input: { file_path: "/repos/khala/hooks/a.js" } }] } }),
            JSON.stringify({ type: "assistant", message: { content: [{ type: "tool_use", name: "Edit", input: { file_path: "/repos/khala/hooks/a.js" } }] } }),
        ].join("\n");
        const distill = jest.fn(() => [{ type: "decision", title: "Corte 0,85", files: ["hooks/a.js", "inventado.js"] }]);
        const postIngest = jest.fn(async () => true);

        // Act
        await hook.run(env, { input: event, readFile: () => withTools, distill, postIngest, fallback: jest.fn() });

        // Assert
        expect(distill.mock.calls[0][0].filesBlock).toContain("- hooks/a.js");
        expect(postIngest.mock.calls[0][0].observations).toEqual([
            { type: "decision", title: "Corte 0,85", filesRead: ["hooks/a.js"], filesModified: ["hooks/a.js"] },
        ]);
    });

    it("does not distill a session that read or edited no file (a question answered by grep)", async () => {
        // Medido em 16/10: cada pergunta curta virava 1–2 observações quase iguais, e uma
        // resposta ambígua ("40") virou "fato" que realimentou as respostas seguintes.
        const distill = jest.fn();
        const fallback = jest.fn();
        const onlyBash = JSON.stringify({ type: "assistant", message: { content: [{ type: "tool_use", name: "Bash", input: { command: "grep -n X a.js" } }] } });
        await hook.run(env, { input: event, readFile: () => onlyBash, distill, postIngest: jest.fn(), fallback });
        expect(distill).not.toHaveBeenCalled();
        expect(fallback).not.toHaveBeenCalled();
    });

    it("falls back to the server-side capture when the local distillation failed", async () => {
        // Arrange — sem assinatura/CLI o distiller devolve null
        const postIngest = jest.fn();
        const fallback = jest.fn();

        // Act
        await hook.run(env, { input: event, readFile: () => jsonl, distill: () => null, postIngest, fallback });

        // Assert — quem não tem assinatura continua capturando como antes
        expect(postIngest).not.toHaveBeenCalled();
        expect(fallback).toHaveBeenCalledTimes(1);
    });

    it("sends nothing when the distillation ran and found nothing durable", async () => {
        // Arrange — o modelo respondeu `observations: []`
        const postIngest = jest.fn();
        const fallback = jest.fn();

        // Act
        await hook.run(env, { input: event, readFile: () => jsonl, distill: () => [], postIngest, fallback });

        // Assert — a transcrição não vai ao servidor
        expect(postIngest).not.toHaveBeenCalled();
        expect(fallback).not.toHaveBeenCalled();
    });

    it("falls back when the ingest endpoint refuses (backend down, 4xx/5xx)", async () => {
        // Arrange
        const fallback = jest.fn();

        // Act
        await hook.run(env, {
            input: event,
            readFile: () => jsonl,
            distill: () => [{ type: "decision", title: "X" }],
            postIngest: async () => false,
            fallback,
        });

        // Assert
        expect(fallback).toHaveBeenCalledTimes(1);
    });

    it("stays silent without credentials (hook disabled for who does not use memory)", async () => {
        // Arrange
        const postIngest = jest.fn();
        const fallback = jest.fn();

        // Act
        await hook.run({}, { input: event, readFile: () => jsonl, distill: () => [], postIngest, fallback });

        // Assert — sem api-key nada é enviado; o fallback também sai em silêncio
        expect(postIngest).not.toHaveBeenCalled();
    });

    it("never throws on a broken event or unreadable transcript", async () => {
        // Act + Assert — a memória é best-effort; quebrar o fim da sessão não é opção
        await expect(hook.run(env, { input: "não é json", fallback: jest.fn() })).resolves.toBeUndefined();
        await expect(
            hook.run(env, {
                input: event,
                readFile: () => {
                    throw new Error("EACCES");
                },
                fallback: jest.fn(),
            })
        ).resolves.toBeUndefined();
    });
});

describe("run — destila uma vez, ingere por repositório", () => {
    // Raízes fictícias: o `rootOf` injetado diz de que repo cada caminho é, sem tocar no disco.
    const ROOTS = ["/repos/meu-app", "/repos/plugins/khala", "/repos/heimdall"];
    const rootOf = (abs) => ROOTS.find((root) => abs.startsWith(`${root}/`)) || null;
    const SLUGS = { "/repos/plugins/khala": "khala", "/repos/heimdall": "heimdall-api-platform" };
    const event = JSON.stringify({ transcript_path: "/tmp/t.jsonl", cwd: "/repos/meu-app", session_id: "s9" });
    // Sem KHALA_PROJECT: o projeto da casa sai do cwd (basename), como no ar.
    const env = { KHALA_API_KEY: "p4f_live_x", KHALA_URL: "http://localhost:5001" };
    // Cada linha leva o pedido do usuário junto: transcript sem texto nenhum não é destilado.
    const ask = JSON.stringify({ type: "user", message: { content: "ajusta o hook" } });
    const toolLine = (name, file) => `${ask}\n${JSON.stringify({ type: "assistant", message: { content: [{ type: "tool_use", name, input: { file_path: file } }] } })}`;

    beforeEach(() => require("../hooks/project-id").clearProjectIdCache());

    it("a meu-app session editing plugins/khala/api/x.js ingests into khala with api/x.js", async () => {
        // Arrange — o git (injetado) responde a raiz e o remote do khala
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

        // Assert — o modelo vê o caminho absoluto; o backend recebe o relativo à raiz do khala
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
        const jsonl = [toolLine("Read", "/repos/meu-app/apps/a.js"), toolLine("Edit", "/repos/plugins/khala/hooks/b.js")].join("\n");
        const distill = jest.fn(() => [
            { type: "change", title: "Na casa", files: ["apps/a.js"] },
            { type: "feature", title: "No khala", files: ["/repos/plugins/khala/hooks/b.js"] },
            { type: "decision", title: "Sem arquivo" },
        ]);
        const postIngest = jest.fn(async () => true);
        const fallback = jest.fn();

        // Act
        await hook.run(env, { input: event, readFile: () => jsonl, rootOf, projectIdOf: (root) => SLUGS[root], distill, postIngest, fallback });

        // Assert — uma chamada de `claude -p`, dois envios; o sem-arquivo fica na casa
        expect(distill).toHaveBeenCalledTimes(1);
        expect(postIngest).toHaveBeenCalledTimes(2);
        const [home, khala] = postIngest.mock.calls.map(([body]) => body);
        expect(home.projectId).toBe("meu-app");
        expect(home.observations).toEqual([
            { type: "change", title: "Na casa", filesRead: ["apps/a.js"] },
            { type: "decision", title: "Sem arquivo" },
        ]);
        expect(khala.projectId).toBe("khala");
        expect(khala.observations).toEqual([{ type: "feature", title: "No khala", filesModified: ["hooks/b.js"] }]);
        expect(fallback).not.toHaveBeenCalled();
    });

    it("an observation citing files of two repos goes to both", async () => {
        const jsonl = [toolLine("Edit", "/repos/meu-app/apps/a.js"), toolLine("Edit", "/repos/heimdall/lib/c.js")].join("\n");
        const distill = () => [{ type: "change", title: "Ponta a ponta", files: ["apps/a.js", "/repos/heimdall/lib/c.js"] }];
        const postIngest = jest.fn(async () => true);

        await hook.run(env, { input: event, readFile: () => jsonl, rootOf, projectIdOf: (root) => SLUGS[root], distill, postIngest, fallback: jest.fn() });

        expect(postIngest.mock.calls.map(([b]) => [b.projectId, b.observations[0].filesModified])).toEqual([
            ["meu-app", ["apps/a.js"]],
            ["heimdall-api-platform", ["lib/c.js"]],
        ]);
    });

    it("KHALA_PROJECT names the session's project, not the other repo's", async () => {
        const jsonl = toolLine("Edit", "/repos/plugins/khala/api/x.js");
        const distill = () => [{ type: "bugfix", title: "X", files: ["/repos/plugins/khala/api/x.js"] }];
        const postIngest = jest.fn(async () => true);
        const gitExec = (_bin, args) => (args.includes("rev-parse") ? "/repos/plugins/khala" : "git@github.com:o/khala.git");

        await hook.run({ ...env, KHALA_PROJECT: "meu-app-override" }, { input: event, readFile: () => jsonl, rootOf, gitExec, distill, postIngest, fallback: jest.fn() });

        expect(postIngest.mock.calls[0][0].projectId).toBe("khala");
    });

    it("regression: a single-repo session sends exactly what it sent before (one ingest, cwd-relative paths)", async () => {
        // Arrange — tudo dentro do cwd, que é a raiz do repo
        const jsonl = [toolLine("Read", "/repos/meu-app/apps/a.js"), toolLine("Edit", "/repos/meu-app/apps/a.js")].join("\n");
        const distill = jest.fn(() => [{ type: "decision", title: "D", files: ["apps/a.js", "inventado.js"] }, { type: "change", title: "E" }]);
        const postIngest = jest.fn(async () => true);
        const projectIdOf = jest.fn();

        // Act
        await hook.run(env, { input: event, readFile: () => jsonl, rootOf, projectIdOf, distill, postIngest, fallback: jest.fn() });

        // Assert
        expect(projectIdOf).not.toHaveBeenCalled();
        expect(distill.mock.calls[0][0].filesBlock).toBe(["", 'Arquivos tocados nesta sessão (em "files", use SÓ caminhos desta lista):', "- apps/a.js"].join("\n"));
        expect(postIngest).toHaveBeenCalledTimes(1);
        expect(postIngest.mock.calls[0][0]).toEqual({
            apiKey: "p4f_live_x",
            url: "http://localhost:5001",
            projectId: "meu-app",
            sessionId: "s9",
            observations: [
                { type: "decision", title: "D", filesRead: ["apps/a.js"], filesModified: ["apps/a.js"] },
                { type: "change", title: "E" },
            ],
        });
    });

    it("NO_REPO files are never ingested into an invented project nor shown to the model", async () => {
        // Arrange — só um arquivo fora de qualquer repo e fora do cwd
        const jsonl = [toolLine("Edit", "/repos/meu-app/apps/a.js"), toolLine("Edit", "/Users/x/.claude/CLAUDE.md")].join("\n");
        const distill = jest.fn(() => [{ type: "change", title: "Regra global", files: ["/Users/x/.claude/CLAUDE.md"] }]);
        const postIngest = jest.fn(async () => true);
        const projectIdOf = jest.fn();

        // Act
        await hook.run(env, { input: event, readFile: () => jsonl, rootOf, projectIdOf, distill, postIngest, fallback: jest.fn() });

        // Assert — a observação cai na casa, sem arquivo; nenhum projeto novo
        expect(distill.mock.calls[0][0].filesBlock).not.toContain("CLAUDE.md");
        expect(projectIdOf).not.toHaveBeenCalled();
        expect(postIngest).toHaveBeenCalledTimes(1);
        expect(postIngest.mock.calls[0][0]).toMatchObject({ projectId: "meu-app", observations: [{ type: "change", title: "Regra global" }] });
        expect(postIngest.mock.calls[0][0].observations[0]).not.toHaveProperty("filesModified");
    });

    it("a session touching only NO_REPO files is not distilled", async () => {
        const distill = jest.fn();
        await hook.run(env, { input: event, readFile: () => toolLine("Edit", "/Users/x/.claude/CLAUDE.md"), rootOf, distill, postIngest: jest.fn(), fallback: jest.fn() });
        expect(distill).not.toHaveBeenCalled();
    });

    it("falls back only when NO ingest was accepted (avoids duplicating what one repo already took)", async () => {
        const jsonl = [toolLine("Edit", "/repos/meu-app/apps/a.js"), toolLine("Edit", "/repos/plugins/khala/hooks/b.js")].join("\n");
        const distill = () => [
            { type: "change", title: "A", files: ["apps/a.js"] },
            { type: "change", title: "B", files: ["/repos/plugins/khala/hooks/b.js"] },
        ];
        const deps = { input: event, readFile: () => jsonl, rootOf, projectIdOf: (root) => SLUGS[root], distill };

        const partial = jest.fn();
        await hook.run(env, { ...deps, postIngest: async ({ projectId }) => projectId === "khala", fallback: partial });
        expect(partial).not.toHaveBeenCalled();

        const none = jest.fn();
        await hook.run(env, { ...deps, postIngest: async () => false, fallback: none });
        expect(none).toHaveBeenCalledTimes(1);
    });

    it("two worktrees of the same repo become ONE ingest (no duplicated observation)", async () => {
        const worktreeRoots = (abs) => (abs.startsWith("/wt/a/") ? "/wt/a" : abs.startsWith("/wt/b/") ? "/wt/b" : rootOf(abs));
        const jsonl = [toolLine("Edit", "/wt/a/x.js"), toolLine("Edit", "/wt/b/x.js")].join("\n");
        const distill = () => [{ type: "change", title: "Mesmo repo", files: ["/wt/a/x.js", "/wt/b/x.js"] }];
        const postIngest = jest.fn(async () => true);

        await hook.run(env, { input: event, readFile: () => jsonl, rootOf: worktreeRoots, projectIdOf: () => "khala", distill, postIngest, fallback: jest.fn() });

        expect(postIngest).toHaveBeenCalledTimes(1);
        expect(postIngest.mock.calls[0][0]).toMatchObject({ projectId: "khala", observations: [{ title: "Mesmo repo", filesModified: ["x.js"] }] });
    });
});

describe("run — decisão tomada só na conversa (sem arquivo) vira memória", () => {
    // Benchmark de 20/10: esta sessão não tocou arquivo e a decisão se perdia.
    const DECISION =
        "Registre esta decisão do time: a retenção das observações destiladas passa a ser de 180 dias, por exigência de auditoria do cliente Quartzo. Não altere nenhum arquivo.";
    const event = JSON.stringify({ transcript_path: "/tmp/t.jsonl", cwd: "/repos/meu-app", session_id: "s20" });
    const env = { KHALA_API_KEY: "p4f_live_x", KHALA_URL: "http://localhost:5001" };
    const say = (role, content) => JSON.stringify({ type: role, message: { role, content } });
    const decisionSession = [say("user", DECISION), say("assistant", [{ type: "text", text: "Registrado: retenção de 180 dias." }])].join("\n");
    const rootOf = (abs) => (abs.startsWith("/repos/meu-app/") ? "/repos/meu-app" : null);

    it("distills the benchmark session and ingests the decision into the cwd project with no files", async () => {
        // Arrange — o modelo devolve a decisão com "files" vazio, como o prompt agora pede
        const distill = jest.fn(() => [{ type: "decision", title: "Retenção de 180 dias", files: [] }]);
        const postIngest = jest.fn(async () => true);
        const fallback = jest.fn();

        // Act
        await hook.run(env, { input: event, readFile: () => decisionSession, rootOf, distill, postIngest, fallback });

        // Assert
        expect(distill).toHaveBeenCalledTimes(1);
        expect(distill.mock.calls[0][0].transcript).toContain("180 dias");
        expect(distill.mock.calls[0][0].filesBlock).toBe("");
        expect(postIngest).toHaveBeenCalledTimes(1);
        const body = postIngest.mock.calls[0][0];
        expect(body).toMatchObject({ projectId: "meu-app", sessionId: "s20", observations: [{ type: "decision", title: "Retenção de 180 dias" }] });
        expect(body.observations[0]).not.toHaveProperty("filesRead");
        expect(body.observations[0]).not.toHaveProperty("filesModified");
        expect(fallback).not.toHaveBeenCalled();
    });

    it.each([
        ["oi / ok", [say("user", "oi"), say("assistant", [{ type: "text", text: "Oi! Como posso ajudar?" }]), say("user", "ok")]],
        ["short 'combinado' with no substance", [say("user", "ok, combinado")]],
        ["a long question with no marker", [say("user", "Quantas rotas o app tem hoje e qual delas é a mais lenta no relatório de ontem?")]],
        ["only the ASSISTANT says the marker", [say("user", "me explica como funciona o cache das respostas"), say("assistant", [{ type: "text", text: "A partir de agora o cache passa a ser por usuário; foi decidido em 30/08." }])]],
    ])("a trivial no-file session (%s) costs nothing: no distill, no fallback", async (_label, lines) => {
        const distill = jest.fn();
        const fallback = jest.fn();
        const postIngest = jest.fn();

        await hook.run(env, { input: event, readFile: () => lines.join("\n"), rootOf, distill, postIngest, fallback });

        expect(distill).not.toHaveBeenCalled();
        expect(fallback).not.toHaveBeenCalled();
        expect(postIngest).not.toHaveBeenCalled();
    });

    it("regression: a session with files is distilled even without any marker", async () => {
        const jsonl = [say("user", "ajusta o hook"), JSON.stringify({ type: "assistant", message: { content: [{ type: "tool_use", name: "Edit", input: { file_path: "/repos/meu-app/apps/a.js" } }] } })].join("\n");
        const distill = jest.fn(() => [{ type: "change", title: "A", files: ["apps/a.js"] }]);
        const postIngest = jest.fn(async () => true);

        await hook.run(env, { input: event, readFile: () => jsonl, rootOf, distill, postIngest, fallback: jest.fn() });

        expect(distill).toHaveBeenCalledTimes(1);
        expect(postIngest.mock.calls[0][0]).toMatchObject({ projectId: "meu-app", observations: [{ title: "A", filesModified: ["apps/a.js"] }] });
    });

    it("inside the distiller's own claude -p session it never recurses, even on a decision", async () => {
        const distill = jest.fn();
        const fallback = jest.fn();
        const postIngest = jest.fn();

        await hook.run({ ...env, KHALA_DISTILLING: "1" }, { input: event, readFile: () => decisionSession, rootOf, distill, postIngest, fallback });

        expect(distill).not.toHaveBeenCalled();
        expect(fallback).not.toHaveBeenCalled();
        expect(postIngest).not.toHaveBeenCalled();
    });

    it("the prompt accepts conversation-only observations with empty files", () => {
        expect(hook.PROMPT).toMatch(/SÓ NA CONVERSA/);
        expect(hook.PROMPT).toMatch(/"files": \[\]/);
    });

    describe("conversationWorthDistilling", () => {
        it.each([
            ["Registre esta decisão: o deploy passa a ser só às terças, por pedido do time de infra."],
            ["Ficou combinado com o cliente que o limite de upload sobe para 50 MB em todos os planos."],
            ["Daqui pra frente toda migração roda primeiro no staging antes de ir para produção, ok?"],
            ["From now on every new endpoint must ship with a rate limit and an OpenAPI entry, please."],
            ["We decided to keep the old queue until the end of the quarter because of the audit."],
        ])("accepts a marked, substantive user message: %s", (text) => {
            expect(hook.conversationWorthDistilling(say("user", text))).toBe(true);
        });

        it("ignores tool_result blocks and broken lines (only what the person typed counts)", () => {
            const jsonl = [
                "{quebrado",
                JSON.stringify({ type: "user", message: { content: [{ type: "tool_result", content: "decidido: a partir de agora passa a ser 180 dias, registre" }] } }),
            ].join("\n");
            expect(hook.conversationWorthDistilling(jsonl)).toBe(false);
        });

        it("requires the minimum amount of user text", () => {
            expect(hook.MIN_CONVERSATION_CHARS).toBeGreaterThan("ok, combinado".length);
            expect(hook.conversationWorthDistilling(say("user", "decidido"))).toBe(false);
        });
    });
});

describe("o hook só despacha — quem destila é um processo destacado", () => {
    // O SessionEnd tem 1,5 s por padrão; a destilação leva ~25 s e morria no meio.
    it("writes the event to a private temp file and spawns a DETACHED worker that outlives Claude Code", () => {
        // Arrange
        const written = {};
        const unref = jest.fn();
        const spawn = jest.fn(() => ({ unref }));

        // Act
        const file = hook.dispatch('{"session_id":"s1"}', { spawn, writeFile: (p, text) => { written[p] = text; }, tmpDir: "/tmp/x" });

        // Assert
        expect(written[file]).toBe('{"session_id":"s1"}');
        const [bin, args, opts] = spawn.mock.calls[0];
        expect(bin).toBe(process.execPath);
        expect(args[0]).toMatch(/session-distill\.js$/);
        expect(opts).toMatchObject({ detached: true, stdio: "ignore" });
        expect(opts.env).toMatchObject({ KHALA_DISTILL_WORKER: "1", KHALA_DISTILL_EVENT_FILE: file });
        expect(unref).toHaveBeenCalled();
    });

    it("does not dispatch an empty event", () => {
        const spawn = jest.fn();
        expect(hook.dispatch("", { spawn })).toBeNull();
        expect(spawn).not.toHaveBeenCalled();
    });

    it("the worker reads the event and deletes the file, even when reading fails", () => {
        const removed = [];
        const deps = { tmpDir: "/tmp/x", remove: (p) => removed.push(p) };
        expect(hook.readEventFile("/tmp/x/khala-distill-1.json", { ...deps, readFile: () => "{}" })).toBe("{}");
        expect(() => hook.readEventFile("/tmp/x/khala-distill-2.json", { ...deps, readFile: () => { throw new Error("ENOENT"); } })).toThrow();
        expect(removed).toEqual(["/tmp/x/khala-distill-1.json", "/tmp/x/khala-distill-2.json"]);
    });

    it.each([
        ["a file outside the private scratch directory", "/etc/khala-distill-1.json"],
        ["a file without the distill prefix", "/tmp/x/notes.json"],
        ["a path that climbs out of the directory", "/tmp/x/../khala-distill-1.json"],
        ["no file at all", undefined],
    ])("the worker never reads or deletes %s", (_label, file) => {
        // Arrange
        const readFile = jest.fn(() => "{}");
        const remove = jest.fn();

        // Act
        const input = hook.readEventFile(file, { tmpDir: "/tmp/x", readFile, remove });

        // Assert
        expect(input).toBe("");
        expect(readFile).not.toHaveBeenCalled();
        expect(remove).not.toHaveBeenCalled();
    });

    it("writes the event file with the exclusive-create flag in the private scratch directory", () => {
        // Arrange
        const spawn = jest.fn(() => ({ unref: jest.fn() }));

        // Act
        const file = hook.dispatch('{"session_id":"s1"}', { spawn });

        // Assert
        const fs = require("fs");
        const path = require("path");
        expect(path.dirname(file)).toBe(path.join(path.dirname(process.env.KHALA_CREDENTIALS_FILE), "tmp"));
        expect(fs.statSync(path.dirname(file)).mode & 0o777).toBe(0o700);
        expect(fs.statSync(file).mode & 0o777).toBe(0o600);
        expect(() => fs.writeFileSync(file, "x", { flag: "wx" })).toThrow();
        fs.rmSync(file);
    });

    it("the child claude session does not inherit the worker role", () => {
        const child = hook.buildChildEnv({ KHALA_DISTILL_WORKER: "1", KHALA_DISTILL_EVENT_FILE: "/tmp/e.json", PATH: "/bin" });
        expect(child.KHALA_DISTILL_WORKER).toBeUndefined();
        expect(child.KHALA_DISTILL_EVENT_FILE).toBeUndefined();
        expect(child.KHALA_DISTILLING).toBe("1");
    });
});


describe("run — fila local quando a API cai", () => {
    const event = JSON.stringify({ transcript_path: "/tmp/t.jsonl", cwd: "/repos/khala", session_id: "s1" });
    const jsonl = [
        JSON.stringify({ type: "user", message: { content: "corrigi o rate-limit" } }),
        JSON.stringify({ type: "assistant", message: { content: [{ type: "tool_use", name: "Edit", input: { file_path: "/repos/khala/api/utils/client-ip.js" } }] } }),
    ].join("\n");
    const env = { KHALA_API_KEY: "p4f_live_SEGREDO", KHALA_URL: "http://localhost:5001", KHALA_PROJECT: "khala" };
    const freshStore = () => createLocalStore({ baseDir: fs.mkdtempSync(path.join(os.tmpdir(), "khala-distill-")) });
    const deps = (store, extra) => ({ input: event, readFile: () => jsonl, distill: () => [{ type: "bugfix", title: "Rate-limit" }], store, ...extra });

    it("enqueues the distillation instead of losing it when the API is down (network/5xx)", async () => {
        // Arrange
        const store = freshStore();
        const fallback = jest.fn();

        // Act
        await hook.run(env, deps(store, { postIngest: async () => hook.INGEST.RETRY, fallback }));

        // Assert — guardado, e sem o fallback (que também cairia, e duplicaria depois)
        expect(store.queueSize("khala")).toBe(1);
        expect(fallback).not.toHaveBeenCalled();
        const queued = fs.readFileSync(path.join(store.baseDir, "khala", "queue.json"), "utf8");
        expect(queued).not.toContain("p4f_live_SEGREDO");
    });

    it("drains the queue first on the next distillation, then sends the new one (order kept)", async () => {
        // Arrange — primeira sessão com a API fora
        const store = freshStore();
        await hook.run(env, deps(store, { postIngest: async () => hook.INGEST.RETRY, fallback: jest.fn() }));
        const sent = [];
        const postIngest = jest.fn(async (body) => {
            sent.push(body);
            return hook.INGEST.ACCEPTED;
        });

        // Act — segunda sessão, API de volta
        await hook.run(env, { ...deps(store, { postIngest, fallback: jest.fn() }), input: JSON.stringify({ transcript_path: "/t", cwd: "/repos/khala", session_id: "s2" }) });

        // Assert — a da fila sai antes, com a chave da HORA (o arquivo não a tinha)
        expect(sent.map((b) => b.sessionId)).toEqual(["s1", "s2"]);
        expect(sent[0]).toMatchObject({ apiKey: "p4f_live_SEGREDO", url: "http://localhost:5001", projectId: "khala", observations: [{ type: "bugfix", title: "Rate-limit" }] });
        expect(store.queueSize("khala")).toBe(0);
    });

    it("keeps the queue when the API is still down, and the new session joins it at the end", async () => {
        const store = freshStore();
        await hook.run(env, deps(store, { postIngest: async () => hook.INGEST.RETRY, fallback: jest.fn() }));
        await hook.run(env, { ...deps(store, { postIngest: async () => hook.INGEST.RETRY, fallback: jest.fn() }), input: JSON.stringify({ transcript_path: "/t", cwd: "/repos/khala", session_id: "s2" }) });

        const order = [];
        const owner = require("../hooks/local-store").ownerOf({ url: env.KHALA_URL || "http://localhost:5001", apiKey: env.KHALA_API_KEY });
        await store.drainQueue("khala", async (p) => order.push(p.sessionId) > 0, { owner });
        expect(order).toEqual(["s1", "s2"]);
    });

    it("drops a queued item the server definitively rejects (4xx), so it does not block the queue", async () => {
        const store = freshStore();
        // Enfileirados por ESTA conta (a fila só reenvia o que a própria conta guardou).
        const owner = require("../hooks/local-store").ownerOf({ url: env.KHALA_URL || "http://localhost:5001", apiKey: env.KHALA_API_KEY });
        store.enqueueIngest("khala", { projectId: "khala", observations: [{ title: "ruim" }], sessionId: "s0" }, { owner });
        store.enqueueIngest("khala", { projectId: "khala", observations: [{ title: "boa" }], sessionId: "s1" }, { owner });
        const postIngest = jest.fn(async (body) => (body.sessionId === "s0" ? hook.INGEST.REJECTED : hook.INGEST.ACCEPTED));

        await hook.run(env, { ...deps(store, { postIngest, fallback: jest.fn() }), input: JSON.stringify({ transcript_path: "/t", cwd: "/repos/khala", session_id: "s2" }) });

        expect(postIngest.mock.calls.map(([b]) => b.sessionId)).toEqual(["s0", "s1", "s2"]);
        expect(store.queueSize("khala")).toBe(0);
    });

    it("regression: with the server up nothing is queued and the ingest is the same single call", async () => {
        const store = freshStore();
        const postIngest = jest.fn(async () => hook.INGEST.ACCEPTED);
        const fallback = jest.fn();

        await hook.run(env, deps(store, { postIngest, fallback }));

        expect(postIngest).toHaveBeenCalledTimes(1);
        expect(store.queueSize("khala")).toBe(0);
        expect(fallback).not.toHaveBeenCalled();
    });

    it("a definitive rejection is not queued and still falls back (as before)", async () => {
        const store = freshStore();
        const fallback = jest.fn();
        await hook.run(env, deps(store, { postIngest: async () => hook.INGEST.REJECTED, fallback }));
        expect(store.queueSize("khala")).toBe(0);
        expect(fallback).toHaveBeenCalledTimes(1);
    });

    it("falls back when the queue cannot be written either (nothing was kept)", async () => {
        const store = { drainQueue: async () => ({ sent: 0, remaining: 0 }), enqueueIngest: () => false };
        const fallback = jest.fn();
        await hook.run(env, deps(store, { postIngest: async () => hook.INGEST.RETRY, fallback }));
        expect(fallback).toHaveBeenCalledTimes(1);
    });
});

describe("postIngest — desfecho por status", () => {
    const originalFetch = global.fetch;
    afterEach(() => {
        global.fetch = originalFetch;
    });

    it.each([
        [200, "accepted"],
        [201, "accepted"],
        [500, "retry"],
        [503, "retry"],
        [429, "retry"],
        [408, "retry"],
        [401, "retry"],
        [400, "rejected"],
        [422, "rejected"],
    ])("status %i → %s", (status, expected) => {
        expect(hook.outcomeOfStatus(status)).toBe(expected);
    });

    it("a network error is retryable (the API comes back)", async () => {
        global.fetch = jest.fn(async () => {
            throw new TypeError("fetch failed");
        });
        await expect(hook.postIngest({ url: "http://localhost:5001", apiKey: "k", projectId: "p", observations: [] })).resolves.toBe("retry");
    });

    it("a 2xx response is accepted", async () => {
        global.fetch = jest.fn(async () => ({ ok: true, status: 200 }));
        await expect(hook.postIngest({ url: "http://localhost:5001/", apiKey: "k", projectId: "p", observations: [] })).resolves.toBe("accepted");
        expect(global.fetch.mock.calls[0][0]).toBe("http://localhost:5001/observations/ingest");
    });
});
