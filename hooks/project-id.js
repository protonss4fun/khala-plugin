"use strict";

/**
 * Khala's project identity: project = REPOSITORY, not the folder the session was opened from.
 *
 * The projectId used to be `path.basename(cwd)`. Working on the `khala` repo with the session
 * opened in the `my-app` folder stored everything as project `my-app`. Here git is asked: what is
 * the root of the repository that holds this path, and what is the name of its `origin` remote.
 *
 * Order of decision (the first one that answers wins):
 *   1. `env.KHALA_PROJECT`: explicit override by whoever configures it;
 *   2. the project the API gave this repository's Git address (`repository-projects.js`): two
 *      repositories of the same name are two projects;
 *   3. slug of the git root's `origin` remote (`git@github.com:org/khala.git` → `khala`);
 *   4. basename of the git root (repo without a remote);
 *   5. basename of the directory (no git), THE SAME as the old behaviour, so existing projects
 *      are not renamed;
 *   6. empty input → "".
 *
 * The lookup never waits: it reads the copy on this machine. A hook that may wait calls
 * `learnProjects` first, which asks the API for what the copy does not have.
 *
 * Nothing here throws: a hook that breaks because git is missing or slow takes down the user's
 * session. Every git failure falls to the next step.
 */

const fs = require("fs");
const path = require("path");
const childProcess = require("child_process");
const repositoryProjects = require("./repository-projects");

// Short timeout: the hook runs in the session's path; a stuck git must not hold it.
const GIT_TIMEOUT_MS = 1500;

// In-memory cache of the hook process. Two tables because they are different questions:
// "which root is this directory in?" (per directory) and "what is this root's name?" (per root).
// That way two subdirectories of the same repo look up the remote only once.
const rootByDir = new Map();
const slugByRoot = new Map();

/** Clears the cache, for tests (every hook process starts with it empty). */
function clearProjectIdCache() {
  rootByDir.clear();
  slugByRoot.clear();
}

/** Runs git and returns the trimmed stdout, or null on any failure (never throws). */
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
 * Normalizes the input to a directory: file → its directory. A path that does not exist is used
 * as given (git will fail and it falls to the basename, as before).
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
 * Extracts the repository name from a remote URL.
 * Covers scp-like (`git@host:org/repo.git`), https/ssh/file URLs and local paths.
 * Returns "" when there is no usable name.
 */
function slugFromRemoteUrl(url) {
  if (typeof url !== "string") return "";
  const cleaned = url.trim().replace(/[\\/]+$/, "");
  const lastSegment = cleaned.split(/[\\/:]/).pop() || "";
  return lastSegment.replace(/\.git$/i, "");
}

/** The git root that holds `dirOrFile`, or null (no git, git missing, error). */
function repoRootForPath(dirOrFile, { exec = childProcess.execFileSync } = {}) {
  const dir = toDirectory(dirOrFile);
  if (!dir) return null;
  if (rootByDir.has(dir)) return rootByDir.get(dir);
  const top = runGit(exec, ["-C", dir, "rev-parse", "--show-toplevel"]);
  const root = top ? path.resolve(top) : null;
  rootByDir.set(dir, root);
  return root;
}

/** The URL of a remote of a git root, or null. */
function remoteUrl(root, name, exec) {
  return runGit(exec, ["-C", root, "config", "--get", `remote.${name}.url`]);
}

/** The Git address of a root (`host/owner/name`), or "" when it has none to tell. */
function addressOfRoot(root, origin, exec) {
  return repositoryProjects.addressOf(origin, () =>
    remoteUrl(root, "upstream", exec),
  );
}

/**
 * Project name for a git root: the one the API gave its address, else the `origin` slug, else the
 * root's basename.
 */
function slugForRoot(root, env, exec) {
  if (slugByRoot.has(root)) return slugByRoot.get(root);
  const origin = remoteUrl(root, "origin", exec);
  const saved = origin ? repositoryProjects.savedProjects(env) : null;
  const slug =
    (saved && saved(addressOfRoot(root, origin, exec))) ||
    slugFromRemoteUrl(origin) ||
    path.basename(root);
  slugByRoot.set(root, slug);
  return slug;
}

/**
 * The Git address of the repository that holds a path (`host/owner/name`), or "".
 * @param {string} dirOrFile
 * @param {{ exec?: Function }} [opts]
 */
function repositoryAddress(
  dirOrFile,
  { exec = childProcess.execFileSync } = {},
) {
  const root = repoRootForPath(dirOrFile, { exec });
  return root ? addressOfRoot(root, remoteUrl(root, "origin", exec), exec) : "";
}

/**
 * Asks the API, when the copy on this machine does not say, in which project each repository keeps
 * its memory. After it, `projectIdForPath` answers with that project. Only the repositories given
 * are told to the API: the one of the session and the ones it worked in. Never throws.
 * @param {{ home?: string, others?: string[] }} repositories - `home`: a path of the session's own
 *   repository, left out when `KHALA_PROJECT` names its project; `others`: paths of the other ones
 * @param {object} [env=process.env]
 * @param {{ exec?: Function, fetchImpl?: Function, now?: number, patient?: boolean }} [deps] - see
 *   `askProjects`
 * @returns {Promise<void>}
 */
async function learnProjects({ home, others = [] }, env = process.env, deps = {}) {
  if (!env.KHALA_API_KEY) return;
  const { exec = childProcess.execFileSync, ...ask } = deps;
  const addresses = [...(env.KHALA_PROJECT ? [] : [home]), ...others]
    .map((target) => repositoryAddress(target, { exec }));
  await repositoryProjects.askProjects(addresses, env, ask);
  slugByRoot.clear();
}

/**
 * projectId of a path (directory or file). See the order of decision at the top.
 * @param {string} dirOrFile
 * @param {{ env?: object, exec?: Function }} [opts] `exec` has the signature of
 *   `child_process.execFileSync` (injectable for tests).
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
  if (root) return slugForRoot(root, env, exec);
  return path.basename(dir);
}

module.exports = {
  projectIdForPath,
  learnProjects,
  repositoryAddress,
  repoRootForPath,
  slugFromRemoteUrl,
  clearProjectIdCache,
  GIT_TIMEOUT_MS,
};
