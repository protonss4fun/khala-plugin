"use strict";

const fs = require("node:fs");
const path = require("node:path");

const { DEFAULT_URL } = require("../hooks/default-url");

describe("plugin default URL", () => {
    it("points at the production API over HTTPS, under the portal's /api rewrite", () => {
        // Arrange
        const url = new URL(DEFAULT_URL);

        // Act + Assert
        expect(url.protocol).toBe("https:");
        expect(url.host).toBe("console.khala.p4f.app");
        expect(url.pathname).toBe("/api");
    });

    it("is the same value in hooks/connect.ts, which cannot import the CommonJS module", () => {
        // Arrange
        const source = fs.readFileSync(path.join(__dirname, "../hooks/connect.ts"), "utf8");

        // Act
        const match = /export const DEFAULT_URL = '([^']+)'/.exec(source);

        // Assert
        expect(match).not.toBeNull();
        expect(match[1]).toBe(DEFAULT_URL);
    });

    it("is the base of the remote MCP server's URL, so the tools reach the same API as the hooks", () => {
        // Arrange
        const manifest = JSON.parse(fs.readFileSync(path.join(__dirname, "..", ".claude-plugin", "plugin.json"), "utf8"));

        // Act
        const urls = Object.values(manifest.mcpServers).map((server) => server.url);

        // Assert
        expect(urls).toEqual([`${DEFAULT_URL}/mcp`]);
    });

    it("no plugin module hardcodes the local stack outside comments", () => {
        // Arrange
        const root = path.join(__dirname, "..");
        const dirs = ["hooks"];
        const files = [
            ...dirs.flatMap((dir) =>
                fs
                    .readdirSync(path.join(root, dir))
                    .filter((name) => /\.(js|ts|tsx)$/.test(name) && !/\.test\./.test(name))
                    .map((name) => path.join(dir, name))
            ),
            "scripts/device-login.js",
            "scripts/khala-share.js",
        ];
        const isComment = (line) => /^\s*(\/\/|\/?\*)/.test(line);

        // Act
        const offenders = files.filter((file) =>
            fs
                .readFileSync(path.join(root, file), "utf8")
                .split("\n")
                .some((line) => !isComment(line) && /localhost:5001/.test(line))
        );

        // Assert
        expect(files.length).toBeGreaterThan(10);
        expect(offenders).toEqual([]);
    });
});
