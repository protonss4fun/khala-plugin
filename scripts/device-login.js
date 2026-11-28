#!/usr/bin/env node
"use strict";

// CLI de login por DEVICE-FLOW (RFC 8628) do Khala — estilo `gh auth login`.
// Chamado pelo slash command /khala:login. Fluxo:
//   1. POST /device/code  → pede { deviceCode, userCode, verificationUriComplete, expiresIn, interval }.
//   2. Mostra o link + o código do dispositivo em destaque (copiável).
//   3. Faz POLLING em POST /device/token a cada `interval` segundos, até:
//        - status "approved" → grava a api-key na credencial da MÁQUINA (~/.khala/credentials,
//          hooks/machine-credentials.js) e sai 0 — um login vale para todo projeto.
//        - status "denied"/"expired" → erro claro, sai != 0.
//        - estoura `expiresIn` sem resolver → timeout, sai != 0.
//
// Zero dependências externas: usa o `fetch` global do Node 20. Este é um script de
// CLI (UX de terminal) — `process.stdout`/`process.stderr` são a saída esperada, não
// logging de serviço. NUNCA imprime nem loga o token completo (só o prefixo mascarado).

const fs = require("node:fs");
const path = require("node:path");
const machineCredentials = require("../hooks/machine-credentials");
const { projectEnvAllowed } = require("../hooks/env-fallback");

const { DEFAULT_URL } = require("../hooks/default-url");
const { privateTmpDir } = require("../hooks/private-tmp");
const DEFAULT_CLIENT_NAME = "claude-code-cli";
const DEFAULT_INTERVAL_SECONDS = 5;
const DEFAULT_EXPIRES_IN_SECONDS = 600;
const REQUEST_TIMEOUT_MS = 10000;

const STATUS_APPROVED = "approved";
const STATUS_DENIED = "denied";
const STATUS_EXPIRED = "expired";

/**
 * Mascara um token pra exibição segura (ex.: "p4f_live_abc123XYZ" → "p4f_live_…").
 * Never reveals the value: only a recognizable prefix (`p4f_live_…`); without one, just `…`.
 * @param {string} token
 * @returns {string}
 */
function maskToken(token) {
    if (!token) return "";
    const value = String(token);
    // Only a known-shape prefix (`p4f_live_`) is shown; any other key shows no characters at all.
    const prefixMatch = value.match(/^([a-zA-Z0-9]{1,8}_[a-zA-Z0-9]{1,8}_)/);
    return prefixMatch ? `${prefixMatch[1]}…` : "…";
}

/**
 * Normaliza o corpo de uma resposta HTTP (o gateway pode ou não envelopar em `data`).
 * @param {unknown} payload
 * @returns {(object|null)}
 */
function unwrapBody(payload) {
    if (!payload || typeof payload !== "object") return null;
    if (payload.data && typeof payload.data === "object") return payload.data;
    return payload;
}

/**
 * O `.env` do projeto tem a própria `KHALA_API_KEY`? Com `KHALA_PROJECT_ENV=1`, ela vence a
 * credencial da máquina ali (`hooks/env-fallback.js`) — sem o aviso, o login "dá certo" e o
 * projeto segue na chave velha. Sem o opt-in, o `.env` do projeto nem é lido.
 * @param {string} cwd
 * @param {typeof fs} fsImpl
 * @returns {boolean}
 */
function projectEnvHasKey(cwd, fsImpl) {
    try {
        return /^\s*KHALA_API_KEY\s*=\s*\S/m.test(fsImpl.readFileSync(path.join(cwd, ".env"), "utf8"));
    } catch {
        return false;
    }
}

/**
 * O que o terminal mostra depois de gravar: quem entrou, onde a chave ficou (mascarada) e, se o
 * `.env` deste projeto tem outra chave, que ela vence aqui.
 */
function reportSaved(out, { approved, saved, cwd, fsImpl, env }) {
    out.write(`\n✓ Autenticado: ${approved.userEmail} — org ${approved.tenantName}\n`);
    out.write(`✓ Token salvo em ${saved} (${maskToken(approved.apiKey)}) — vale para todo projeto desta máquina, já na próxima mensagem (o resumo de abertura chega na próxima sessão)\n`);
    if (projectEnvAllowed(env) && projectEnvHasKey(cwd, fsImpl)) {
        out.write(`⚠ ${path.join(cwd, ".env")} tem KHALA_API_KEY própria, que vence a credencial da máquina neste projeto. Apague essa linha para usar este login aqui.\n`);
    }
}

