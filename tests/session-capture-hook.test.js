"use strict";

// Testes do hook hooks/session-capture.js (rule 05, AAA). Foco: parsing do transcript
// .jsonl (só user/assistant, blocos text), FALHA EM SILÊNCIO (sem credencial, stdin
// vazio, transcript ilegível) e o POST /observations/infer com os headers de auth.
// fetch e o leitor de arquivo são injetados/mockados — nada de rede/disco de verdade.

const hook = require("../hooks/session-capture");

describe("session-capture hook — extractTranscript (.jsonl)", () => {
    it("extracts only user/assistant text (string and text blocks), ignoring other lines", () => {
        // Arrange — mistura tipos reais do transcript do Claude Code.
        const jsonl = [
            JSON.stringify({ type: "queue-operation" }),
            JSON.stringify({ type: "user", message: { role: "user", content: "corrige o trace" } }),
            JSON.stringify({
                type: "assistant",
                message: {
                    role: "assistant",
                    content: [
                        { type: "text", text: "vou olhar o RabbitMQ" },
                        { type: "tool_use", id: "t1", name: "Bash" },
                    ],
                },
            }),
            JSON.stringify({ type: "attachment" }),
            "linha corrompida { não json",
        ].join("\n");

        // Act
        const text = hook.extractTranscript(jsonl);

        // Assert
        expect(text).toContain("user: corrige o trace");
        expect(text).toContain("assistant: vou olhar o RabbitMQ");
        expect(text).not.toContain("tool_use");
        expect(text).not.toContain("queue-operation");
    });

    it("keeps the recent tail when the transcript exceeds the cap", () => {
        // Arrange — duas mensagens; cap pequeno força recorte do começo.
        const jsonl = [
            JSON.stringify({ type: "user", message: { role: "user", content: "VELHO".repeat(50) } }),
            JSON.stringify({ type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "RECENTE" }] } }),
        ].join("\n");

        // Act
        const text = hook.extractTranscript(jsonl, 20);

        // Assert
        expect(text.length).toBeLessThanOrEqual(20);
        expect(text).toContain("RECENTE");
    });

    it("returns empty string for empty/garbage input", () => {
        expect(hook.extractTranscript("")).toBe("");
        expect(hook.extractTranscript("not\njson\nlines")).toBe("");
    });
});

describe("session-capture hook — resolveProjectId", () => {
    const fs = require("fs");
    const os = require("os");
    const path = require("path");
    const { execFileSync } = require("child_process");
    const { clearProjectIdCache } = require("../hooks/project-id");

    let tmp;
    beforeEach(() => {
        clearProjectIdCache();
        tmp = fs.mkdtempSync(path.join(os.tmpdir(), "khala-resolve-"));
    });
    afterEach(() => fs.rmSync(tmp, { recursive: true, force: true }));

    it("prefers KHALA_PROJECT over everything", () => {
        // Arrange — exec que explode prova que o git nem é consultado.
        const exec = jest.fn(() => {
            throw new Error("git must not be called");
        });

        // Act
        const id = hook.resolveProjectId("/a/b/checkout", { KHALA_PROJECT: "override" }, { exec });

        // Assert
        expect(id).toBe("override");
        expect(exec).not.toHaveBeenCalled();
    });

    it("uses the origin slug of a real git repo when cwd is a subfolder", () => {
        // Arrange — repo git de verdade, pasta com nome diferente do slug do origin.
        const repo = path.join(tmp, "some-folder");
        const sub = path.join(repo, "api", "src");
        fs.mkdirSync(sub, { recursive: true });
        execFileSync("git", ["init", "-q", repo]);
        execFileSync("git", ["-C", repo, "remote", "add", "origin", "git@github.com:acme/khala.git"]);

        // Act
        const id = hook.resolveProjectId(sub, {});

        // Assert
        expect(id).toBe("khala");
    });

    it("falls back to the basename of cwd outside git (old behavior)", () => {
        // Arrange — git responde "not a git repository".
        const exec = jest.fn(() => {
            throw new Error("fatal: not a git repository");
        });

        // Act / Assert
        expect(hook.resolveProjectId("/Users/x/apps/checkout", {}, { exec })).toBe("checkout");
        expect(hook.resolveProjectId("", {}, { exec })).toBe("");
    });

    it("never throws when git fails (missing binary, timeout)", () => {
        // Arrange
        const exec = jest.fn(() => {
            const err = new Error("spawnSync git ETIMEDOUT");
            err.code = "ETIMEDOUT";
            throw err;
        });

        // Act / Assert
        expect(() => hook.resolveProjectId(tmp, {}, { exec })).not.toThrow();
        expect(hook.resolveProjectId(tmp, {}, { exec })).toBe(path.basename(tmp));
    });

    it("keeps working when env is omitted", () => {
        // Arrange
        const exec = jest.fn(() => {
            throw new Error("fatal: not a git repository");
        });

        // Act / Assert — sem KHALA_PROJECT no process.env de teste, cai no basename.
        const saved = process.env.KHALA_PROJECT;
        delete process.env.KHALA_PROJECT;
        try {
            expect(hook.resolveProjectId("/x/y/billing", undefined, { exec })).toBe("billing");
        } finally {
            if (saved !== undefined) process.env.KHALA_PROJECT = saved;
        }
    });
});

