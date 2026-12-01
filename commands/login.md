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

1. **Start the login in the background**. It prints the file it writes to:

   ```bash
   node "${CLAUDE_PLUGIN_ROOT}/scripts/device-login.js" --background
   ```

2. **Read the progress** with the path printed as `OUT=…`. Repeat until the link shows up:

   ```bash
   node "${CLAUDE_PLUGIN_ROOT}/scripts/device-login.js" --show "<path from OUT=>"
   ```

3. **Show the user, prominently and copyable**, the link and the **code** (`XXXX-XXXX`). Ask them to:
   - open the link in a browser signed in to the Khala console;
   - **check that the code on the page is the same one** — this is the device-flow security check;
   - click **Authorize**.

4. **Keep reading** the progress every few seconds, without an endless loop (the code expires in
   about 10 minutes):
   - A line starting with `✓` and naming `~/.khala/credentials` means **success**: the key is saved for
     the whole machine and works in every project from the next message on. Tell the user they do
     not need to sign in again in other projects. Pass on any warning the output prints. Then look
     at the `Server:` line of the output (`Servidor:` in Portuguese; no such line means the default):
     - no `Server:` / `Servidor:` line, or `https://console.khala.p4f.app/api` (the default, with or without a
       trailing `/`): tell them that the MCP tools
       (`search_memory`, `get_context`) use this login too, from a new session or after they
       reconnect `khala` in `/mcp`. There is nothing to copy.
     - any other server: tell them the MCP tools only talk to Khala's production server, so they
       stay off with this login (the plugin does not send it to production), and that they must NOT
       paste this key into the plugin option (it would be sent to production).

     Do not read `~/.khala/credentials` or print the key yourself.
   - A line starting with `✗` (denied, expired, timeout, server down) means it failed: show the message
     and offer to run `/khala:login` again.
   - If the user says they approved but nothing changed, read once more before concluding.

5. **Never** show the full api-key; the script already masks it. Never ask for or type credentials:
   the flow happens entirely in the browser.

The device-flow logic lives in `scripts/device-login.js`. You only run it and report progress.
