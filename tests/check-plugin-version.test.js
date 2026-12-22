"use strict";

// Tests of the plugin version check (rule 05, AAA). The promise: a PR that changes what the
// installed plugin executes only passes with a plugin.json version greater than the base's;
// otherwise `claude plugin update` delivers the change to nobody.

const check = require("../scripts/check-plugin-version");

function sink() {
    let text = "";
    return { write: (chunk) => (text += chunk), text: () => text };
}

/** A fake git: the diff and both manifests. */
function fakeGit({ files, head, base }) {
    return (args) => {
        if (args[0] === "diff") return `${files.join("\n")}\n`;
        if (args[1] === "HEAD:.claude-plugin/plugin.json") return JSON.stringify({ version: head });
        if (args[1] === "origin/main:.claude-plugin/plugin.json") return JSON.stringify({ version: base });
        throw new Error(`git inesperado: ${args.join(" ")}`);
    };
}

describe("check-plugin-version — what counts as the plugin", () => {
    it("hooks, commands, skills, manifests, types and the scripts the commands call", () => {
        // Arrange
        const files = [
            "hooks/session-bar.tsx",
            "commands/login.md",
            "skills/documentation/SKILL.md",
            ".claude-plugin/plugin.json",
            "types/index.d.ts",
            "scripts/device-login.js",
            "scripts/khala-share.js",
            "scripts/khala-audit.js",
            "scripts/khala-doc.js",
        ];

        // Act / Assert
        expect(check.pluginChanges(files)).toEqual(files);
    });

    it("the other agents' plugin manifests and hooks count too", () => {
        // Arrange
        const files = [".codex-plugin/hooks.json", ".cursor-plugin/plugin.json", ".devin-plugin/plugin.json", ".grok-plugin/hooks.json", "openclaw.plugin.json"];

        // Act / Assert
        expect(check.pluginChanges(files)).toEqual(files);
    });

    it("dev tooling, tests, CI and docs do not", () => {
        // Act
        const touched = check.pluginChanges(["scripts/check-plugin-version.js", "tests/x.test.js", ".github/workflows/ci.yml", "package.json", "README.md", "hooksfoo.js"]);

        // Assert
        expect(touched).toEqual([]);
    });
});

describe("check-plugin-version — comparing versions", () => {
    it("compares x.y.z numerically, not as text", () => {
        expect(check.isNewer("0.10.0", "0.9.9")).toBe(true);
        expect(check.isNewer("0.2.0", "0.1.0")).toBe(true);
        expect(check.isNewer("1.0.0", "0.99.99")).toBe(true);
        expect(check.isNewer("0.1.0", "0.1.0")).toBe(false);
        expect(check.isNewer("0.1.0", "0.2.0")).toBe(false);
    });

    it("an invalid version is never newer", () => {
        expect(check.isNewer("0.2", "0.1.0")).toBe(false);
        expect(check.isNewer("v0.2.0", "0.1.0")).toBe(false);
        expect(check.isNewer("0.2.0", null)).toBe(false);
        expect(check.parseVersion("1.2.3")).toEqual([1, 2, 3]);
    });
});

describe("check-plugin-version — verdict", () => {
    it("fails a plugin change that keeps the version, listing the files", () => {
        // Act
        const result = check.verdict({ files: ["hooks/session-bar.tsx", "web/x.ts"], headVersion: "0.1.0", baseVersion: "0.1.0" });

        // Assert
        expect(result.ok).toBe(false);
        expect(result.message).toContain("(0.1.0) must be greater than the base's (0.1.0)");
        expect(result.message).toContain("  - hooks/session-bar.tsx");
        expect(result.message).not.toContain("web/x.ts");
    });

    it("passes a plugin change with a higher version", () => {
        expect(check.verdict({ files: ["hooks/a.js"], headVersion: "0.2.0", baseVersion: "0.1.0" })).toEqual({ ok: true, message: "plugin 0.1.0 → 0.2.0" });
    });

    it("passes a PR that does not touch the plugin, with the version unchanged", () => {
        expect(check.verdict({ files: ["tests/x.test.js"], headVersion: "0.1.0", baseVersion: "0.1.0" }).ok).toBe(true);
    });

    it("fails a plugin change whose version is not x.y.z", () => {
        expect(check.verdict({ files: ["hooks/a.js"], headVersion: "two", baseVersion: "0.1.0" }).message).toContain('"two"');
    });
});

describe("check-plugin-version — run()", () => {
    it("asks git for the diff WITHOUT rename detection, so a hook moved out of hooks/ still counts", () => {
        // Arrange
        const calls = [];
        const git = (args) => {
            calls.push(args);
            // Without rename detection, the moved hook shows up as removed in hooks/ (and created elsewhere).
            if (args[0] === "diff") return "tests/read-gate.test.js\nhooks/read-gate.js\n";
            return JSON.stringify({ version: "0.1.0" });
        };

        // Act
        const code = check.run("origin/main", sink(), sink(), git);

        // Assert
        expect(calls[0]).toEqual(["diff", "--name-only", "--no-renames", "origin/main...HEAD"]);
        expect(code).toBe(1);
    });

    it("exit 1 with the reason on stderr when the plugin changed and the version did not", () => {
        // Arrange
        const out = sink();
        const errOut = sink();

        // Act
        const code = check.run("origin/main", out, errOut, fakeGit({ files: ["hooks/a.js"], head: "0.1.0", base: "0.1.0" }));

        // Assert
        expect(code).toBe(1);
        expect(errOut.text()).toContain("✗ the PR touches the installed plugin");
        expect(out.text()).toBe("");
    });

    it("exit 0 when the version went up", () => {
        const out = sink();
        expect(check.run("origin/main", out, sink(), fakeGit({ files: ["hooks/a.js"], head: "0.2.0", base: "0.1.0" }))).toBe(0);
        expect(out.text()).toBe("✓ plugin 0.1.0 → 0.2.0\n");
    });

    it("exit 2 without a base ref, or when git fails", () => {
        // Arrange
        const errOut = sink();
        const brokenGit = () => {
            throw new Error("unknown revision");
        };

        // Act / Assert
        expect(check.run(undefined, sink(), errOut)).toBe(2);
        expect(check.run("origin/main", sink(), errOut, brokenGit)).toBe(2);
        expect(errOut.text()).toContain("could not read git: unknown revision");
    });
});
