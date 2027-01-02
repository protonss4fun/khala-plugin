#!/usr/bin/env node
"use strict";

// ENTRY POINT OF THE KHALA HOOKS IN OTHER CODING AGENTS.
//
//   node hooks/agent-hook.js <hook> --agent <agent> [--event <Claude Code event>]
//
// `<hook>` is one of HOOKS below; `--agent` names the adapter (hooks/agents/), never guessed from
// the payload; `--event` says which Claude Code event the agent's event stands for, when the
// payload does not say it or says it under another name (error-recall answers PostToolUse and
// PostToolUseFailure differently).
//
// The hook runs exactly as under Claude Code: the payload is translated into a Claude Code event
// (agent-io.js), the hook writes its usual answer, and the answer is translated into the agent's
// format. `capture` and `usage` are the exceptions: they hand the event to agent-capture.js and
// agent-usage.js, which answer nothing.
//
// Like every Khala hook: silent without a credential, never throws, always exits 0.
//
// Native modules only (hooks/ has no node_modules).

const capture = require("./session-capture");
const agentIo = require("./agent-io");
const agentCapture = require("./agent-capture");
const agentIdle = require("./agent-idle");
const agentUsage = require("./agent-usage");
const { AGENT_ENV } = require("./client-version");
const ADAPTERS = require("./agents");

// Each hook, with the Claude Code event it answers when neither the command nor the payload says.
// `mainOnly`: the hook stays silent on a subagent's own UserPromptSubmit and Stop (`agent_id`,
// MAIN_ONLY_EVENTS); a real Copilot run fires no other main-session event for a subagent. Copilot fires
// UserPromptSubmit and Stop for subagents too, which Claude Code does not: the subagent already
// got its context at SubagentStart, and its Stop points at the parent's transcript, so a capture
// would send the parent's conversation again under the subagent's id.
const HOOKS = {
    "session-start": { module: "./session-start", event: "SessionStart" },
    "subagent-start": { module: "./subagent-start", event: "SubagentStart" },
    // Grok's TUI only: the session-start context, on the session's first tool call (start-context.js).
    "start-context": { module: "./start-context", event: "PostToolUse" },
    "prompt-context": { module: "./prompt-context", event: "UserPromptSubmit", mainOnly: true },
    "memory-answer": { module: "./memory-answer", event: "UserPromptSubmit", mainOnly: true },
    "read-gate": { module: "./read-gate", event: "PreToolUse" },
    "error-recall": { module: "./error-recall", event: "PostToolUseFailure" },
    "secret-alert": { module: "./secret-alert", event: "PostToolUse" },
    "mcp-freshness": { module: "./mcp-freshness", event: "PostToolUse" },
    // Keeps the test of an inferred link and sends its result when it runs (synapse-proof.js).
    "synapse-proof": { module: "./synapse-proof", event: "PostToolUse" },
    capture: { event: "Stop", mainOnly: true },
    usage: { event: "Stop", mainOnly: true },
};
// The events a subagent fires in Copilot and not in Claude Code. A subagent's model request
// (Codex's PostModelRequest) still counts toward the session's usage.
const MAIN_ONLY_EVENTS = new Set(["UserPromptSubmit", "Stop"]);

/** Does this hook stay silent on this event, a subagent's own UserPromptSubmit or Stop? */
function subagentSilences(hook, event) {
    return Boolean(HOOKS[hook].mainOnly && event.agent_id && MAIN_ONLY_EVENTS.has(event.hook_event_name));
}

// The hooks that hand the event over and answer nothing.
const HAND_OFF = {
    capture(event, adapter, env, deps) {
        // A credential first: without one, not even a worker is started.
        if (agentCapture.isEnabled(env) && capture.resolveAuth(env)) (deps.dispatch || agentCapture.dispatch)(event, adapter.name);
    },
    usage(event, adapter, env, deps) {
        (deps.usage || agentUsage.handle)(event, adapter, env);
    },
};

/**
 * The command line: the hook, `--agent` and `--event`.
 * @param {string[]} argv - the arguments after the script
 * @returns {{ hook?: string, agent?: string, event?: string }}
 */
function parseArgs(argv) {
    const args = {};
    for (let i = 0; i < argv.length; i += 1) {
        if (argv[i] === "--agent" || argv[i] === "--event") args[argv[i].slice(2)] = argv[(i += 1)];
        else if (!args.hook) args.hook = argv[i];
    }
    return args;
}

/** The adapter named by `--agent`, or null for a name it does not know. */
function adapterOf(name, adapters = ADAPTERS) {
    return typeof name === "string" && Object.prototype.hasOwnProperty.call(adapters, name) ? adapters[name] : null;
}

