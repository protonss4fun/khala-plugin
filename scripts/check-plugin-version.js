#!/usr/bin/env node
"use strict";

// DID THE PLUGIN CHANGE? THEN THE VERSION GOES UP.
//
// `claude plugin update khala@khala` only reinstalls when the `version` in
// `.claude-plugin/plugin.json` changes. With it stuck at 0.1.0, the new bar and the per-machine
// login reached main and nobody received them: the update answered "already at the latest
// version" and the plugin stayed on the old commit.
//
// This check runs in each PR's CI: if the diff against the base touches what the installed plugin
// executes (hooks, commands, scripts the commands call, manifests, types), the plugin.json
// version must be GREATER than the base's. A change to the API, the portal or docs alone does not
// require it.
//
// Usage: node scripts/check-plugin-version.js <base-ref>   (e.g. origin/main)
// CI script (English only: no person sees it outside CI): stdout/stderr are the expected output,
// not service logging. Native modules only.

const { execFileSync } = require("node:child_process");

const MANIFEST = ".claude-plugin/plugin.json";

// What the installed plugin executes or reads. A prefix ending in "/" means the whole folder.
const PLUGIN_PATHS = Object.freeze([
    ".claude-plugin/",
    // The Codex and Grok Build (Agents Window, Terminal UI) plugins installed from this same repository.
    ".codex-plugin/",
    ".cursor-plugin/",
    ".grok-plugin/",
    // OpenClaw's native plugin manifest (its code is in hooks/agents/).
    "openclaw.plugin.json",
    "hooks/",
    "commands/",
    "types/",
    "scripts/device-login.js",
    "scripts/khala-share.js",
    "scripts/khala-audit.js",
    "scripts/khala-doc.js",
    // The installed plugin has no node_modules: package.json only carries dev tooling (jest).
]);

/** The files in the diff that the installed plugin uses. */
function pluginChanges(files) {
    return files.filter((file) => PLUGIN_PATHS.some((p) => (p.endsWith("/") ? file.startsWith(p) : file === p)));
}

/** `x.y.z` → [x, y, z]; any other form → null. */
function parseVersion(version) {
    const m = /^(\d+)\.(\d+)\.(\d+)$/.exec(String(version || "").trim());
    return m ? m.slice(1).map(Number) : null;
}

/** Is `head` strictly greater than `base`? An invalid version is never greater. */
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
 * The verdict, with no disk or git.
 * @param {{ files: string[], headVersion: string, baseVersion: string }} input
 * @returns {{ ok: boolean, message: string }}
 */
function verdict({ files, headVersion, baseVersion }) {
    const touched = pluginChanges(files);
    if (touched.length === 0) return { ok: true, message: "the PR does not touch the installed plugin: the version can stay" };
    if (!parseVersion(headVersion)) return { ok: false, message: `the version "${headVersion}" in ${MANIFEST} is not x.y.z` };
    if (isNewer(headVersion, baseVersion)) return { ok: true, message: `plugin ${baseVersion} → ${headVersion}` };
    return {
        ok: false,
        message: [
            `the PR touches the installed plugin: the ${MANIFEST} version (${headVersion}) must be greater than the base's (${baseVersion}).`,
            "Without a version bump, `claude plugin update` delivers the change to nobody.",
            "Plugin files in the diff:",
            ...touched.map((f) => `  - ${f}`),
        ].join("\n"),
    };
}

/** The plugin.json version in a manifest text; null when unreadable. */
function versionOf(text) {
    try {
        return JSON.parse(text).version || null;
    } catch {
        return null;
    }
}

/**
 * Reads the diff and both versions through git and decides. `git` can be injected (tests).
 * @returns {number} exit code
 */
function run(baseRef, out = process.stdout, errOut = process.stderr, git = defaultGit) {
    if (!baseRef) {
        errOut.write("usage: check-plugin-version.js <base-ref>\n");
        return 2;
    }
    try {
        // `--no-renames`: a plugin file moved out of the plugin shows up as removed. Without it, the
        // diff lists only the destination and the removal would pass without a version bump.
        const files = git(["diff", "--name-only", "--no-renames", `${baseRef}...HEAD`]).split("\n").filter(Boolean);
        const headVersion = versionOf(git(["show", `HEAD:${MANIFEST}`]));
        const baseVersion = versionOf(git(["show", `${baseRef}:${MANIFEST}`]));
        const result = verdict({ files, headVersion, baseVersion });
        (result.ok ? out : errOut).write(`${result.ok ? "✓" : "✗"} ${result.message}\n`);
        return result.ok ? 0 : 1;
    } catch (error) {
        errOut.write(`✗ could not read git: ${error.message}\n`);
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
