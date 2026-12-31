---
description: Show or toggle your Khala "shared consciousness" (the team's collective memory).
argument-hint: "[on|off]"
allowed-tools: Bash(node:*)
disable-model-invocation: true
---

Show or change the current user's **shared consciousness** toggle in Khala. Talk to the user in the
language they use.

- **On (default):** your sessions CONTRIBUTE to the team memory (`SessionEnd`/`PreCompact` send
  observations) and CONSUME it (`SessionStart` injects the digest).
- **Off (isolated):** your sessions start without the team summary, and the server discards what they
  learn on their own (the upload still leaves the machine). The AI still searches the memory: the facts
  that come with a prompt, Prism and the MCP searches keep using it. What you ask it to save
  (`save_memory`, `/khala:doc`) still goes to the team.

## Steps

1. The argument is `$ARGUMENTS`. Accept only empty, `on` or `off`. For anything else, tell the user
   the accepted values and stop without running anything.
2. Run the script with that argument (omit it when empty):

   ```bash
   node "${CLAUDE_PLUGIN_ROOT}/scripts/khala-share.js" on
   ```

3. **No argument** → the script shows the current state (`GET /me`). With `on`/`off` it changes the
   state (`PATCH /me`) and confirms it.
4. If there is no credential yet, the script says so and suggests `/khala:login`. Pass that on.
5. Show the script's output as it is.

The logic lives in `scripts/khala-share.js`. You only run it and report the result.
