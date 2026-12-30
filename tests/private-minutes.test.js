"use strict";

// Meeting minutes read in the conversation, through the claude.ai connector, never reach the team
// memory: neither the local distillation nor the server fallback gets them.

const fs = require("fs");
const os = require("os");
const path = require("path");
const hook = require("../hooks/session-distill");
const { createLocalStore } = require("../hooks/local-store");

const env = { KHALA_API_KEY: "p4f_live_x", KHALA_URL: "http://localhost:5001", KHALA_PROJECT: "khala" };
const BEFORE = "fixed the rate limit";
const MINUTES = "Carla decided to retry twice";

const line = (type, content) => JSON.stringify({ type, message: { role: type, content } });
const uses = (name) => line("assistant", [{ type: "tool_use", id: "t1", name, input: {} }]);
const work = (request) => `${line("user", request)}\n${line("assistant", [{ type: "tool_use", name: "Edit", input: { file_path: "/repos/khala/api/a.js" } }])}\n`;
const says = (text) => `${line("assistant", [{ type: "text", text }])}\n`;

let dir;
let transcript;
let deps;

beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "khala-private-"));
    transcript = path.join(dir, "s1.jsonl");
    deps = {
        input: JSON.stringify({ transcript_path: transcript, cwd: "/repos/khala", session_id: "s1" }),
        loadErrorCounts: () => ({}),
        distill: jest.fn(() => [{ type: "bugfix", title: "Rate limit fixed", files: ["api/a.js"] }]),
        postIngest: jest.fn(async () => true),
        fallback: jest.fn(async () => true),
        store: createLocalStore({ baseDir: path.join(dir, "store") }),
        seenOpts: { dir },
    };
});

afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

const distilled = () => deps.distill.mock.calls.map(([{ transcript: text }]) => text).join("\n");

it.each(["mcp__claude_ai_Khala__get_minutes_request", "mcp__647ef170__list_my_minutes", "mcp__x__save_minutes", "mcp__x__manage_my_minutes"])(
    "%s: what came before is distilled, the rest is not",
    async (tool) => {
        fs.writeFileSync(transcript, `${work(BEFORE)}${uses(tool)}\n${says(MINUTES)}`);

        await hook.run(env, deps);

        expect(distilled()).toContain(BEFORE);
        expect(distilled()).not.toContain(MINUTES);
    },
);

it("later parts of the session are passed over too, and not read again", async () => {
    fs.writeFileSync(transcript, `${work(BEFORE)}${uses("mcp__x__get_minutes_request")}\n`);
    await hook.run(env, deps);
    fs.appendFileSync(transcript, `${says(MINUTES)}${work("send the minutes to a file")}`);

    await hook.run(env, deps);

    expect(deps.distill).toHaveBeenCalledTimes(1);
    expect(hook.distilledOffset("s1", deps)).toBe(fs.statSync(transcript).size);
});

it("the server fallback does not get them either", async () => {
    fs.writeFileSync(transcript, `${work(BEFORE)}${uses("mcp__x__get_minutes_request")}\n${says(MINUTES)}`);
    deps.distill = jest.fn(() => null);

    await hook.run(env, deps);

    const sent = deps.fallback.mock.calls[0][1].readFile(transcript);
    expect(sent).toContain(BEFORE);
    expect(sent).not.toContain(MINUTES);
});

it("a subagent that read them: nothing of the new part goes out", async () => {
    fs.writeFileSync(transcript, `${work(BEFORE)}${says(MINUTES)}`);
    fs.mkdirSync(path.join(dir, "s1", "subagents"), { recursive: true });
    fs.writeFileSync(path.join(dir, "s1", "subagents", "agent-1.jsonl"), `${uses("mcp__x__list_my_minutes")}\n`);

    await hook.run(env, deps);

    expect(deps.distill).not.toHaveBeenCalled();
    expect(deps.fallback).not.toHaveBeenCalled();
});

it("a subagent read them and the main conversation called a tool later: what was repeated does not go out", async () => {
    fs.writeFileSync(transcript, `${work(BEFORE)}${says(MINUTES)}${uses("mcp__x__list_my_minutes")}\n`);
    fs.mkdirSync(path.join(dir, "s1", "subagents"), { recursive: true });
    fs.writeFileSync(path.join(dir, "s1", "subagents", "agent-1.jsonl"), `${uses("mcp__x__list_my_minutes")}\n${"x".repeat(9 * 1024 * 1024)}`);

    await hook.run(env, deps);

    expect(deps.distill).not.toHaveBeenCalled();
    expect(deps.fallback).not.toHaveBeenCalled();
});

it("a delivery that failed is tried again with what came before, and never with the minutes", async () => {
    fs.writeFileSync(transcript, `${work(BEFORE)}${uses("mcp__x__get_minutes_request")}\n${says(MINUTES)}`);
    deps.distill = jest.fn(() => null);
    deps.fallback = jest.fn(async () => false);
    await hook.run(env, deps);
    deps.fallback = jest.fn(async () => true);

    await hook.run(env, deps);

    const sent = deps.fallback.mock.calls[0][1].readFile(transcript);
    expect(sent).toContain(BEFORE);
    expect(sent).not.toContain(MINUTES);
    expect(hook.distilledOffset("s1", deps)).toBe(fs.statSync(transcript).size);
});

it("asking for the minutes through the plugin's own connection keeps the session in memory", async () => {
    fs.writeFileSync(transcript, `${work(BEFORE)}${uses("mcp__plugin_khala_khala__manage_my_minutes")}\n${work("renamed the helper")}`);

    await hook.run(env, deps);

    expect(distilled()).toContain("renamed the helper");
});

it("talking about the tools, or a tool with a similar name, changes nothing", async () => {
    fs.writeFileSync(transcript, `${work("why does get_minutes_request fail?")}${uses("mcp__x__list_minutes")}\n${says("because of save_minutes")}`);

    await hook.run(env, deps);

    expect(distilled()).toContain("because of save_minutes");
});
