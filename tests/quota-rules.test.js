"use strict";

// The rules of the cap, from the cases every client shares (tests/fixtures/quota-cap-cases.json).
const Rules = require("../hooks/quota-rules");
const cases = require("./fixtures/quota-cap-cases.json");
const { policyWith } = require("./quota-kit");

describe("the cases every client shares", () => {
    test.each(cases.spend)("spend: $name", ({ model, meters, nano, tokens }) => {
        expect(Rules.spendOf(model, meters)).toEqual({ nano, tokens });
    });

    test.each(cases.cap)("cap: $name", ({ caps, extra, spend, reached, near }) => {
        expect(Rules.reached({ caps, extra, spend })).toEqual(reached);
        if (!reached) expect(Rules.near({ caps, extra, spend })).toEqual(near);
    });

    test.each(cases.change)("change: $name", ({ kept, now, caps }) => {
        expect(Rules.lowest(kept, now)).toEqual(caps);
    });
});

describe("what the approved amount is worth", () => {
    test("one approval is always enough to go on", () => {
        for (let cents = 100; cents < 900; cents += 7) {
            const spend = { nano: cents * 10_000_000, tokens: 0 };
            const { extra } = Rules.reached({ caps: { usd_cents: 100 }, spend });
            expect(Rules.reached({ caps: { usd_cents: 100 }, extra: { usd_cents: extra }, spend })).toBeNull();
        }
    });
});

describe("work a model should not do without a yes", () => {
    const policy = policyWith({ builder: { model: "claude-opus-5-6" }, checker: { model: "claude-sonnet-5-6" } });

    test.each([
        ["heavy work on an economy model", { activity: "code", model: "claude-haiku-5-5" }, "heavy_on_economy"],
        ["heavy work on a strong model", { activity: "code", model: "claude-opus-5-6" }, null],
        ["light work on an economy model", { activity: "search", model: "claude-haiku-5-5" }, null],
        ["checking with the model that builds", { activity: "review", model: "claude-opus-5-6[1m]" }, "same_model"],
        ["checking with another model", { activity: "review", model: "claude-sonnet-5-6" }, null],
        ["checking with the model that built in this session", { activity: "review", model: "claude-sonnet-5-6", builderModels: ["claude-sonnet-5-6"] }, "same_model"],
        ["work nobody could classify", { activity: "", model: "claude-haiku-5-5" }, null],
    ])("%s", (_name, work, expected) => {
        expect(Rules.misfit({ ...work, policy })).toBe(expected);
    });

    test("an organization that chose no model did not ask for the two to differ", () => {
        expect(Rules.misfit({ activity: "review", model: "claude-opus-5-6", policy: policyWith({}), builderModels: ["claude-opus-5-6"] })).toBeNull();
    });

    test("an economy model saved in the policy was already approved", () => {
        const saved = policyWith({ builder: { model: "claude-haiku-5-5", tier: "economy" } });
        expect(Rules.misfit({ activity: "code", model: "claude-haiku-5-5", policy: saved })).toBeNull();
    });
});

describe("the model of a role", () => {
    test("only a model Claude Code can run", () => {
        const policy = policyWith({ checker: { model: "gpt-9" }, planner: { model: "claude-fable-5-2" } });
        expect(Rules.modelFor("planner", policy)).toBe("claude-fable-5-2");
        expect(Rules.modelFor("checker", policy)).toBe("");
        expect(Rules.modelFor("builder", policy)).toBe("");
    });

    test("the policy can move an activity to another role", () => {
        const policy = policyWith({});
        policy.activities.find(({ id }) => id === "review").role = "builder";
        expect(Rules.roleOf("review", policy)).toBe("builder");
        expect(Rules.roleOf("", policy)).toBe("");
    });
});
