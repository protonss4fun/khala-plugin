"use strict";

// Tests for the read gate (rule 05, AAA). What is pinned here is the hook's promise: DENY only
// when memory covers the file as it is, and let the read through in any doubt.

const gate = require("../hooks/read-gate");
const files = require("../hooks/session-files");
const fileOutline = require("../hooks/file-outline");

const ENV = { KHALA_API_KEY: "p4f_live_x", KHALA_URL: "http://localhost:5001", KHALA_PROJECT: "khala" };
const CWD = "/repo/khala";
const MTIME = Date.parse("2026-10-16T10:00:00Z");

function event(input = {}, extra = {}) {
    return JSON.stringify({ session_id: "s1", cwd: CWD, tool_name: "Read", tool_input: { file_path: `${CWD}/hooks/big.js`, ...input }, ...extra });
}

function harness({ size = 40000, mtimeMs = MTIME, items, seen = [] } = {}) {
    const store = { "/tmp/state/khala-read-gate-s1.json": JSON.stringify(seen) };
    const out = { data: "", write(text) { this.data += text; } };
    const deps = {
        stateDir: "/tmp/state",
        stat: () => ({ isFile: () => true, size, mtimeMs }),
        readFile: (p) => {
            if (!(p in store)) throw new Error("ENOENT");
            return store[p];
        },
        writeFile: (p, text) => { store[p] = text; },
        fetchByFile: jest.fn(async () => items),
        reportSaving: jest.fn(async () => ({ outcome: "recorded", count: 9700, ms: 12 })),
        audit: jest.fn(),
    };
    return { out, deps, store };
}

// A test that mocks `global.fetch` and throws before restoring it must not leak the mock.
const SUITE_FETCH = global.fetch;
afterEach(() => {
    global.fetch = SUITE_FETCH;
});

const FRESH = [{ id: "o1", type: "decision", title: "Relevance cutoff 0.85", text: "unrelated snippets scored 0.81", createdAt: "2026-10-16T12:00:00Z" }];

describe("read-gate — when it denies", () => {
    it("denies a full read of a big file the memory covers, with the summary and a way out", async () => {
        // Arrange
        const { out, deps } = harness({ items: FRESH });

        // Act
        await gate.run(ENV, out, { ...deps, input: event() });

        // Assert
        const res = JSON.parse(out.data).hookSpecificOutput;
        expect(res.hookEventName).toBe("PreToolUse");
        expect(res.permissionDecision).toBe("deny");
        expect(res.permissionDecisionReason).toContain("hooks/big.js");
        expect(res.permissionDecisionReason).toContain("Relevance cutoff 0.85");
        expect(res.permissionDecisionReason).toMatch(/offset\/limit/);
        // Memory goes in as EVIDENCE — an old answer once became "fact" (10-16).
        expect(res.permissionDecisionReason).toMatch(/evidence, not fact/);
        expect(deps.fetchByFile.mock.calls[0][0]).toMatchObject({ projectId: "khala", file: "hooks/big.js" });
    });

    it("lets the SAME read through the second time in the session (escape hatch, e.g. before an Edit)", async () => {
        const { out, deps } = harness({ items: FRESH });
        await gate.run(ENV, out, { ...deps, input: event() });
        const second = { data: "", write(text) { this.data += text; } };
        await gate.run(ENV, second, { ...deps, input: event() });
        expect(out.data).not.toBe("");
        expect(second.data).toBe("");
    });

    it("keeps the seen state in the session-seen module's file for the read-gate kind", async () => {
        const { out, deps, store } = harness({ items: FRESH });
        await gate.run(ENV, out, { ...deps, input: event() });
        expect(gate.seenPath("s1", "/tmp/state")).toBe("/tmp/state/khala-read-gate-s1.json");
        expect(JSON.parse(store["/tmp/state/khala-read-gate-s1.json"])).toEqual(["hooks/big.js"]);
    });

    it("denies on a corrupted state file (treated as nothing seen)", async () => {
        const { out, deps, store } = harness({ items: FRESH });
        store["/tmp/state/khala-read-gate-s1.json"] = "{quebrado";
        await gate.run(ENV, out, { ...deps, input: event() });
        expect(out.data).not.toBe("");
    });

    it("lets it read when the seen state cannot be written — otherwise the repeat would be denied too", async () => {
        const { out, deps } = harness({ items: FRESH });
        await gate.run(ENV, out, { ...deps, input: event(), writeFile: () => { throw new Error("EACCES"); } });
        expect(out.data).toBe("");
    });
});

