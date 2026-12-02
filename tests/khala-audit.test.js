"use strict";

// Tests of the /khala:audit reader (rule 05, AAA). The promise: a person sees the newest capture
// steps, one per line, in their language, and a bad argument runs nothing.

const fs = require("fs");
const os = require("os");
const path = require("path");
const audit = require("../hooks/audit-log");
const reader = require("../scripts/khala-audit");

let dir;
let env;

beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "khala-audit-reader-"));
    env = { KHALA_AUDIT_FILE: path.join(dir, "audit.log"), KHALA_LANG: "en", TZ: "America/Sao_Paulo" };
});

afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
});

function sink() {
    let text = "";
    return { write: (chunk) => (text += chunk), text: () => text };
}

describe("khala-audit — reading the trail", () => {
    it("prints a header and one line per step with the fields it has", () => {
        // Arrange
        audit.record({ hook: "distill", step: "local", outcome: "failed", session: "1a2b3c4d", project: "khala", reason: "exit 1: weekly limit", ms: 812 }, env);
        audit.record({ hook: "infer", step: "infer", outcome: "accepted", project: "khala", status: 200, count: 0 }, env);
        const out = sink();

        // Act
        const code = reader.run({ arg: "", env, out });

        // Assert
        expect(code).toBe(0);
        const [header, first, second] = out.text().trim().split("\n");
        expect(header).toBe(`Last 2 steps of the Khala capture and read gate (${env.KHALA_AUDIT_FILE}):`);
        expect(first).toMatch(/^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d {2}distill {2}local {2}failed {2}1a2b3c4d {2}khala {2}812ms {2}exit 1: weekly limit$/);
        expect(second).toMatch(/infer {2}infer {2}accepted {2}khala {2}http 200 {2}n=0$/);
    });

    it("shows only the newest N steps", () => {
        // Arrange
        for (const step of ["a", "b", "c"]) audit.record({ hook: "distill", step }, env);
        const out = sink();

        // Act
        reader.run({ arg: "2", env, out });

        // Assert
        expect(out.text()).not.toMatch(/distill {2}a\b/);
        expect(out.text()).toMatch(/distill {2}b\n.*distill {2}c\n$/);
    });

    it("says there is nothing yet, naming the read gate as a way the trail starts", () => {
        // Arrange
        const out = sink();

        // Act
        reader.run({ env, out });

        // Assert
        expect(out.text()).toContain("No step recorded yet");
        expect(out.text()).toContain("read the read gate answers with memory");
    });

    it("says there is nothing yet, in Portuguese when the language asks", () => {
        // Arrange
        const out = sink();

        // Act
        reader.run({ env: { ...env, KHALA_LANG: "pt-BR" }, out });

        // Assert
        expect(out.text()).toContain("Nenhum passo registrado ainda");
        expect(out.text()).toContain("leitura que o read-gate responder com a memória");
    });

    it("tells the trail is off when KHALA_AUDIT=0 is written in the machine credential file", () => {
        // Arrange
        const credentials = path.join(dir, "credentials");
        fs.writeFileSync(credentials, "KHALA_API_KEY=p4f_live_x\nKHALA_AUDIT=0\n");
        const touched = ["KHALA_CREDENTIALS_FILE", "KHALA_AUDIT_FILE", "KHALA_API_KEY", "KHALA_AUDIT"];
        const saved = Object.fromEntries(touched.map((name) => [name, process.env[name]]));
        process.env.KHALA_CREDENTIALS_FILE = credentials;
        process.env.KHALA_AUDIT_FILE = env.KHALA_AUDIT_FILE;
        delete process.env.KHALA_API_KEY;
        delete process.env.KHALA_AUDIT;
        const out = sink();

        // Act
        try {
            reader.run({ out });
        } finally {
            // restore name by name: replacing process.env itself would drop its string coercion
            for (const [name, value] of Object.entries(saved)) {
                if (value === undefined) delete process.env[name];
                else process.env[name] = value;
            }
        }

        // Assert
        expect(out.text()).toContain("The audit trail is off (KHALA_AUDIT=0).");
    });

    it("tells the trail is off when KHALA_AUDIT=0", () => {
        // Arrange
        const out = sink();

        // Act
        reader.run({ env: { ...env, KHALA_AUDIT: "0" }, out });

        // Assert
        expect(out.text()).toContain("The audit trail is off (KHALA_AUDIT=0).");
    });

    it.each(["abc", "0", "201", "-3", "5; rm -rf /"])("refuses %p and reads nothing", (arg) => {
        // Arrange
        const out = sink();

        // Act
        const code = reader.run({ arg, env, out });

        // Assert
        expect(code).toBe(1);
        expect(out.text()).toContain("Use a number from 1 to 200");
    });
});