/** The last JSON line a hook wrote, parsed; null when it wrote none. */
function lastJson(text) {
    const lines = String(text || "").trim().split("\n").filter(Boolean);
    if (!lines.length) return null;
    try {
        return JSON.parse(lines[lines.length - 1]);
    } catch {
        return null;
    }
}

/**
 * Runs one hook for one agent.
 * @param {string[]} argv - the arguments after the script
 * @param {object} [env=process.env]
 * @param {{ write: Function }} [out=process.stdout]
 * @param {{ input?: string, adapters?: object, modules?: object, dispatch?: Function, usage?: Function }} [deps] -
 *   the payload, the adapters and the hook modules (tests)
 * @returns {Promise<object|null>} what was written (the agent's answer), or null
 */
async function run(argv, env = process.env, out = process.stdout, deps = {}) {
    try {
        const args = parseArgs(argv);
        const adapter = agentIdle.withHostIdle(adapterOf(args.agent, deps.adapters), env);
        if (!adapter || !HOOKS[args.hook]) return null;
        const raw = typeof deps.input === "string" ? deps.input : await capture.readStdin(process.stdin);
        const event = eventOf(raw, args, adapter, env);
        if (subagentSilences(args.hook, event)) return null;
        (deps.startTurn || agentIdle.startTurn)(event, adapter, { env });
        const handOff = Object.prototype.hasOwnProperty.call(HAND_OFF, args.hook) ? HAND_OFF[args.hook] : null;
        if (handOff) {
            handOff(event, adapter, env, deps);
            return null;
        }
        const answer = await answerOf(args.hook, event, adapter, env, deps);
        if (answer) out.write(`${JSON.stringify(answer)}\n`);
        return answer;
    } catch {
        return null; // Silence: the agent's session goes on as if the hook were not there.
    }
}

/** The agent's payload as the Claude Code event the hook reads. */
function eventOf(raw, args, adapter, env) {
    const normalized = agentIo.normalizeEvent(agentIo.parseMaybe(raw), adapter, { event: args.event, env });
    return { ...normalized, hook_event_name: normalized.hook_event_name || HOOKS[args.hook].event };
}

/** Runs the Claude Code hook on the event; its answer in the agent's format, or null. */
async function answerOf(hook, event, adapter, env, deps) {
    const module = (deps.modules && deps.modules[hook]) || require(HOOKS[hook].module);
    const sink = { data: "", write(text) { this.data += text; } };
    await module.run(env, sink, { input: JSON.stringify(event) });
    return agentIo.formatOutput(lastJson(sink.data), adapter, env);
}

/** The detached worker (capture or usage report): the event comes from the file the hook wrote. */
function runWorker(argv, env = process.env, deps = {}) {
    const args = parseArgs(argv);
    const adapter = agentIdle.withHostIdle(adapterOf(args.agent, deps.adapters), env);
    const given = agentCapture.readEventFile(env[agentCapture.EVENT_FILE_ENV], deps);
    if (!adapter || !given) return Promise.resolve(false);
    // The usage report keeps the real event: a SessionEnd sends the totals at once.
    if (args.hook === "usage") return (deps.report || agentUsage.report)(given, adapter, env);
    const event = agentIdle.turnEnd(given, env);
    const captureRun = deps.capture || agentCapture.run;
    const at = Date.now();
    const sent = Promise.resolve().then(() => captureRun(event, adapter, env));
    if (!adapter.idleMs) return sent;
    // An agent whose session's end may never come (agent-idle.js): this worker may stay to watch it,
    // even after a capture that failed.
    const follow = () => (deps.idle || agentIdle.follow)(event, adapter, env, { capture: captureRun, tmpDir: deps.tmpDir, at });
    return sent.then(
        async (result) => (await follow(), result),
        async () => (await follow(), false),
    );
}

/**
 * Names the agent for every API call of this run (client-version.js reads it), the hooks and the
 * workers they start, which inherit the environment.
 * @param {string[]} argv - the arguments after the script
 * @param {object} [env=process.env]
 */
function exportAgent(argv, env = process.env) {
    const { agent } = parseArgs(argv);
    if (agent) env[AGENT_ENV] = agent;
}

module.exports = { run, runWorker, parseArgs, adapterOf, lastJson, exportAgent, HOOKS };

if (require.main === module) {
    const argv = process.argv.slice(2);
    exportAgent(argv);
    if (process.env[agentCapture.WORKER_ENV] === "1") {
        // The worker inherits the credential the hook already resolved.
        runWorker(argv).catch(() => undefined);
    } else {
        // The agents do not load the repository's .env for hooks either: the same fallback chain.
        capture.loadEnvFallback(process.env);
        run(argv).catch(() => undefined);
    }
}
