"use strict";

// The plugin's documentation skill (skills/documentation/SKILL.md): good practices, loaded only when
// the session writes or reviews a document. It is prose: what is proven is what must not drift.

const fs = require("fs");
const path = require("path");

const ROOT = path.join(__dirname, "..");
const skill = fs.readFileSync(path.join(ROOT, "skills", "documentation", "SKILL.md"), "utf8");
const [, frontmatter, body] = /^---\n([\s\S]*?)\n---\n([\s\S]*)$/.exec(skill);
const flat = body.replace(/\s+/g, " ");

describe("skills/documentation", () => {
    it("is named after its folder, and its short description says when to load it", () => {
        const description = /^description: (.+)$/m.exec(frontmatter)[1];

        expect(frontmatter).toMatch(/^name: documentation$/m);
        expect(description).toMatch(/Use when writing or reviewing/);
        expect(description.length).toBeLessThanOrEqual(200); // it is in the prompt of every session
        expect(frontmatter).not.toMatch(/allowed-tools/);
    });

    it("the rules of the project or of the person win, and both the description and the text say it", () => {
        expect(frontmatter).toMatch(/project's or the person's own documentation rules win/);
        expect(flat).toMatch(/The documentation rules of the project or of the person win/);
        expect(flat).toMatch(/only for what they do not say/);
    });

    it("recommends: it creates nothing by itself, blocks nothing and changes no CLAUDE.md", () => {
        expect(flat).toMatch(/These are recommendations/);
        expect(flat).toMatch(/Nothing here asks you to create a file nobody asked for, to block a delivery or to change anyone's `CLAUDE\.md`/);
    });

    it.each([
        ["one subject per file", /One subject per file/],
        ["the summary in the first sentence", /The first sentence gives the answer/],
        ["clear headings", /Clear headings/],
        ["tables for items of the same shape", /Several items of the same shape .* go in a table/],
        ["the decision and the why", /The decision and the why/],
        ["date and owner, a role or a team", /Date and owner .* a role or a team/],
        ["no secret and no personal data", /No password, key or token, and no data of a person/],
        ["the repository is the source, Khala has a copy", /that file is the source\. Khala keeps a copy/],
        ["a changed file is sent again", /When the file changes, send it again/],
        ["the send waits for the person's yes", /nothing goes up without their yes/],
        ["the session starts the send itself, with no command to type", /start the `khala:doc` skill yourself.*Never write the command for them to type/],
    ])("covers %s", (_name, text) => {
        expect(flat).toMatch(text);
    });
});