describe("read-gate — when it lets the read through", () => {
    it.each([
        ["the file changed after the newest observation", { mtimeMs: Date.parse("2026-10-17T00:00:00Z"), items: FRESH }],
        ["the file is small (cheap to read)", { size: 2000, items: FRESH }],
        // 17.6 KB: measured 10-16, denying forced extra turns and cost more — below 32 KB, it reads.
        ["the file is medium-sized (a denial costs more than the read)", { size: 17650, items: FRESH }],
        ["the memory has nothing on the file", { items: [] }],
        ["the lookup failed", { items: null }],
    ])("lets it read when %s", async (_label, opts) => {
        const { out, deps } = harness(opts);
        await gate.run(ENV, out, { ...deps, input: event() });
        expect(out.data).toBe("");
    });

    it.each([
        ["a partial read (offset)", event({ offset: 40 })],
        ["a partial read (limit)", event({ limit: 50 })],
        ["a subagent (gate for subagents is opt-in)", event({}, { agent_id: "a1" })],
        ["another tool", event({}, { tool_name: "Grep" })],
        ["a file outside the project", event({ file_path: "/etc/hosts" })],
    ])("does not even ask the memory for %s", async (_label, input) => {
        const { out, deps } = harness({ items: FRESH });
        await gate.run(ENV, out, { ...deps, input });
        expect(deps.fetchByFile).not.toHaveBeenCalled();
        expect(out.data).toBe("");
    });

    it("gates a subagent's full read only with KHALA_READ_GATE_SUBAGENTS=1", async () => {
        // Arrange
        const { out, deps } = harness({ items: FRESH });

        // Act
        await gate.run({ ...ENV, KHALA_READ_GATE_SUBAGENTS: "1" }, out, { ...deps, input: event({}, { agent_id: "a1" }) });

        // Assert
        expect(deps.fetchByFile).toHaveBeenCalledTimes(1);
        expect(JSON.parse(out.data).hookSpecificOutput.permissionDecision).toBe("deny");
    });

    it("is off with KHALA_READ_GATE=0 and silent without credentials", async () => {
        const { out, deps } = harness({ items: FRESH });
        await gate.run({ ...ENV, KHALA_READ_GATE: "0" }, out, { ...deps, input: event() });
        await gate.run({}, out, { ...deps, input: event() });
        expect(deps.fetchByFile).not.toHaveBeenCalled();
        expect(out.data).toBe("");
    });

    it("never throws on a broken event", async () => {
        const { out, deps } = harness({ items: FRESH });
        await expect(gate.run(ENV, out, { ...deps, input: "not json" })).resolves.toBeUndefined();
        expect(out.data).toBe("");
    });
});

describe("session-files — the files the session touched", () => {
    const line = (name, input) => JSON.stringify({ type: "assistant", message: { role: "assistant", content: [{ type: "tool_use", name, input }] } });

    it("collects reads and edits relative to the project, ignoring outside paths and broken lines", () => {
        const jsonl = [
            line("Read", { file_path: `${CWD}/hooks/a.js` }),
            line("Edit", { file_path: `${CWD}/hooks/a.js` }),
            line("Write", { file_path: `${CWD}/docs/b.md` }),
            line("Read", { file_path: "/etc/hosts" }),
            line("Bash", { command: "ls" }),
            "{corrompida",
        ].join("\n");
        expect(files.touchedFiles(jsonl, CWD)).toEqual({ read: ["hooks/a.js"], modified: ["hooks/a.js", "docs/b.md"] });
    });

    it("keeps only paths the session touched — an invented path never covers a file", () => {
        const touched = { read: ["hooks/a.js"], modified: ["docs/b.md"] };
        const out = files.attachFiles([{ type: "decision", title: "T", files: ["hooks/a.js", "./docs/b.md", "inventado.js"] }], touched);
        expect(out[0]).toEqual({ type: "decision", title: "T", filesRead: ["hooks/a.js"], filesModified: ["docs/b.md"] });
    });

    it("lists the touched files for the distiller prompt, and nothing when there are none", () => {
        expect(files.filesPromptBlock({ read: ["a.js"], modified: ["b.js"] })).toContain("- b.js\n- a.js");
        expect(files.filesPromptBlock({ read: [], modified: [] })).toBe("");
    });
});

