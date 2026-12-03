---
description: Show the last steps of the Khala capture and read gate, to see why a session's memory or a saving did or did not reach Khala.
argument-hint: "[how many, default 30]"
allowed-tools: Bash(node:*)
disable-model-invocation: true
---

Show the newest lines of the Khala **audit trail** (`~/.khala/audit.log`). At each session end and
compaction, the plugin records every step of the capture: the local distillation (`claude -p`), the
upload of the observations and, when that fails, the server fallback. Each time the read gate
answers a read with memory, it records whether the server counted that saving. Each line says how
the step ended and why. Talk to the user in the language they use.

## Steps

1. The argument is `$ARGUMENTS`. Accept only empty or a whole number from 1 to 200. For anything
   else, tell the user the accepted values and stop without running anything.
2. Run the script with that argument (omit it when empty):

   ```bash
   node "${CLAUDE_PLUGIN_ROOT}/scripts/khala-audit.js" 30
   ```

3. Show the script's output as it is, in a code block.
4. Then explain in a few lines what the newest session's steps mean:
   - `local failed` with a reason: the local `claude -p` did not run (binary not found, timeout,
     usage limit, exit code). The session then went to the server (`handoff`).
   - `ingest accepted` / `queued` / `rejected` with `http NNN`: what the server said about the
     upload. `queued` is resent at the next session end.
   - `drain` lines resend uploads queued by an earlier session (tagged with that session):
     `accepted`, `still queued`, or `rejected` (dropped from the queue for good).
   - `infer` lines are the server fallback: `n=0` means the server stored nothing.
   - `skip`: the session was not sent, with the reason (no project, no credential, nothing worth
     keeping).
   - `usage report` lines are the session's real token totals sent to the console: `recorded`,
     `rejected` with the HTTP status, `failed` with the error class, or `empty` when the transcript
     had no request of this session to count; `skipped` when the session has no Khala project; `n=` is the number of (day, model)
     rows the server took.
   - `read-gate followup` lines are what the session read of the files the read gate denied, after
     each denial, sent so the console can show the net saving: `recorded`, `rejected` with the HTTP
     status or `failed` with the error class; `n=` is the number of files sent in reports the server
     accepted (a file whose denial the server never recorded changes nothing there). A session
     without a denial writes no such line.
   - `read-gate report` lines are savings the read gate sent: `recorded` with `n=` the tokens the
     console counted; `not recorded` when the server did not count it, with the reason only when the
     server sends one (`notCovered`: no memory of the org covers the file; `dailyLimit`: the
     person's daily ceiling; `duplicate`: already counted in this session); `unknown` when an OK
     answer is not the server's (a body that does not parse or has no `recorded`, such as a proxy
     page); `rejected` with the HTTP status; `failed` with the error class (server unreachable,
     timeout).

The trail holds no transcript, observation, key or URL. The logic lives in `scripts/khala-audit.js`;
you only run it and report the result.