describe("session-capture hook — buildAuthHeaders", () => {
    it("buildAuthHeaders marca a origem hook (auth headless é a api-key + a origem)", () => {
        expect(hook.buildAuthHeaders({ apiKey: "p4f_live_x" })).toEqual({ "x-api-key": "p4f_live_x", "x-khala-source": "hook" });
    });
});

describe("session-capture hook — run (falha em silêncio + POST)", () => {
    const OLD_ENV = process.env;

    beforeEach(() => {
        process.env = { ...OLD_ENV };
        delete process.env.KHALA_API_KEY;
    });

    afterEach(() => {
        process.env = OLD_ENV;
        delete global.fetch;
    });

    it("does nothing when no credential is configured", async () => {
        // Arrange
        global.fetch = jest.fn();
        const event = JSON.stringify({ transcript_path: "/t.jsonl", cwd: "/a/checkout", session_id: "s1" });

        // Act
        await hook.run(process.env, { input: event, readFile: () => "" });

        // Assert
        expect(global.fetch).not.toHaveBeenCalled();
    });

    it("does not throw when the transcript file is unreadable", async () => {
        // Arrange
        process.env.KHALA_API_KEY = "p4f_live_x";
        global.fetch = jest.fn();
        const event = JSON.stringify({ transcript_path: "/missing.jsonl", cwd: "/a/checkout", session_id: "s1" });
        const readFile = () => {
            throw new Error("ENOENT");
        };

        // Act + Assert (não lança, não posta)
        await expect(hook.run(process.env, { input: event, readFile })).resolves.toBe(false);
        expect(global.fetch).not.toHaveBeenCalled();
    });

    it("posts the extracted transcript to /observations/infer with the api-key header", async () => {
        // Arrange
        process.env.KHALA_API_KEY = "p4f_live_x";
        process.env.KHALA_URL = "http://localhost:5001";
        global.fetch = jest.fn().mockResolvedValue({ ok: true, status: 200, json: async () => ({ inferred: 2 }) });
        const event = JSON.stringify({ transcript_path: "/t.jsonl", cwd: "/Users/x/apps/checkout", session_id: "s1" });
        const jsonl = JSON.stringify({ type: "user", message: { role: "user", content: "corrige o trace" } });

        // Act
        const delivered = await hook.run(process.env, { input: event, readFile: () => jsonl });

        // Assert
        expect(delivered).toBe(true);
        expect(global.fetch).toHaveBeenCalledTimes(1);
        const [url, options] = global.fetch.mock.calls[0];
        expect(url).toBe("http://localhost:5001/observations/infer");
        expect(options.method).toBe("POST");
        expect(options.headers["x-api-key"]).toBe("p4f_live_x");
        const body = JSON.parse(options.body);
        expect(body.projectId).toBe("checkout"); // basename do cwd
        expect(body.sessionId).toBe("s1");
        expect(body.transcript).toContain("user: corrige o trace");
    });

    it("does not post when the transcript has no readable messages", async () => {
        // Arrange
        process.env.KHALA_API_KEY = "p4f_live_x";
        global.fetch = jest.fn();
        const event = JSON.stringify({ transcript_path: "/t.jsonl", cwd: "/a/checkout", session_id: "s1" });

        // Act — transcript só com linhas de tipo ignorado.
        await hook.run(process.env, { input: event, readFile: () => JSON.stringify({ type: "queue-operation" }) });

        // Assert
        expect(global.fetch).not.toHaveBeenCalled();
    });

    it("does not throw on a non-2xx response from the backend", async () => {
        // Arrange
        process.env.KHALA_API_KEY = "p4f_live_x";
        global.fetch = jest.fn().mockResolvedValue({ ok: false, status: 500, json: async () => ({}) });
        const event = JSON.stringify({ transcript_path: "/t.jsonl", cwd: "/a/checkout", session_id: "s1" });
        const jsonl = JSON.stringify({ type: "user", message: { role: "user", content: "oi" } });

        // Act + Assert
        await expect(hook.run(process.env, { input: event, readFile: () => jsonl })).resolves.toBe(false);
    });
});

