"use strict";

// Real git repositories for the suites that read what git recorded (hooks/git-head-log.js). Each
// lives in a temp folder and never reads the configuration of whoever runs the suite.
const fs = require("fs");
const os = require("os");
const path = require("path");
const { execFileSync } = require("child_process");

const GIT_ENV = Object.freeze({
    PATH: process.env.PATH,
    HOME: os.tmpdir(),
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_AUTHOR_NAME: "Ada",
    GIT_AUTHOR_EMAIL: "ada@example.test",
    GIT_COMMITTER_NAME: "Ada",
    GIT_COMMITTER_EMAIL: "ada@example.test",
    GIT_TERMINAL_PROMPT: "0",
});

/** Runs git in a folder and returns what it printed. */
function git(cwd, ...args) {
    return execFileSync("git", ["-c", "commit.gpgsign=false", "-c", "core.hooksPath=/dev/null", ...args], { cwd, env: GIT_ENV, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
}

/** A temp folder, with links resolved (macOS keeps its temp folder behind one). */
function tempDir(prefix) {
    return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
}

/**
 * A repository on `main` with one commit.
 * @param {string} parent - a folder from `tempDir`
 * @param {string} [name="repo"]
 * @returns {string} the repository's folder
 */
function createRepository(parent, name = "repo") {
    const repo = path.join(parent, name);
    fs.mkdirSync(repo);
    git(repo, "init", "-q", "-b", "main");
    commit(repo, "first");
    return repo;
}

let files = 0;

/** A quiet commit of a new file, as the sessions make them. Returns its id. */
function commit(repo, message, ...flags) {
    files += 1;
    fs.writeFileSync(path.join(repo, `file-${files}.txt`), `${message}\n`);
    git(repo, "add", "-A");
    git(repo, "commit", "-q", "-m", message, ...flags);
    return git(repo, "rev-parse", "HEAD").trim();
}

module.exports = { git, tempDir, createRepository, commit };
