#!/usr/bin/env node
"use strict";

// O PLUGIN MUDOU? ENTÃO A VERSÃO SOBE.
//
// O `claude plugin update khala@khala` só reinstala quando a `version` do
// `.claude-plugin/plugin.json` muda. Com ela parada em 0.1.0, a barra nova e o login por
// máquina entraram na main e ninguém recebeu: o update respondia "already at the latest
// version" e o plugin seguia no commit antigo.
//
// Este check roda no CI de cada PR: se o diff contra a base toca o que o plugin instalado executa
// (hooks, comandos, MCP, scripts que os comandos chamam, manifestos, tipos), a versão do
// plugin.json tem que ser MAIOR que a da base. Mudança só de API, portal ou docs não exige.
//
// Uso: node scripts/check-plugin-version.js <ref-da-base>   (ex.: origin/main)
// Script de CI: stdout/stderr são a saída esperada, não log de serviço. Só módulos nativos.

const { execFileSync } = require("node:child_process");

const MANIFEST = ".claude-plugin/plugin.json";

// O que o plugin instalado executa ou lê. Prefixo terminado em "/" = a pasta toda.
const PLUGIN_PATHS = Object.freeze([
    ".claude-plugin/",
    "hooks/",
    "commands/",
    "types/",
    "mcp/",
    "scripts/device-login.js",
    "scripts/khala-share.js",
    // The installed plugin has no node_modules: package.json only carries dev tooling (jest).
]);

/** Os arquivos do diff que o plugin instalado usa. */
function pluginChanges(files) {
    return files.filter((file) => PLUGIN_PATHS.some((p) => (p.endsWith("/") ? file.startsWith(p) : file === p)));
}

/** `x.y.z` → [x, y, z]; qualquer outra forma → null. */
function parseVersion(version) {
    const m = /^(\d+)\.(\d+)\.(\d+)$/.exec(String(version || "").trim());
    return m ? m.slice(1).map(Number) : null;
}

/** `head` é estritamente maior que `base`? Versão inválida nunca é maior. */
function isNewer(head, base) {
    const h = parseVersion(head);
    const b = parseVersion(base);
    if (!h || !b) return false;
    for (let i = 0; i < 3; i += 1) {
        if (h[i] !== b[i]) return h[i] > b[i];
    }
    return false;
}

/**
 * O veredito, sem disco nem git.
 * @param {{ files: string[], headVersion: string, baseVersion: string }} input
 * @returns {{ ok: boolean, message: string }}
 */
function verdict({ files, headVersion, baseVersion }) {
    const touched = pluginChanges(files);
    if (touched.length === 0) return { ok: true, message: "o PR não mexe no plugin instalado — a versão pode ficar" };
    if (!parseVersion(headVersion)) return { ok: false, message: `a versão "${headVersion}" do ${MANIFEST} não é x.y.z` };
    if (isNewer(headVersion, baseVersion)) return { ok: true, message: `plugin ${baseVersion} → ${headVersion}` };
    return {
        ok: false,
        message: [
            `o PR mexe no plugin instalado: a versão do ${MANIFEST} (${headVersion}) precisa ser maior que a da base (${baseVersion}).`,
            "Sem subir a versão, o `claude plugin update` não entrega a mudança a ninguém.",
            "Arquivos do plugin no diff:",
            ...touched.map((f) => `  - ${f}`),
        ].join("\n"),
    };
}

/** Versão do plugin.json num texto de manifesto; null se ilegível. */
function versionOf(text) {
    try {
        return JSON.parse(text).version || null;
    } catch {
        return null;
    }
}

/**
 * Lê o diff e as duas versões pelo git e decide. `git` é injetável (teste).
 * @returns {number} código de saída
 */
function run(baseRef, out = process.stdout, errOut = process.stderr, git = defaultGit) {
    if (!baseRef) {
        errOut.write("uso: check-plugin-version.js <ref-da-base>\n");
        return 2;
    }
    try {
        // `--no-renames`: um arquivo do plugin movido para fora dele aparece como removido — sem
        // isso, o diff lista só o destino e a remoção passaria sem subir a versão.
        const files = git(["diff", "--name-only", "--no-renames", `${baseRef}...HEAD`]).split("\n").filter(Boolean);
        const headVersion = versionOf(git(["show", `HEAD:${MANIFEST}`]));
        const baseVersion = versionOf(git(["show", `${baseRef}:${MANIFEST}`]));
        const result = verdict({ files, headVersion, baseVersion });
        (result.ok ? out : errOut).write(`${result.ok ? "✓" : "✗"} ${result.message}\n`);
        return result.ok ? 0 : 1;
    } catch (error) {
        errOut.write(`✗ não consegui ler o git: ${error.message}\n`);
        return 2;
    }
}

function defaultGit(args) {
    return execFileSync("git", args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
}

module.exports = { PLUGIN_PATHS, pluginChanges, parseVersion, isNewer, verdict, versionOf, run };

if (require.main === module) {
    process.exit(run(process.argv[2]));
}
