"use strict";

const fs = require("fs");
const os = require("os");
const path = require("path");
const { measure, sampleOf } = require("../scripts/measure-secret-rules");

const UUID = "00000000-0000-4000-8000-000000000001";
let root;
beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "khala-measure-"));
});
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

const call = (name, output, id = "t1") => [
    JSON.stringify({ type: "assistant", cwd: root, message: { content: [{ type: "tool_use", id, name, input: { command: "printenv" } }] } }),
    JSON.stringify({ type: "user", cwd: root, message: { content: [{ type: "tool_result", tool_use_id: id, content: output }] } }),
];
const transcript = (name, lines) => {
    const file = path.join(root, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, lines.join("\n"));
    return file;
};

it("lists each finding once, masked, with how many calls showed it", async () => {
    transcript("a.jsonl", [...call("Bash", `CLIENT_SECRET=${UUID}`), "{broken", ...call("Bash", `CLIENT_SECRET=${UUID}`, "t2")]);
    transcript("a/subagents/b.jsonl", call("Edit", `API_TOKEN=${UUID}`));

    const report = await measure({ root, days: 30, max: 100 });

    expect(report).toContain("1 of 1 findings, from 2 tool calls in 2 transcripts.");
    expect(report).toMatch(/\| 1 \| {2}\| \w+ \| CLIENT_SECRET \| {2}\| [^|]+ \| 2 \| CLIENT_SECRET=••••/);
    expect(report).not.toContain(UUID);
});

it("leaves out a transcript older than the window", async () => {
    const old = transcript("a.jsonl", call("Bash", `CLIENT_SECRET=${UUID}`));
    fs.utimesSync(old, new Date(0), new Date(0));

    expect(await measure({ root, days: 30, max: 100 })).toContain("0 of 0 findings");
});

it("leaves out the sessions that match --skip", async () => {
    transcript("a.jsonl", [...call("Bash", `CLIENT_SECRET=${UUID}`), JSON.stringify({ note: "secret-cases.json" })]);

    expect(await measure({ root, days: 30, max: 100, skip: /secret-cases/ })).toContain("0 of 0 findings, from 0 tool calls in 0 transcripts.");
});

it("a noisy rule does not push the others out of the sample", () => {
    const noisy = Array.from({ length: 50 }, (_, i) => ({ ruleId: "noisy", field: `F${i}` }));

    const sample = sampleOf([...noisy, { ruleId: "rare", field: "X" }], 10);

    expect(sample).toHaveLength(10);
    expect(sample.map(({ ruleId }) => ruleId)).toContain("rare");
});
