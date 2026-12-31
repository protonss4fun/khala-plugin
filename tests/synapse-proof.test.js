"use strict";

// The proof of an inferred link (hooks/synapse-proof.js; rule 05, AAA): what `record_synapse` leaves
// on this machine, which commands prove the cited test, what goes to the API and when, and the
// registration in Claude Code and Devin. The network and the project are injected.

const fs = require("fs");
const os = require("os");
const path = require("path");

const proof = require("../hooks/synapse-proof");
const agentHook = require("../hooks/agent-hook");
const { ownerOf } = require("../hooks/local-store");

const UUID = "7d1e0c4a-2b9f-4c1d-9e8a-1234567890ab";
const OTHER_UUID = "0b1c2d3e-4f50-4617-8899-aabbccddeeff";
const TEST = "src/test/java/br/com/acme/payment/PaymentControllerTest.java";
const RECORD = "mcp__plugin_khala_khala__record_synapse";
const AUTH = { apiKey: "p4f_live_proof", url: "http://khala.test" };

describe("synapse-proof", () => {
    let dir;
    let env;
    beforeEach(() => {
        dir = fs.mkdtempSync(path.join(os.tmpdir(), "khala-proof-"));
        env = { KHALA_API_KEY: AUTH.apiKey, KHALA_URL: AUTH.url, KHALA_SYNAPSE_TESTS_FILE: path.join(dir, "synapse-tests.json") };
    });
    afterEach(() => {
        fs.rmSync(dir, { recursive: true, force: true });
    });

    const saved = () => JSON.parse(fs.readFileSync(env.KHALA_SYNAPSE_TESTS_FILE, "utf8")).entries;
    const answer = (data) => ({ content: [{ type: "text", text: JSON.stringify({ data }) }] });
    const recordEvent = (input = {}, data = { uuid: UUID, state: "hypothesis", created: true }) => ({
        hook_event_name: "PostToolUse",
        tool_name: RECORD,
        tool_input: { from: "file:core:api/InternalPaymentAPI.java", to: "file:payment:src/PaymentController.java", reason: "r", code: "file:core:api/InternalPaymentAPI.java", test: TEST, ...input },
        tool_response: answer(data),
    });
    const bashEvent = (command, hookEventName = "PostToolUse", response = { stdout: "", stderr: "" }, more = {}) => ({ hook_event_name: hookEventName, tool_name: "Bash", tool_input: { command }, tool_response: response, session_id: "s1", cwd: dir, ...more });
    // What Claude Code hands a failed run: the output in `error`, naming the test.
    const failedRun = (command, error = "Exit code 1\nTests run: 1, Failures: 1\nFAILED PaymentControllerTest") => bashEvent(command, "PostToolUseFailure", undefined, { error });
    const runHook = (event, deps = {}, runEnv = env) => proof.run(runEnv, { write: () => undefined }, { input: JSON.stringify(event), now: 1_000_000, projectOf: () => "payment", ...deps });
    const okFetch = (status = 200) => jest.fn(async () => ({ status }));

    describe("after record_synapse", () => {
        it("keeps the link, its test and the projects of its ends, 0600, for this account", async () => {
            // Act
            const kept = await runHook(recordEvent());

            // Assert
            expect(kept).toBe(true);
            expect(saved()).toEqual([{ owner: ownerOf(AUTH), uuid: UUID, test: TEST, projects: ["core", "payment"], savedAt: 1_000_000 }]);
            expect(fs.statSync(env.KHALA_SYNAPSE_TESTS_FILE).mode & 0o777).toBe(0o600);
        });

        it("keeps one entry per link: the same link again replaces it", async () => {
            // Act
            await runHook(recordEvent());
            await runHook(recordEvent({ test: "tests/other.test.js" }));

            // Assert
            expect(saved().map((entry) => [entry.uuid, entry.test])).toEqual([[UUID, "tests/other.test.js"]]);
        });

        it("keeps nothing without a test, for an error answer or for an answer without a link", async () => {
            // Act
            const noTest = await runHook(recordEvent({ test: "  " }));
            const error = await runHook({ ...recordEvent(), tool_response: { content: [{ type: "text", text: "SYNAPSE_RATE_LIMITED: too many" }] } });
            const noUuid = await runHook(recordEvent({}, { state: "hypothesis" }));
            const notKeys = await runHook(recordEvent({ from: "core:a", to: "payment:b" }));
            const notAFile = await runHook(recordEvent({ test: "tests" }));
            const tooShort = await runHook(recordEvent({ test: "tests/a.js" }));

            // Assert
            expect([noTest, error, noUuid, notKeys, notAFile, tooShort]).toEqual([false, false, false, false, false, false]);
            expect(fs.existsSync(env.KHALA_SYNAPSE_TESTS_FILE)).toBe(false);
        });

        it("reads Devin's answer, which comes as the server's text", async () => {
            // Act
            await runHook({ ...recordEvent(), tool_name: "mcp__khala__record_synapse", tool_response: JSON.stringify({ data: { uuid: UUID } }) });

            // Assert
            expect(saved()).toHaveLength(1);
        });

        it("keeps at most MAX_ENTRIES per account: another account's links stay", async () => {
            // Arrange
            const someone = { owner: "someone-else", uuid: OTHER_UUID, test: TEST, projects: ["payment"], savedAt: 1_000_000 };
            const old = Array.from({ length: proof.MAX_ENTRIES }, (_, i) => ({ owner: ownerOf(AUTH), uuid: `00000000-0000-4000-8000-${String(i).padStart(12, "0")}`, test: TEST, projects: ["payment"], savedAt: 1_000_000 }));
            fs.writeFileSync(env.KHALA_SYNAPSE_TESTS_FILE, JSON.stringify({ entries: [someone, ...old] }));

            // Act
            await runHook(recordEvent());

            // Assert
            const entries = saved();
            expect(entries).toHaveLength(proof.MAX_ENTRIES + 1);
            expect(entries[0]).toEqual(someone);
            expect(entries[entries.length - 1].uuid).toBe(UUID);
        });

        it("keeps at most MAX_ENTRIES, the latest", async () => {
            // Arrange
            const old = Array.from({ length: proof.MAX_ENTRIES }, (_, i) => ({ owner: ownerOf(AUTH), uuid: `00000000-0000-4000-8000-${String(i).padStart(12, "0")}`, test: TEST, projects: ["payment"], savedAt: 1_000_000 }));
            fs.writeFileSync(env.KHALA_SYNAPSE_TESTS_FILE, JSON.stringify({ entries: old }));

            // Act
            await runHook(recordEvent());

            // Assert
            const entries = saved();
            expect(entries).toHaveLength(proof.MAX_ENTRIES);
            expect(entries[entries.length - 1].uuid).toBe(UUID);
        });
    });

    describe("which commands run the test", () => {
        it.each([
            [`npx jest ${TEST}`],
            ["mvn test -Dtest=PaymentControllerTest"],
            ["cd payment && ./gradlew test --tests PaymentControllerTest"],
            ["npm test -- PaymentControllerTest 2>&1"],
            [`pytest ./${TEST}`],
            [`python -m pytest ${TEST}::test_pay`],
            ["CI=1 npx jest PaymentControllerTest"],
            ["mvn test -Dtest=PaymentControllerTest#shouldPay"],
            ["mvn test -Dtest=br.com.acme.payment.PaymentControllerTest"],
            ["./gradlew test --tests br.com.acme.payment.PaymentControllerTest"],
        ])("runs it: %s", (command) => {
            expect(proof.runsTest(proof.lastStep(command), TEST)).toBe(true);
        });

        it.each([
            ["a command that is no test runner", `cat ${TEST}`],
            ["a pipe", "npm test -- PaymentControllerTest | tail -20"],
            ["an or", "npm test -- PaymentControllerTest || true"],
            ["a semicolon", "npm test -- PaymentControllerTest; echo done"],
            ["a background job", "npm test -- PaymentControllerTest &"],
            ["the test in an earlier step", "npx jest PaymentControllerTest && npm run build"],
            ["another test with a longer name", "npx jest PaymentControllerTestHelper"],
            ["a file of the same name elsewhere", "npx jest web/PaymentControllerTest.ts"],
            ["a runner that is not the first word", `grep -n pytest ${TEST}`],
            ["a command substitution", "echo $(npx jest PaymentControllerTest)"],
            ["a backquote", "echo `npx jest PaymentControllerTest`"],
            ["a substitution inside the run", "npx jest $(git diff --name-only) PaymentControllerTest"],
            ["a list of the tests", "npx jest --listTests PaymentControllerTest"],
            ["a collection only", `pytest --collect-only ${TEST}`],
            ["skipped tests", "mvn package -DskipTests -Dtest=PaymentControllerTest"],
            ["an excluded test", "mvn test -Dtest=!PaymentControllerTest"],
            ["an ignored path", `npx jest --testPathIgnorePatterns ${TEST}`],
            ["an excluded file", "npx vitest --exclude PaymentControllerTest.java"],
            ["a run that passes with no test", `npx jest --passWithNoTests ${TEST}`],
            ["a run that does not fail without the test", "mvn test -Dtest=PaymentControllerTest -DfailIfNoTests=false"],
            ["a pytest selection that leaves it out", `pytest -k "not PaymentControllerTest" ${TEST}`],
            ["a pytest selection that leaves it out later", `pytest -k "smoke and not PaymentControllerTest" ${TEST}`],
            ["a class of another package", "mvn test -Dtest=com.other.PaymentControllerTest"],
        ])("does not count %s", (_name, command) => {
            expect(proof.runsTest(proof.lastStep(command), TEST)).toBe(false);
        });
    });

    describe("after a Bash call", () => {
        beforeEach(async () => {
            await runHook(recordEvent());
        });

        it("a command that ran the test and ended well sends passed, once", async () => {
            // Arrange
            const fetchImpl = okFetch();

            // Act
            const sent = await runHook(bashEvent("mvn test -Dtest=PaymentControllerTest"), { fetchImpl });
            const again = await runHook(bashEvent("mvn test -Dtest=PaymentControllerTest"), { fetchImpl });

            // Assert
            expect([sent, again]).toEqual([1, 0]);
            expect(fetchImpl).toHaveBeenCalledTimes(1);
            const [url, init] = fetchImpl.mock.calls[0];
            expect(url).toBe(`${AUTH.url}/knowledge/synapses/${UUID}/evidence`);
            expect(init.method).toBe("POST");
            expect(init.headers["x-api-key"]).toBe(AUTH.apiKey);
            expect(JSON.parse(init.body)).toEqual({ status: "passed", test: TEST });
            expect(saved()[0].lastStatus).toBe("passed");
        });

        it("a command that ran the test and failed sends failed, after a pass too", async () => {
            // Arrange
            const fetchImpl = okFetch();
            await runHook(bashEvent("mvn test -Dtest=PaymentControllerTest"), { fetchImpl });

            // Act
            const sent = await runHook(failedRun("mvn test -Dtest=PaymentControllerTest"), { fetchImpl });

            // Assert
            expect(sent).toBe(1);
            expect(JSON.parse(fetchImpl.mock.calls[1][1].body).status).toBe("failed");
            expect(saved()[0].lastStatus).toBe("failed");
        });

        it("forgets the link when the API no longer knows it or the test is not the recorded one", async () => {
            // Arrange
            await runHook(recordEvent({}, { uuid: OTHER_UUID }));
            const fetchImpl = jest.fn(async (url) => ({ status: url.includes(UUID) ? 404 : 422 }));

            // Act
            const sent = await runHook(bashEvent("mvn test -Dtest=PaymentControllerTest"), { fetchImpl });

            // Assert
            expect(sent).toBe(0);
            expect(fetchImpl).toHaveBeenCalledTimes(2);
            expect(saved()).toEqual([]);
        });

        it.each([
            ["a 5xx", async () => ({ status: 503 })],
            ["a 429", async () => ({ status: 429 })],
            ["a 403 with no body", async () => ({ status: 403 })],
            ["a 403 for another reason", async () => ({ status: 403, json: async () => ({ cause: { errors: [{ error: "ROLE_READ_ONLY" }] } }) })],
            ["the network down", async () => { throw new TypeError("fetch failed"); }],
        ])("keeps the link for the next run after %s", async (_name, impl) => {
            // Act
            const sent = await runHook(bashEvent("mvn test -Dtest=PaymentControllerTest"), { fetchImpl: jest.fn(impl) });

            // Assert
            expect(sent).toBe(0);
            expect(saved()).toHaveLength(1);
            expect(saved()[0]).not.toHaveProperty("lastStatus");
        });

        it("forgets only the refused link when the person has sharing off, so its test sends nothing again", async () => {
            // Arrange
            await runHook(recordEvent({ test: "tests/other.test.js" }, { uuid: OTHER_UUID }));
            const body = { name: "SecurityError", cause: { errors: [{ error: "SYNAPSE_SHARING_OFF", message: "Sharing is off." }] } };
            const fetchImpl = jest.fn(async () => ({ status: 403, json: async () => body }));

            // Act
            const first = await runHook(bashEvent("mvn test -Dtest=PaymentControllerTest"), { fetchImpl });
            const second = await runHook(bashEvent("mvn test -Dtest=PaymentControllerTest"), { fetchImpl });

            // Assert
            expect([first, second]).toEqual([0, 0]);
            expect(fetchImpl).toHaveBeenCalledTimes(1);
            expect(saved().map((entry) => entry.uuid)).toEqual([OTHER_UUID]);
        });

        it("sends nothing outside the link's projects, for an interrupted call or a command that proves nothing", async () => {
            // Arrange
            const fetchImpl = okFetch();

            // Act
            const otherProject = await runHook(bashEvent("mvn test -Dtest=PaymentControllerTest"), { fetchImpl, projectOf: () => "shop" });
            const interrupted = await runHook(bashEvent("mvn test -Dtest=PaymentControllerTest", "PostToolUse", { stdout: "", interrupted: true }), { fetchImpl });
            const piped = await runHook(bashEvent("mvn test -Dtest=PaymentControllerTest | tail"), { fetchImpl });

            // Assert
            expect([otherProject, interrupted, piped]).toEqual([0, 0, 0]);
            expect(fetchImpl).not.toHaveBeenCalled();
        });

        it("a failure counts only when what was printed names the test", async () => {
            // Arrange
            const fetchImpl = okFetch();

            // Act — a step before the test failed; the runner is not installed; the test failed
            const earlier = await runHook(failedRun("cd /nope && mvn test -Dtest=PaymentControllerTest", "Exit code 1\ncd: no such file or directory: /nope"), { fetchImpl });
            const missing = await runHook(failedRun("mvn test -Dtest=PaymentControllerTest", "Exit code 127\nmvn: command not found"), { fetchImpl });
            const failed = await runHook(failedRun("mvn test -Dtest=PaymentControllerTest"), { fetchImpl });

            // Assert
            expect([earlier, missing, failed]).toEqual([0, 0, 1]);
            expect(JSON.parse(fetchImpl.mock.calls[0][1].body).status).toBe("failed");
        });

        it("sends nothing for an interrupted failure or a run sent to the background", async () => {
            // Arrange
            const fetchImpl = okFetch();
            const command = "mvn test -Dtest=PaymentControllerTest";

            // Act
            const interrupted = await runHook({ ...failedRun(command), is_interrupt: true }, { fetchImpl });
            const background = await runHook(bashEvent(command, "PostToolUse", { stdout: "", backgroundTaskId: "b1" }), { fetchImpl });
            const asked = await runHook({ ...bashEvent(command), tool_input: { command, run_in_background: true } }, { fetchImpl });

            // Assert
            expect([interrupted, background, asked]).toEqual([0, 0, 0]);
            expect(fetchImpl).not.toHaveBeenCalled();
        });

        it("a shell that exited non-zero without printing anything sends nothing (Devin)", async () => {
            // Arrange
            const fetchImpl = okFetch();

            // Act
            const sent = await runHook(bashEvent("mvn test -Dtest=PaymentControllerTest", "PostToolUse", { stdout: "", stderr: "", exitCode: 1 }), { fetchImpl });

            // Assert
            expect(sent).toBe(0);
            expect(fetchImpl).not.toHaveBeenCalled();
        });

        it("does not ask for the project when no kept test is cited", async () => {
            // Arrange
            const projectOf = jest.fn(() => "payment");

            // Act
            await runHook(bashEvent("npm test"), { fetchImpl: okFetch(), projectOf });

            // Assert
            expect(projectOf).not.toHaveBeenCalled();
        });

        it("uses only this account's links and forgets the ones older than MAX_AGE_MS", async () => {
            // Arrange
            const fetchImpl = okFetch();
            const otherAccount = { ...env, KHALA_API_KEY: "p4f_live_someone_else" };

            // Act
            const forOther = await runHook(bashEvent("mvn test -Dtest=PaymentControllerTest"), { fetchImpl }, otherAccount);
            const tooOld = await runHook(bashEvent("mvn test -Dtest=PaymentControllerTest"), { fetchImpl, now: 1_000_000 + proof.MAX_AGE_MS });

            // Assert
            expect([forOther, tooOld]).toEqual([0, 0]);
            expect(fetchImpl).not.toHaveBeenCalled();
        });
    });

    describe("silence", () => {
        it("does nothing without a credential, in the distiller's own session or on input that is not JSON", async () => {
            // Act
            const noKey = await runHook(recordEvent(), {}, { ...env, KHALA_API_KEY: "" });
            const distilling = await runHook(recordEvent(), {}, { ...env, KHALA_DISTILLING: "1" });
            const notJson = await proof.run(env, { write: () => undefined }, { input: "not json" });

            // Assert
            expect([noKey, distilling, notJson]).toEqual([undefined, undefined, undefined]);
            expect(fs.existsSync(env.KHALA_SYNAPSE_TESTS_FILE)).toBe(false);
        });

        it("writes nothing to stdout", async () => {
            // Arrange
            const out = { write: jest.fn() };

            // Act
            await proof.run(env, out, { input: JSON.stringify(recordEvent()), projectOf: () => "payment" });

            // Assert
            expect(out.write).not.toHaveBeenCalled();
        });
    });

    describe("registration", () => {
        const manifest = require("../hooks/hooks.json");
        const entriesOf = (event) => manifest.hooks[event].filter((entry) => entry.hooks.some((hook) => hook.command.includes("synapse-proof.js")));
        const matches = (entry, tool) => new RegExp(`^(?:${entry.matcher})$`).test(tool);

        it("runs in Claude Code on Bash and record_synapse after a call, and on Bash after a failure", () => {
            // Arrange
            const [after] = entriesOf("PostToolUse");
            const [failure] = entriesOf("PostToolUseFailure");

            // Act / Assert
            expect(matches(after, "Bash")).toBe(true);
            expect(matches(after, RECORD)).toBe(true);
            expect(matches(after, "mcp__khala__record_synapse")).toBe(true);
            expect(matches(after, "mcp__khala__record_synapse_evidence")).toBe(false);
            expect(matches(after, "Read")).toBe(false);
            expect(matches(failure, "Bash")).toBe(true);
            expect(matches(failure, RECORD)).toBe(false);
        });

        it("in Devin, a shell command that exited 1 sends failed", async () => {
            // Arrange — kept now: the hook run through agent-hook reads the clock
            await runHook(recordEvent(), { now: Date.now() });
            const realFetch = global.fetch;
            global.fetch = okFetch();
            const devinEnv = { ...env, KHALA_PROJECT: "payment", DEVIN_PROJECT_DIR: dir };
            const payload = {
                hook_event_name: "PostToolUse",
                session_id: "d1",
                tool_name: "exec",
                tool_input: { command: "mvn test -Dtest=PaymentControllerTest" },
                tool_response: { success: true, output: "Output from command in shell d7a262:\nTests run: 1, Failures: 1\nFAILED PaymentControllerTest\nExit code: 1", error: "" },
            };

            try {
                // Act
                await agentHook.run(["synapse-proof", "--agent", "devin", "--event", "PostToolUse"], devinEnv, { write: () => undefined }, { input: JSON.stringify(payload), startTurn: () => undefined });

                // Assert
                expect(global.fetch).toHaveBeenCalledTimes(1);
                expect(JSON.parse(global.fetch.mock.calls[0][1].body)).toEqual({ status: "failed", test: TEST });
            } finally {
                global.fetch = realFetch;
            }
        });
    });
});
