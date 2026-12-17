"use strict";

// Khala's MCP server takes OAuth (khala#208). The READMEs once told Copilot and Zed users it did
// not and had them write the key into a config file. What is proven here: no README says that again,
// and the Copilot and Zed sections lead with the sign-in, keeping the key as the alternative.

const fs = require("fs");
const path = require("path");

const ROOT = path.join(__dirname, "..");
const read = (name) => fs.readFileSync(path.join(ROOT, name), "utf8");
/** The text of the `## ` section whose title contains `title`, up to the next `## `. */
const section = (name, title) => {
    const parts = read(name).split(/^(?=## )/m);
    const found = parts.find((part) => part.split("\n", 1)[0].includes(title));
    if (!found) throw new Error(`${name}: no section with "${title}"`);
    return found;
};
const flat = (text) => text.replace(/\s+/g, " ");

const READMES = [
    { name: "README.md", copilot: "GitHub Copilot", zed: "Zed", revoke: "Revoke access", denial: /does not offer (an )?OAuth|`\/mcp` does not offer/, prefer: "If you prefer the key" },
    { name: "README.pt-BR.md", copilot: "GitHub Copilot", zed: "Zed", revoke: "Revogar acesso", denial: /não oferece (login )?OAuth|`\/mcp` do Khala não oferece/, prefer: "Se preferir a chave" },
    { name: "README.es.md", copilot: "GitHub Copilot", zed: "Zed", revoke: "Revocar el acceso", denial: /no ofrece (login )?OAuth|`\/mcp` de Khala no ofrece/, prefer: "Si prefieres la clave" },
];
const MCP_URL = "https://console.khala.p4f.app/api/mcp";

describe("the READMEs on the MCP OAuth sign-in", () => {
    it.each(READMES)("$name never says Khala's MCP has no OAuth", ({ name, denial }) => {
        // Arrange
        const text = flat(read(name));

        // Act
        const match = denial.exec(text);

        // Assert
        expect(match).toBeNull();
    });

    it.each(READMES)("$name: Copilot adds the server with no key and signs in with /mcp auth", ({ name, copilot, prefer }) => {
        // Arrange
        const text = flat(section(name, copilot));

        // Act
        const add = text.indexOf(`copilot mcp add --transport http khala ${MCP_URL}`);
        const auth = text.indexOf("/mcp auth khala");
        const key = text.indexOf(prefer);

        // Assert: the sign-in comes first, the key after it as the alternative.
        expect(add).toBeGreaterThan(-1);
        expect(auth).toBeGreaterThan(add);
        expect(key).toBeGreaterThan(auth);
    });

    it.each(READMES)("$name: Zed's first config has only the URL, and the key comes after it", ({ name, zed, prefer }) => {
        // Arrange
        const text = section(name, zed);

        // Act
        const blocks = [...text.matchAll(/```json\n([\s\S]*?)```/g)].map(([, body]) => JSON.parse(body));
        const authenticate = text.indexOf("Authenticate");
        const key = text.indexOf(prefer);

        // Assert
        expect(blocks[0]).toEqual({ context_servers: { khala: { url: MCP_URL } } });
        expect(blocks[1].context_servers.khala.headers).toHaveProperty("Authorization");
        expect(authenticate).toBeGreaterThan(-1);
        expect(key).toBeGreaterThan(authenticate);
    });

    it.each(READMES)("$name: revoking access says where an OAuth connection is revoked", ({ name, revoke }) => {
        // Arrange
        const text = flat(section(name, revoke));

        // Act
        const where = text.indexOf("(`/install`)");

        // Assert: the OAuth connection is not an API key, so the section points to its own screen.
        expect(where).toBeGreaterThan(text.indexOf("`/api-keys`"));
        expect(text.indexOf("`/api-keys`")).toBeGreaterThan(-1);
    });

    it("fails when a section is missing, instead of passing on nothing", () => {
        // Arrange
        const missing = () => section("README.md", "Use it in Nowhere");

        // Act / Assert
        expect(missing).toThrow('no section with "Use it in Nowhere"');
    });
});
