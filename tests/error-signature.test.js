"use strict";

// Tests for the error signature (hooks/error-signature.js), rule 05, AAA. The signature has to
// be the SAME for the same failure across different machines, folders, lines and times — or the
// repeated error never matches — and DIFFERENT for different failures.

const {
    normalizeError,
    errorSignature,
    describeFailure,
    describeOutputFailure,
    MAX_NORMALIZED_CHARS,
    MAX_FAILURE_LINES,
} = require("../hooks/error-signature");

describe("normalizeError", () => {
    it("drops absolute paths but keeps the file name", () => {
        // Arrange
        const raw = "Error: Cannot find module '/Users/ana/repo/api/utils/x.js'";

        // Act
        const out = normalizeError(raw);

        // Assert
        expect(out).toBe("Error: Cannot find module 'x.js'");
    });

    it("drops line and column numbers, timestamps, uuids and long hex ids", () => {
        const raw = [
            "at handle (/home/bob/app/src/a.js:42:17)",
            "2026-11-03T21:37:06.123Z request 3f2a9c1e-7b4d-4e2a-9f10-aa22bb33cc44 failed",
            "commit 9368dc3a1b2c4d5e at 21:37:06",
        ].join("\n");

        const out = normalizeError(raw);

        expect(out).toBe("at handle (a.js) <ts> request <id> failed commit <id> at <ts>");
    });

    it("makes the same failure equal across machines and runs", () => {
        const a = normalizeError("FAIL /Users/ana/khala/api/tests/x.test.js:10:5 (1203 ms)");
        const b = normalizeError("FAIL /home/ci/work/khala/api/tests/x.test.js:88:1 (98 ms)");
        expect(a).toBe(b);
    });

    it("caps the text and collapses whitespace", () => {
        const out = normalizeError(`erro   ${"x".repeat(2000)}`);
        expect(out.length).toBe(MAX_NORMALIZED_CHARS);
        expect(out.startsWith("erro x")).toBe(true);
    });

    it("redacts credentials before anything is stored, searched or sent to a model", () => {
        // Arrange
        const raw = [
            "fatal: unable to access 'https://ana:s3nh4@github.com/o/r.git/': 403",
            "curl: (22) 401 Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.abc.def",
            "x-api-key p4f_live_AbC123xyz e hk_live_example_0000 e sk-ant-api03-Zz9 e ghp_A1b2C3d4E5",
            "DATABASE_PASSWORD=hunter2 token: 9f8e7d6c secret=abc",
        ].join("\n");

        // Act
        const out = normalizeError(raw);

        // Assert
        for (const leaked of ["s3nh4", "ana:", "eyJhbGci", "p4f_live_AbC", "hk_live_example", "sk-ant-api03", "ghp_A1b2", "hunter2", "9f8e7d6c", "secret=abc"]) {
            expect(out).not.toContain(leaked);
        }
        expect(out).toContain("<redacted>");
        expect(out).toContain("github.com");
    });

    it.each([
        ["a key name with a suffix", "AWS_SECRET_ACCESS_KEY=wJalrXUtnFEMI/K7MDENG", "wJalrXUt"],
        ["a token name with a suffix", "GITHUB_TOKEN_VALUE=ghs_xyz123abc", "ghs_xyz"],
        ["a multi-word value", "password = my secret pass", "secret pass"],
        ["a JSON body with a quoted key", 'Request failed: {"password":"hunter2","user":"ana"}', "hunter2"],
        ["a Portuguese key name", "senha: hunter2", "hunter2"],
        ["a pwd key", "PWD=hunter2", "hunter2"],
        ["a signed URL", "GET https://bucket.example.com/f?X-Amz-Signature=abc123def&x=1 403", "abc123def"],
        ["a sig query parameter", "403 https://cdn.example.com/a?sig=Zx9Yw8&exp=1", "Zx9Yw8"],
        ["an e-mail address", "user ana.souza@example.com.br not found", "ana.souza"],
        ["a CPF", "invalid document 123.456.789-09", "123.456.789-09"],
        ["an unformatted CPF", "cpf 12345678909 invalid", "12345678909"],
        ["an unformatted CPF after a colon", "CPF: 12345678909", "12345678909"],
        ["a CNPJ", "invalid document 12.345.678/0001-95", "12.345.678/0001-95"],
        ["an Authorization header without scheme", "Authorization: abc123token", "abc123token"],
        ["an x-api-key header", "x-api-key: zz9yy8xx7", "zz9yy8xx7"],
        ["an unknown long token", "falhou com Qm9iOmhvbGFob2xhaG9sYTEyMzQ1Ng e saiu", "Qm9iOmhvbGFob2xh"],
        ["a --password flag", "tool --password hunter2 failed", "hunter2"],
        ["a --token flag", "tool --token abc123 failed", "abc123"],
        ["a glued -p password", "mysql -uroot -psupersecret123 failed", "supersecret123"],
        ["a URL with empty user", "redis://:hunterpw@cache:6379 refused", "hunterpw"],
        ["a lower-case bearer", "bearer abc.def rejected", "abc.def"],
        ["a short Stripe-style key", "key sk_live_51Ha rejected", "sk_live_51Ha"],
        ["a short JWT", "token eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.sig expirado", "eyJhbGci"],
        ["a hyphenated key", "license ABCD-1234-EFGH-5678 invalid", "ABCD-1234"],
        ["a value on the next line", "password:\nhunter2", "hunter2"],
    ])("redacts %s", (_label, raw, leaked) => {
        expect(normalizeError(raw)).not.toContain(leaked);
    });

    it("keeps an ordinary error readable after redaction", () => {
        const out = normalizeError("Error: Cannot find module 'session-capture-services.js'\nExit code 1");
        expect(out).toBe("Error: Cannot find module 'session-capture-services.js' Exit code 1");
    });

    it("returns an empty string for anything that is not usable text", () => {
        expect(normalizeError(undefined)).toBe("");
        expect(normalizeError(42)).toBe("");
        expect(normalizeError("   \n ")).toBe("");
    });
});

