"use strict";

// Tests of the MCP server (rule 05, AAA). They cover the registration of the 6 tools, the
// JSON-RPC dispatch (initialize, ping, tools/list, tools/call and the errors) and the line-based
// stdio transport. The last block starts the real server in a folder WITHOUT node_modules, the way
// the installed plugin runs, which is what broke when the server depended on the MCP SDK.

jest.mock("../mcp/tools", () => ({
    createTools: jest.fn(() => ({
        search_memory: jest.fn(async (args) => ({ content: [{ type: "text", text: `busca: ${args.query}` }] })),
        get_context: jest.fn(),
        list_observations: jest.fn(),
        memory_cost: jest.fn(),
        dev_status: jest.fn(),
        list_projects: jest.fn(),
    })),
}));

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawn } = require("node:child_process");
const { PassThrough } = require("node:stream");

const { createTools } = require("../mcp/tools");
const { buildServer, serve, SUPPORTED_PROTOCOL_VERSIONS } = require("../mcp/server");

const ALL_TOOLS = ["dev_status", "get_context", "list_observations", "list_projects", "memory_cost", "search_memory"];
const request = (id, method, params) => ({ jsonrpc: "2.0", id, method, params });

beforeEach(() => {
    createTools.mockClear();
});

describe("mcp/server buildServer", () => {
    it("forwards the given deps to createTools", () => {
        // Arrange
        const deps = { env: { KHALA_API_KEY: "p4f_live_x" }, fetchImpl: jest.fn() };

        // Act
        buildServer(deps);

        // Assert
        expect(createTools).toHaveBeenCalledWith(deps);
    });

    it("declares the consumption and management tools, each with a handler from createTools", () => {
        // Arrange & Act
        const server = buildServer();

        // Assert
        expect(server.tools.map((t) => t.name).sort()).toEqual(ALL_TOOLS);
        for (const name of ALL_TOOLS) expect(typeof server.handlers[name]).toBe("function");
    });

    it("marks ONLY the management tools as admin-only", () => {
        // Arrange
        const byName = Object.fromEntries(buildServer().tools.map((t) => [t.name, t]));

        // Assert: the query tools are the product for the ordinary developer; advertising them as
        // admin-only would keep the agent from even trying the team's memory.
        for (const name of ["list_observations", "memory_cost", "dev_status", "list_projects"]) {
            expect(byName[name].description).toMatch(/Admin-only/i);
        }
        for (const name of ["search_memory", "get_context"]) {
            expect(byName[name].description).not.toMatch(/Admin-only/i);
            expect(byName[name].inputSchema.required).toEqual(["query"]);
        }
    });

    it("does not declare token_savings and describes cost with measured facts only", () => {
        // Arrange
        const byName = Object.fromEntries(buildServer().tools.map((t) => [t.name, t]));

        // Assert: the benchmarks showed there is no saving, so no tool may promise one.
        expect(byName.token_savings).toBeUndefined();
        for (const name of ["memory_cost", "dev_status"]) {
            expect(`${byName[name].title} ${byName[name].description}`).not.toMatch(/saving|saved/i);
        }
        expect(byName.memory_cost.description).toMatch(/injected context/);
        expect(byName.memory_cost.description).toMatch(/latency/);
    });
});

describe("mcp/server handle", () => {
    it("initialize echoes a supported protocol version and announces the tools capability", async () => {
        // Arrange
        const server = buildServer();

        // Act
        const res = await server.handle(request(1, "initialize", { protocolVersion: "2025-06-18" }));

        // Assert
        expect(res).toEqual({
            jsonrpc: "2.0",
            id: 1,
            result: {
                protocolVersion: "2025-06-18",
                capabilities: { tools: { listChanged: false } },
                serverInfo: { name: "khala-admin", version: require("../.claude-plugin/plugin.json").version },
            },
        });
    });

    it("initialize answers the newest version when the client asks for one it does not know", async () => {
        // Arrange
        const server = buildServer();

        // Act
        const res = await server.handle(request(1, "initialize", { protocolVersion: "1999-01-01" }));

        // Assert
        expect(res.result.protocolVersion).toBe(SUPPORTED_PROTOCOL_VERSIONS[0]);
    });

    it("tools/list returns every tool with its JSON Schema", async () => {
        // Arrange
        const server = buildServer();

        // Act
        const res = await server.handle(request(2, "tools/list"));

        // Assert
        expect(res.result.tools.map((t) => t.name).sort()).toEqual(ALL_TOOLS);
        for (const tool of res.result.tools) expect(tool.inputSchema.type).toBe("object");
    });

    it("tools/call runs the handler with the arguments and returns its result", async () => {
        // Arrange
        const server = buildServer();

        // Act
        const res = await server.handle(
            request(3, "tools/call", { name: "search_memory", arguments: { query: "login", limit: 5 } })
        );

        // Assert
        expect(server.handlers.search_memory).toHaveBeenCalledWith({ query: "login", limit: 5 });
        expect(res.result).toEqual({ content: [{ type: "text", text: "busca: login" }] });
    });

    it("tools/call without a required argument is invalid params and does not call the handler", async () => {
        // Arrange
        const server = buildServer();

        // Act
        const res = await server.handle(request(4, "tools/call", { name: "search_memory", arguments: {} }));

        // Assert
        expect(res.error).toEqual({ code: -32602, message: "Missing arguments: query" });
        expect(server.handlers.search_memory).not.toHaveBeenCalled();
    });

    it("params: null is invalid params on tools/call and still initializes", async () => {
        // Arrange
        const server = buildServer();

        // Act
        const call = await server.handle(request(10, "tools/call", null));
        const init = await server.handle(request(11, "initialize", null));

        // Assert
        expect(call.error.code).toBe(-32602);
        expect(init.result.protocolVersion).toBe(SUPPORTED_PROTOCOL_VERSIONS[0]);
    });

    it("tools/call of an unknown tool is invalid params", async () => {
        // Arrange
        const server = buildServer();

        // Act
        const res = await server.handle(request(5, "tools/call", { name: "token_savings" }));

        // Assert
        expect(res.error.code).toBe(-32602);
    });

    it("ping answers an empty result and an unknown method is method-not-found", async () => {
        // Arrange
        const server = buildServer();

        // Act
        const ping = await server.handle(request(6, "ping"));
        const unknown = await server.handle(request(7, "resources/list"));

        // Assert
        expect(ping.result).toEqual({});
        expect(unknown.error.code).toBe(-32601);
    });

    it("a notification gets no answer and a malformed message is invalid request", async () => {
        // Arrange
        const server = buildServer();

        // Act
        const notification = await server.handle({ jsonrpc: "2.0", method: "notifications/initialized" });
        const malformed = await server.handle({ id: 8, method: "ping" });

        // Assert
        expect(notification).toBeNull();
        expect(malformed.error).toEqual({ code: -32600, message: "Invalid JSON-RPC message" });
    });
});

