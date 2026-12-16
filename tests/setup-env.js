"use strict";

// Runs in every suite (jest.config.js → setupFilesAfterEnv). The hooks write the bar state under
// `~/.khala/bar` (hooks/bar-state.js); a test that calls a hook without injecting the target must
// not dirty the home of whoever runs the suite. Same for the machine credential
// (hooks/machine-credentials.js) and the audit trail (hooks/audit-log.js): the suite never reads or
// writes the real `~/.khala/credentials`, `~/.khala/audit.log` or `~/.khala/memory-settings.json`.
const fs = require("fs");
const os = require("os");
const path = require("path");

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "khala-bar-suite-"));
// Last line of defence: a module that falls back to the home directory lands in this temp dir, never
// in the real `~/.khala` of whoever runs the suite. `os.homedir()` is replaced itself: inside Jest,
// `process.env` is a copy and setting HOME there would not change what `os.homedir()` returns. HOME
// is set too, but a child process only sees it (and the KHALA_* overrides) when it is spawned with
// `env: process.env`: without that option it inherits the real environment, real home included.
const suiteHome = path.join(dir, "home");
os.homedir = () => suiteHome;
process.env.HOME = suiteHome;
process.env.KHALA_BAR_DIR = dir;
process.env.KHALA_CREDENTIALS_FILE = path.join(dir, "credentials");
process.env.KHALA_AUDIT_FILE = path.join(dir, "audit.log");
process.env.KHALA_MEMORY_SETTINGS_FILE = path.join(dir, "memory-settings.json");
// A fresh copy of the latest plugin version (hooks/update-notice.js): the session start does not ask
// GitHub, so a test that counts requests only sees the API's. Its own tests point elsewhere.
fs.writeFileSync(path.join(dir, "plugin-version.json"), JSON.stringify({ latest: "0.0.0", checkedAt: Date.now() }));
// User-facing text is bilingual (hooks/i18n.js). The suite runs in English whatever the
// machine's LANG is; a test that checks Portuguese passes `KHALA_LANG: "pt-BR"` itself.
process.env.KHALA_LANG = "en";
// Dates follow `TZ` (else the machine zone, see hooks/session-view.js): pin it so the suite gives
// the same times on a laptop and on CI.
process.env.TZ = "America/Sao_Paulo";

// No test reaches the network: the default `fetch` fails. A test that needs an answer mocks
// `global.fetch` (or injects its own) — otherwise a hook would call the URL of the test env for
// real, and `localhost:5001` on a developer machine can be a tunnel to another environment.
global.fetch = async (url) => {
    throw new Error(`network is disabled in the test suite: ${String(url).split("?")[0]}`);
};

// `os.homedir` is NOT restored: a restore could run before a test file's own `afterAll`, and the
// next file in this worker replaces it again with its own temp dir.
afterAll(() => {
    fs.rmSync(dir, { recursive: true, force: true });
});
