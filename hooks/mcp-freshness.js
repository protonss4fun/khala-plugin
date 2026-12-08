#!/usr/bin/env node
"use strict";

// FRESHNESS ON THE MCP TOOLS (PostToolUse on `search_memory` and `get_context`).
//
// The model finds most of the memory through the MCP tools, and those are served by the Khala API,
// which cannot see this machine's files. So the check runs here, after the tool answered: a fact
// of THIS project that cites a file changed after it was written (or a file that vanished) is
// taken out of the answer, with the same yardstick as session start and the memory answer
// (`freshness.js`). The model is told how many facts were left out and why.
//
// What is NOT judged, and passes as served:
//   - code and doc snippets, and facts that cite no file (`unverifiable`): there is nothing to
//     compare. Session start keeps those out of its digest, but here the model asked for them;
//   - facts of another project: their files are not under this root;
//   - anything, when the session was opened below the repository root: the facts' paths may be
//     relative to the repository, and a file read from the wrong root would look vanished.
//
// Native modules only. Never throws: any doubt leaves the tool's answer as it came.

const fs = require("fs");
const path = require("path");
const capture = require("./session-capture");
const files = require("./session-files");
const { checkFreshness, STALE } = require("./freshness");

// The Khala query tools: from the plugin (`plugin_khala_khala`) or a server named `khala`.
const TOOL_PATTERN = /^mcp__(?:plugin_khala_)?khala__(search_memory|get_context)$/;
// The separator the API puts between the blocks of `get_context` (composeContextBlock).
const BLOCK_SEPARATOR = "\n\n---\n\n";
// Same estimate as the API (CHARS_PER_TOKEN), so `contextTokens` stays comparable.
const CHARS_PER_TOKEN = 4;

/** The tool's answer as text: Claude Code hands it as content blocks, an object or a string. */
function responseText(response) {
    if (typeof response === "string") return response;
    const blocks = Array.isArray(response) ? response : response && Array.isArray(response.content) ? response.content : null;
    if (!blocks) return null;
    const textBlocks = blocks.filter((block) => block && block.type === "text" && typeof block.text === "string");
    return textBlocks.length === 1 ? textBlocks[0].text : null;
}

/** The same answer with its text replaced, in the shape it came in. */
function withText(response, text) {
    if (typeof response === "string") return text;
    const swap = (blocks) => blocks.map((block) => (block && block.type === "text" ? { ...block, text } : block));
    if (Array.isArray(response)) return swap(response);
    return { ...response, content: swap(response.content) };
}

/** Is this item a fact of the project whose files changed after it was written? */
function isStale(item, { projectId, root, stat }) {
    if (!item || item.projectId !== projectId) return false;
    return checkFreshness(item, { root, stat }) === STALE;
}

/**
 * The rewritten answer: `notice` first, since an agent that cuts a long tool answer (Devin, at about
 * 10,000 characters) keeps its beginning; the hook's fields win over the server's of the same name.
 */
function withNoticeFirst(notice, result, fields) {
    return { ...notice, ...result, ...fields, ...notice };
}

function notice(count) {
    return (
        `${count} memory fact(s) left out: files they cite changed on this machine after they were written. ` +
        "Read the current files instead of trusting what memory said about them."
    );
}

/** `search_memory`: drops the stale facts from `data`. `null` when nothing changes. */
function filterSearch(result, options) {
    if (!result || !Array.isArray(result.data)) return null;
    const kept = result.data.filter((item) => !isStale(item, options));
    const omitted = result.data.length - kept.length;
    if (omitted === 0) return null;
    const pagination = result.pagination ? { ...result.pagination, count: kept.length } : result.pagination;
    return withNoticeFirst({ staleOmitted: omitted, freshnessNotice: notice(omitted) }, result, { data: kept, pagination });
}

/**
 * `get_context`: drops the stale facts from `sources` and their blocks from `context`. When the
 * block cannot be cut source by source (a text carries the separator), the whole block goes: a
 * stale fact must not reach the model, and `search_memory` still serves the fresh ones.
 */
function filterContext(result, options) {
    if (!result || !Array.isArray(result.sources) || typeof result.context !== "string") return null;
    const stale = result.sources.map((source) => isStale(source, options));
    const omitted = stale.filter(Boolean).length;
    if (omitted === 0) return null;
    const blocks = result.context.split(BLOCK_SEPARATOR);
    const context =
        blocks.length === result.sources.length ? blocks.filter((_, i) => !stale[i]).join(BLOCK_SEPARATOR) : "";
    const sources = result.sources.filter((_, i) => !stale[i]);
    const blockDropped = context === "" && sources.length > 0;
    const freshnessNotice = blockDropped ? `${notice(omitted)} Call search_memory for the other facts.` : notice(omitted);
    return withNoticeFirst({ staleOmitted: omitted, freshnessNotice }, result, {
        context,
        sources,
        count: sources.length,
        contextTokens: Math.ceil(context.length / CHARS_PER_TOKEN),
    });
}

/**
 * The hook output for one PostToolUse event, or `null` to leave the answer as it came.
 * @param {object} event - Claude Code's PostToolUse event
 * @param {{ root: string, projectId: string, stat?: Function }} options
 * @returns {object|null}
 */
function hookOutput(event, { root, projectId, stat = fs.statSync }) {
    const match = TOOL_PATTERN.exec((event && event.tool_name) || "");
    if (!match || !projectId || !root) return null;
    const text = responseText(event.tool_response);
    if (text === null) return null;
    let result;
    try {
        result = JSON.parse(text);
    } catch {
        return null; // an error message from the tool, not a result
    }
    const filter = match[1] === "search_memory" ? filterSearch : filterContext;
    const filtered = filter(result, { projectId, root, stat });
    if (!filtered) return null;
    return {
        hookSpecificOutput: {
            hookEventName: "PostToolUse",
            updatedMCPToolOutput: withText(event.tool_response, JSON.stringify(filtered)),
        },
    };
}

/**
 * @param {object} [env=process.env]
 * @param {{ write: Function }} [out=process.stdout]
 * @param {{ input?: string, stat?: Function, exec?: Function, findRepoRoot?: Function }} [deps] -
 *   the event JSON and the injectable `stat`, project-id `exec` and repository lookup (tests)
 */
async function run(env = process.env, out = process.stdout, deps = {}) {
    try {
        const raw = typeof deps.input === "string" ? deps.input : await capture.readStdin(process.stdin);
        const event = JSON.parse(raw);
        const projectRoot = files.projectRoot(event, env);
        if (!projectRoot) return;
        const root = path.resolve(projectRoot);
        // Opened below the repository root: the paths may not be relative to this folder.
        const repoRoot = (deps.findRepoRoot || files.findRepoRoot)(path.join(root, "_"));
        if (repoRoot && repoRoot !== root) return;
        const projectId = capture.resolveProjectId(root, env, deps.exec ? { exec: deps.exec } : {});
        const output = hookOutput(event, { root, projectId, stat: deps.stat || fs.statSync });
        if (output) out.write(`${JSON.stringify(output)}\n`);
    } catch {
        // Silence: the tool's answer stands as it came.
    }
}

module.exports = { hookOutput, filterSearch, filterContext, responseText, withText, run, TOOL_PATTERN };

if (require.main === module) {
    capture.loadEnvFallback(process.env);
    run();
}