// Portabilidade do plugin: quando o hook roda a partir de um PLUGIN INSTALADO, `__dirname`
// é a cópia em cache — que não tem `.env`. A api-key mora no `.env` do PROJETO onde a
// sessão está aberta (é lá que o /khala:login grava). Ler só o do próprio diretório fazia
// a memória ficar muda em todo projeto que não fosse o repositório do Khala.
describe("loadEnvFallback — de onde vem a api-key", () => {
    const fs = require("fs");
    const path = require("path");
    const os = require("os");

    /** Cria um diretório temporário com um `.env` dentro e vira o cwd para ele. */
    function withProjectEnv(content) {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), "khala-hook-"));
        fs.writeFileSync(path.join(dir, ".env"), content);
        const previous = process.cwd();
        process.chdir(dir);
        return () => {
            process.chdir(previous);
            fs.rmSync(dir, { recursive: true, force: true });
        };
    }

    it("reads KHALA_API_KEY from the .env of the project the session is in, with KHALA_PROJECT_ENV=1", () => {
        // Arrange
        const restore = withProjectEnv("KHALA_API_KEY=p4f_live_doprojeto\nKHALA_URL=http://localhost:5001\n");
        const env = { KHALA_PROJECT_ENV: "1" };

        try {
            // Act
            hook.loadEnvFallback(env);

            // Assert
            expect(env.KHALA_API_KEY).toBe("p4f_live_doprojeto");
            expect(env.KHALA_URL).toBe("http://localhost:5001");
        } finally {
            restore();
        }
    });

    it("does not touch the environment when the key is already set", () => {
        // Arrange
        const restore = withProjectEnv("KHALA_API_KEY=p4f_live_doarquivo\n");
        const env = { KHALA_API_KEY: "p4f_live_doambiente" };

        try {
            // Act
            hook.loadEnvFallback(env);

            // Assert — process.env vence o arquivo
            expect(env.KHALA_API_KEY).toBe("p4f_live_doambiente");
        } finally {
            restore();
        }
    });

    it("never throws when the project has no .env (falls back to the hook's own repo, then gives up)", () => {
        // Arrange
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), "khala-noenv-"));
        const previous = process.cwd();
        process.chdir(dir);
        const env = {};
        // O .env REAL do repo do hook não pode decidir o teste: depois de um /khala:login nesta
        // máquina ele tem chave, e o caso reprovava (e imprimia a chave no relatório do Jest).
        const realRead = fs.readFileSync;
        const hookRepoEnv = path.join(__dirname, "..", ".env");
        const spy = jest.spyOn(fs, "readFileSync").mockImplementation((file, ...rest) => {
            if (path.resolve(String(file)) === path.resolve(hookRepoEnv)) {
                throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
            }
            return realRead(file, ...rest);
        });

        try {
            // Act + Assert — nunca lança
            expect(() => hook.loadEnvFallback(env)).not.toThrow();
            // Sem chave utilizável o `run()` sai em silêncio — o hook não age em quem não
            // configurou a memória (vazio ou ausente dá no mesmo).
            expect(Boolean(env.KHALA_API_KEY)).toBe(false);
        } finally {
            spy.mockRestore();
            process.chdir(previous);
            fs.rmSync(dir, { recursive: true, force: true });
        }
    });
});
