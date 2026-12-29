#!/usr/bin/env node
"use strict";

// Claude Code SubagentStart hook — hands each subagent the memory the session got at its start.
//
// SessionStart's `additionalContext` reaches only the main conversation, never a subagent: an
// Explore or general-purpose agent would start blind and reread files to learn what the team
// already recorded. Session start records the text it gave the model (`session-context.js`), without
// the reminder to ask about a document (a subagent has no person to ask); this hook gives the subagent
// that text. No request to the API, so spawning a subagent never waits on the network, and the
// subagent never gets more than the session got.
//
// Principles (same as every Khala hook):
//   - FAILS SILENTLY: no key, nothing recorded, unreadable event → prints nothing and exits 0.
//   - Nothing for the person: no `systemMessage`; the summary was already shown at session start.
//   - `KHALA_SUBAGENT_CONTEXT=0` turns it off on the machine.

const envFallback = require("./env-fallback");
const { isInsideDistill, readStdin } = require("./session-capture");
const sessionContext = require("./session-context");

const EVENT_NAME = "SubagentStart";

/** The Claude Code event; a missing or invalid input becomes `{}`. */
function parseEvent(raw) {
    try {
        return JSON.parse(raw || "{}") || {};
    } catch {
        return {};
    }
}

/** Is the hook turned off on this machine (`KHALA_SUBAGENT_CONTEXT=0`)? */
function isDisabled(env) {
    return String(env.KHALA_SUBAGENT_CONTEXT || "").trim() === "0";
}

/**
 * The hook's JSON output for a subagent, or `null` when there is nothing to give it.
 * @param {string} additionalContext - what the model got at session start
 * @returns {(object|null)}
 */
function subagentOutput(additionalContext) {
    if (!additionalContext) return null;
    return { hookSpecificOutput: { hookEventName: EVENT_NAME, additionalContext } };
}

/**
 * Entry point: reads the event and prints what the session's model got at its start. Any
 * exception is swallowed — spawning a subagent never breaks.
 * @param {object} [env=process.env]
 * @param {{ write: Function }} [out=process.stdout]
 * @param {{ input?: string, contextStore?: { loadSessionContext: Function } }} [deps]
 * @returns {Promise<void>}
 */
async function run(env = process.env, out = process.stdout, deps = {}) {
    // Without a key session start recorded nothing for this account: stay silent like it.
    if (isInsideDistill(env) || isDisabled(env) || !env.KHALA_API_KEY) return;
    try {
        const event = parseEvent(deps.input);
        const store = deps.contextStore || sessionContext;
        const output = subagentOutput(store.loadSessionContext(event.session_id));
        if (output) out.write(`${JSON.stringify(output)}\n`);
    } catch {
        // Fail silently — NEVER break a subagent's start.
    }
}

module.exports = { run, subagentOutput, isDisabled };

// Direct execution (Claude Code runs `node hooks/subagent-start.js`).
if (require.main === module) {
    // Claude Code does NOT load .env for hooks: the credential comes from the fallback chain.
    envFallback.loadEnvFallback(process.env);
    const input = process.stdin.isTTY ? Promise.resolve("") : readStdin(process.stdin);
    input
        .then((input) => run(process.env, process.stdout, { input }))
        .catch(() => undefined);
}
