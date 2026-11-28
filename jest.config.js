"use strict";

module.exports = {
    testEnvironment: "node",
    testMatch: ["**/tests/**/*.test.js"],
    testPathIgnorePatterns: ["/node_modules/"],
    collectCoverageFrom: ["hooks/**/*.js", "mcp/**/*.js", "scripts/**/*.js"],
    coverageThreshold: {
        global: { lines: 90, functions: 90, statements: 90, branches: 80 },
    },
    // Hooks write bar state and the machine credential under ~/.khala; tests use a temp dir.
    setupFilesAfterEnv: ["<rootDir>/tests/setup-env.js"],
    testTimeout: 10000,
    clearMocks: true,
};