describe("project root — the path cannot depend on a `cd`", () => {
    it("uses CLAUDE_PROJECT_DIR, not the cwd the agent moved to", async () => {
        // Arrange — the agent ran `cd api`; the file is api/services/x.js at the project root
        const { out, deps } = harness({ items: FRESH });
        const moved = JSON.stringify({ session_id: "s1", cwd: `${CWD}/api`, tool_name: "Read", tool_input: { file_path: `${CWD}/api/services/x.js` } });

        // Act
        await gate.run({ ...ENV, KHALA_PROJECT: undefined, CLAUDE_PROJECT_DIR: CWD }, out, { ...deps, input: moved });

        // Assert
        expect(deps.fetchByFile.mock.calls[0][0]).toMatchObject({ projectId: "khala", file: "api/services/x.js" });
    });

    it("falls back to the event cwd when the env has no project dir", () => {
        expect(files.projectRoot({ cwd: "/r" }, {})).toBe("/r");
        expect(files.projectRoot({ cwd: "/r/api" }, { CLAUDE_PROJECT_DIR: "/r" })).toBe("/r");
    });
});

describe("Bash gate — where the read really goes through", () => {
    // Measured 2026-10-16: in the exploration tasks the agent read EVERY file with
    // `wc -l X && cat -n X`, and the gate (on Read only) was bypassed in 100% of the runs.
    it.each([
        ["wc -l api/a.js && cat -n api/a.js", ["/r/api/a.js"]],
        ["cd /r/api && cat -n services/x.js", ["/r/api/services/x.js"]],
        ["cd api; less x.js", ["/r/api/x.js"]],
        ["sed -n 1,60p api/a.js", []],
        ["grep -n foo api/a.js | head", []],
        ["cat a.js | grep x", []],
        // Output redirected to a file never reaches the agent.
        ["cat big.js > copy.js", []],
        ["cat big.js >> copy.js", []],
        ["cat big.js &> log.txt", []],
        // Only the errors are redirected: the file still reaches the agent.
        ["cat big.js 2>/dev/null", ["/r/big.js"]],
        ["cat big.js 2> /dev/null", ["/r/big.js"]],
        // Reading the file from stdin still hands the agent all of it.
        ["cat < big.js", ["/r/big.js"]],
        ["cat <big.js", ["/r/big.js"]],
        // Output moved to another stream still reaches the agent.
        ["cat big.js >&2", ["/r/big.js"]],
        ["cat big.js 1>&2", ["/r/big.js"]],
        // A shift inside arithmetic and a quote inside a comment open nothing.
        ["echo $((1<<n))\ncat big.js", ["/r/big.js"]],
        ["# don't\ncat big.js", ["/r/big.js"]],
        ["cat big.js # note", ["/r/big.js"]],
        ["grep x <<<foo\ncat big.js", ["/r/big.js"]],
        ["cat <<EOF\nEOF\ncat big.js", ["/r/big.js"]],
        // A heredoc writes a file; a line inside it is data, not a command.
        ["cat > big.js <<'EOF'\ncat secret.js\nEOF", []],
        ["cat > big.js <<EOF\nless other.js\nEOF\ncat -n real.js", ["/r/real.js"]],
        // A newline inside quotes is part of the argument, not a new command.
        ['git commit -m "x\nmore big.js tests"', []],
        ["echo 'a;cat b.js'", []],
        // `<<` inside quotes is no heredoc: the next command still counts.
        ['echo "x <<EOF"\ncat big.js', ["/r/big.js"]],
        // A here-string feeds a string, not a file.
        ["cat <<< big.js", []],
        // An escaped quote does not close the string; an escaped `;` is no separator.
        ['echo "a\\"; cat b.js"', []],
        ["echo a\\; cat b.js", []],
        // Two heredocs in a row, then a real read.
        ["cat > f <<A\nx\nA\ncat <<B\ncat in.js\nB\ncat real.js", ["/r/real.js"]],
        ["", []],
    ])("%s → %j", (command, expected) => {
        expect(gate.bashWholeFileReads(command, "/r")).toEqual(expected);
    });

    it("denies `cat -n` of a covered file with the memory AND the file map, pointing to sed ranges", async () => {
        // Arrange
        const { out, deps } = harness({ items: FRESH });
        deps.readSource = () => "const a = 1;\nasync function listDocuments({ tenantId }) {\n  return [];\n}\nfunction ping() {}\n";
        const bash = JSON.stringify({ session_id: "s1", cwd: CWD, tool_name: "Bash", tool_input: { command: "wc -l hooks/big.js && cat -n hooks/big.js" } });

        // Act
        await gate.run(ENV, out, { ...deps, input: bash });

        // Assert
        const reason = JSON.parse(out.data).hookSpecificOutput.permissionDecisionReason;
        expect(reason).toContain("Relevance cutoff 0.85");
        expect(reason).toContain("Map of hooks/big.js");
        expect(reason).toMatch(/2–4\s+listDocuments/);
        expect(reason).toContain("sed -n START,ENDp hooks/big.js");
    });

    it("lets a partial Bash read through without asking the memory", async () => {
        const { out, deps } = harness({ items: FRESH });
        const bash = JSON.stringify({ session_id: "s1", cwd: CWD, tool_name: "Bash", tool_input: { command: "sed -n 40,80p hooks/big.js" } });
        await gate.run(ENV, out, { ...deps, input: bash });
        expect(deps.fetchByFile).not.toHaveBeenCalled();
        expect(out.data).toBe("");
    });
});

