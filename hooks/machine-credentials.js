#!/usr/bin/env node
"use strict";

// A CREDENCIAL DO KHALA É DA MÁQUINA, NÃO DO PROJETO.
//
// Antes, o `/khala:login` e o Conectar da barra gravavam a api-key no `.env` da pasta onde a
// sessão abria: cada repositório novo pedia login de novo, e a chave ia parar no `.env` de um
// projeto qualquer — que pode não ignorar o `.env` no git. Agora o login grava aqui:
//
//   ~/.khala/credentials        (mesma raiz do `local-store.js` e do `bar-state.js`)
//
//   KHALA_API_KEY=p4f_live_…
//   KHALA_URL=https://console.khala.p4f.app/api
//
// Mesmo formato de `.env`, para a leitura comum (`env-fallback.js`) tratar os dois do mesmo
// jeito. Diretório 0700, arquivo 0600, escrita atômica (tmp + rename). `KHALA_CREDENTIALS_FILE`
// troca o caminho (a suíte de testes aponta para o tmp).
//
// A barra (`session-bar.tsx`) roda dentro do app e não cria arquivo com permissão restrita;
// ela chama este arquivo como processo (`node machine-credentials.js`), com a chave no stdin —
// nunca na linha de comando, onde qualquer `ps` a veria.
//
// Só módulos nativos (o diretório hooks/ não tem node_modules).

const fs = require("fs");
const os = require("os");
const path = require("path");

const DIR_MODE = 0o700;
const FILE_MODE = 0o600;
// Uma linha só, sem espaço: a chave e a URL viram `CHAVE=valor` num arquivo de linhas.
const SINGLE_TOKEN = /^\S+$/;

/** Onde fica a credencial da máquina. */
function credentialsPath(env = process.env) {
    return env.KHALA_CREDENTIALS_FILE || path.join(os.homedir(), ".khala", "credentials");
}

/**
 * Troca `CHAVE=valor` ou acrescenta a linha, sem mexer nas outras. Linhas repetidas da mesma
 * chave saem: o leitor fica com a ÚLTIMA, e uma cópia velha abaixo da nova a esconderia. O valor
 * entra literal (sem os padrões `$&` do `replace`).
 */
function upsertLine(content, key, value) {
    const line = `${key}=${value}`;
    const isKey = (l) => new RegExp(`^\\s*${key}\\s*=`).test(l);
    const lines = content.split("\n");
    if (lines[lines.length - 1] === "") lines.pop();
    const at = lines.findIndex(isKey);
    if (at === -1) return `${[...lines, line].join("\n")}\n`;
    const kept = lines.filter((l, i) => i === at || !isKey(l));
    return `${kept.map((l) => (isKey(l) ? line : l)).join("\n")}\n`;
}

/** Chave obrigatória; URL opcional, só http(s). Nada com espaço ou quebra de linha. */
function validate({ apiKey, url }) {
    if (typeof apiKey !== "string" || !SINGLE_TOKEN.test(apiKey)) return "api-key ausente ou inválida";
    if (url === undefined || url === null || url === "") return null;
    if (typeof url !== "string" || !SINGLE_TOKEN.test(url) || !/^https?:\/\//.test(url)) return "URL inválida";
    return null;
}

/**
 * Grava a credencial da máquina. Preserva as outras linhas do arquivo.
 * @param {{ apiKey: string, url?: string }} entry
 * @param {{ file?: string, fsImpl?: typeof fs }} [opts]
 * @returns {string} o caminho gravado
 * @throws {TypeError} entrada inválida (a mensagem nunca contém a chave)
 */
function writeCredentials({ apiKey, url }, opts = {}) {
    const problem = validate({ apiKey, url });
    if (problem) throw new TypeError(problem);
    const fsImpl = opts.fsImpl || fs;
    const file = opts.file || credentialsPath();
    fsImpl.mkdirSync(path.dirname(file), { recursive: true, mode: DIR_MODE });
    // `mode` só vale na criação: um `~/.khala` antigo mais aberto é fechado aqui.
    fsImpl.chmodSync(path.dirname(file), DIR_MODE);
    let content = "";
    try {
        content = fsImpl.readFileSync(file, "utf8");
    } catch {
        content = ""; // primeira vez nesta máquina
    }
    content = upsertLine(content, "KHALA_API_KEY", apiKey);
    if (url) content = upsertLine(content, "KHALA_URL", url);
    const tmp = `${file}.${process.pid}.tmp`;
    // O tmp nasce 0600 (`wx` recusa reaproveitar um que sobrou mais aberto) e só depois vira o arquivo.
    try {
        fsImpl.unlinkSync(tmp);
    } catch {
        // não havia sobra
    }
    fsImpl.writeFileSync(tmp, content, { encoding: "utf8", mode: FILE_MODE, flag: "wx" });
    fsImpl.renameSync(tmp, file);
    // `mode` só vale na criação: um arquivo antigo mais aberto é fechado aqui.
    fsImpl.chmodSync(file, FILE_MODE);
    return file;
}

/** Lê todo o stdin como texto. */
function readStdin(stream) {
    return new Promise((resolve, reject) => {
        let data = "";
        stream.setEncoding("utf8");
        stream.on("data", (chunk) => {
            data += chunk;
        });
        stream.on("end", () => resolve(data));
        stream.on("error", reject);
    });
}

/**
 * Processo chamado pela barra: stdin `{ "apiKey", "url" }` → grava. Sai 0 e escreve o caminho;
 * sai 1 com o motivo (sem a chave) em qualquer falha.
 */
async function main(stdin = process.stdin, out = process.stdout, errOut = process.stderr, opts = {}) {
    try {
        const entry = JSON.parse(await readStdin(stdin));
        out.write(`${writeCredentials(entry || {}, opts)}\n`);
        return 0;
    } catch (error) {
        errOut.write(`${error instanceof SyntaxError ? "entrada não é JSON" : error.message}\n`);
        return 1;
    }
}

module.exports = { credentialsPath, upsertLine, writeCredentials, main, FILE_MODE };

if (require.main === module) {
    main().then((code) => process.exit(code));
}
