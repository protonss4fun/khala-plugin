"use strict";

// Roda em cada suíte (jest.config.js → setupFilesAfterEnv). Os hooks gravam o estado da barra em
// `~/.khala/bar` (hooks/bar-state.js); um teste que chama o hook sem injetar o destino não pode
// sujar o home de quem roda a suíte. O mesmo vale para a credencial da máquina
// (hooks/machine-credentials.js): a suíte nunca lê nem grava a `~/.khala/credentials` real.
const fs = require("fs");
const os = require("os");
const path = require("path");

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "khala-bar-suite-"));
process.env.KHALA_BAR_DIR = dir;
process.env.KHALA_CREDENTIALS_FILE = path.join(dir, "credentials");
// User-facing text is bilingual (hooks/i18n.js). The suite runs in English whatever the
// machine's LANG is; a test that checks Portuguese passes `KHALA_LANG: "pt-BR"` itself.
process.env.KHALA_LANG = "en";

afterAll(() => {
    fs.rmSync(dir, { recursive: true, force: true });
});