/** Disco do login: o fs, a credencial da máquina e a pasta do projeto (injetáveis no teste). */
function diskOf(env, deps) {
    return {
        fsImpl: deps.fsImpl || fs,
        credentialsFile: deps.credentialsFile || machineCredentials.credentialsPath(env),
        cwd: deps.cwd || process.cwd(),
    };
}

/** Sleep assíncrono, em segundos (testável via injeção de `sleepImpl`). */
function sleep(seconds) {
    return new Promise((resolve) => setTimeout(resolve, seconds * 1000));
}

/**
 * POST /device/code — pede um novo par deviceCode/userCode ao backend.
 * @param {{ url: string, fetchImpl: Function, clientName?: string }} params
 * @returns {Promise<object>}
 */
async function requestDeviceCode({ url, fetchImpl, clientName }) {
    const endpoint = `${String(url).replace(/\/+$/, "")}/device/code`;
    const response = await fetchImpl(endpoint, {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json" },
        body: JSON.stringify({ clientName: clientName || DEFAULT_CLIENT_NAME }),
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    if (!response.ok) {
        throw new Error(`Falha ao solicitar o código de acesso (HTTP ${response.status}).`);
    }
    const body = unwrapBody(await response.json());
    if (!body || !body.deviceCode || !body.userCode || !body.verificationUriComplete) {
        throw new Error("Resposta inesperada do backend em POST /device/code.");
    }
    return body;
}

/**
 * POST /device/token — consulta o status atual do device-flow.
 * @param {{ url: string, fetchImpl: Function, deviceCode: string }} params
 * @returns {Promise<object>}
 */
async function pollOnce({ url, fetchImpl, deviceCode }) {
    const endpoint = `${String(url).replace(/\/+$/, "")}/device/token`;
    const response = await fetchImpl(endpoint, {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json" },
        body: JSON.stringify({ deviceCode }),
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    if (!response.ok) {
        throw new Error(`Falha ao consultar o status do login (HTTP ${response.status}).`);
    }
    const body = unwrapBody(await response.json());
    if (!body || !body.status) {
        throw new Error("Resposta inesperada do backend em POST /device/token.");
    }
    return body;
}

/**
 * Faz polling de `POST /device/token` a cada `interval` segundos até `approved`
 * (retorna o corpo com a api-key), `denied`/`expired` (lança erro claro), ou até
 * estourar `expiresIn` sem resolução (lança erro de timeout).
 * @param {{ url: string, fetchImpl: Function, deviceCode: string, interval: number,
 *   expiresIn: number, sleepImpl?: Function, now?: Function }} params
 * @returns {Promise<object>}
 */
async function pollUntilResolved({ url, fetchImpl, deviceCode, interval, expiresIn, sleepImpl = sleep, now = Date.now }) {
    const deadline = now() + expiresIn * 1000;
    for (;;) {
        if (now() >= deadline) {
            throw new Error("Tempo esgotado — o código expirou antes da aprovação. Rode /khala:login novamente.");
        }
        await sleepImpl(interval);
        const result = await pollOnce({ url, fetchImpl, deviceCode });
        if (result.status === STATUS_APPROVED) return result;
        if (result.status === STATUS_DENIED) {
            throw new Error("Login negado — a aprovação foi recusada no navegador.");
        }
        if (result.status === STATUS_EXPIRED) {
            throw new Error("Código expirado — rode /khala:login novamente.");
        }
        // status "pending" (ou desconhecido, por segurança) → continua o polling.
    }
}

/**
 * Ponto de entrada do CLI. Lê `KHALA_URL` (default: a API de produção,
 * `hooks/default-url.js`), pede o código de dispositivo, aguarda a aprovação no
 * navegador e grava a api-key na credencial da máquina (`~/.khala/credentials`). Todas as dependências externas (fetch, fs, sleep,
 * arquivo da credencial) são injetáveis via `deps` — usado pelos testes pra mockar rede e disco.
 * @param {object} [env=process.env]
 * @param {{ write: Function }} [out=process.stdout]
 * @param {{ write: Function }} [errOut=process.stderr]
 * @param {{ fetchImpl?: Function, fsImpl?: typeof fs, credentialsFile?: string, cwd?: string, sleepImpl?: Function, now?: Function }} [deps={}]
 * @returns {Promise<number>} código de saída (0 = sucesso)
 */
async function run(env = process.env, out = process.stdout, errOut = process.stderr, deps = {}) {
    const fetchImpl = deps.fetchImpl || fetch;
    const { fsImpl, credentialsFile, cwd } = diskOf(env, deps);
    const sleepImpl = deps.sleepImpl || sleep;
    const now = deps.now || Date.now;
    const url = env.KHALA_URL || DEFAULT_URL;

    try {
        out.write("Solicitando código de acesso ao Khala...\n");
        // Fora do padrão, o servidor aparece: uma KHALA_URL no ambiente escolhe onde a chave nasce.
        if (url !== DEFAULT_URL) out.write(`Servidor: ${url}\n`);
        const codeResponse = await requestDeviceCode({ url, fetchImpl, clientName: DEFAULT_CLIENT_NAME });
        const { deviceCode, userCode, verificationUriComplete, expiresIn, interval } = codeResponse;

        out.write(`\nAbra: ${verificationUriComplete}   (código: ${userCode})\n`);
        out.write("\nAguardando aprovação no navegador...\n");

        const approved = await pollUntilResolved({
            url,
            fetchImpl,
            deviceCode,
            interval: interval || DEFAULT_INTERVAL_SECONDS,
            expiresIn: expiresIn || DEFAULT_EXPIRES_IN_SECONDS,
            sleepImpl,
            now,
        });

        const saved = machineCredentials.writeCredentials({ apiKey: approved.apiKey, url }, { file: credentialsFile, fsImpl });

        reportSaved(out, { approved, saved, cwd, fsImpl, env });
        return 0;
    } catch (error) {
        errOut.write(`\n✗ ${error.message}\n`);
        return 1;
    }
}

/** Private directory for the background login's output: next to the machine credential, 0700. */
function loginTmpDir(env = process.env) {
    return privateTmpDir(env);
}

/**
 * Starts the login detached from the caller and returns the file it writes to. The file lives in
 * a fresh 0700 directory under ~/.khala/tmp and is created 0600 with `wx`: no other user can read
 * the user code, and no planted symlink can redirect it.
 * @param {{ env?: object, fsImpl?: typeof fs, spawnImpl?: Function, script?: string }} [deps]
 * @returns {string} path of the output file
 */
function startBackground({ env = process.env, fsImpl = fs, spawnImpl = require("node:child_process").spawn, script = __filename } = {}) {
    const base = loginTmpDir(env);
    fsImpl.mkdirSync(base, { recursive: true, mode: 0o700 });
    const dir = fsImpl.mkdtempSync(path.join(base, "login-"));
    const file = path.join(dir, "out");
    const fd = fsImpl.openSync(file, "wx", 0o600);
    try {
        const child = spawnImpl(process.execPath, [script], { detached: true, stdio: ["ignore", fd, fd], env });
        child.unref();
    } finally {
        fsImpl.closeSync(fd);
    }
    return file;
}

/**
 * Prints what the background login wrote so far. Only files inside ~/.khala/tmp are read, so the
 * command cannot be turned into a generic file reader.
 * @param {string} file
 * @param {{ env?: object, fsImpl?: typeof fs, out?: { write: Function } }} [deps]
 * @returns {number} exit code
 */
function showOutput(file, { env = process.env, fsImpl = fs, out = process.stdout } = {}) {
    const base = path.resolve(loginTmpDir(env)) + path.sep;
    const target = path.resolve(String(file || ""));
    if (!target.startsWith(base) || path.basename(target) !== "out") {
        out.write("Not a Khala login output file.\n");
        return 2;
    }
    try {
        out.write(fsImpl.readFileSync(target, "utf8"));
        return 0;
    } catch {
        out.write("The login output is not there yet.\n");
        return 1;
    }
}

/**
 * CLI entry: no flag runs the login in the foreground; `--background` starts it detached and
 * prints `OUT=<file>`; `--show <file>` prints that file.
 * @param {string[]} argv
 * @returns {Promise<number>}
 */
async function cli(argv = process.argv.slice(2)) {
    if (argv[0] === "--background") {
        process.stdout.write(`OUT=${startBackground()}\n`);
        return 0;
    }
    if (argv[0] === "--show") return showOutput(argv[1]);
    return run();
}

module.exports = {
    loginTmpDir,
    startBackground,
    showOutput,
    cli,
    maskToken,
    projectEnvHasKey,
    unwrapBody,
    requestDeviceCode,
    pollOnce,
    pollUntilResolved,
    run,
};

// Execução direta (o slash command roda `node scripts/device-login.js`).
if (require.main === module) {
    cli().then((code) => process.exit(code));
}