describe("file-outline — the file map, built on the spot", () => {
    it("finds functions, arrow functions, classes and methods with their line ranges", () => {
        const src = [
            "const X = 1;",                       // 1
            "class Box {",                        // 2
            "  async open({ a }) {",              // 3
            "    if (a) {",                       // 4
            "    }",                              // 5
            "  }",                                // 6
            "}",                                  // 7
            "const run = async (x) => x;",        // 8
            "function helper() {}",               // 9
        ].join("\n");
        expect(fileOutline.outline(src, "a.js")).toEqual([
            { name: "Box", kind: "class", start: 2, end: 2 },
            { name: "open", kind: "method", start: 3, end: 7 },
            { name: "run", kind: "function", start: 8, end: 8 },
            { name: "helper", kind: "function", start: 9, end: 9 },
        ]);
    });

    it("maps python and returns nothing for unknown languages", () => {
        expect(fileOutline.outline("class A:\n    def go(self):\n        pass\n", "a.py").map((s) => s.name)).toEqual(["A", "go"]);
        expect(fileOutline.outline("anything", "a.rb")).toEqual([]);
    });

    it("formats one line per symbol", () => {
        expect(fileOutline.formatOutline([{ name: "listDocuments", start: 225, end: 281 }])).toBe("   225–281  listDocuments");
        expect(fileOutline.formatOutline([])).toBe("");
    });
});


describe("read-gate — what is left for the session bar", () => {
    it("adds what the denial saved: the whole file minus the summary given instead", async () => {
        // Arrange
        const { out, deps } = harness({ items: FRESH, size: 40000 });
        const barState = { recordSaved: jest.fn() };

        // Act
        await gate.run(ENV, out, { ...deps, barState, input: event() });

        // Assert
        const reason = JSON.parse(out.data).hookSpecificOutput.permissionDecisionReason;
        const expected = Math.ceil(40000 / 3.5) - Math.ceil(reason.length / 3.5);
        expect(barState.recordSaved).toHaveBeenCalledWith("s1", { projectId: "khala", tokens: expected });
    });

    it("records nothing when the read goes through", async () => {
        const { out, deps } = harness({ items: FRESH, size: 100 });
        const barState = { recordSaved: jest.fn() };

        await gate.run(ENV, out, { ...deps, barState, input: event() });

        expect(out.data).toBe("");
        expect(barState.recordSaved).not.toHaveBeenCalled();
    });

    it("still denies when writing for the bar throws", async () => {
        const { out, deps } = harness({ items: FRESH });
        const barState = { recordSaved: () => { throw new Error("EACCES"); } };

        await gate.run(ENV, out, { ...deps, barState, input: event() });

        expect(JSON.parse(out.data).hookSpecificOutput.permissionDecision).toBe("deny");
    });

    it("savedTokens never goes below zero", () => {
        expect(gate.savedTokens(35, "x".repeat(700))).toBe(0);
        expect(gate.savedTokens(3500, "")).toBe(1000);
        expect(gate.savedTokens(undefined, "abc")).toBe(0);
    });
});

