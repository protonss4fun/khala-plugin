"use strict";

const fs = require("fs");
const path = require("path");

// The repository IS the plugin (`source: "./"` in the marketplace). These guards check, without
// the CLI, what `claude plugin validate .` and the plugin directory's checklist ask for.
const ROOT = path.join(__dirname, "..");
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), "utf8");

describe("plugin compliance", () => {
    it("keeps CLAUDE.md out of the plugin root — there it never loads for whoever installs", () => {
        expect(fs.existsSync(path.join(ROOT, "CLAUDE.md"))).toBe(false);
    });

    it("the README tells how to install the plugin from its marketplace", () => {
        const plugin = JSON.parse(read(".claude-plugin/plugin.json"));
        expect(read("README.md")).toContain(`/plugin install ${plugin.name} --marketplace protonss4fun/khala-plugin`);
    });

    it("the CI lints and tests every part of the plugin", () => {
        const ci = read(".github/workflows/ci.yml");
        const scripts = JSON.parse(read("package.json")).scripts;
        expect(ci).toContain("npm run lint:ci");
        expect(ci).toContain("npm run test:coverage");
        expect(ci).toContain("claude plugin validate --strict .");
        expect(ci).toContain("claude plugin test .");
        expect(scripts["lint:ci"]).toMatch(/eslint scripts tests .*--max-warnings/);
        expect(scripts["lint:ci"]).toMatch(/eslint hooks .*--max-warnings/);
        expect(fs.existsSync(path.join(ROOT, "hooks", ".eslintrc.json"))).toBe(true);
    });

    it("the MCP server is remote: the API's /mcp over https, authenticated by the login", () => {
        // 0.7.0: the server runs in the Khala API, not on the user's machine. Nothing to start, no
        // process env to pass. 0.7.2: the helper sends the `/khala:login` key as a bearer token.
        // 0.7.3: no plugin options, so no static header.
        const { mcpServers } = JSON.parse(read(".claude-plugin/plugin.json"));
        const servers = Object.values(mcpServers);
        expect(servers).toHaveLength(1);
        const [server] = servers;
        expect(server).toEqual({
            type: "http",
            url: "https://console.khala.p4f.app/api/mcp",
            headersHelper: 'node "${CLAUDE_PLUGIN_ROOT}/hooks/mcp-headers.js"',
        });
        expect(fs.existsSync(path.join(ROOT, "mcp"))).toBe(false);
    });

    it("declares no plugin options: installing never asks for a key", () => {
        // 0.7.3: an option, even an optional one, opens a configuration screen on install. The key
        // comes from `/khala:login`, so the manifest declares none and references none.
        const raw = read(".claude-plugin/plugin.json");
        expect(JSON.parse(raw)).not.toHaveProperty("userConfig");
        expect(raw).not.toContain("${user_config.");
    });

    it("is MIT everywhere: the LICENSE file and every manifest agree", () => {
        // The plugin directory refuses a plugin without a license, and a manifest that says
        // something else would contradict the LICENSE file.
        expect(read("LICENSE")).toMatch(/^MIT License/);
        for (const manifest of [".claude-plugin/plugin.json", "package.json"]) {
            expect(JSON.parse(read(manifest)).license).toBe("MIT");
        }
    });

    it("points homepage and repository at the public repository", () => {
        const plugin = JSON.parse(read(".claude-plugin/plugin.json"));
        expect(plugin.homepage).toBe("https://github.com/protonss4fun/khala-plugin");
        expect(plugin.repository).toBe("https://github.com/protonss4fun/khala-plugin");
    });

    it("points to the privacy policy, and only the manifest carries it", () => {
        // Required because the MCP server is remote: without it, `claude plugin validate` reports
        // PRIVACY_URL_MISSING. In marketplace.json the field is unknown, and `--strict` fails.
        const { privacyPolicyUrl } = JSON.parse(read(".claude-plugin/plugin.json"));
        expect(privacyPolicyUrl).toBe("https://console.khala.p4f.app/privacy/");
        const market = JSON.parse(read(".claude-plugin/marketplace.json"));
        expect(market.privacyPolicyUrl).toBeUndefined();
        expect(market.plugins.every((p) => p.privacyPolicyUrl === undefined)).toBe(true);
    });

    it.each([
        ["README.md", "https://console.khala.p4f.app/privacy/"],
        ["README.pt-BR.md", "https://console.khala.p4f.app/privacidade/"],
    ])("%s links the privacy policy in its own language", (readme, url) => {
        // The manifest takes a single URL, so only the README can send pt-BR readers to their page.
        expect(read(readme)).toContain(`](${url})`);
    });

    it("README.es.md links the English privacy policy, saying so: the console has no Spanish page", () => {
        expect(read("README.es.md")).toContain("](https://console.khala.p4f.app/privacy/) (en inglés)");
    });

    it("each README links the other two languages", () => {
        const links = { "README.md": "en", "README.pt-BR.md": "pt-BR", "README.es.md": "es" };
        for (const [readme, own] of Object.entries(links)) {
            const others = Object.keys(links).filter((other) => links[other] !== own);
            for (const other of others) expect(`${readme} → ${read(readme).includes(`](${other})`)}`).toBe(`${readme} → true`);
        }
    });

    it("the README is long enough for the plugin directory (40+ words)", () => {
        expect(read("README.md").split(/\s+/).filter(Boolean).length).toBeGreaterThanOrEqual(40);
    });

    it("the icon points to a PNG inside the plugin, and only the manifest carries it", () => {
        // 16/11/2026: `icon` is read by Anthropic's plugin directory. A path outside the plugin (or
        // a missing file) breaks the listing; in marketplace.json the field is unknown.
        const { icon } = JSON.parse(read(".claude-plugin/plugin.json"));
        expect(icon).toMatch(/^\.\/.+\.png$/);
        const file = path.join(ROOT, icon);
        expect(file.startsWith(ROOT + path.sep)).toBe(true);
        const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
        expect(fs.readFileSync(file).subarray(0, 8).equals(PNG_SIGNATURE)).toBe(true);
        const market = JSON.parse(read(".claude-plugin/marketplace.json"));
        expect(market.plugins.every((p) => p.icon === undefined)).toBe(true);
    });

    it("the marketplace lists the plugin by the same name the manifest declares", () => {
        const plugin = JSON.parse(read(".claude-plugin/plugin.json"));
        const market = JSON.parse(read(".claude-plugin/marketplace.json"));
        expect(market.plugins.map((p) => p.name)).toContain(plugin.name);
    });

    it("the marketplace advertises the version the manifest declares", () => {
        const plugin = JSON.parse(read(".claude-plugin/plugin.json"));
        const market = JSON.parse(read(".claude-plugin/marketplace.json"));
        expect(market.plugins.find((p) => p.name === plugin.name).version).toBe(plugin.version);
    });

    it("the CI makes every PR that touches the installed plugin raise its version — or `plugin update` delivers nothing", () => {
        const ci = read(".github/workflows/ci.yml");
        expect(ci).toContain("plugin-version:");
        expect(ci).toContain("fetch-depth: 0");
        expect(ci).toContain('node scripts/check-plugin-version.js "origin/$BASE_REF"');
        expect(ci).toContain("BASE_REF: ${{ github.base_ref }}");
    });
});