describe("errorSignature", () => {
    it("is 16 hex chars, stable, and depends on the tool and the message", () => {
        const sig = errorSignature("Bash:npm", "Error: Cannot find module 'x.js'");
        expect(sig).toMatch(/^[0-9a-f]{16}$/);
        expect(errorSignature("Bash:npm", "Error: Cannot find module 'x.js'")).toBe(sig);
        expect(errorSignature("Bash:node", "Error: Cannot find module 'x.js'")).not.toBe(sig);
        expect(errorSignature("Bash:npm", "Error: Cannot find module 'y.js'")).not.toBe(sig);
    });
});

describe("describeFailure", () => {
    const event = (extra = {}) => ({
        hook_event_name: "PostToolUseFailure",
        tool_name: "Bash",
        tool_input: { command: "npm test -- api/tests/x.test.js" },
        error: "Exit code 1\nError: Cannot find module '/Users/ana/repo/x.js'",
        ...extra,
    });

    it("names the failure by tool + program and normalizes the error", () => {
        // Act
        const failure = describeFailure(event());

        // Assert
        expect(failure).toEqual({
            tool: "Bash:npm",
            normalized: "Exit code 1 Error: Cannot find module 'x.js'",
            signature: errorSignature("Bash:npm", "Exit code 1 Error: Cannot find module 'x.js'"),
        });
    });

    it("never puts an inline env assignment (a secret) in the tool name", () => {
        const failure = describeFailure(event({ tool_input: { command: "TOKEN=ghp_abc123def456 FOO=1 npm test" } }));
        expect(failure.tool).toBe("Bash:npm");
    });

    it("falls back to the bare tool name when the program token is not a plain name", () => {
        expect(describeFailure(event({ tool_input: { command: 'TOKEN="ghp_xx secret" npm test' } })).tool).toBe("Bash");
        expect(describeFailure(event({ tool_input: { command: 'FOO="a b" npm test' } })).tool).toBe("Bash");
    });

    it("uses the bare tool name when it is not Bash", () => {
        expect(describeFailure(event({ tool_name: "Edit", tool_input: { file_path: "/a/b.js" } })).tool).toBe("Edit");
    });

    it("ignores interrupts, events without an error and broken input", () => {
        expect(describeFailure(event({ is_interrupt: true }))).toBeNull();
        expect(describeFailure(event({ error: "" }))).toBeNull();
        expect(describeFailure(null)).toBeNull();
        expect(describeFailure("x")).toBeNull();
    });
});

