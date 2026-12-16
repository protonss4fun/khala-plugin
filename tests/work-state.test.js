"use strict";

// Tests for hooks/work-state.js (rule 05, AAA): the state of the work read from the transcript.
// `fixtures/work-tasks.jsonl` has the shape of a real `claude` 2.1.345 session in the terminal.

const fs = require("fs");
const path = require("path");
const { emptyWork, foldTranscript, hasAnswer, isOpen, LIMIT_ERRORS } = require("../hooks/work-state");

const line = (o) => JSON.stringify({ sessionId: "s1", ...o });
const use = (name, input, extra = {}) => line({ type: "assistant", message: { content: [{ type: "tool_use", id: "t", name, input }] }, ...extra });
const prompt = (text) => line({ type: "last-prompt", lastPrompt: text });
const PLAN = "mcp__ccd_turn__update_plan";
const WRAP = "mcp__ccd_turn__wrap_up";
const fold = (...lines) => foldTranscript(emptyWork(), lines.join("\n"), { sessionId: "s1" });
const THREE = {
    items: [
        { content: "A", status: "in_progress" },
        { content: "B", status: "pending" },
        { content: "C", status: "pending" },
    ],
};
const three = use(PLAN, THREE);
const statuses = (work) => work.steps.map((step) => step.status);

describe("the list of steps", () => {
    it("advance completes the current step and starts the next pending one", () => {
        expect(statuses(fold(three, use(PLAN, { advance: true })))).toEqual(["completed", "in_progress", "pending"]);
    });

    it("advance after the last step completes the list", () => {
        const once = use(PLAN, { advance: true });
        expect(statuses(fold(three, once, once, once, once))).toEqual(["completed", "completed", "completed"]);
    });

    it("done and start are 1-based", () => {
        expect(statuses(fold(three, use(PLAN, { done: [1, 2], start: 3 })))).toEqual(["completed", "completed", "in_progress"]);
    });

    it("ignores a step number outside the list", () => {
        expect(statuses(fold(three, use(PLAN, { done: [0, 9, "x"], start: 7 })))).toEqual(["in_progress", "pending", "pending"]);
    });

    it("wrap_up completes the list", () => {
        const work = fold(three, use(WRAP, { recap: "R", ask: "Q?" }));
        expect(statuses(work)).toEqual(["completed", "completed", "completed"]);
        expect(work).toMatchObject({ recap: "R", ask: "Q?" });
    });

    it("a wrap_up blocked on the person leaves the list as it is", () => {
        expect(statuses(fold(three, use(WRAP, { recap: "R", ask: "Q?", blocked: true })))).toEqual(["in_progress", "pending", "pending"]);
    });

    it("TodoWrite replaces the list", () => {
        const todos = [{ content: "X", status: "pending", activeForm: "x" }];
        expect(fold(three, use("TodoWrite", { todos })).steps).toEqual([{ text: "X", status: "pending" }]);
    });

    it("reads the terminal's tasks, as Claude Code writes them", () => {
        const text = fs.readFileSync(path.join(__dirname, "fixtures", "work-tasks.jsonl"), "utf8");
        const work = foldTranscript(emptyWork(), text, { sessionId: "s1" });
        expect(work.steps.map((step) => step.text)).toEqual(["Alpha", "Beta", "Gamma"]);
        expect(statuses(work)).toEqual(["completed", "pending", "pending"]);
    });

    it("a deleted task leaves the list", () => {
        const text = fs.readFileSync(path.join(__dirname, "fixtures", "work-tasks.jsonl"), "utf8");
        const work = foldTranscript(emptyWork(), `${text}${use("TaskUpdate", { taskId: "2", status: "deleted" })}`, { sessionId: "s1" });
        expect(work.steps.map((step) => step.text)).toEqual(["Alpha", "Gamma"]);
    });

    it("a full list makes room for a new task by dropping the oldest completed one", () => {
        const created = (n) => line({ type: "user", message: { content: [] }, toolUseResult: { task: { id: String(n), subject: `T${n}` } } });
        const first = Array.from({ length: 20 }, (_, i) => created(i + 1));
        const work = fold(...first, use("TaskUpdate", { taskId: "3", status: "completed" }), created(21), created(22));
        expect(work.steps).toHaveLength(20);
        expect(work.steps.map((step) => step.id)).toEqual(expect.arrayContaining(["1", "2", "21"]));
        expect(work.steps.some((step) => step.id === "3" || step.id === "22")).toBe(false);
    });

    it("a full list with nothing completed keeps what it has", () => {
        const created = (n) => line({ type: "user", message: { content: [] }, toolUseResult: { task: { id: String(n), subject: `T${n}` } } });
        const work = fold(...Array.from({ length: 21 }, (_, i) => created(i + 1)));
        expect(work.steps.map((step) => step.id)).toEqual(Array.from({ length: 20 }, (_, i) => String(i + 1)));
    });

    it("a long list loses completed steps first, never the ones still to do", () => {
        const todos = Array.from({ length: 25 }, (_, i) => ({ content: `S${i}`, status: i < 22 ? "completed" : "pending" }));
        const work = fold(use("TodoWrite", { todos }));
        expect(work.steps).toHaveLength(20);
        expect(work.steps.filter((step) => step.status === "pending").map((step) => step.text)).toEqual(["S22", "S23", "S24"]);
    });

    it("an unknown status counts as pending, and the list stops at twenty", () => {
        const items = Array.from({ length: 25 }, (_, i) => ({ content: `S${i}`, status: "odd" }));
        const work = fold(use(PLAN, { items }));
        expect(work.steps).toHaveLength(20);
        expect(work.steps[0].status).toBe("pending");
    });
});