describe("read-gate — reports what it saved to the console", () => {
    it("after a denial, reports the file size and the summary size, with the session and the relative path", async () => {
        // Arrange
        const { out, deps } = harness({ size: 40000, items: FRESH });

        // Act
        await gate.run(ENV, out, { ...deps, input: event() });

        // Assert
        const reason = JSON.parse(out.data).hookSpecificOutput.permissionDecisionReason;
        expect(deps.reportSaving).toHaveBeenCalledWith({
            apiKey: "p4f_live_x",
            url: "http://localhost:5001",
            projectId: "khala",
            file: "hooks/big.js",
            fileBytes: 40000,
            summaryChars: reason.length,
            sessionId: "s1",
        });
    });

    it("reports nothing when the read goes through", async () => {
        // Arrange
        const { out, deps } = harness({ items: [] });

        // Act
        await gate.run(ENV, out, { ...deps, input: event() });

        // Assert
        expect(out.data).toBe("");
        expect(deps.reportSaving).not.toHaveBeenCalled();
    });

    it("keeps the denial when the report fails", async () => {
        // Arrange
        const { out, deps } = harness({ items: FRESH });
        deps.reportSaving = jest.fn().mockRejectedValue(new Error("boom"));

        // Act
        await gate.run(ENV, out, { ...deps, input: event() });

        // Assert
        expect(JSON.parse(out.data).hookSpecificOutput.permissionDecision).toBe("deny");
    });

    it("reportSaving posts the sizes in the body, with the hook headers, and answers what the server recorded", async () => {
        // Arrange
        const realFetch = global.fetch;
        global.fetch = jest.fn().mockResolvedValue({
            ok: true,
            status: 200,
            json: async () => ({ recorded: true, baselineTokens: 10000, contextTokens: 225 }),
        });

        // Act
        const result = await gate.reportSaving({
            url: "http://k/",
            apiKey: "p4f_live_x",
            projectId: "khala",
            file: "hooks/big.js",
            fileBytes: 40000,
            summaryChars: 900,
            sessionId: "s1",
        });
        const [url, options] = global.fetch.mock.calls[0];
        global.fetch = realFetch;

        // Assert
        expect(result).toMatchObject({ outcome: "recorded", status: 200, count: 9775 });
        expect(result.ms).toBeGreaterThanOrEqual(0);
        expect(url).toBe("http://k/metrics/read-gate");
        expect(options.method).toBe("POST");
        expect(options.headers).toMatchObject({ "x-api-key": "p4f_live_x", "x-khala-source": "hook" });
        expect(JSON.parse(options.body)).toEqual({ projectId: "khala", path: "hooks/big.js", fileBytes: 40000, summaryChars: 900, sessionId: "s1" });
    });

    it.each([
        ["notCovered", "notCovered"],
        ["dailyLimit", "dailyLimit"],
        ["duplicate", "duplicate"],
        ["http://evil/?key=1", undefined],
        [undefined, undefined],
    ])("reportSaving passes on a known server reason (%s) when nothing was recorded, nothing else", async (sent, expected) => {
        // Arrange
        const realFetch = global.fetch;
        global.fetch = jest.fn().mockResolvedValue({
            ok: true,
            status: 200,
            json: async () => ({ recorded: false, baselineTokens: 0, contextTokens: 0, reason: sent }),
        });

        // Act
        const result = await gate.reportSaving({ url: "http://k", apiKey: "p4f_live_x", projectId: "khala", file: "a.js", fileBytes: 1, summaryChars: 1 });
        global.fetch = realFetch;

        // Assert
        expect(result.outcome).toBe("not recorded");
        expect(result.status).toBe(200);
        expect(result.reason).toBe(expected);
        expect(result.count).toBeUndefined();
    });

    it("reportSaving answers rejected with the HTTP status when the server refuses the report", async () => {
        // Arrange
        const realFetch = global.fetch;
        global.fetch = jest.fn().mockResolvedValue({ ok: false, status: 403, json: async () => ({}) });

        // Act
        const result = await gate.reportSaving({ url: "http://k", apiKey: "p4f_live_x", projectId: "khala", file: "a.js", fileBytes: 1, summaryChars: 1 });
        global.fetch = realFetch;

        // Assert
        expect(result).toMatchObject({ outcome: "rejected", status: 403 });
        expect(result.reason).toBeUndefined();
    });

    it.each([
        ["a null body", async () => null],
        ["an array body", async () => []],
        ["a JSON body without the server's answer", async () => ({ error: "bad gateway" })],
        ["a body whose recorded is not a boolean", async () => ({ recorded: "true", baselineTokens: 10 })],
        ["a body that does not parse", async () => { throw new SyntaxError("bad json"); }],
    ])("reportSaving answers unknown for an OK answer with %s", async (_label, json) => {
        // Arrange
        const realFetch = global.fetch;
        global.fetch = jest.fn().mockResolvedValue({ ok: true, status: 200, json });

        // Act
        const result = await gate.reportSaving({ url: "http://k", apiKey: "p4f_live_x", projectId: "khala", file: "a.js", fileBytes: 1, summaryChars: 1 });
        global.fetch = realFetch;

        // Assert
        expect(result).toMatchObject({ outcome: "unknown", status: 200 });
    });

    it("reportSaving answers failed with TimeoutError when the cap runs out while the body is read", async () => {
        // Arrange
        const realFetch = global.fetch;
        const timeout = Object.assign(new Error("timed out"), { name: "TimeoutError" });
        global.fetch = jest.fn().mockResolvedValue({ ok: true, status: 200, json: async () => { throw timeout; } });

        // Act
        const result = await gate.reportSaving({ url: "http://k", apiKey: "p4f_live_x", projectId: "khala", file: "a.js", fileBytes: 1, summaryChars: 1 });
        global.fetch = realFetch;

        // Assert
        expect(result).toMatchObject({ outcome: "failed", reason: "TimeoutError" });
    });

    it("reportSaving answers failed with the error class when the socket drops while the body is read", async () => {
        // Arrange
        const realFetch = global.fetch;
        const dropped = Object.assign(new TypeError("terminated"), { cause: { code: "UND_ERR_SOCKET" } });
        global.fetch = jest.fn().mockResolvedValue({ ok: true, status: 200, json: async () => { throw dropped; } });

        // Act
        const result = await gate.reportSaving({ url: "http://k", apiKey: "p4f_live_x", projectId: "khala", file: "a.js", fileBytes: 1, summaryChars: 1 });
        global.fetch = realFetch;

        // Assert
        expect(result).toMatchObject({ outcome: "failed", reason: "UND_ERR_SOCKET" });
    });

    it("reportSaving answers failed with the error class instead of throwing when the server is unreachable", async () => {
        // Act (the suite's default fetch fails)
        const result = await gate.reportSaving({ url: "http://k", apiKey: "p4f_live_x", projectId: "khala", file: "a.js", fileBytes: 1, summaryChars: 1 });

        // Assert
        expect(result).toMatchObject({ outcome: "failed", reason: "Error" });
        expect(result.status).toBeUndefined();
    });
});

