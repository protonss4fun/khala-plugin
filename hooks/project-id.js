"use strict";

/**
 * Identidade de projeto do Khala: projeto = REPOSITÓRIO, não a pasta de onde a sessão
 * foi aberta.
 *
 * Antes, o projectId era `path.basename(cwd)`. Trabalhar no repo `khala` com a sessão
 * aberta na pasta `meu-app` gravava tudo como projeto `meu-app`. Aqui a pergunta é
 * feita ao git: qual a raiz do repositório que contém este caminho, e qual o nome do
 * remote `origin` dele.
 *
 * Ordem de decisão (a primeira que responde vence):
 *   1. `env.KHALA_PROJECT` — override explícito de quem configura;
 *   2. slug do remote `origin` da raiz git (`git@github.com:org/khala.git` → `khala`);
 *   3. basename da raiz git (repo sem remote);
 *   4. basename do diretório (sem git) — IGUAL ao comportamento antigo, para não
 *      renomear projetos que já existem;
 *   5. entrada vazia → "".
 *
 * Nada aqui lança: hook que quebra por causa de git ausente/lento derruba a sessão do
 * usuário. Toda falha do git cai no degrau seguinte.
 */

const fs = require("fs");
const path = require("path");
const childProcess = require("child_process");

// Timeout curto: o hook roda no caminho da sessão; git travado não pode segurá-la.
const GIT_TIMEOUT_MS = 1500;

// Cache em memória do processo do hook. Duas tabelas porque são perguntas diferentes:
// "de que raiz é este diretório?" (por diretório) e "qual o nome desta raiz?" (por raiz).
// Assim dois subdiretórios do mesmo repo consultam o remote uma vez só.
const rootByDir = new Map();
const slugByRoot = new Map();

/** Limpa o cache — para testes (cada processo de hook nasce com ele vazio). */
function clearProjectIdCache() {
  rootByDir.clear();
  slugByRoot.clear();
}

/** Roda git e devolve stdout aparado, ou null em qualquer falha (sem lançar). */
function runGit(exec, args) {
  try {
    const out = exec("git", args, {
      encoding: "utf8",
      timeout: GIT_TIMEOUT_MS,
      stdio: ["ignore", "pipe", "ignore"],
      windowsHide: true,
    });
    const text = typeof out === "string" ? out : out == null ? "" : String(out);
    const trimmed = text.trim();
    return trimmed.length > 0 ? trimmed : null;
  } catch {
    return null;
  }
}

/**
 * Normaliza a entrada para um diretório: arquivo → diretório dele. Caminho inexistente
 * é usado como veio (o git vai falhar e cai no basename, como antes).
 */
function toDirectory(dirOrFile) {
  if (typeof dirOrFile !== "string" || dirOrFile.length === 0) return "";
  const resolved = path.resolve(dirOrFile);
  try {
    return fs.statSync(resolved).isFile() ? path.dirname(resolved) : resolved;
  } catch {
    return resolved;
  }
}

/**
 * Extrai o nome do repositório de uma URL de remote.
 * Cobre scp-like (`git@host:org/repo.git`), https/ssh/file URLs e caminho local.
 * Devolve "" quando não há nome aproveitável.
 */
function slugFromRemoteUrl(url) {
  if (typeof url !== "string") return "";
  const cleaned = url.trim().replace(/[\\/]+$/, "");
  const lastSegment = cleaned.split(/[\\/:]/).pop() || "";
  return lastSegment.replace(/\.git$/i, "");
}

/** Raiz git que contém `dirOrFile`, ou null (sem git, git ausente, erro). */
function repoRootForPath(dirOrFile, { exec = childProcess.execFileSync } = {}) {
  const dir = toDirectory(dirOrFile);
  if (!dir) return null;
  if (rootByDir.has(dir)) return rootByDir.get(dir);
  const top = runGit(exec, ["-C", dir, "rev-parse", "--show-toplevel"]);
  const root = top ? path.resolve(top) : null;
  rootByDir.set(dir, root);
  return root;
}

/** Nome do projeto para uma raiz git: slug do `origin`, senão o basename da raiz. */
function slugForRoot(root, exec) {
  if (slugByRoot.has(root)) return slugByRoot.get(root);
  const remote = runGit(exec, [
    "-C",
    root,
    "config",
    "--get",
    "remote.origin.url",
  ]);
  const slug = slugFromRemoteUrl(remote) || path.basename(root);
  slugByRoot.set(root, slug);
  return slug;
}

/**
 * projectId de um caminho (diretório ou arquivo). Ver a ordem de decisão no topo.
 * @param {string} dirOrFile
 * @param {{ env?: object, exec?: Function }} [opts] `exec` tem a assinatura de
 *   `child_process.execFileSync` (injetável para teste).
 * @returns {string}
 */
function projectIdForPath(
  dirOrFile,
  { env = process.env, exec = childProcess.execFileSync } = {},
) {
  if (env && env.KHALA_PROJECT) return env.KHALA_PROJECT;
  const dir = toDirectory(dirOrFile);
  if (!dir) return "";
  const root = repoRootForPath(dir, { exec });
  if (root) return slugForRoot(root, exec);
  return path.basename(dir);
}

module.exports = {
  projectIdForPath,
  repoRootForPath,
  slugFromRemoteUrl,
  clearProjectIdCache,
  GIT_TIMEOUT_MS,
};
