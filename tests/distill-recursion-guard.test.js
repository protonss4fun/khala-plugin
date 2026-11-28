"use strict";

// RECURSION GUARD (rule 05, AAA). The distiller runs `claude -p`, and that child session loads
// Khala itself: without the mark, its SessionEnd distills again, in a cascade, until the timeout
// kills everything (measured on 16/10/2026: dozens of SessionStart in 3 minutes).

const capture = require("../hooks/session-capture");
const distill = require("../hooks/session-distill");
const gate = require("../hooks/read-gate");
const promptContext = require("../hooks/prompt-context");
const sessionStart = require("../hooks/session-start");

const INSIDE = { KHALA_DISTILLING: "1", KHALA_API_KEY: "p4f_live_x", KHALA_URL: "http://localhost:5001", KHALA_PROJECT: "khala", KHALA_CONTEXT_ON_PROMPT: "1" };

describe("distiller recursion guard", () => {
    it("the distiller marks the child session's environment", () => {
        // Act / Assert
        expect(distill.buildChildEnv({ PATH: "/bin" }).KHALA_DISTILLING).toBe("1");
        expect(capture.isInsideDistill({ KHALA_DISTILLING: "1" })).toBe(true);
        expect(capture.isInsideDistill({})).toBe(false);
    });

    it("inside the child session every Khala hook stays silent and calls nothing", async () => {
        // Arrange
        const out = { data: "", write(text) { this.data += text; } };
        const spy = jest.fn();
        const previousFetch = global.fetch;
        global.fetch = jest.fn();
        const readEvent = JSON.stringify({ session_id: "s", cwd: "/r", tool_name: "Read", tool_input: { file_path: "/r/a.js" } });

        // Act
        await distill.run(INSIDE, { input: JSON.stringify({ transcript_path: "/t", cwd: "/r" }), readFile: spy, distill: spy, postIngest: spy, fallback: spy });
        await capture.run(INSIDE, { input: JSON.stringify({ transcript_path: "/t", cwd: "/r" }), readFile: spy, postInference: spy });
        await gate.run(INSIDE, out, { input: readEvent, fetchByFile: spy, stat: spy, readFile: spy, writeFile: spy });
        await promptContext.run(INSIDE, out, { input: JSON.stringify({ prompt: "a question that is long enough", cwd: "/r" }), fetchContext: spy });
        await sessionStart.run(INSIDE, out);

        // Assert
        expect(spy).not.toHaveBeenCalled();
        expect(global.fetch).not.toHaveBeenCalled();
        expect(out.data).toBe("");
        global.fetch = previousFetch;
    });
});
