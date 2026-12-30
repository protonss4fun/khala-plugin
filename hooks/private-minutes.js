"use strict";

// THE MEETING MINUTES NEVER BECOME TEAM MEMORY, IN THIS CONVERSATION EITHER.
//
// The claude.ai connector of Khala also loads in Claude Code, and the server cannot tell the two
// apart. There, its minutes tools bring what was said in a meeting, or the minutes only that person
// may see, into a conversation the plugin would distill. So from the first call of one of these
// tools on, nothing of the session is distilled or sent. What came before still is.
//
// A subagent's call counts too: its answer comes back to the main conversation, and since where is
// not known, the whole stretch is left out.
//
// Native modules only (hooks/ has no node_modules).

const sessionSeen = require("./session-seen");
const { subagentTranscripts } = require("./distill-transcript");

// The plugin's own connection is left out: the API gives it neither what was said nor the minutes.
const OWN_SERVER = "mcp__plugin_khala_khala__";
const TOOL_NAME = /(^|__)(list_my_minutes|get_minutes_request|save_minutes|manage_my_minutes)$/;
// Session state kind that remembers a call an earlier part of the transcript already had.
const PRIVATE_KIND = "private-minutes";

/** Does this transcript line call one of the minutes tools? The names alone, in a text, do not count. */
function callsMinutes(line) {
    if (!line.includes("_minutes")) return false;
    try {
        const { content } = JSON.parse(line).message;
        return content.some((block) => block.type === "tool_use" && TOOL_NAME.test(block.name) && !block.name.startsWith(OWN_SERVER));
    } catch {
        return false; // broken line, or a message with no blocks
    }
}

/**
 * The part of a transcript that may be distilled: up to the first minutes call of the session. When a
 * subagent called one, nothing: where its answer entered the main conversation is not known.
 * @param {string} jsonl - the stretch not distilled yet
 * @param {{ sessionId: string, transcriptPath: string }} session
 * @param {{ seenOpts?: object, readdir?: Function }} [deps]
 * @returns {{ text: string, isCut: boolean }} `isCut`: something was left out
 */
function withoutMinutes(jsonl, { sessionId, transcriptPath }, deps = {}) {
    if (sessionSeen.loadCounts(sessionId, PRIVATE_KIND, deps.seenOpts || {}).called) return { text: "", isCut: true };
    // Every size is read here: a subagent too long for the list of files may have called one too.
    const subagents = subagentTranscripts(transcriptPath, { stat: () => ({ size: 0 }), ...(deps.readdir ? { readdir: deps.readdir } : {}) });
    if (subagents.some((text) => text.split("\n").some(callsMinutes))) return { text: "", isCut: true };
    const lines = jsonl.split("\n");
    const first = lines.findIndex(callsMinutes);
    return first === -1 ? { text: jsonl, isCut: false } : { text: lines.slice(0, first).join("\n"), isCut: true };
}

/** The part up to the call is done: what comes next in this session is never read. Before that, a retry needs it. */
function closeSession(sessionId, deps = {}) {
    sessionSeen.bumpCount(sessionId, PRIVATE_KIND, "called", { at: Date.now() }, deps.seenOpts || {});
}

module.exports = { withoutMinutes, closeSession };
