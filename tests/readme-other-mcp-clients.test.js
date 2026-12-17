"use strict";

// Clients with no hooks adapter connect by the MCP server alone. Three of them fall back to SSE, or abort the
// run, with the config a person would write unprompted, and Khala answers 405 to SSE. What is proven here:
// each README has the section, its JSON cells parse, and each carries the field that avoids that trap.

const fs = require("fs");
const path = require("path");

const ROOT = path.join(__dirname, "..");
const MCP_URL = "https://console.khala.p4f.app/api/mcp";
const READMES = [
    { name: "README.md", title: "## Other MCP clients", anchor: "#other-mcp-clients", personal: "pick **Personal** access" },
    { name: "README.pt-BR.md", title: "## Outros clientes MCP", anchor: "#outros-clientes-mcp", personal: "escolha o acesso **Personal**" },
    { name: "README.es.md", title: "## Otros clientes MCP", anchor: "#otros-clientes-mcp", personal: "elige el acceso **Personal**" },
];

/** The section that starts at `title`, up to the next `## `. */
const sectionOf = (name, title) => {
    const text = fs.readFileSync(path.join(ROOT, name), "utf8");
    const start = text.indexOf(`${title}\n`);
    if (start < 0) throw new Error(`${name}: no "${title}"`);
    const end = text.indexOf("\n## ", start + title.length);
    return { text, section: text.slice(start, end < 0 ? undefined : end) };
};
/** The JSON in the first code span of the table row for `client`. */
const configOf = (section, client) => {
    const row = section.split("\n").find((line) => line.startsWith(`| ${client} |`));
    if (!row) throw new Error(`no row for ${client}`);
    return JSON.parse(/`(\{.*?\})`/.exec(row)[1]);
};

describe("the READMEs on MCP clients with no hooks adapter", () => {
    it.each(READMES)("$name links the section from the top and keeps the field each client needs", ({ name, title, anchor }) => {
        // Arrange
        const { text, section } = sectionOf(name, title);

        // Act
        const cline = configOf(section, "Cline");
        const opencode = configOf(section, "opencode");
        const muse = configOf(section, "Muse Code");
        const kiro = configOf(section, "Kiro");

        // Assert
        expect(text.slice(0, 2000)).toContain(`](${anchor})`);
        expect(cline).toEqual({ mcpServers: { khala: { type: "streamableHttp", url: MCP_URL } } });
        expect(opencode).toEqual({ mcp: { servers: { khala: { type: "remote", url: MCP_URL } } } });
        expect(muse).toEqual({ mcp_servers: { khala: { transport: "streamable_http", url: MCP_URL, mode: "optional" } } });
        // Without oauthScopes, Kiro asks for openid email profile and Khala refuses the authorization.
        expect(kiro).toEqual({ mcpServers: { khala: { url: MCP_URL, oauthScopes: ["mcp", "offline_access"] } } });
        // A Claude.ai URL ending in /sse picks the SSE transport.
        expect(section.split("\n").find((line) => line.startsWith("| Claude.ai"))).toContain("`/sse`");
    });

    it.each(READMES)("$name sends Devin web to Personal access and writes no key", ({ name, title, personal }) => {
        // Arrange
        const { section } = sectionOf(name, title);

        // Act
        const devin = section.split("\n").find((line) => line.startsWith("| Devin web |"));

        // Assert
        expect(devin).toContain(personal);
        expect(section).not.toMatch(/Authorization|Bearer|p4f_live_|KHALA_API_KEY/);
        // The Spanish README once said "em" (Portuguese) on the Kiro row.
        if (name === "README.es.md") expect(section).not.toMatch(/ em `/);
    });
});