describe("read-gate — writes each report to the audit trail", () => {
    it("writes one read-gate line with the outcome, the session, the project, the tokens and the time", async () => {
        // Arrange
        const { out, deps } = harness({ items: FRESH });

        // Act
        await gate.run(ENV, out, { ...deps, input: event() });

        // Assert
        expect(deps.audit).toHaveBeenCalledTimes(1);
        expect(deps.audit).toHaveBeenCalledWith({
            hook: "read-gate",
            step: "report",
            outcome: "recorded",
            session: "s1",
            project: "khala",
            count: 9700,
            ms: 12,
        });
    });

    it("writes the server's reason and status when the saving was not recorded", async () => {
        // Arrange
        const { out, deps } = harness({ items: FRESH });
        deps.reportSaving = jest.fn(async () => ({ outcome: "not recorded", status: 200, reason: "dailyLimit", ms: 30 }));

        // Act
        await gate.run(ENV, out, { ...deps, input: event() });

        // Assert
        expect(deps.audit).toHaveBeenCalledWith(expect.objectContaining({ outcome: "not recorded", status: 200, reason: "dailyLimit" }));
    });

    it.each([
        ["nothing", undefined],
        ["the old boolean", true],
    ])("writes a failed line when the report answers %s", async (_label, answer) => {
        // Arrange
        const { out, deps } = harness({ items: FRESH });
        deps.reportSaving = jest.fn(async () => answer);

        // Act
        await gate.run(ENV, out, { ...deps, input: event() });

        // Assert
        expect(deps.audit).toHaveBeenCalledWith(expect.objectContaining({ hook: "read-gate", outcome: "failed", reason: "unknown" }));
    });

    it("writes nothing when the read goes through (no denial, no report)", async () => {
        // Arrange
        const { out, deps } = harness({ items: [] });

        // Act
        await gate.run(ENV, out, { ...deps, input: event() });

        // Assert
        expect(deps.audit).not.toHaveBeenCalled();
    });

    it("keeps the denial when the audit trail throws", async () => {
        // Arrange
        const { out, deps } = harness({ items: FRESH });
        deps.audit = jest.fn(() => { throw new Error("disk full"); });

        // Act
        await gate.run(ENV, out, { ...deps, input: event() });

        // Assert
        expect(JSON.parse(out.data).hookSpecificOutput.permissionDecision).toBe("deny");
    });

    it("writes the line to the real trail file without the key, the URL or the path", async () => {
        // Arrange
        const audit = require("../hooks/audit-log");
        const { out, deps } = harness({ items: FRESH });
        delete deps.audit;
        delete deps.reportSaving;
        const realFetch = global.fetch;
        global.fetch = jest.fn().mockResolvedValue({
            ok: true,
            status: 200,
            json: async () => ({ recorded: false, reason: "http://localhost:5001/x?key=p4f_live_x hooks/big.js" }),
        });

        // Act
        await gate.run(ENV, out, { ...deps, input: event() });
        global.fetch = realFetch;

        // Assert
        const line = audit.readRecent(1, process.env)[0];
        expect(line).toMatchObject({ hook: "read-gate", step: "report", outcome: "not recorded", project: "khala", status: 200 });
        expect(line.reason).toBeUndefined();
        const raw = require("fs").readFileSync(audit.auditPath(process.env), "utf8");
        expect(raw).not.toMatch(/p4f_live_x|localhost:5001|big\.js/);
    });
});

