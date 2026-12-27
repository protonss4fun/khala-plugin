"use strict";

// The READMEs are for whoever installs the plugin: they speak of what the person sees and does, not of
// how the Khala service is built or of its internal role codes.

const fs = require("fs");
const path = require("path");

const READMES = ["README.md", "README.pt-BR.md", "README.es.md"];
const INTERNAL_TERMS = [
    /\bkNN\b/i,
    /\b(OpenSearch|MySQL|Redis|Sequelize|Heimdall|Cloud Run)\b/i,
    /\b(PLATFORM_ADMIN|TENANT_ADMIN)\b/,
    /\bplatform('s)? (admin|team)\b/i,
    /\b(admin|equipe|equipo) d[ae] (la )?plataforma\b/i,
];

const internalTermsIn = (text) => {
    const oneLine = text.replace(/\s+/g, " ");
    return INTERNAL_TERMS.flatMap((term) => oneLine.match(term)?.[0] ?? []);
};

describe("README wording", () => {
    it.each(READMES)("%s names nothing internal to the service", (name) => {
        const text = fs.readFileSync(path.join(__dirname, "..", name), "utf8");
        expect(internalTermsIn(text)).toEqual([]);
    });

    it.each(["kNN search", "needs `TENANT_ADMIN`", "a connection of the\n  platform's team", "a equipe da\nplataforma", "el equipo de la plataforma"])(
        "catches an internal term, even across lines: %j",
        (text) => {
            expect(internalTermsIn(text)).toHaveLength(1);
        }
    );
});
