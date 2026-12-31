"use strict";

// THE PROJECT ID, in what the model gets at session start.
//
// `save_memory` requires a projectId and its description says the session's Khala context names it.
// Nothing did when there was no person to answer: in the benchmark of 2026-12-30 the model guessed
// (`khala-bench`, `current`), was refused, and once told the person the decision was not saved.
//
// Subagents included. The text is stable, so the prompt cache stays warm. Never throws.

// The folder's name may come from a cloned repository: only a plain id, with no spaces, goes to the
// model. It already sees that name in the path of its working directory.
const PLAIN_PROJECT = /^[\p{L}\p{N}._@/:-]{1,80}$/u;

/**
 * The line, or "" when the session has no project, its name is not a plain id, or it was opened in a
 * folder that is no git repository, with no KHALA_PROJECT: it may only hold repositories, and what is
 * decided there belongs to one of them.
 * @param {(string|null)} projectId - the session's project, already known not to be restricted
 * @param {{ isFolder?: boolean }} [session]
 * @returns {string}
 */
function projectHint(projectId, { isFolder = false } = {}) {
    if (!projectId || isFolder || !PLAIN_PROJECT.test(projectId)) return "";
    return `Khala project: this session's projectId \`${projectId}\`. Use it in search_memory, save_memory and the other Khala MCP tools; never guess another id.`;
}

module.exports = { projectHint, PLAIN_PROJECT };
