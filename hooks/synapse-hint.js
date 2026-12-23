"use strict";

// THE REMINDER TO RECORD AN INFERRED LINK: one line in what the model gets at session start.
//
// The Overmind graph links files by what sessions changed together. A link the model concludes by
// reading the code (one service calls the route another serves) is only kept when the model records
// it with the Khala MCP tool `record_synapse`, citing the indexed file that shows it and, when there
// is one, the test that proves it. The link starts as a hypothesis; synapse-proof.js sends the test's
// result when it runs, and a test that passes confirms it.
//
// Every surface, subagents included: recording needs no person (the API caps it at 30 per hour per
// person and audits it). The text is stable, so the prompt cache stays warm. Never throws.

/**
 * The reminder, or "" when the session has no project.
 * @param {(string|null)} projectId - the session's project, already known not to be restricted
 * @returns {string}
 */
function synapseHint(projectId) {
    if (!projectId) return "";
    return (
        "Khala links: when you conclude that two files depend on each other (in this project or across projects), " +
        "record it with the Khala MCP tool record_synapse: from and to as file:<projectId>:<path> keys of indexed files, " +
        "a one-sentence reason, code naming the indexed file that shows the link, and test naming the test file that proves it, " +
        "when there is one. The link starts as a hypothesis; running that test confirms it."
    );
}

module.exports = { synapseHint };
