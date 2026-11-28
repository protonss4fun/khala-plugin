"use strict";

// The `.env` fallback fills `process.env` after the hook modules are required (see the
// `require.main` block of each hook), so tuning knobs are read when used, not at load time.

const readGate = require("../hooks/read-gate");
const promptContext = require("../hooks/prompt-context");
const distillLocal = require("../hooks/distill-local");

describe("tuning knobs set after the module loads still apply", () => {
    const saved = { ...process.env };

    afterEach(() => {
        process.env = { ...saved };
        delete global.fetch;
    });

    it("read-gate uses KHALA_READ_GATE_MIN_BYTES set after require", () => {
        // Arrange
        process.env.KHALA_READ_GATE_MIN_BYTES = "4096";

        // Act
        const value = readGate.minBytes();

        // Assert
        expect(value).toBe(4096);
        expect(readGate.MIN_BYTES).toBe(32768);
    });

    it("prompt-context sends KHALA_CONTEXT_MAX_SNIPPETS set after require", async () => {
        // Arrange
        process.env.KHALA_CONTEXT_MAX_SNIPPETS = "7";
        global.fetch = jest.fn().mockResolvedValue({ ok: true, json: async () => ({ data: { context: "", count: 0, sources: [] } }) });

        // Act
        await promptContext.fetchContext({ url: "http://localhost:5001", apiKey: "p4f_live_x", prompt: "q", projectId: "p" });

        // Assert
        expect(JSON.parse(global.fetch.mock.calls[0][1].body).limit).toBe(7);
    });

    it("distill uses KHALA_DISTILL_MODEL and KHALA_DISTILL_TIMEOUT_MS from the env it is given", () => {
        // Arrange
        const exec = jest.fn(() => '{"observations":[]}');
        const env = { CLAUDE_CODE_PATH: process.execPath, KHALA_DISTILL_MODEL: "sonnet", KHALA_DISTILL_TIMEOUT_MS: "9000" };

        // Act
        distillLocal.distillLocally({ transcript: "user: hi", env, exec });

        // Assert
        const [, args, options] = exec.mock.calls[0];
        expect(args.slice(0, 3)).toEqual(["-p", "--model", "sonnet"]);
        expect(options.timeout).toBe(9000);
    });
});
