"use strict";

// THE REMINDER TO OFFER A DOCUMENT: one line in what the model gets at session start.
//
// A session that writes a document rarely sends it to Khala: the person would have to remember the
// command. With this line the model offers it once the document is merged, and `/khala:doc` asks the
// person Yes or No before it reads or sends anything. It names the project, which that question tells.
//
// Claude Code only, with a person to answer: not in `claude -p`, the SDK or another agent, which have
// nobody to say yes or no such command. Subagents never get it (session-start.js leaves it out of the
// text it records for them). The text is stable, so the prompt cache stays warm. Never throws.

const { hasReader } = require("./client-version");

// The folder's name may come from a cloned repository: only a plain id, with no spaces, goes to the
// model. It already sees that name in the path of its working directory.
const PLAIN_PROJECT = /^[\p{L}\p{N}._@/:-]{1,80}$/u;

/**
 * The reminder, or "" when there is no project or nobody to answer.
 * @param {object} env
 * @param {(string|null)} projectId - the session's project, already known not to be restricted
 * @returns {string}
 */
function docOffer(env, projectId) {
    if (!projectId || !hasReader(env)) return "";
    const project = PLAIN_PROJECT.test(projectId) ? ` (project: ${projectId})` : "";
    return `Khala documents: if this session creates or changes a document, offer to send it to the team's memory once it is merged, with the khala:doc skill${project}. It asks the person Yes or No: never send without their yes.`;
}

module.exports = { docOffer };
