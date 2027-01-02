---
title: Claude Code hooks — Khala
date: 2026-11-28
status: active
tags: [khala, claude-code, hooks, rag, mcp]
---

**English** · [Português](README.pt-BR.md)

# Claude Code hooks — Khala

> [!NOTE]
> **TL;DR:** Khala closes a loop. At session start, `session-start.js` shows you the project's
> memory and gives the model a few recent facts. During the session, three hooks answer from memory
> instead of making the agent explore again. At session end and before compaction,
> `session-distill.js` distills the session into typed observations with the `claude` CLI of your
> own subscription and uploads them. Every hook fails silently, has no external dependency (it uses
> Node 20's `fetch`) and reads the same credential, written by `/khala:login`.

**Who this is for:** people who use the Khala plugin and want to understand or tune each hook. When
you finish reading, you know what each hook does, what you see versus what the model receives, and
which settings control it. Installation, the full settings table and what leaves your machine are in
the [main README](../README.md).

## The hooks at a glance

`hooks.json` registers these hooks and one module:

| Event | Matcher | Script | Timeout | What it does |
| --- | --- | --- | --- | --- |
| `SessionStart` | `startup`, `resume`, `clear`, `compact` | `session-start.js` | 10 s | Shows the memory summary; gives the model recent facts, the reminder to record an inferred link and the reminder to ask about a document; tells you when there is a newer plugin. |
| `SubagentStart` | any subagent | `subagent-start.js` | 5 s | Gives each subagent the facts the session got. On by default. |
| `UserPromptSubmit` | any prompt | `prompt-context.js` | 8 s | Injects matching snippets. Off by default. |
| `UserPromptSubmit` | any prompt | `memory-answer.js` | 5 s | Injects one verified fact that answers the prompt. On by default. |
| `SessionStart`, `UserPromptSubmit` | same as above | `meeting-minutes.js` | 5 s | Writes, in a separate process, the meeting minutes the person asked for in the console. On. |
| `UserPromptSubmit`, `PreToolUse` | any prompt; `Agent`, `Task`, `Bash`, `Edit`, `Write`, `NotebookEdit` | `quota-prompt.js` | 5 s | Stops at the caps of the smart quota in a Claude Code that runs no modules. Off by default. |
| `PreToolUse` | `Read`, `Bash` | `read-gate.js` | 5 s | Replaces a whole-file read with memory's summary when memory is fresh. On by default. With the cost by branch on, also marks a Bash call that may commit or open a pull request. |
| `PostToolUseFailure` | any tool | `error-recall.js` | 5 s | Recalls how the team fixed this error before. Off by default. Also notes the commits of a marked Bash call that failed. |
| `PostToolUse` | `Bash` | `error-recall.js` | 5 s | The same recall, for a piped test or build run that exited 0 but printed a failure. Off by default. Also notes the commits and the pull request of a marked Bash call. |
| `PostToolUse`, `PostToolUseFailure` | `Bash`, `Read`, `Grep`, any MCP tool | `secret-alert.js` | 5 s | Warns about a credential with a real value in what the tool answered. Off by default. |
| `PostToolUse` | `search_memory`, `get_context` of the `khala` MCP server | `mcp-freshness.js` | 5 s | Takes out of the MCP answer the facts of this project whose files changed after they were written. On by default. |
| `PostToolUse`, `PostToolUseFailure` | `Bash`, and `record_synapse` of the `khala` MCP server after a call | `synapse-proof.js` | 5 s | Keeps the test an inferred link cites and sends its result to Khala when a command runs it. On. |
| `SessionEnd` | any | `session-distill.js` | 60 s | Hands the session to a detached distillation worker, which sends the observations with the commits of the stretch. |
| `PreCompact` | `manual`, `auto` | `session-distill.js` | 60 s | The same, before compaction. |
| `Stop` | any | `capture-parts.js` | 5 s | The same, for a part of the session still running, when one is due. Off by default. |
| `Stop`, `SessionEnd`, `StopFailure` | any; for `StopFailure`, the errors of an account that reached its limit or lost access | `work-capture.js` | 5 s | Hands the event to a detached process that keeps on this machine where the work stopped. On by default. |
| module | — | `session-bar.tsx` | — | The session bar above the prompt, `/khala debug`, and the pause of the smart quota. |

> [!IMPORTANT]
> **Silent failure is a rule.** No credential, API down, timeout, `4xx`/`5xx`, malformed response:
> each hook prints nothing and exits `0`. A session never breaks because of memory, and compaction
> is never blocked.

## Sign in

Two ways, one device flow (RFC 8628):

- **The bar.** Without a credential, the bar shows a **connect** button. One click requests the
  code, opens the browser on it and follows the approval on the session clock. When you approve, the
  key goes to `~/.khala/credentials` and the bar confirms your e-mail and organization. You do not
  need to reopen the session: hooks read the credential on every run, and the bar of every other
  open session connects within 15 s. (The MCP tools pick up the key when they connect, so they need
  a new session or a reconnect in `/mcp`; see the README.) When the approval is denied or expires,
  the bar says why and offers to try again. If the credential cannot be written
  (`node` did not run), the login fails with a warning: the key never goes to a project file.
- **`/khala:login`.** Claude runs `scripts/device-login.js` as a Claude Code background task (which
  keeps it alive on Windows too and wakes Claude when it ends), the script opens the browser on the
  link, and Claude shows you the link and the code. The script talks to `POST /device/code` and
  `POST /device/token`, never prints the full key, and exits non-zero when the code expires, is
  denied or the server is down.

Both write `KHALA_API_KEY` and `KHALA_URL` to `~/.khala/credentials` (directory `0700`, file `0600`,
atomic write) through `machine-credentials.js`. The URL is stored even when it is the default,
because a key only works on the server that issued it. To switch servers, export the new
`KHALA_URL` and sign in again.

> [!TIP]
> For CI or automation without a browser, you can export `KHALA_API_KEY` instead. Read the
> [credential warning](../README.md#where-the-credential-comes-from) first: a key in the environment
> goes to the environment's `KHALA_URL`.

## Which project — `project-id.js` and `repository-projects.js`

The project of a path is, in this order: `KHALA_PROJECT`, the project the API gave the repository's Git
address, the name in the `origin` URL, the Git root's folder name, and the folder's name.

- **Address.** `host/owner/name` of `origin`, or of `upstream` when it has the same name (a fork). Never
  the user, password, token, port or query. A local path has no address, and nothing is asked.
- **Who asks.** Session start, the distillation, the server fallback, the usage report, the other
  agents' capture and `/khala:doc` call `POST /projects/resolve` before they name a project, for the
  session's repository and the ones it worked in. The request waits 2 seconds at most.
- **Who only reads.** The other hooks run while you wait: they read
  `~/.khala/repository-projects-<account>.json` and never make that request.
- **Copy.** One file per account, `0600`. An answer is fresh for 24 hours and holds for 30 days when
  the API is down. After a failure no request goes out for 5 minutes.

In a folder that only holds repositories, `memory-answer.js`, `prompt-context.js` and
`error-recall.js` (when the failed command names no repository) send `includeGroup`: the API also
looks in the other projects of the folder's group. `memory-answer.js` gives a fact of another project
only when its repository is in the folder, at most one folder down, and the fact's files did not change.

## Session start — `session-start.js`

The hook calls `GET /context/session-start` for the session's project (`KHALA_PROJECT`, else the
repository name) and answers in JSON with two separate parts. A resumed or compacted session
that was opened in a folder of repositories also gets the memory of the last two it worked in
(`session-repos.js`):

| Part | Who sees it | What it holds |
| --- | --- | --- |
| `systemMessage` | you | The summary: project, how many observations were loaded, how many tokens they cost in context, how to search for more, and the timeline grouped by day, project, request and file. |
| `additionalContext` | the model | The recent facts, per `KHALA_SESSION_CONTEXT`, then the reminder to ask about a document. |

`KHALA_SESSION_CONTEXT` decides what the model receives:

| Value | The model receives |
| --- | --- |
| `compact` (default) | Up to 8 fresh facts, at most 1,200 characters. |
| `full` | The whole timeline, without colors and without the per-item cost. |
| `none` | Nothing; the summary stays on your screen only. |

The timeline only changes when a new observation is born, so the start of the prompt repeats
across sessions and the prompt cache is not rewritten.

What you see depends on who runs the session, read from `CLAUDE_CODE_ENTRYPOINT`:

- **Terminal** (`cli`, or empty when you run the hook by hand): the full summary, colored. `NO_COLOR`
  turns colors off.
- **Anything else** (`claude-desktop`, `claude-vscode`, the SDK): two plain lines, because the app
  shows each line of `systemMessage` as a separate bubble. The first line has the scope, the count,
  stale observations (when there are any) and what went to the model; the second has the three
  most recent titles, each cut at 60 characters.

A session started with `claude` in a terminal and followed from a phone (Remote Control) shows the
full summary on the phone too: the process that runs the session decides, not the screen.

Formatting follows your [language](../README.md#language): numbers and dates use the locale, times
show in 24-hour format in your time zone (`TZ` when it names a valid IANA zone, else the machine's; the API stores UTC). With no
observations, the summary says the memory fills as you work. Outside a project, it falls back to
the team's memory and lists the projects.

**Offline copy.** After each successful load, the hook saves the digest to
`~/.khala/projects/<project>/digest.json`. When the API is unreachable (network, timeout, `5xx`), it
shows that copy for up to 7 days and says when it was saved. A revoked key (`401`/`403`) deletes the
copy of that account. The hook also prunes bar state and scratch files older than 7 days.

**Project map (off by default).** When the org turns it on in the console (`projectMap`;
`KHALA_PROJECT_MAP` on the machine wins, `1` on and `0` off), the hook adds a map of what the
repository already exports after the memory: one line per folder, at most `KHALA_PROJECT_MAP_CHARS`
characters (2,000). It reads the files `git ls-files` lists on your machine (ES modules,
`module.exports`, Python's public top level, Java and Kotlin public types, Go's exported names),
skips tests, generated and vendored code, drops names that 3 or more folders export (a convention
such as a route's `name` and `method`), and lists shared folders (`services`, `lib`, `utils`, …)
first. Only identifiers (up to 40 characters) and plain folder names (up to 80) reach the prompt,
and only from regular files inside the repository (no symlinks). Reading stops after 1.5 s; the map
then says it is partial. The same tree gives the same text, so the prompt cache stays warm. Outside
git, or with `KHALA_SESSION_CONTEXT=none`, there is no map. Subagents get it too, so each one pays
for it once. It is off until the benchmark shows it saves more than it costs.

**Newer version (Claude Code only).** `update-notice.js` reads the `version` of the plugin's public
manifest on GitHub, in parallel with the other requests and for 2 seconds at most, and adds a notice to
the end of `systemMessage` when the installed one is older. The model never gets it.

- **How often.** One request every 40 minutes and one notice a day per machine, until you update: a new version
  reaches the bar within an hour. After a failure no request goes out for an hour; an answer more than a
  day old gives no notice, because the update needs GitHub too.
- **What it trusts.** Only a version in the `x.y.z` form is ever shown; the body is read up to 64 KB.
- **Copy.** `~/.khala/plugin-version.json` (`0600`). When it cannot be written, nothing is asked or shown.
- **With the session open.** The session bar runs the same file every 10 minutes
  (`node hooks/update-notice.js`, which prints the newer version or nothing), under the same deadlines and
  copy: a run inside the deadline only reads the copy.
- **Sessions nobody watches.** `claude -p` and the Agent SDK neither ask nor spend the notice of the day.
- **Where it shows.** With or without a digest, in the memory control group and in a restricted project,
  where the hook shows nothing else: the notice is about this machine, not the project.

**The project id.** `project-hint.js` gives the model one line with the session's `projectId`, which
`save_memory` requires, subagents and `claude -p` included. It is left out when the name is not a plain id, and in a folder that is
no git repository when `KHALA_PROJECT` is not set: it may only hold repositories, whose ids are others.

**Reminder to ask about a document (Claude Code only).** `doc-offer.js` ends the model's context with one line,
about 135 tokens: once a document the session created, changed or merged is on the default branch, the
session starts `khala:doc` itself, which asks the person Yes or No, and never writes the command for them to
type. Before the merge it only says which documents wait; when another session merges, that one asks. The line names the project, unless its name is not a
plain id, and never changes between sessions, so the prompt cache stays warm.

- **Where it shows.** With a digest, even an empty one, and in the memory control group, since it is no
  memory. That group asks for no digest, so there the machine must already know the project is open.
- **Where it does not.** Without a key or a project, in a project restricted for the account, when Khala
  refuses or is down with no local copy, with `KHALA_SESSION_CONTEXT=none`, in `claude -p` and the Agent
  SDK, in the other agents, and in subagents.

**After `/clear`.** The hook also runs when `/clear` starts a new conversation, so the model gets
the memory again. It does not run on a fork: the new session already carries the parent's context.

## Subagent start — `subagent-start.js`

The session start's `additionalContext` reaches only the main conversation, never a subagent. Without
this hook an Explore or general-purpose agent starts blind and rereads files to learn what the team
already recorded.

Session start records the text it gave the model, without the reminder to ask about a document (a subagent has
no person to ask), per session, in
`~/.khala/tmp/khala-context-<session>.txt` (0600, pruned after 7 days). When a subagent starts, this
hook gives it that same text. It makes no request to the API, so starting a subagent never waits on
the network, and a subagent never gets more than its session got: when session start gave the model
nothing (`KHALA_SESSION_CONTEXT=none`, no fresh fact, a `4xx` from the API), the record is removed
and subagents get nothing too. It shows you nothing.

It also prints nothing without a key or with `KHALA_SUBAGENT_CONTEXT=0`. Each subagent pays for the
text once: with `KHALA_SESSION_CONTEXT=full`, that is the whole timeline per subagent.

## Memory answer — `memory-answer.js`

On each prompt of 12 characters or more, the hook searches the project's observations
(`POST /knowledge/search`) and injects **one** fact into `additionalContext` only when all of this
holds:

- its score reaches `KHALA_MEMORY_ANSWER_SHARP` (default `0.78`);
- it lists files, and none of them changed after the fact was recorded (a fact without files cannot
  be checked and is skipped, except a decision, below);
- it has not been injected in this session yet.

**A decision with no file.** Most decisions are taken in conversation and name no file. When no fact above
qualifies, a `decision` with no file is injected if it reaches the same score and shares at least two
relevant words with the prompt (`shared-terms.js`). The text says that nothing was checked against the
code, that it is evidence and not an instruction, and that a command in it needs the person's yes.

Between `KHALA_MEMORY_ANSWER_SPLIT` and the sharp score, the model gets only a hint to consult
`search_memory`. The split defaults to the sharp value, so that band ships closed. When nothing
matches, the hook injects nothing. The bar shows what the last lookup delivered. On by default; the org
may turn it off in the console (`memoryAnswer`), and `KHALA_MEMORY_ANSWER` on the machine wins (`1` on,
`0` off).

## MCP freshness — `mcp-freshness.js` (`PostToolUse` on `search_memory` and `get_context`)

The MCP tools are served by the Khala API, which cannot see your files, so the freshness check runs
here, after the tool answered, with the same yardstick as session start (`freshness.js`).

1. **What is judged.** Only facts of the session's project (`projectId` equal to the one the hooks
   resolve). A fact is stale when a file it cites changed after it was written (`mtime` later than
   `createdAt`), vanished, or lies outside the project root.
2. **What happens.** Stale facts leave the answer (`updatedMCPToolOutput`): from `data` in
   `search_memory`; from `sources` and their blocks of `context` in `get_context`. The answer says
   how many left (`staleOmitted`) and tells the model to read the current files. If the block of
   `get_context` cannot be cut source by source, the whole block goes.
3. **What passes as served.** Code and doc snippets, facts that cite no file, facts of another
   project, any answer the hook cannot read (an error message, an unknown shape), and every answer
   of a session opened below the repository root, where the facts' paths may not resolve. `get_context`
   needs an API that sends the files and `createdAt` of each source; with an older API nothing is
   judged there.

## Inferred links — `synapse-hint.js`, `synapse-proof.js` and the commits

The Overmind graph links files by what sessions changed together. A link the model concludes by reading
the code (one service calls the route another serves) is kept only when the model records it:

- **Session start** gives the model one line (`synapse-hint.js`), subagents included: record such a link
  with the Khala MCP tool `record_synapse`, citing the indexed file that shows it and, when there is one,
  the test that proves it. The link starts as a hypothesis. When the API says the project has no indexed file
  (`hasIndexedFiles: false`), the line is left out, since every link would be refused. The same when the
  person has sharing off or a profile that only reads: the hook knows it from `report: false` in the alert
  settings, asked at most once a day, so a change of sharing may take a day to show here, or up to
  seven while the API is down or `KHALA_SESSION_ALERTS=0` keeps it from being asked. With no copy the line is given.
- **`PostToolUse` on `record_synapse`** (`synapse-proof.js`) keeps the link's `uuid`, the test and the
  projects of its two ends in `~/.khala/synapse-tests.json` (0600, per account, atomic write; at most 50
  per account, for 30 days). Nothing is sent.
- **`PostToolUse` and `PostToolUseFailure` on `Bash`**: a command whose last step (after any `&&`) starts
  with a test runner (after `VAR=value`, `npx`, `python -m`…) and names a kept test, by its path or its file
  name, in a session of one of the link's projects, sends `passed` (the command exited 0) or `failed` to
  `POST /knowledge/synapses/:uuid/evidence`. A pass confirms the link; a failure takes it back to a
  hypothesis. In doubt nothing is sent, and the link stays as it was:
  - a command with `|`, `||`, `;`, `&`, a new line, `$(…)` or a backquote (its exit status may hide the test's);
  - a step that lists, skips or excludes tests (`--listTests`, `--collect-only`, `-DskipTests`, `-x test`,
    `--testPathIgnorePatterns`, `!Name`…), or that names another file of the same name (`web/x.test.ts`
    with `api/x.test.js` kept);
  - an interrupted call, or one sent to the background;
  - a failure whose output does not name the test (a `cd` or `npm ci` before it failed, the runner is not
    installed). Several tests in one run that fails may take the link back to a hypothesis; the next pass
    confirms it again.

  The test must be a file name of at least 4 characters with an extension. The same result twice sends
  nothing; a 404, a 422 or a 403 `SYNAPSE_SHARING_OFF` (the person has sharing off) forgets the link; anything else keeps it for the next run. In Devin, a call with
  `success: false` or an exit code other than 0 counts as a failure, and one that exited non-zero without
  printing anything proves nothing. The line goes to the memory control group too: it is no memory.
- **The commits** (`session-commits.js`): each send of the distillation carries the commits made in its
  repository during the stretch it distilled, read from the HEAD log git keeps (`git-head-log.js`, no git
  process), at most 20. Khala links each one to the observations of the send. The branch goes only with the
  cost by branch on. The window has a start and no end: with the capture in parts, a commit made while a part
  is being distilled also goes with the next part. A commit someone else made in the same folder in that
  window goes too.

## Per-prompt context — `prompt-context.js` (off by default)

With `KHALA_CONTEXT_ON_PROMPT=1`, each prompt of 12 characters or more searches
`POST /knowledge/context` and injects up to `KHALA_CONTEXT_MAX_SNIPPETS` (default `4`) snippets
scoring at least `KHALA_CONTEXT_MIN_SCORE` (default `0.85`).

It ships off because every injected snippet stays in the history and is read again on every later
prompt.

## Prism — `read-gate.js` (`PreToolUse` on `Read` and `Bash`)

Prism (Prisma, in Portuguese) is the product name of this hook. The code, the routes, the audit
lines and the environment variables keep the name `read-gate`.

When the agent is about to read a whole large file, the hook denies the read and hands the model
the file's outline (JS, TS and Python) and, when memory covers the file and the file has not
changed since the newest observation about it, those observations too. Up to 0.7.11 memory was
required, and Prism almost never acted: few large files had observations, and any edit, checkout
or pull makes them older than the file. Stale observations are never shown. Measured against the
real backend, a 17.6 KB file (about 4,400 tokens) became 675 characters.

Besides `Read`, the hook watches `Bash` commands that dump a whole file as the last stage of a
pipeline: `cat`, `bat`, `less`, `more` and `nl`. `sed -n`, `head`, `tail` and `grep` read a slice and
pass. The body of a heredoc never counts as a read.

| The read passes when | Why |
| --- | --- |
| it is a slice (`offset` or `limit`) | a slice is already cheap |
| a subagent reads (unless `KHALA_READ_GATE_SUBAGENTS=1`) | the cost of denying a subagent has not been measured |
| the file is smaller than `KHALA_READ_GATE_MIN_BYTES` (32 KB) | each denial forces an extra turn that resends the whole context; below this size reading is cheaper (measured) |
| the file is outside the project | memory is per project |
| there is no fresh observation and no outline that guides: another language, generated code (`node_modules/`, `dist/`, `build/`, `vendor/`, `*.min.js`), a test file (`*.test.*`, `*.spec.*`, `test/`, `__tests__/`, `cypress/`…), a file above 1 MB, a minified file, fewer than 3 symbols, or one symbol spanning half the file | nothing useful to hand over instead; a denial would only cost an extra turn |
| it is the second read of the same file in the session | escape hatch, for example before an `Edit` |
| the lookup fails or takes longer than `KHALA_READ_GATE_TIMEOUT_MS` (2 s, capped at 3 s), and there is no outline | when in doubt, read |

The bar adds up the tokens each denial saved (the whole file minus the summary, at 3.5 characters
per token). The org's setting in the console decides whether it acts; `KHALA_READ_GATE=0` on the
machine turns Prism off anyway. After each denial the hook reports the file size, the summary
size and what it handed over (`delivered`: `memory` or `map`) to `POST /metrics/read-gate`, so the
console counts the tokens saved (for `memory` only when observations of the org cover the file;
`map` needs none), and writes how
that ended to the audit trail: a `read-gate report` line, `recorded` with the tokens the server
counted, `not recorded` (with the reason — `notCovered`, `dailyLimit`, `duplicate` — only when the
server sends one), `unknown` for an OK answer that is not the server's (no JSON, or no `recorded`),
`rejected` with the HTTP status, or `failed` with the error class. A read that goes through writes
nothing.

Where the files come from: `session-distill.js` extracts from the transcript what the session read
and edited (`session-files.js`), the model assigns each observation to some of them, and a path
outside that list is dropped.

## Error recall — `error-recall.js` (off by default)

When a tool fails, the hook asks the team's memory how that failure was fixed before and hands the
fix to the agent, with the files behind it. Turn it on with `KHALA_ERROR_RECALL=1`.

1. **Two entry points.** `PostToolUseFailure` fires when a tool fails. `PostToolUse` on `Bash`
   catches a failure hidden by a pipe: `npm test 2>&1 | tail -40` exits with `tail`'s code (0). The
   hook reads the output only when the command calls a build or test runner (`npm`, `npx`, `node`,
   `jest`, `pytest`, `go`, `mvn`, `tsc`, `cargo`, a `.sh` script, and others) **and** hides that
   runner's exit code (a pipe, `|| …`, or the runner before a `;`). Otherwise the 0 is the runner's own.
2. **Failure lines.** In that output, the first failure lines count as the error: a line that
   **starts** with a failure marker (`Error:`, `TypeError:`, `FAIL`, `npm ERR!`, `[ERROR]`, `panic:`,
   `Traceback (most recent call last)`, `✕`, `Tests: 1 failed`, `BUILD FAILED`, and similar), after
   an optional log prefix, or one with a compiler marker mid-line (`error TS2304`, `a.c:12:5: error:`).
   "error" in the middle of a test, crate or path name does not count, nor does a zero count
   (`0 errors`). A run whose summary is green (`N passed`, `BUILD SUCCESS`, with no failed count) is
   a success as a whole.
3. **Signature.** `error-signature.js` normalizes the error: it redacts credentials and personal data,
   and removes absolute paths, line and column, timestamps, UUIDs, hex ids, durations and summary
   counts. The result plus the tool (`Bash:npm`, `Edit`…) becomes a 16-hex signature, so the same
   problem gets the same signature across sessions and machines.
4. **State.** The per-session state in `~/.khala/tmp` keeps the signature, the count and the tool,
   **never the error text**.
5. **Search.** At the **first** occurrence of a failure in the session, the hook searches
   `POST /knowledge/search` (observations of the session's project only). A hit scoring at least
   `KHALA_ERROR_RECALL_SHARP` (`0.78`) injects the fix; between `KHALA_ERROR_RECALL_SPLIT` (`0.71`)
   and the sharp score, only a hint to consult the MCP; below, nothing. Among the hits above the
   sharp score, a `bugfix` wins over a higher-scoring observation of another type. The hook does not
   search the same failure twice in a session.
6. **Distillation.** At session end, `session-distill.js` passes the session's errors (up to 5, most
   frequent first) to the distiller, with the text taken again from the transcript. When the session
   fixed one, the observation comes out as a `bugfix` with the error in `facts` and
   `error:<signature>` in `concepts`. A signature the model invents is dropped.

"Repeated" means **across sessions**: the agent usually runs the test once and goes to read the
code, so waiting for a second occurrence in the same session would rarely fire. Cost: one search
per distinct failure, and the turn waits for it, up to `KHALA_ERROR_RECALL_TIMEOUT_MS` (3 s). When
the recall is off, the hook still starts a `node` process on every `Bash` call (about 30 ms),
because the switch may come from a `.env` file that only the process reads.

> [!WARNING]
> **Redaction is best-effort.** The error text goes only to the Khala search. `error-signature.js`
> masks common secret formats and personal data (e-mail, CPF, CNPJ), but it cannot recognize every
> format: a bare password with nothing naming it is only removed when it looks like a long token with
> letters and digits.

Known limits (the hook prefers missing a recall to injecting noise):

- The same failure run with and without a pipe yields two signatures, counted separately.
- A run with a green summary counts as a success as a whole: a crash with no count after
  `2 passing` is missed.
- Only the first 8 KB of each line go through the rules; a word cut at the limit is dropped whole,
  so no piece of a secret escapes redaction.
- A piped script that logs `Error: …` without failing counts as a failure. The search runs once per
  failure and injects only above the sharp score, which limits the noise.
- A line that starts with a warning (`Warning: Test failed…`) or with `error` without a colon does
  not count.

## Session alerts — `secret-alert.js` and the distillation (off by default)

The org turns them on and chooses the options in the Khala console (**Alerts → What to flag**).
`KHALA_SESSION_ALERTS` on the machine wins: `1` on, `0` off and no request. They are no memory, so a
session of the memory control group has them too.

**A secret in a tool's answer.**

1. `secret-rules.js` looks, on this machine, for a credential with a value in the first 512 K
   characters of the answer. The rules are the API's, and both repositories test them with the same
   file (`tests/fixtures/secret-cases.json`).
2. `secret-noise.js` leaves out what is plainly no exposed credential: a reference, an ARN, a version, a
   cache key, a value that says it is made up. Test and example files stay out too, and so does the code
   of a test printed with nothing that says its file.
3. What is left is told, 20 at a time, once per session for each rule, file and field, subagents included, and only for an
   option the org left on and a place the team did not mark as wrong.
4. The person reads the notice (`systemMessage`), and the model gets it with the order to open its next
   reply with it: some apps hide the first one.
5. `POST /alerts/session` gets the rule, the field and the file: **never the value**, which is not
   written to the disk or to the audit trail either. Nothing is sent when the person's sharing is off or
   the org's alerts are. With the API down, it waits in the project's queue.

**The rest.** The org's instruction (`prompt` of `GET /alerts/session/settings`) goes with the local
distillation, and the model answers with the observations and up to 3 alerts. `distill-alerts.js` checks
each one: an option the org left on, sentences masked by the same rules, no secret already told in the
session, nothing about a project the account lost access to. When the server distills, it looks for the
alerts itself (`alerts: true` in `POST /observations/infer`). Nobody is there to read it at the end of a
session, so `alert-notices.js` keeps it and the next start of a session in the project shows it once, in
every context mode. A compaction does not show it.

**The copy.** The settings stay in `~/.khala/projects/<project>/alerts.json`, per account: session start
renews them once a day, and with the API down they answer for up to 7 days.

`node scripts/measure-secret-rules.js <report.md>` runs the rules over this machine's own sessions and
writes the findings, masked, for a person to judge. Never commit the report: it names your files.

## Distillation — `session-distill.js` (`SessionEnd` and `PreCompact`)

```mermaid
sequenceDiagram
    participant CC as Claude Code
    participant Hook as session-distill.js (hook)
    participant Worker as session-distill.js (worker)
    participant CLI as claude -p (your subscription)
    participant API as Khala API
    CC->>Hook: SessionEnd / PreCompact (transcript_path, cwd, session_id)
    Hook->>Worker: event file in ~/.khala/tmp, detached process
    Hook-->>CC: exit 0 at once
    Worker->>API: resend queued uploads (POST /observations/ingest)
    Worker->>CLI: transcript + files touched
    CLI-->>Worker: { request, observations }
    Worker->>API: POST /observations/ingest
    Note over Worker,API: only if local distillation fails or the API refuses:<br/>POST /observations/infer (transcript)
```

- **The hook only dispatches.** Claude Code gives `SessionEnd` a short time limit and a distillation
  takes about 25 s. The hook writes the event to a private file and starts a detached worker
  (`node session-distill.js`) that outlives Claude Code.
- **Worth distilling.** The worker runs `claude -p` only when the session touched a file, or when you
  wrote an explicit "record this" marker (such as "we decided", "remember" or "from now on") and enough
  text, or stated at least 60 characters (questions left out), or told a change, a number or a name in one sentence of at least 25 (orders and thanks left out), or when the agent called `save_memory` or `correct_memory` for you and it was not stored, unless you said no.
  Otherwise nothing runs and nothing of the session leaves the machine.
- **Isolated child.** The distiller runs with `--model $KHALA_DISTILL_MODEL` (default `haiku`), no
  tools, no MCP servers, and without any `KHALA_*` variable or credential in its environment. It
  stops after `KHALA_DISTILL_TIMEOUT_MS` (45 s). `CLAUDE_CODE_PATH` points at the binary when it is
  not in `~/.claude/local/claude` or on `PATH`.
- **Per repository.** The session is distilled once; each observation goes to the repository of the
  files it explains (`project-id.js`). With no file, it goes to the repository it is about, among the
  ones the session worked in: those of its files and of its commands (`session-repos.js`). What is
  about none of them goes to the session's project: `KHALA_PROJECT`, else the repository or folder it
  was opened in. In a folder that only holds repositories, a session that worked in a single one
  stores it all there. The fallback below infers for one project only: with several repositories, the
  one of the folder the session is in when it ends.
- **Fallback.** With no `claude` CLI, no subscription, a timeout or unreadable output, or when the
  API refuses the observations, `session-capture.js` sends the transcript (up to 48,000 characters)
  to `POST /observations/infer`, and the server distills it. The worker waits up to 45 s for it.
- **Notice.** When the last local distillation failed because the `claude` command is missing or
  logged out, the next session start tells the person how to fix it (`distill-notice.js`), from the
  audit trail: once per failure, at most once a day. The model never sees the line, and sessions of
  the memory control group and of restricted projects do not show it.
- **Queue.** An upload that does not reach the API waits in `~/.khala/projects/<project>/queue.json`
  (up to 200 entries, never the key or the URL) and goes first at the next distillation.
- **Audit trail.** Every step above writes one line to `~/.khala/audit.log` (`audit-log.js`): the
  dispatch, the start, the local `claude -p` (`ok`, `none`, or `failed` with the reason: binary not
  found, timeout, or the exit code with a fixed label such as `usage limit reached` or the error
  class; the CLI's own text is never copied), each upload with its HTTP status or
  `queued`, each queued upload resent (`drain`, tagged with the session that queued it), and the server fallback with its status and how many observations it stored. Only fixed
  fields and short values; a URL or a key in an error message is redacted. Prism writes its
  reports there too (see above). `/khala:audit` prints it;
  `KHALA_AUDIT=0` turns it off.
- **Recursion guard.** The child session carries `KHALA_DISTILLING=1`, and every Khala hook stays
  quiet inside it.
- **Parts (off by default).** When the org turns it on in the console (`captureParts`;
  `KHALA_CAPTURE_PARTS` on the machine wins, `1` on and `0` off), `capture-parts.js` checks at the end of
  each turn (`Stop`) how much conversation came since the last distillation, and dispatches the same
  worker when it reaches `KHALA_CAPTURE_PART_CHARS` (30,000), or when `KHALA_CAPTURE_PART_MINUTES`
  (15) passed with at least 2,000 characters. Why: a distillation reads at most the last 48,000
  characters it is handed. On 237 sessions of one machine, 40% lost text that way even with
  `PreCompact`. A turn with few new bytes is ruled out without reading the transcript. A part is
  long enough for the model to decide (2,000 characters), file or not, since 0.19.2: a production
  `terraform apply` run with `!` was dropped before. A shorter last stretch (`PreCompact`,
  `SessionEnd`) with no file, few commands, nothing recorded and little stated is skipped, and the audit log says
  how many characters were left out (`lostChars`). A part that did not go through (local and server distillation both
  failed) is tried again only after the interval or another part's worth of text, never every turn.
  A part counts only the tool errors of its own stretch.
- **A host that opens the agent once per message.** Khala Smart Agents runs one `claude -p` per
  message, so every answer ends with a `SessionEnd`. It sets `KHALA_IDLE_MINUTES`, and then a
  `SessionEnd` counts as the end of a turn: a part goes when it is due, and one worker per session
  (`agent-idle.js`) waits for the conversation to stay quiet that long and reads the rest together. If
  that is still too little to distill, the stretch waits for the next message. A worker lost with the
  machine leaves the offset and the stamp where they were, and the next answer of the same agent,
  account and project, in any conversation, reads what was left (up to 3 tries). Parts go even with `captureParts` off in the org.
- **One worker per session.** A worker holds a lock per session while it distills. A part gives up
  when another worker holds it (the next turn tries again); `PreCompact` and `SessionEnd` wait for
  it, then read from where it stopped, so no stretch is distilled twice. The holder refreshes the
  lock between its steps; a worker that died leaves it stale after `KHALA_DISTILL_TIMEOUT_MS` plus
  2 minutes, and the next one takes it over.

## Session usage — `session-usage.js` (`Stop`, `StopFailure`, `PreCompact` and `SessionEnd`)

Tells Khala what the session really spent, so the console shows measured cost next to its
estimates. The hook adds up the `usage` the model reported for every request in the session's
transcript (the subagents' too) and sends the totals per UTC day and model to
`POST /metrics/session-usage`. It reads numbers only: no prompt, no answer, no file path.

| Rule | Why |
| --- | --- |
| one request = one message id, with the highest value seen for each meter | a message is written over several lines, and a line written while the answer streams carries a smaller output count |
| the report carries the session's totals so far | the server raises its totals and never lowers them, so a repeated or late report changes nothing |
| `Stop` reports at most once every `KHALA_SESSION_USAGE_INTERVAL_MS` (10 minutes) per session; `PreCompact` and `SessionEnd` always report | a session can stay open for days, and the console should not wait for its end |
| the hook only dispatches; a detached process reads the transcript and sends | a long transcript does not fit `SessionEnd`'s 1.5 s |
| only lines whose session id is this session's count | a resumed or forked session starts with a copy of the earlier session's lines; counting them again inflated the totals by about 20% (measured) |
| above 200 (day, model) rows, the rows go in several reports | the server takes 200 in one |

`KHALA_SESSION_USAGE=0` turns it off, and the session bar's cost with it. Each report writes one line to the audit trail (`usage
report`, with `recorded`, `rejected` and the HTTP status, or `failed` and the error class). Any
failure is silent.

Every `Stop` between two reports also starts a worker, for the session bar's cost alone: it reads
the same totals and leaves them per model in `~/.khala/bar/<session>.json`, with no request. One per
session at a time (a lock file in the private temp folder, taken again after 2 minutes if a worker
died), and the totals never go back, so a slower worker does not undo a newer reading. A session
without a project, or with a restricted one, still gets its cost on the bar; nothing is sent.

### Prism's control group — `read-gate-arm.js`

Tokens Prism keeps out of the context are not money saved: a denial costs extra turns, and each
turn rereads the context. To know what Prism does to the real cost of a session, the console
compares sessions with it and without it. When the org turns the control group on
(**Organization → Settings → Memory in sessions → Measuring**; `KHALA_READ_GATE_CONTROL` on the machine wins), about
one session in ten is drawn into the control group, where Prism looks at each file as usual and
does not deny.

| Rule | Why |
| --- | --- |
| off by default | the sessions of the control group give up Prism's savings on purpose: the org decides |
| the group is drawn from the session id alone, and the server makes the same draw | every hook of a session is its own process and all must reach the same group; and the group is never this machine's word |
| whether a session takes part is decided once, at its first whole read of a large file or its first usage report, and kept for the session (renewed while the session runs) | the org turning the experiment on or off never moves a running session into or out of a group |
| a session Prism already denied a file in takes no part, whatever its draw; neither does one whose decision cannot be kept | a session that started before the experiment, or before this version, must never count as control |
| a session with Prism off anyway (the org's setting, or `KHALA_READ_GATE=0`) takes no part; nor does one on a machine that does not report usage (`KHALA_SESSION_USAGE=0`) | there is nothing to compare |
| a session left idle for more than a week loses what it kept, and decides again if it is resumed | known limit: the state files of a session are cleaned up after a week without a write; a running session renews them at each usage report |
| in a control session Prism does everything but deny: it looks the file up, builds the map and notes the file | the console compares the sessions where Prism acts on a file; without the note, sessions that never read a large file would hide the effect |
| the session usage report carries the group and the number of files Prism acted on (denied, or noted) | the console compares the real cost of the two groups; with the control group off the report carries neither. The number is comparable between the groups only as "none or some": after a first denial the agent behaves differently |
| a treatment session in which Prism is turned off later goes on counting as treatment | known limit: it can only make the measured effect smaller |
| if the server refuses the report's shape (400), the usage goes again without the memory group and ids alone; if that is still refused, they come back and the other extras go one at a time (the split by branch, then those two), so a 400 caused by another part never costs the memory group; only if all of that is refused does the usage go alone. The audit line says which was left out | a server that does not know the experiment must not lose the usage |

### The memory control group — `memory-arm.js`

The console estimates what memory saves from what each observation cost to discover. To know how
much of that estimate is real, it compares sessions with memory and without it. While the control
group is on (`memoryControl`, **on by default**; **Organization → Settings → Memory in sessions →
Measuring**; `KHALA_MEMORY_CONTROL` on the machine wins), about one session in ten is drawn into the control
group, where the hooks give the model no memory.

| Rule | Why |
| --- | --- |
| on by default, and the console says so | a calibrated number needs a sample in every org; the org may turn it off |
| the draw is `sha256("memory\n" + sessionId)`, first 32 bits, modulo 100, below 10; the server makes the same draw | the salt makes it independent of Prism's draw (the two experiments cross without mixing); the group is never this machine's word |
| decided once, at the session's first hook that asks (session start, as a rule), and kept for the session (renewed at each usage report) | the org turning the control group on or off never moves a running session into or out of a group; a session the draw puts in the control group waits, at its start, for the org's fresh settings before deciding |
| a session whose start already gave the model memory takes no part, whatever its draw; neither does one whose decision cannot be kept, nor one on a machine that does not report usage | a session resumed from before this version must never count as control |
| in a control session, session start asks the API for no digest and prints nothing; the per-prompt context, the answer from memory and the error recall search nothing; subagents get what session start gave (nothing); Prism hands over the file's map alone, never memory (without a map that guides, the read goes through) | a digest request would count a delivery the model never got. The project map is not memory and still goes. The session is still captured: it makes memory for the others |
| nothing on the session bar says the session is a control | the person being measured must not change how they work because of it |
| the answer from memory and the error recall keep the ids of the observations they injected (the fact or the fix, never a skipped candidate nor the split hint) | the usage report carries them, so the server counts what each one saved, once per session |
| the usage report carries the group (`memoryArm`, every report) and the latest 200 ids (`injectedObservationIds`, the first report of a batch) | ids only, never their text; with the control group off, the group is left out and the ids still go. The other agents' usage report (`agent-usage.js`) carries them too |
| known limit: the MCP tools still answer in a control session | it can only make the measured effect smaller |

### Cost by branch — `usage-deliveries.js`

The session's total says what the AI cost, not what was delivered for it. When the org turns the
cost by branch on (`costByBranch`, off by default; `KHALA_COST_BY_BRANCH` on the machine wins), the
usage report also carries `branches`: the same requests added up per git branch, the commits the
session made on each branch and the pull request it opened there. The console then shows what each
branch, and each pull request, cost.

Commits and pull requests are noted around each Bash call, by the two hooks that already run there
(`read-gate.js` before, `error-recall.js` after): no new process, and nothing runs `git`.

| What | How it is read |
| --- | --- |
| the branch of a request | the one its transcript line records (`gitBranch`): as Claude Code wrote it: usually the branch of the folder the session was opened in (a worktree included); it does not reliably follow the shell into another folder. No branch there (detached `HEAD`, not a repository) goes under the scope `none` |
| a commit | a line git itself appended to the HEAD log of the command's folder (`.git/logs/HEAD`) while a Bash call of the session ran: `… commit: message`. Before a command that says `commit` the size of the log is marked; after it, what was appended is read (`git-head-log.js`). The branch is the one HEAD was on when the commit was made, read back from the checkouts the log records. A quiet commit (`-q`), one made by a script or deep inside a long command counts |
| the pull request | the address `gh pr create` or `glab mr create` printed, in a call that did not fail, alone on its line, when it is a `github.com` pull request or a `gitlab.com` merge request of one of the repository's remotes; the last one for the branch. Its branch is the one the command names (`--head`, `--source-branch`) or, when it names none, the branch the folder is on after the command |

In doubt, it does not count:

| It does not count | Why |
| --- | --- |
| an amend, a cherry-pick, a revert, a merge commit, a commit replayed by a rebase | git records them under another name: they change or copy work, they are not one more commit. One that stops on a conflict and is finished with `git commit` is recorded as a commit, and counts |
| a commit made while HEAD was on no branch, before a rebase (a pull that rebases included) in the same command, or before the first commit of a branch created without history (`git checkout --orphan`) | its branch cannot be told |
| a commit made in another folder than the one the command started in (`cd ../worktree && git commit`) | that folder's log was not marked. When the shell is already there, the commit counts if the folder is a worktree of the session's repository |
| a commit of a command that does not say `commit` (a script that commits) | the command is not marked: every Bash call would pay for it |
| a pull request of another repository (its address is of none of the remotes), opened with `--repo`/`-R`, in the browser (`--web`) or as a dry run; for `glab`, with `--head`, `--related-issue` or `--create-source-branch` | it is not this project's, or the command opened none |
| a command with two openers, or with another `gh`/`glab` call before the opener (`gh auth status` and `glab auth status` aside: they print no address; since 0.7.20); an output with more than one pull request address, an address inside a sentence, or "already exists" | it does not tell which pull request this call opened, if any |
| a pull request that names no branch in a command that moves to another working tree or points git or the forge at one (`cd`, `pushd`, `git -C`, `--git-dir`, `--work-tree`, `GIT_DIR=`, `GIT_WORK_TREE=`, `GH_REPO=`); one whose branch flag is given twice or cannot be read (a variable, a value with a space); one that names a fork's branch (`owner:branch`) other than the branch the folder is on. One plain `cd` to an existing folder of the working tree the command started in counts (`cd /path/to/repo && gh pr create`, `cd ./api`, `cd ..`), since 0.7.20; a bare name (`cd api`, which the shell may look up in `CDPATH`), `~/…`, a variable, `cd -`, `pushd`, a second `cd` and a `cd` that is not the whole step (`builtin cd`, `time cd`, one with a variable set for it) do not. A move the text of the command does not spell (a script, an alias, `eval "…"`) is not seen | it may not be on the branch it would count on |
| for a pull request: what is inside quotes, or in a whole quoted `"$(cat <<'EOF' … EOF)"` (a title or a body that names the opener), a command longer than 16 KB, what comes after the first 64 KB of the output, and an opener followed by any other step than a filter its output is piped through (`| tail -3`, `| head -n 5`, `| grep -v x`, `| cat`; not `head -c`) | it is text, not a command; and a later step may change branch or print an address of its own |
| a commit or pull request on a branch the session spent no request on, or in another repository than the one the session was opened in | the split is by the branches of the session's requests, in the session's project |
| a commit or pull request made outside the session's Bash calls | nothing marks it |
| a pull request on a self-hosted forge | the address is not sent; the usage of its branch still is |

Known limits: a step before the opener that prints a pull request address (`cat notes.md; gh pr create … | tail -1`) is taken for the opener's when the opener fails behind a filter; a `gh` call hidden in quotes (`sh -c 'gh pr view …'`) before the opener is not seen either. A move git records with no line in the log (`git symbolic-ref HEAD` with some versions of git) is not seen, so a commit made before it in the same command counts on the branch it moved to. A filter may cut the line that says a pull request already existed (`| tail -1`), and that pull request then counts as opened by the session, on its own branch. A commit someone makes by hand in the same folder while a marked command of the
session is running is taken for the session's. Two sessions that run such commands in the same
folder at the same moment both count the commit. The branch a line records is usually the session
folder's, so the usage of a session that works in another folder (a sibling worktree) shows on the
branch the session's own folder was on, while a commit made there shows on its own branch only if
the session also spent a request on it. A commit that squashes earlier ones (`git reset --soft` then `git commit`) counts as one more. A repository that keeps its refs in the `reftable` format has no such log, and counts nothing. A command that adds more than 1 MB to the log, or a log
rewritten while the command ran, counts nothing. The notes of a session live in `~/.khala/tmp`
(0600: the repository's folder, the branch, the commit id, the address) and are pruned after a week
without a change, so a session open longer than that may lose its first commits. A session sends at
most 100 branches and 400 rows, the heaviest first; the session's totals never depend on the split.

Only branch names, counts and that one address leave the machine: no commit message, no commit id,
no diff, no file path.

### Usage by role — `usage-roles.js` and `usage-account.js`

With the smart quota on (`smartQuota`, off by default and turned on per org by Khala's team;
`KHALA_SMART_QUOTA` on the machine wins), the usage report also carries `roles`: the same requests
added up per role, activity and Claude account, so the console can show what each kind of work cost.

| Where the request was made | Role and activity |
| --- | --- |
| a subagent of type `Explore` or `claude-code-guide` | light, search |
| a subagent of type `web-fetch` | light, reading |
| a subagent of type `Plan` | planner, plan |
| a subagent whose type ends in `reviewer` | checker, review |
| a turn of the main conversation that changed a file other than a document (`.md`, `.txt`…) | builder, code |
| the part of a turn up to the plan it handed in (`ExitPlanMode`); what follows is told by its own tools | planner, plan |
| a turn that only read or searched (`Read`, `Grep`, `Glob`, `WebFetch`, `WebSearch`) | light, reading or search |
| anything else: a turn that ran a command, called another tool or used none; a subagent of another type | sent without a role, never guessed |

- **Always whole:** the split has the same requests as the totals. Above 100 entries or 400 rows, the
  lightest ones are added up in the entry without a role. A session with more than 200 (day, model)
  rows sends no split.
- **Usage limit:** each time Claude Code answers that the limit was reached counts as one `quotaStops`,
  on the model in use. A passing refusal (`Server is temporarily limiting requests`, `Request rejected
  (429)`) does not count.
- **An older server** refuses the report (400), and the usage goes again without the roles.

**The account goes as a code.** The transcript does not say which account answered, so the account in use
is noted at each prompt and at the end of each turn, a turn stopped by the limit included. Only between two notes that agree is the account
known. The hook reads the account's opaque id (`oauthAccount.accountUuid` in Claude Code's
`.claude.json`, or `CLAUDE_CODE_ACCOUNT_UUID`), never the name, the e-mail or a token; it keeps a
fingerprint in `~/.khala/tmp` (0600, for 35 days after the session's last turn) and sends a hash of it with the organization's id. The same account
has one code on every machine, and another in another organization. With an API key, a gateway token or a
cloud provider (`ANTHROPIC_API_KEY`, `ANTHROPIC_AUTH_TOKEN`, `CLAUDE_CODE_USE_BEDROCK`…), no code goes.

The organization's id comes from `GET /me` and stays in `~/.khala/organization-<account>.json` for 30
days per credential; with the API out, the old copy is used. Delete the file to ask again.

Known limits: a key set by `apiKeyHelper` is not seen, and the signed-in account is taken for the payer;
only Claude Code sends the split, not the other agents.

### What the agent read after a denial — `read-gate-followup.js`

The same detached process measures what Prism's denials really saved. A denial saves the
file minus what Prism handed over (the gross saving); what the agent then reads of the same
file is only known later. For each file Prism denied in the session, the process reads the
transcript and sends to `POST /metrics/read-gate/followups` the characters read after the denial,
the number of reads and whether a whole read happened. The console subtracts that and shows the
net saving, split by what the denial handed over (map or memory).

| Rule | Why |
| --- | --- |
| only files in Prism's own list for this session, and only when the denial is in the transcript | a file without a denial line is unmeasured, which is not "read nothing" |
| the denial is the errored result of a call that targeted the file and carries Prism's text | another command's error can quote that text |
| a read counts when its result came after the denial | what was read before the denial was not caused by it |
| `Read` and `Grep` count when they target the file and did not fail | a failed read delivered nothing |
| `Bash` counts when a command that prints file content (`cat`, `sed`, `head`, `tail`, `grep`, `rg`, `awk`…) has the file as an argument, resolved against the command's directory (an earlier `cd` is followed), and the output does not go to a file | `git add file`, `eslint file` or `sed -i` name the file without putting it in the context |
| a failed Bash command counts, but never as a whole read, and not when it never ran (blocked by a hook, refused at the permission prompt, interrupted) | a failed command still delivered its output; one that never ran delivered nothing |
| flags are not interpreted: every argument of a printing command that is not a flag and not a redirect target is taken for a file | which word is the pattern of a `grep` or the value of a flag depends on each tool's rules, and guessing them lost real reads; in doubt, the file counts as read |
| a subagent's reads count only with `KHALA_READ_GATE_SUBAGENTS=1` | a subagent Prism does not act on reads the file with or without a denial |
| a read is whole only when it asked for the whole file (a `Read` without a range, or a Bash command that is one plain call printing one file as it is: `cat f`, `less f` or `more f`, with no quote, no shell syntax, no glob, no flag and no `..` in the path) and its result is about as large as the file was at the denial or is now, whichever is larger (Prism records the size at the denial, and without that record nothing is whole; a `Read` result is compared without its line numbers and the client's notices). Any other shape (`wc -l f && cat f`, `sudo cat f`, `cat "f"`, `cat -n f`, `nl f`, `bat f`, an output the client cut) counts its characters, but not as whole | the server never takes that mark back, so the rule says what is allowed; the re-read rate can come out a little low |
| a Bash command sent to the background is not counted | its result is a notice, not what it printed |
| not seen: a file reached through a variable, a glob, `xargs`, a script, a command substitution (`echo $(cat f)`, backticks) or a command outside the list (`git diff`, `tac`, `jq`, `diff`); output sent to a device (`cat f > /dev/stdout`); a command after a single `&` (`sleep 1 & cat f`); a word in `$'…'` quotes with an escaped quote in it; a command behind a shell keyword or in braces (`if … then cat f`, `! grep x f`, `{ cat f; }`) or a prefix with flags (`sudo -u x cat f`); a search over a directory (`Grep`, `grep -r x dir/`); a command longer than 64 KB, or what comes after its 200th `cd` or after a `cd` to a path longer than 4096 characters; a `cd` inside the branches of a `case`, or a `case` the plugin does not recognise as one | the net saving can come out a little high |
| counted though not a read of the file, or not caused by the denial: a search for the file's name (`grep -rn a.js docs/`), the file as a flag's value or as a pattern file (`grep -f a.js other`), a partial read sent in the same turn as the denied one, and the whole output of a command line that reads the file and also does something else (`sed -n 1,5p a.js && npm test`) | the net saving can come out a little low, which is the side the measurement errs on |
| what counts is the size of the tool result | it is what entered the model's context (a `Read` result carries line numbers) |
| one Bash result that names several denied files is split equally between them | the result does not say which file each line came from |
| the report carries the totals so far, and the server only raises them | the session reports every 10 minutes and again at the end |

A session without a denial sends nothing. Each report writes one line to the audit trail
(`read-gate followup`, with `n=` the files sent in reports the server accepted). It runs with the session usage report,
so `KHALA_SESSION_USAGE=0` turns it off too: the console then shows those denials as not measured.

## Smart quota — `quota-guard.js`

> [!NOTE]
> **TL;DR** — before each request to the model, the plugin compares what the task spent with the cap your
> org set for that kind of work. At the cap it sends nothing and asks you. Off by default (`smartQuota`,
> turned on per org by Khala's team; `KHALA_SMART_QUOTA` on the machine wins).

| Piece | What it does |
| --- | --- |
| `quota-start.js` | At the session start, brings the org's policy and marks the session as watched. |
| `quota-mod.ts` | Inside Claude Code (`turn.step`, `session.compact`, `agent.spawn`): holds the request, asks you, reports what was spent. Registered in `session-bar.tsx`. |
| `quota-guard.js` | Decides: `node quota-guard.js <hello\|check\|decide\|record\|route>`, JSON in, JSON out. |
| `quota-rules.js`, `quota-ledger.js`, `quota-policy.js` | The arithmetic, the spending kept on the machine and the copy of the policy. |
| `quota-prompt.js` | The partial pause, where modules do not run. |

**What holds a request**

| Reason | When |
| --- | --- |
| cap of the task | what the session spent in that role reached the policy's `taskCap` |
| cap of the day | what you spent in that role in this project today, in every session, reached `dayCap` |
| heavy work on an economy model | planning, code or review on a model of the economy tier, unless the policy itself gives that role one |
| review on the author's model | the reviewer runs on the model that wrote the code in this session |

- **The question** offers half of the cap more, for the task or for the day. When your org asks for a reason,
  no button approves: the text you write does.
- **What is approved is a fingerprint** of the session, folder, role, model, account, exact request and extra
  amount. Change one and it is another request. An approval lasts 10 minutes and works once.
- **A message approves nothing.** Only the plugin's own question, or the approval in Khala, does.
- **The role** follows [the table above](#usage-by-role--usage-rolesjs-and-usage-accountjs). Work it cannot
  classify counts in the cap of Build here, while the usage report still sends it without a role.
- **A broken check pauses.** An error in the guard, or spending it could not write down, never lets the next
  request go.
- **Khala out of reach:** the copy of the policy counts for 7 days, and then the session goes on without the
  quota, with a notice. You still answer for your own task; the cap of the day waits.
- **A cap raised** in the policy counts for new sessions; a cap lowered counts at once.

**Files:** `~/.khala/quota/` (the spending, 35 days) and `~/.khala/quota-policy-<account>-<project>.json`, all
0600. The spending file keeps the start of the text of the open request and of each subagent's (2,000 characters, with the
credentials the plugin recognizes masked), which is what you approve.

**Known limits**

- It is a brake for honest work, not a wall: a program that runs as you can change these files.
- The day is São Paulo's, and turns at midnight there. A request you interrupt reports no usage, so it is not counted.
- Without modules (`quota-prompt.js`) only the caps stop you, at the next prompt or tool: no question, no
  model choice, and a request already on its way goes through. Counting starts when the hook first sees the
  session.
- Only Claude Code pauses, not the other agents.

[`docs/quota-guard-proof`](../docs/quota-guard-proof/README.md) runs all of it in the real Claude Code,
against a model on your machine, with no account and no cost.

## Work to pick up — `work-capture.js` and `work-resume.js`

When a session stops with work to do, the next one in the same folder offers to go on, whatever the Claude
account. What the person sees and what is kept are in the [main README](../README.md#pick-up-where-you-stopped).

| File | What it does |
| --- | --- |
| `work-capture.js` | The hook. Starts a detached process and returns (about 50 ms). The process reads only what the transcript gained since the last turn, adds the git facts and saves. |
| `work-state.js` | Folds transcript lines into the state: title, last request, steps (`update_plan`, `TodoWrite`, `TaskCreate` and `TaskUpdate`), recap, open question and pull requests. Masks and caps every text. |
| `work-store.js` | `work.json`: what to keep and which work to offer. |
| `work-resume.js` | The text for the person and the one for the model, at session start. |

| Decision | Why |
| --- | --- |
| No model is asked for a summary | the account that reached its limit could not answer |
| Offered only with `source: startup` | after `/clear` the person chose to start over (the cleared work is never offered), and a resumed or compacted session already knows |
| Not offered: a session whose transcript changed in the last 2 minutes, unless it ended or reached the limit | it is at work in another window. A long tool run writes nothing, so a quiet session may still be open: the model is told so |
| The offer ends when a session that got it has steps of its own, or when three of them worked without a list | the second account may be at its limit too, a question about something else must not cost the work, and in the terminal the list is optional |
| One session at a time: while one that got the offer is at work, no other gets it | two sessions would do the same step |
| Work taken over stays in the file, marked, and is open again only if its own session goes on | deleted, closing its old window would bring it back |
| A session that ended or hit the limit is at work again only when it answers | Claude Code goes on writing in the transcript after the error |
| Session start deletes what is older than 7 days, of every account and project | a key that changed or a project never opened again would keep it forever |
| A new session is known from its start, and session start reads what the known ones wrote after their last save | an app closed by force, or an interrupted turn, fires no event |
| It also goes in the memory control group and with Khala down | it is the state of the work, not memory |
| The model gets it as data, with the order to check git and ask again for every permission | a permission is valid only in the session it was given in |

Nothing is shown with `KHALA_SESSION_CONTEXT=none`. `KHALA_WORK_RESUME=0` turns all of it off.

## Meeting minutes — `meeting-minutes.js` (`SessionStart` and `UserPromptSubmit`)

The person asks for the minutes in the console and picks their own Claude Code. What they see is in the
[main README](../README.md#meeting-minutes-with-your-own-claude-code). The hook only starts a detached
worker, which asks `GET /meetings/minutes-request/task`, runs `claude` and sends the text to
`POST /meetings/minutes-request/minutes`.

| Decision | Why |
| --- | --- |
| The hook makes no request | the prompt never waits on Khala |
| At most one question a minute per account; meetings off holds for 6 hours, except in a new session | most orgs have no request waiting, and a prompt must not cost a request |
| `--safe-mode` and `--no-session-persistence`, with no attempt without them | another plugin's hook, or the session file, would keep what was said |
| One worker at a time per account, and the request is read with the lock held | two sessions would write, and pay for, the same minutes |
| Two failures and it stops, with one notice | a request that cannot be written would spend tokens every minute |
| The request given up goes along (`?skip=`) | the API does not send what was said again every minute |
| A session that called a minutes tool of the claude.ai connector is no longer distilled (`private-minutes.js`) | the server cannot tell that connector from claude.ai itself, and the minutes must not become team memory |
| The API down while sending: three attempts, nothing saved on the disk | the minutes are personal, so they never go to the retry queue |

## Session bar — `session-bar.tsx`

A Claude Code **module** (`"modules"` in `hooks.json`), not a command hook: it draws above the
prompt and reacts to clicks. The idea and the mechanics come from
[effortless](https://github.com/HeyCubit/effortless) (MIT); the memory pieces are Khala's.

| Piece | What it shows |
| --- | --- |
| who | Who is signed in and the organization (`ana@acme`), from `GET /me` (`name`, else the e-mail, and `tenantName`). |
| folder and branch | The current folder and git branch (the desktop app does not draw the terminal status line). |
| project | The session's project, and whether Khala answers `/health/ready` (checked every 60 s, only with a credential). |
| cache | Only as an alert: under 5 minutes left on the prompt cache, or cold. Counted from the last main-chat response; the TTL (5 min or 1 h) comes from the response itself. When cold, it also says what the next message costs to resend the whole context (`next $0.90`). |
| session cost | What the session cost so far at list price (`session $1.23`): input, cache writes, cache reads and output, per model, read from the transcript by `session-usage.js` at the end of each turn. For a subscription, it is what the same use costs on the API. Hidden for a model outside the price table. |
| saved | What memory saved you this week (`saved ~38k tok/wk (est.)`; an estimate, and `mainframe`, `hacker` and `win95` draw only `⇣ 38k`), the same number as the portal's ranking: `me.savedTokens` of `GET /ranking?limit=1`, kept per account for 5 minutes in the plugin's store. Hidden while isolated or before the first read. What Prism saved in this session is in `/khala debug`. |
| sharing | Only when you are isolated (`⊘ solo`); sharing with the team is the usual state and says nothing. |
| ranking | Your position in the week's savings ranking, from the same read; hidden when you are not in it. |
| **summarize** | Runs `/compact` in place; Khala's `PreCompact` distills the session first. |
| **restart** | Writes a summary by forking the model over the chat, runs `/clear` and sends the summary to the clean chat. `/clear` fires `SessionEnd`, so the session still reaches memory. Shows only while lit: from 60% context, or from 20% with a cold cache. |
| **fork** | Off unless turned on in Preferences. Writes the same summary, but leaves this chat as it is: the summary goes to a private file (`fork-summary.js`, `~/.khala/tmp`, 0600) and the bar copies `claude "$(cat …)"`, which opens a new session with it, to the clipboard (or shows it in a toast when there is no clipboard). The new session starts light, without this chat's context. On Windows no command is built: the toast names the file (`~/.khala/tmp/fork-*.md`, the newest is the last fork) to read in a new session. A terminal too narrow for three buttons drops fork; below 72 columns some styles can break into two lines. |
| **update** | Shows with the version (`update 0.17.0`) only while there is a newer plugin, and not before the login. Runs `claude plugin marketplace update khala` and then `claude plugin update khala@khala --json`, one process after the other. In the terminal it then runs `/reload-plugins`, and this session changes to the new version when the current reply ends. The desktop app, the editors and the Agent SDK refuse that command from a plugin, so there a toast asks you to type it or open a new session. When a step fails, a toast gives the reason and the commands, and the button stays. `claude` is looked up on the PATH, then in `~/.local/bin`, then (on Windows) as `claude.cmd`. On a bar of 80 columns or less, some styles can break into two lines while it shows. |
| **phrase buttons** | Up to 3 of the person's own (`barPhrases` from `GET /me`), last on the bar. A press sends the phrase as the person's message (`$.prompt.submit` with `asUser`); while a reply is running it waits in the queue. The same phrase is not sent again until it leaves the queue and 2 s pass; a different one may queue. Each takes its name plus 8 columns in the terminal, or 2 elsewhere. Without room, the line's parts shorten first; then the phrases leave from the last one, before fork. A refused phrase shows a toast with the reason. `@file` in a phrase is not expanded. An item that is too long, starts with `/`, or has a control character, a zero-width space or a text-direction mark is ignored. |

In the portal, **account menu → Preferences** (`/preferences`), each person picks a style
(the originals `classic`, `mainframe`, `hacker` and `win95`; from the IRC-script era `mirc`, `bbs`,
`avalanche` and `ninja`; and `matrix`, `messenger` and `pager`), which pieces to show, and when a
copy of the bar appears below the prompt next to the status line (`never`, `alerts` or `always`),
writes the phrase buttons, and turns **summarize**, **restart** and **fork** on or off (`barButtons`
from `GET /me`: the ones turned on; without the field, **summarize** and **restart**; **update** and the phrases do not
turn off). The **version** piece is still accepted from the portal but no longer draws: `/khala debug` says the version. A button turned off takes no room on the bar. With **restart** off, the bar no longer lights it up
when the chat gets heavy.
Everything in the bar is lowercase, in every style. The choice lives on the user and applies on
every machine; the bar reads it from `GET /me` with the hooks' key, sent only to the host paired
with that key. A narrow terminal drops pieces in a fixed order (folder, sharing, ranking, cost,
project, who, savings); the cache alert stays.

The bar learns project, the session's tokens and Prism's savings from the command hooks through
`~/.khala/bar/<session>.json` (`bar-state.js`: file `0600`, atomic write, no secret and no text you
wrote), read every 15 s and at the end of each response.

The bar also rereads where the credential comes from on every 15 s tick, like the hooks on every
event. A `/khala:login` done in another session connects it on the next tick and ends a Connect
that was pending or had failed here (its polling stops, and a device code that answers late is
dropped). A deleted `~/.khala/credentials` brings **connect** back after two ticks in a row, so one
failed read does not flash it. The bar checks that a key exists, not that it is valid: a revoked
key shows only as missing context and failing MCP tools.

**`/khala debug`** prints one line with the plugin version, where the credential comes from, the
context percentage, the cache state and TTL, and the last restart. It never prints a secret. If the
module has not loaded, the command tells you to restart Claude Code or run `/reload-plugins`.

Test the module with the Claude Code CLI (the repository's Jest does not run `hooks/`):

```bash
CLAUDE_CODE_ENABLE_FUNCTION_HOOKS=1 claude plugin test .
```

## Run a hook by hand

Every hook reads its event as JSON on stdin and resolves the credential like a real session. To see
the session-start output for the current repository with your machine credential:

```bash
echo '{"session_id":"manual","cwd":"'"$PWD"'"}' | node hooks/session-start.js
```

## Internal variables

The plugin sets these itself; you do not need them:

| Variable | Set by | Purpose |
| --- | --- | --- |
| `KHALA_DISTILLING` | `session-distill.js` | Marks the distiller's child session so every Khala hook stays quiet inside it. |
| `KHALA_DISTILL_WORKER`, `KHALA_DISTILL_EVENT_FILE` | `session-distill.js` | Start the detached worker and point it at its event file, which must sit in the private scratch directory. |
| `KHALA_WORK_EVENT` | `work-capture.js` | Starts the detached process and hands it the event, a few short fields. |
| `KHALA_BAR_DIR`, `KHALA_CREDENTIALS_FILE` | the test suite | Move bar state and the machine credential to a temporary directory. |

None of them is ever read from a `.env` file.
