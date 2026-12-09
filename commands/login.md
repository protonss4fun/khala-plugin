---
description: Sign in to Khala with the device flow. You approve in the browser; the assistant runs the rest.
argument-hint: (no arguments)
allowed-tools: Bash(node:*)
disable-model-invocation: true
---

Run the **Khala device-flow sign-in (RFC 8628)** for the user. You drive the flow end to end; the
user only clicks **Authorize** in the browser. Never make the user handle the polling. Talk to the
user in the language they use.

## Steps

1. **Start the login as a background task** of the Bash tool (`run_in_background: true`), not with
   `&`, `nohup` or `start`. Claude Code keeps it running on macOS, Linux and Windows, and tells you
   when it ends, so you do not lose the result:

   ```bash
   node "${CLAUDE_PLUGIN_ROOT}/scripts/device-login.js"
   ```

2. **Read the task's output** until the link shows up (it takes a second or two). The script opens
   the link in the default browser by itself (only on Khala's server or localhost) and says so.

3. **Show the user, prominently and copyable**, the link and the **code** (`XXXX-XXXX`). Ask them to:
   - use the browser tab that opened (or open the link, if none did) signed in to the Khala console;
   - **keep this session open until the `✓` line**: the login lives in this session, and closing it
     before then loses the key;
   - **check that the code on the page is the same one**: this is the device-flow security check;
   - click **Authorize**.

   Then end your turn: you are woken up when the task ends. Do not loop with `sleep`.

4. **When the task ends**, read its whole output (the code expires in about 10 minutes):
   - A line starting with `✓` and naming the credential file (`~/.khala/credentials`; on Windows
     `C:\Users\<name>\.khala\credentials`) means **success**: the key is saved for
     the whole machine and works in every project from the next message on. Tell the user they do
     not need to sign in again in other projects. Pass on any warning the output prints. Then look
     at the `Server:` line of the output (`Servidor:` in Portuguese and Spanish; no such line means the default):
     - no `Server:` / `Servidor:` line, or `https://console.khala.p4f.app/api` (the default, with or without a
       trailing `/`): tell them that the MCP tools
       (`search_memory`, `get_context`) use this login too, from a new session or after they
       reconnect `khala` in `/mcp`. There is nothing to copy.
     - any other server: tell them the MCP tools only talk to Khala's production server, so they
       stay off with this login (the plugin does not send it to production).

     Do not read `~/.khala/credentials` or print the key yourself.
   - A line starting with `✗` (denied, expired, timeout, server down) means it failed: show the message
     and offer to run `/khala:login` again.
   - If the user writes before the task ends (for example, "I approved"), read the output once; if it
     is still waiting, say so and end the turn again.

5. **Never** show the full api-key; the script already masks it. Never ask for or type credentials:
   the flow happens entirely in the browser.

The device-flow logic lives in `scripts/device-login.js`. You only run it and report progress.
