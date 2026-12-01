"use strict";

// Runs in every suite (jest.config.js → setupFilesAfterEnv). The hooks write the bar state under
// `~/.khala/bar` (hooks/bar-state.js); a test that calls a hook without injecting the target must
// not dirty the home of whoever runs the suite. Same for the machine credential
// (hooks/machine-credentials.js) and the audit trail (hooks/audit-log.js): the suite never reads or
// writes the real `~/.khala/credentials` or `~/.khala/audit.log`.
const fs = require("fs");
const os = require("os");
const path = require("path");

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "khala-bar-suite-"));
process.env.KHALA_BAR_DIR = dir;
process.env.KHALA_CREDENTIALS_FILE = path.join(dir, "credentials");
process.env.KHALA_AUDIT_FILE = path.join(dir, "audit.log");
// User-facing text is bilingual (hooks/i18n.js). The suite runs in English whatever the
// machine's LANG is; a test that checks Portuguese passes `KHALA_LANG: "pt-BR"` itself.
process.env.KHALA_LANG = "en";
// Dates follow `TZ` (else the machine zone, see hooks/session-view.js): pin it so the suite gives
// the same times on a laptop and on CI.
process.env.TZ = "America/Sao_Paulo";

afterAll(() => {
    fs.rmSync(dir, { recursive: true, force: true });
});