describe("describeOutputFailure — falha anunciada num Bash que saiu com 0 (PostToolUse)", () => {
    const FAIL = "FALHOU: rates.json fora do fechamento: checksum 828e770d0d6f ≠ esperado 42edb54d8526. Regere com /Users/ana/w/scripts/rebuild-rates.js.";
    const out = (stdout, extra = {}) => ({
        tool_name: "Bash",
        tool_input: { command: "npm test 2>&1 | tail -40" },
        tool_response: { stdout, stderr: "", interrupted: false },
        ...extra,
    });

    it("takes the failure lines of a piped test run, normalized, under the runner's name", () => {
        // Arrange
        const event = out(`\n> test\n> node test/rates.test.js\n\n${FAIL}\n`);

        // Act
        const failure = describeOutputFailure(event);

        // Assert
        const normalized = "FALHOU: rates.json fora do fechamento: checksum <id> ≠ esperado <id>. Regere com rebuild-rates.js.";
        expect(failure).toEqual({ tool: "Bash:npm", normalized, signature: errorSignature("Bash:npm", normalized) });
    });

    it("gives the same signature however the command was chained or piped", () => {
        // Arrange
        const a = out(FAIL);
        const b = out(`{\n "name": "x"\n}\n${FAIL}`, { tool_input: { command: "ls -a && cat package.json && npm test 2>&1 | tail -5" } });

        // Act
        const [sa, sb] = [describeOutputFailure(a), describeOutputFailure(b)];

        // Assert
        expect(sa.signature).toBe(sb.signature);
    });

    it("reads stderr too, and keeps only the first failure lines", () => {
        // Arrange
        const many = Array.from({ length: MAX_FAILURE_LINES + 3 }, (_, i) => `Error: failure number ${String.fromCharCode(97 + i)}`).join("\n");

        // Act
        const failure = describeOutputFailure(out("all fine so far", { tool_response: { stdout: "plain line", stderr: many } }));

        // Assert
        expect(failure.normalized).toContain("failure number a");
        expect(failure.normalized).toContain(`failure number ${String.fromCharCode(97 + MAX_FAILURE_LINES - 1)}`);
        expect(failure.normalized).not.toContain(`failure number ${String.fromCharCode(97 + MAX_FAILURE_LINES)}`);
    });

    it.each([
        ["jest", "FAIL test/a.test.js\n  ✕ soma (3 ms)\nTests: 1 failed, 2 passed, 3 total", "npx jest | tail"],
        ["npm", "npm ERR! code ELIFECYCLE", "npm run build | tail -3"],
        ["pytest", "E   AssertionError: 2 != 3\nFAILED test_x.py::test_soma", "pytest -q | head"],
        ["tsc", "src/a.ts(3,1): error TS2304: Cannot find name 'x'.", "npx tsc --noEmit; echo done"],
    ])("recognizes a %s failure", (_name, stdout, command) => {
        expect(describeOutputFailure(out(stdout, { tool_input: { command } }))).not.toBeNull();
    });

    it("ignores output that only looks like a failure: zero counts and passing tests named after errors", () => {
        // Arrange
        const passing = "  ✓ returns an error when the key is missing (2 ms)\nPASS test/x.test.js\nok — 3 checks\n0 errors, 0 warnings\nno failures\nTests: 0 failed";

        // Act
        const failure = describeOutputFailure(out(passing));

        // Assert
        expect(failure).toBeNull();
    });

    it("ignores commands without a build/test runner (a grep or cat of a log is not a failure)", () => {
        expect(describeOutputFailure(out("Error: boom", { tool_input: { command: "grep -r Error logs/ | head" } }))).toBeNull();
        expect(describeOutputFailure(out("Error: boom", { tool_input: { command: "cat app.log | tail" } }))).toBeNull();
    });

    it("does not take a path or file name containing 'error' as a failure (a green lint run)", () => {
        // Arrange — the real output of a green `npm run lint:ci`, with the worktree `error-recall-pipe`
        const lint = [
            "/Users/ana/khala-wt/feat/error-recall-pipe/hooks/session-files.js",
            "  52:1  warning  Function 'touchedFiles' has a complexity of 12  complexity",
            "/Users/ana/repo/src/errors/index.js",
            "  3:1  warning  Unexpected console statement  no-console",
            "✖ 2 problems (0 errors, 2 warnings)",
        ].join("\n");

        // Act
        const failure = describeOutputFailure(out(lint, { tool_input: { command: "npm run lint:ci 2>&1 | tail" } }));

        // Assert
        expect(failure).toBeNull();
    });

    it("treats a green test run as success even when a test logs an error on purpose", () => {
        // Arrange
        const green = "  console.error\n    falhou ao conectar (esperado no teste)\nPASS tests/x.test.js\nTests:       12 passed, 12 total";

        // Act
        const failure = describeOutputFailure(out(green, { tool_input: { command: "npx jest | tail" } }));

        // Assert
        expect(failure).toBeNull();
    });

    it("keeps the signature when only the summary counts change between two runs of the same failure", () => {
        // Arrange
        const run1 = "FAIL test/a.test.js\nTests: 1 failed, 1264 passed, 1265 total";
        const run2 = "FAIL test/a.test.js\nTests: 1 failed, 1265 passed, 1266 total";

        // Act
        const [a, b] = [describeOutputFailure(out(run1)), describeOutputFailure(out(run2))];

        // Assert
        expect(a.signature).toBe(b.signature);
        expect(a.normalized).toContain("Tests: <n> failed, <n> passed, <n> total");
    });

    it.each([
        ["TypeError: x is not a function", "node a.js | tail"],
        ["ModuleNotFoundError: No module named 'x'", "python3 -m app | tail"],
        ['Exception in thread "main" java.lang.NullPointerException', "java -jar app.jar | tail"],
        ["ValidationError: required field", "npm start | head"],
    ])("recognizes a typed error line: %s", (stdout, command) => {
        expect(describeOutputFailure(out(stdout, { tool_input: { command } }))).not.toBeNull();
    });

    it.each(["./mvnw test | tail", "bash -c 'npm test' | tail", "uv run pytest | tail", "ng test | tail", "sh scripts/test.sh | tail", "./scripts/ci.sh | tail"])(
        "recognizes a failure from the runner in `%s`",
        (command) => {
            expect(describeOutputFailure(out("FAILED test_x", { tool_input: { command } }))).not.toBeNull();
        },
    );

    it("keeps the signature stable across clock times without brackets (the time is not a count)", () => {
        // Arrange
        const [a, b] = [out("21:37:06 Error: failed to connect"), out("21:52:41 Error: failed to connect")];

        // Act
        const [fa, fb] = [describeOutputFailure(a), describeOutputFailure(b)];

        // Assert
        expect(fa.normalized).toBe("<ts> Error: failed to connect");
        expect(fa.signature).toBe(fb.signature);
    });

    it("ignores warning lines of a green lint run, even when they name an error or say 'failed'", () => {
        // Arrange
        const lint = [
            "  3:7  warning  'ValidationError' is defined but never used  no-unused-vars",
            "  9:1  warning  promise failed to be awaited  no-floating",
            "npm WARN deprecated x@1: falhou o suporte",
            "[WARNING] Some problems were encountered while building the effective model",
        ].join("\n");

        // Act
        const failure = describeOutputFailure(out(lint, { tool_input: { command: "npx eslint . | tail" } }));

        // Assert
        expect(failure).toBeNull();
    });

    it("keeps the error name when a path is glued to it after a colon", () => {
        expect(describeOutputFailure(out("TypeError:src/app.ts is not a function"))).not.toBeNull();
        expect(describeOutputFailure(out("TypeError:app.js is not a function"))).not.toBeNull();
    });

    it("treats a green run as success even with unindented error lines (precision over recall)", () => {
        // Arrange — stderr de um caso de erro esperado no vitest, e um crash sem contagem depois do "2 passing"
        const vitest = "stderr | a.test.ts > parse\nError: invalid json\nerror: cache miss\nTests: 5 passed (5)";
        const mocha = "  2 passing (10ms)\nError: connect ECONNREFUSED";

        // Act
        const results = [describeOutputFailure(out(vitest)), describeOutputFailure(out(mocha, { tool_input: { command: "npx mocha | tail" } }))];

        // Assert — missing a recall costs less than injecting noise into a green run
        expect(results).toEqual([null, null]);
    });

    it("keeps the signature when only the line and column of a lint or tsc error change", () => {
        // Arrange
        const lint = (line) => out(`  ${line}:5  error  x is not defined  no-undef`, { tool_input: { command: "npx eslint . | tail" } });
        const tsc = (line) => out(`src/a.ts(${line},1): error TS2304: Cannot find name 'x'.`, { tool_input: { command: "npx tsc | tail" } });

        // Act
        const [l3, l9, t3, t9] = [lint(3), lint(9), tsc(3), tsc(9)].map(describeOutputFailure);

        // Assert
        expect(l3.normalized).toBe("<pos> error x is not defined no-undef");
        expect(l3.signature).toBe(l9.signature);
        expect(t3.signature).toBe(t9.signature);
    });

    it("keeps the marker glued after a file position (app.ts(3,1):error, app.ts:3:5:error)", () => {
        expect(describeOutputFailure(out("app.ts(3,1):error TS2304", { tool_input: { command: "npx tsc | tail" } }))).not.toBeNull();
        expect(describeOutputFailure(out("src/app.ts:3:5:error TS2304", { tool_input: { command: "npx tsc | tail" } }))).not.toBeNull();
    });

    it.each([
        ["go test -v", "--- PASS: TestValidationError (0.00s)\nPASS\nok  \tpkg\t0.1s", "go test -v ./... | tail"],
        ["gradle", "ValidationError > rejects empty input PASSED\nBUILD SUCCESSFUL", "./gradlew test | tail"],
        ["node", "TypeError cases: ok", "node scripts/check.js | tail"],
        ["cargo", "   Compiling error-chain v0.12.4\n    Finished dev [unoptimized]", "cargo build | tail"],
        ["tsc warning", "warning TS6133: 'x' is declared but never used", "npx tsc | tail"],
    ])("ignores a green %s run whose lines only mention an error name", (_name, stdout, command) => {
        expect(describeOutputFailure(out(stdout, { tool_input: { command } }))).toBeNull();
    });

    it.each([
        ["cargo", "error[E0425]: cannot find value `x` in this scope"],
        ["eslint", "  3:5  error  'x' is not defined  no-undef"],
        ["mocha", "  1 failing"],
        ["go test", "--- FAIL: TestSoma (0.00s)"],
        ["maven", "[ERROR] Failed to execute goal org.apache.maven.plugins"],
        ["python", "Traceback (most recent call last):"],
        ["log com prefixo", "[app] 21:37:06 Error: connect ECONNREFUSED"],
    ])("recognizes a %s failure by how the line starts", (_name, stdout) => {
        expect(describeOutputFailure(out(stdout))).not.toBeNull();
    });

    it.each([["node sync.js"], ["npm ci && node sync.js"], ["npm test"]])(
        "trusts the exit code when `%s` does not hide it (a logged retry is not a failure)",
        (command) => {
            // Arrange
            const stdout = "Error: rate limited, retrying (1/3)\nsincronizado: 42 itens";

            // Act
            const failure = describeOutputFailure(out(stdout, { tool_input: { command } }));

            // Assert
            expect(failure).toBeNull();
        },
    );

    it.each([["npm test 2>&1 | tail -40"], ["npm test || true"], ["npm test; echo fim"]])("reads the output when `%s` hides the exit code", (command) => {
        expect(describeOutputFailure(out("FAIL test/a.test.js", { tool_input: { command } }))).not.toBeNull();
    });

    it.each([
        ["cargo test", "failures:"],
        ["gradle", "BUILD FAILED in 3s"],
        ["make", "make: *** [all] Error 1"],
        ["gcc", "src/a.c:12:5: error: 'x' undeclared"],
        ["pytest curto", "tests/test_x.py:12: AssertionError"],
        ["webpack", "ERROR in ./src/a.js"],
    ])("recognizes a %s failure", (_name, stdout) => {
        expect(describeOutputFailure(out(stdout, { tool_input: { command: "make 2>&1 | tail" } }))).not.toBeNull();
    });

    it("never carries a secret echoed in the failure lines", () => {
        const failure = describeOutputFailure(out("Error: 401 for token=ghp_abcdefghijklmnop1234 at login"));
        expect(failure.normalized).not.toContain("ghp_abcdefghijklmnop1234");
    });

    it("redacts an sk- key whole, even with a slash inside", () => {
        const failure = describeOutputFailure(out("Error: 401 with key sk-abc123/def456ghi"));
        expect(failure.normalized).not.toMatch(/abc123|def456ghi/);
    });

    it.each([
        ["a password after a space", "Error: auth failed for admin, password hunter2supersecret", "hunter2supersecret"],
        ["user:password@host without a scheme", "Error: connect ECONNREFUSED app:S3nh4Forte@db.internal:5432", "S3nh4Forte"],
        ["a secret after a space", "Error: rejected secret abc.def-ghi", "abc.def-ghi"],
    ])("redacts %s", (_name, stdout, leaked) => {
        // Act
        const failure = describeOutputFailure(out(stdout));

        // Assert
        expect(failure).not.toBeNull();
        expect(failure.normalized).not.toContain(leaked);
    });

    it("keeps test summaries readable: `passed` is not a password name", () => {
        // Act
        const failure = describeOutputFailure(out("FAIL src/a.test.js\nTests: 1 failed, 12 passed, 13 total"));

        // Assert
        expect(failure.normalized).toBe("FAIL src/a.test.js Tests: <n> failed, <n> passed, <n> total");
    });

    it("stays fast on a deep path with no line number (no backtracking blow-up)", () => {
        // Arrange — 40 segmentos levavam minutos com a regra antiga
        const path = "/" + Array(40).fill("a").join("/");
        const started = Date.now();

        // Act
        const failure = describeOutputFailure(out(`Error: cannot load '${path}' now`));

        // Assert
        expect(Date.now() - started).toBeLessThan(1000);
        expect(failure.normalized).toBe("Error: cannot load 'a' now");
    });

    it("stays fast on a 200 KB line and drops the cut word instead of leaking a fragment", () => {
        // Arrange
        const started = Date.now();

        // Act
        const failure = describeOutputFailure(out(`Error: ${"ab/".repeat(70000)}`));

        // Assert
        expect(Date.now() - started).toBeLessThan(1000);
        expect(failure.normalized).toBe("Error:");
    });

    it("treats a green Maven/Gradle run with a logged exception as success", () => {
        // Arrange
        const maven = "[INFO] Running com.x.FooTest\njava.lang.IllegalStateException: boom\nCaused by: java.io.IOException: x\n[INFO] Tests run: 12, Failures: 0, Errors: 0, Skipped: 0\n[INFO] BUILD SUCCESS";
        const gradle = "java.lang.IllegalStateException: boom\nBUILD SUCCESSFUL in 4s";
        const cmd = (c) => ({ tool_input: { command: `${c} 2>&1 | tail -30` } });

        // Act / Assert
        expect(describeOutputFailure(out(maven, cmd("./mvnw test")))).toBeNull();
        expect(describeOutputFailure(out(gradle, cmd("./gradlew test")))).toBeNull();
    });

    it("still reports a red Maven run that also printed per-class green lines", () => {
        // Arrange
        const maven = "[INFO] Tests run: 3, Failures: 0, Errors: 0\n[ERROR] Tests run: 2, Failures: 1, Errors: 0\n[INFO] BUILD FAILURE";

        // Act
        const failure = describeOutputFailure(out(maven, { tool_input: { command: "mvn test | tail" } }));

        // Assert
        expect(failure).not.toBeNull();
    });

    it("does not read FAIL-SAFE as a failure", () => {
        expect(describeOutputFailure(out("FAIL-SAFE mode enabled\nready on 3000"))).toBeNull();
    });

    it("reads the output when `|| echo …` hides the runner's exit code", () => {
        // Act
        const failure = describeOutputFailure(out("FAIL  src/a.test.js", { tool_input: { command: "npm test || echo fallback" } }));

        // Assert
        expect(failure.normalized).toBe("FAIL src/a.test.js");
    });

    it("ignores other tools, interrupts, missing or broken responses", () => {
        expect(describeOutputFailure(out(FAIL, { tool_name: "Edit" }))).toBeNull();
        expect(describeOutputFailure(out(FAIL, { tool_response: { stdout: FAIL, interrupted: true } }))).toBeNull();
        expect(describeOutputFailure(out(FAIL, { tool_response: undefined }))).toBeNull();
        expect(describeOutputFailure(out(FAIL, { tool_response: "x" }))).toBeNull();
        expect(describeOutputFailure(out(FAIL, { tool_input: undefined }))).toBeNull();
        expect(describeOutputFailure(null)).toBeNull();
    });
});
