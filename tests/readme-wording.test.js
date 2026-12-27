"use strict";

// The READMEs are for whoever installs the plugin: they speak of what the person sees and does, not of
// how the Khala service is built or of its internal role codes.

const fs = require("fs");
const path = require("path");

const READMES = ["README.md", "README.pt-BR.md", "README.es.md"];
const INTERNAL_TERMS = [
    /\bk-?NN\b/i,
    /\bsem[aâá]ntic[ao]?\b/i,
    /\b(OpenSearch|MySQL|Redis|Sequelize|Heimdall|Cloud Run)\b/i,
    /\b(PLATFORM_ADMIN|TENANT_ADMIN)\b/i,
    /\bplatform(['’]s)? (admin\w*|team|staff)\b/i,
    /\b(admin\w*|equipe|equipo|time) d[ae] (la )?plataforma\b/i,
];

/** The internal terms in a text, one per rule at most. Line breaks count as spaces, also inside a `>` quote. */
const internalTermsIn = (text) => {
    const oneLine = text.replace(/^\s*>\s?/gm, "").replace(/\s+/g, " ");
    return INTERNAL_TERMS.flatMap((term) => oneLine.match(term)?.[0] ?? []);
};

describe("README wording", () => {
    it.each(READMES)("%s names nothing internal to the service", (name) => {
        const text = fs.readFileSync(path.join(__dirname, "..", name), "utf8");
        expect(internalTermsIn(text)).toEqual([]);
    });

    it.each([
        "kNN search",
        "a k-NN index",
        "Semantic search",
        "busca semântica",
        "búsqueda semántica",
        "stored in OpenSearch",
        "needs `TENANT_ADMIN`",
        "role tenant_admin",
        "platform admins",
        "a platform administrator",
        "the platform staff",
        "a connection of the\n  platform's team",
        "the platform’s team",
        "> the platform\n> team",
        "admins da plataforma",
        "a equipe da\nplataforma",
        "time da plataforma",
        "el equipo de la plataforma",
        "administrador de la plataforma",
    ])("catches an internal term: %j", (text) => {
        expect(internalTermsIn(text)).toHaveLength(1);
    });

    it("accepts how the READMEs name the people: organization admin and Khala's team", () => {
        expect(internalTermsIn("an organization admin or Khala's team, at P4F, on any platform")).toEqual([]);
    });
});
