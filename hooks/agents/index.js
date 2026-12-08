"use strict";

// The adapters of the other coding agents, by their `--agent` name (see hooks/agent-io.js for the
// shape of one). Claude Code has none: its hooks.json runs the hooks directly.
module.exports = {
    antigravity: require("./antigravity"),
    codex: require("./codex"),
    copilot: require("./copilot"),
    devin: require("./devin"),
    grok: require("./grok"),
    "grok-tui": require("./grok-tui"),
    openclaw: require("./openclaw"),
};