describe("mcp/server serve (stdio, one message per line)", () => {
    function run(lines, server = buildServer()) {
        const input = new PassThrough();
        const output = new PassThrough();
        const log = jest.fn();
        const chunks = [];
        output.on("data", (c) => chunks.push(c.toString()));
        const done = serve(server, { input, output, log });
        input.end(lines.join("\n") + "\n");
        return done.then(() => ({
            responses: chunks.join("").split("\n").filter(Boolean).map((l) => JSON.parse(l)),
            log,
        }));
    }

    it("answers each request on its own line and skips notifications", async () => {
        // Arrange
        const lines = [
            JSON.stringify(request(1, "initialize", { protocolVersion: "2025-06-18" })),
            JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }),
            JSON.stringify(request(2, "tools/list")),
        ];

        // Act
        const { responses } = await run(lines);

        // Assert
        expect(responses.map((r) => r.id).sort()).toEqual([1, 2]);
    });

    it("answers a line that is not JSON with a parse error", async () => {
        // Arrange & Act
        const { responses } = await run(["{nao-e-json"]);

        // Assert
        expect(responses).toEqual([{ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Invalid JSON" } }]);
    });

    it("turns a handler that throws into an internal error, logged to stderr without the arguments", async () => {
        // Arrange
        const server = buildServer();
        server.handlers.search_memory.mockRejectedValueOnce(new Error("boom"));
        const line = JSON.stringify(
            request(9, "tools/call", { name: "search_memory", arguments: { query: "x", apiKey: "p4f_live_secret" } })
        );

        // Act
        const { responses, log } = await run([line], server);

        // Assert
        expect(responses[0].error).toEqual({ code: -32603, message: "Internal error in the MCP server" });
        expect(log).toHaveBeenCalledWith("[khala-mcp] error in tools/call: boom");
        expect(JSON.stringify(log.mock.calls)).not.toContain("p4f_live_secret");
    });
});

describe("mcp/server as the installed plugin runs it (no node_modules)", () => {
    const ROOT = path.resolve(__dirname, "..");

    /** Copies only what the installed plugin executes into a temp folder without node_modules. */
    function installedCopy() {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), "khala-plugin-"));
        fs.cpSync(path.join(ROOT, "mcp"), path.join(dir, "mcp"), { recursive: true });
        fs.cpSync(path.join(ROOT, "hooks"), path.join(dir, "hooks"), { recursive: true });
        return dir;
    }

    it("starts and lists the 6 tools over stdio", async () => {
        // Arrange
        const dir = installedCopy();
        const child = spawn(process.execPath, [path.join(dir, "mcp/server.js")], {
            cwd: dir,
            env: { PATH: process.env.PATH, HOME: dir, CLAUDE_PLUGIN_ROOT: dir },
        });
        let stdout = "";
        let stderr = "";
        child.stdout.on("data", (c) => (stdout += c));
        child.stderr.on("data", (c) => (stderr += c));
        const exited = new Promise((resolve) => child.on("close", resolve));

        // Act
        child.stdin.end(
            [
                JSON.stringify(request(1, "initialize", { protocolVersion: "2025-06-18" })),
                JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }),
                JSON.stringify(request(2, "tools/list")),
            ].join("\n") + "\n"
        );
        const code = await exited;
        fs.rmSync(dir, { recursive: true, force: true });

        // Assert
        expect(stderr).toBe("");
        expect(code).toBe(0);
        const responses = stdout.split("\n").filter(Boolean).map((l) => JSON.parse(l));
        const list = responses.find((r) => r.id === 2);
        expect(list.result.tools.map((t) => t.name).sort()).toEqual(ALL_TOOLS);
    });
});
