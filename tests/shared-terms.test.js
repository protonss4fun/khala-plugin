"use strict";

// The words two texts share (hooks/shared-terms.js; rule 05, AAA).

const { sharedTerms } = require("../hooks/shared-terms");

describe("sharedTerms", () => {
    it.each([
        ["accents, case and endings do not matter", "Retenção dos slugs", "slug retencao", ["retenc"]],
        ["common words of the three languages do not count", "quando este arquivo that when cuando", "quando este arquivo that when cuando", []],
        ["the plural or the verb form of a common word does not count either", "errors, erros, implementing sessions, projetos e decisões, proyectos y decisiones, functions", "errors, erros, implemented sessions, projetos e decisões, proyectos y decisiones, functions", []],
        ["the same word twice counts once", "obfuscateEmail obfuscateEmail", "obfuscateEmail", ["obfusc"]],
        ["short words do not count", "api do sso", "api do sso", []],
        ["nothing to compare", undefined, null, []],
    ])("%s", (_label, a, b, expected) => {
        expect(sharedTerms(a, b)).toEqual(expected);
    });
});