describe("the request, the question and the title", () => {
    it("the same prompt written again does not answer the open question", () => {
        expect(fold(prompt("go"), use(WRAP, { recap: "R", ask: "Q?" }), prompt("go")).ask).toBe("Q?");
    });

    it("a new prompt answers it", () => {
        expect(fold(prompt("go"), use(WRAP, { recap: "R", ask: "Q?" }), prompt("yes"))).toMatchObject({ ask: "", prompt: "yes", recap: "R" });
    });

    it("a person's title wins over the generated one, whatever the order", () => {
        const mine = line({ type: "custom-title", customTitle: "Mine" });
        const auto = line({ type: "ai-title", aiTitle: "Auto" });
        expect(fold(mine, auto).title).toBe("Mine");
        expect(fold(auto, mine).title).toBe("Mine");
        expect(fold(auto).title).toBe("Auto");
    });

    it("masks a secret and caps the prompt", () => {
        const { prompt: kept } = fold(prompt(`password=Xk29vLq81mZp77Qa ${"a".repeat(900)}`));
        expect(kept).not.toContain("Xk29vLq81mZp77Qa");
        expect(kept.length).toBeLessThanOrEqual(500);
    });
});

describe("pull requests", () => {
    const pr = (n) => line({ type: "pr-link", prUrl: `https://github.com/o/r/pull/${n}` });

    it("keeps each one once", () => {
        expect(fold(pr(1), pr(2), pr(1)).prs).toEqual(["https://github.com/o/r/pull/2", "https://github.com/o/r/pull/1"]);
    });

    it("keeps the last ten", () => {
        const { prs } = fold(...Array.from({ length: 12 }, (_, i) => pr(i)));
        expect(prs).toHaveLength(10);
        expect(prs[9]).toBe("https://github.com/o/r/pull/11");
    });

    it("drops what is not an https address", () => {
        expect(fold(line({ type: "pr-link", prUrl: "javascript:alert(1)" })).prs).toEqual([]);
    });
});

describe("what does not count", () => {
    it.each([
        ["another session's lines", JSON.stringify({ sessionId: "old", type: "last-prompt", lastPrompt: "old" })],
        ["a subagent's list", use(PLAN, THREE, { isSidechain: true })],
        ["a request line that repeats the conversation", use(PLAN, THREE, { type: "api-request" })],
        ["a broken line", "{half"],
        ["a line with no object", "null"],
        ["another tool", use("Bash", { command: "ls" })],
        ["a list that is not one", use(PLAN, { items: "x" })],
    ])("%s", (_name, text) => {
        expect(fold(text)).toEqual(emptyWork());
    });

    it("never changes the state it received", () => {
        const before = fold(three);
        const copy = JSON.parse(JSON.stringify(before));
        foldTranscript(before, use(PLAN, { advance: true }), { sessionId: "s1" });
        expect(before).toEqual(copy);
    });
});

describe("isOpen", () => {
    it.each([
        [{ end: "limit", ask: "", steps: [] }, true],
        [{ end: null, ask: "Q?", steps: [] }, true],
        [{ end: "ended", ask: "", steps: [{ text: "A", status: "pending" }] }, true],
        [{ end: "ended", ask: "", steps: [{ text: "A", status: "completed" }] }, false],
        [{ end: null, ask: "", steps: [] }, false],
    ])("%j → %s", (record, open) => {
        expect(isOpen(record)).toBe(open);
    });

    it("knows the errors that only another account, or waiting, solves", () => {
        expect([...LIMIT_ERRORS].sort()).toEqual(["account_on_hold", "authentication_failed", "billing_error", "oauth_org_not_allowed", "rate_limit"]);
    });
});

describe("hasAnswer — did the session go on?", () => {
    const answer = (extra) => line({ type: "assistant", message: { content: [{ type: "text", text: "ok" }] }, ...extra });

    it.each([
        ["an answer", answer(), true],
        ["the error of the limit itself", answer({ isApiErrorMessage: true, error: "rate_limit" }), false],
        ["a subagent's answer", answer({ isSidechain: true }), false],
        ["another session's answer", answer({ sessionId: "old" }), false],
        ["what Claude Code writes after the error", [prompt("go"), line({ type: "cost-state" })].join("\n"), false],
        ["a broken line", '{"type":"assistant"', false],
    ])("%s", (_name, text, expected) => {
        expect(hasAnswer(text, { sessionId: "s1" })).toBe(expected);
    });
});
