# Changelog

## 0.11.0

### Memory control group

- About one session in ten is drawn into a memory control group (`sha256("memory\n" + sessionId)`,
  the same draw the API makes, independent of Prism's): the hooks give the model no memory there.
  Session start asks for no digest and prints nothing (the project map still goes); the per-prompt
  context, the answer from memory and the error recall search nothing; subagents get nothing; Prism
  hands over the file's map alone, never memory about it (and lets the read through without a map
  that guides it). The session is still captured. The console compares the two groups to calibrate the memory savings.
- On by default. The org may turn it off in the console (`memoryControl`); `KHALA_MEMORY_CONTROL`
  on the machine wins (`0` off, `1` on).
- The group is decided once per session and kept; a session whose start already gave the model
  memory never becomes a control. Nothing on the session bar says which group a session is in.
- The answer from memory and the error recall keep the ids of the observations they injected (never
  a skipped candidate nor the split hint).
- The session usage report carries `memoryArm` (the group) and `injectedObservationIds` (the latest
  200 ids, ids only). If the API refuses the report's shape (400), the usage goes again without
  them alone; if that is still refused, they come back and the split by branch, then Prism's
  experiment, are left out one at a time, so a 400 caused by another part never costs the memory
  group. Only when all of that is refused does the usage go alone. The audit line says what was
  left out.
- The other agents' usage report (Codex, Copilot, Grok Build, Devin…) carries them too, and goes
  again without them on a 400.
- A session the draw puts in the control group waits at its start for the org's fresh settings,
  so an org that just turned the control group off never loses a session of memory to it.
- `KHALA_MEMORY_CONTROL` may also come from `~/.khala/credentials` or a `.env` the plugin reads.
- Requires an API that accepts `memoryArm` and `injectedObservationIds` in
  `POST /metrics/session-usage`.

## 0.10.1

- In the desktop app (and the editors) the session bar no longer cuts the path, the project and
  the ranking with room to spare: it reserved 8 columns per button, as in the terminal, but there
  the buttons are narrow pills. Outside the terminal (`CLAUDE_CODE_ENTRYPOINT` not `cli`) each
  button now takes its label plus 2 columns; the terminal keeps 8.

## 0.10.0

### Restricted projects

- The session start learns your access to the session's project (`open`, `member` or `none`) from
  `GET /context/session-start` and keeps it per account in `~/.khala/projects/<project>/access.json`
  (file `0600`, keyed by a fingerprint of the account, never the key).
- Without access (`none`), the session bar shows `restricted · no access: ask an admin · nothing
  from this session is saved` (also in Portuguese and Spanish).
- Without access, nothing of the session is sent or stored: no capture, distillation, transcript,
  usage report, prompt, error or file lookup for the project; observations about a restricted
  repository touched from another project are dropped, never moved to the session's project; the
  account's digest copy and retry queue for the project are deleted. A corrupt queue file
  (`queue.json.corrupt-*`) that mixes the account with another account that still has access stays
  on disk, since it cannot be split.
- Forgetting a project for an account also deletes the project's digest and queue entries of
  accounts with no entry in `access.json` (an old key, for example) or with access `none`, and a
  corrupt or ownerless digest.
- A `404 PROJECT_RESTRICTED` from the API blocks the project the same way and is never retried. A
  `403` stays retryable.
- With the API down, the last saved access still holds; a later session start that reports access,
  or answers without the field, lifts the block.