describe("read-gate — follows the org's setting", () => {
    const settings = require("../hooks/memory-settings");
    const auth = { url: ENV.KHALA_URL, apiKey: ENV.KHALA_API_KEY };

    afterEach(() => {
        require("fs").rmSync(settings.settingsPath(auth), { force: true });
    });

    it("lets every read through when the org turned the read-gate off", async () => {
        // Arrange
        settings.saveSettings({ readGate: false }, auth);
        const { out, deps } = harness({ items: FRESH });

        // Act
        await gate.run(ENV, out, { ...deps, input: event() });

        // Assert
        expect(out.data).toBe("");
        expect(deps.fetchByFile).not.toHaveBeenCalled();
    });

    it("still denies when the machine's KHALA_READ_GATE=1 overrides the org", async () => {
        // Arrange
        settings.saveSettings({ readGate: false }, auth);
        const { out, deps } = harness({ items: FRESH });

        // Act
        await gate.run({ ...ENV, KHALA_READ_GATE: "1" }, out, { ...deps, input: event() });

        // Assert
        expect(JSON.parse(out.data).hookSpecificOutput.permissionDecision).toBe("deny");
    });
});

describe("read-gate — time budget", () => {
    const OLD = process.env.KHALA_READ_GATE_TIMEOUT_MS;
    afterEach(() => {
        if (OLD === undefined) delete process.env.KHALA_READ_GATE_TIMEOUT_MS;
        else process.env.KHALA_READ_GATE_TIMEOUT_MS = OLD;
    });

    it("keeps the default lookup at 2 s", () => {
        // Arrange
        delete process.env.KHALA_READ_GATE_TIMEOUT_MS;

        // Act / Assert
        expect(gate.requestTimeoutMs()).toBe(2000);
    });

    it("never lets the lookup plus the report pass the hook's 5 s, whatever the variable says", () => {
        // Arrange
        process.env.KHALA_READ_GATE_TIMEOUT_MS = "4500";

        // Act / Assert
        expect(gate.requestTimeoutMs()).toBe(gate.MAX_LOOKUP_MS);
        expect(gate.MAX_LOOKUP_MS).toBe(3000);
        expect(gate.MAX_LOOKUP_MS + gate.REPORT_TIMEOUT_MS + gate.AUDIT_MARGIN_MS).toBeLessThan(5000);
    });
});
