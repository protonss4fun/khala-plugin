"use strict";

// THE START CONTEXT ON THE FIRST TOOL CALL — for agents that drop SessionStart's context.
//
// Grok's TUI runs the session-start hook but gives the model none of its `additionalContext`: a
// SessionStart only shows its `systemMessage`, to the person. It does take context on PostToolUse.
// Session start keeps the exact text it gave (session-context.js, the same file the subagents read),
// and this hook hands it to the model once per session, with the session's first tool call: the
// model gets the team's memory after one step instead of never.
//
// Run through agent-hook.js only (`start-context --agent grok-tui`); Claude Code needs none of it.
// Silent without a key, with nothing recorded, after the first call of a session, or when
// KHALA_START_CONTEXT=0. Never throws.

const { isInsideDistill } = require("./session-capture");
const sessionContext = require("./session-context");
const sessionSeen = require("./session-seen");

const EVENT_NAME = "PostToolUse";
// The per-session claim: the first call that counts 1 gives the context, any other stays silent.
const KIND = "start-context";

/** Is the hook turned off on this machine (`KHALA_START_CONTEXT=0`)? */
function isDisabled(env) {
    return String(env.KHALA_START_CONTEXT || "").trim() === "0";
}

/** Silent inside the distiller, when turned off, or without a key (session start kept nothing then). */
function isSilenced(env) {
    return isInsideDistill(env) || isDisabled(env) || !env.KHALA_API_KEY;
}

/** The event; a missing or invalid input becomes `{}`. */
function parseEvent(raw) {
    try {
        return JSON.parse(raw || "{}") || {};
    } catch {
        return {};
    }
}

/**
 * Entry point: on the session's first tool call, prints what session start gave the model.
 * @param {object} [env=process.env]
 * @param {{ write: Function }} [out=process.stdout]
 * @param {{ input?: string, contextStore?: { loadSessionContext: Function }, seenOpts?: object }} [deps]
 * @returns {Promise<void>}
 */
async function run(env = process.env, out = process.stdout, deps = {}) {
    if (isSilenced(env)) return;
    try {
        const event = parseEvent(deps.input);
        // A subagent's call (`agent_id`) never takes the main session's turn.
        if (!event.session_id || event.agent_id) return;
        const text = (deps.contextStore || sessionContext).loadSessionContext(event.session_id);
        if (!text) return;
        // Claimed under a lock: parallel calls of the first step give it once.
        if (sessionSeen.bumpCount(event.session_id, KIND, "given", {}, deps.seenOpts || {}) !== 1) return;
        out.write(`${JSON.stringify({ hookSpecificOutput: { hookEventName: EVENT_NAME, additionalContext: text } })}\n`);
    } catch {
        // Silence: the tool's result goes on as it came.
    }
}

module.exports = { run, isDisabled, KIND };
