**English** · [Português](README.pt-BR.md)

# Khala for Claude Code

> [!NOTE]
> **TL;DR:** Khala is your team's memory inside Claude Code. It distills each session into short
> observations tied to the files behind them, and brings that context back in the next session of
> anyone in your organization. Install the plugin and sign in with `/khala:login`.

**Who this is for:** people and teams who use Claude Code and have an account on the
[Khala console](https://console.khala.p4f.app). When you finish reading, you can install the
plugin, connect your organization, tune it, and you know exactly what it sends to the server.

## Install

```bash
/plugin install khala --marketplace protonss4fun/khala-plugin
```

On Claude Code versions before 2.1.275, add the marketplace first:

```bash
/plugin marketplace add protonss4fun/khala-plugin
/plugin install khala@khala
```

Then open a new session: hooks, the session bar and the MCP server load when a session starts.
The MCP tools use the same login; see [MCP tools](#mcp-tools).

## Sign in

```bash
/khala:login
```

The login uses the device flow (RFC 8628). Claude shows a link and a code; you check that the code
on the page matches and approve in the browser. The key goes to `~/.khala/credentials` (file
`0600`) and covers every project on the machine. To switch organization or server, run the login
again (and update the `api_key` option too, if you set it: it wins over the login). The **connect**
button on the session bar runs the same flow without leaving the terminal.

The login also covers the MCP tools: open a new session after it, or reconnect `khala` in `/mcp`,
so Claude Code connects with the key. There is nothing to copy.

The login talks to the `KHALA_URL` of the environment, or to the default
`https://console.khala.p4f.app/api`. It stores that URL next to the key, and the key is only ever
sent to it.

## What the plugin does

| Piece | When it runs | What it does |
| --- | --- | --- |
| `SessionStart` | start, resume and compaction | Shows you a summary of the project's memory and gives the model up to 8 recent facts. |
| `UserPromptSubmit` | every prompt | Answers from memory when one fact covers the prompt with high confidence. The per-prompt snippet search (`KHALA_CONTEXT_ON_PROMPT=1`) is off by default. |
| `PreToolUse` (`Read`, `Bash`) | before a file is read | When memory covers a large file and the file has not changed since, hands over the summary instead of the whole file. |
| `SessionEnd` and `PreCompact` | end of session and compaction | Distills the session into observations and uploads them. |
| `PostToolUseFailure` and `PostToolUse` (`Bash`) | a tool fails, or a piped test or build run prints a failure | Looks up how the team fixed that error before. Off by default (`KHALA_ERROR_RECALL=1`). |
| Session bar | always | Shows connection, cache and cost state. The **connect** button signs you in. |
| MCP server `khala` | on demand | Six tools served by the Khala API (nothing runs on your machine); see [MCP tools](#mcp-tools). |
| `/khala:login`, `/khala:share`, `/khala debug` | when you run them | Sign-in, your shared-memory switch, and a one-line diagnosis of the bar and the credential. |

Without a credential every hook stays silent: nothing breaks the session or blocks compaction.
Each hook is described in detail in [`hooks/README.md`](hooks/README.md).

## MCP tools

| Tool | Who can use it | What it returns |
| --- | --- | --- |
| `search_memory` | any member with a key | Semantic (kNN) search over the team's code, docs, ADRs and session observations. |
| `get_context` | any member with a key | The relevant context, already trimmed for a prompt. |
| `list_observations` | admins | Recent observations of the organization or a project. |
| `memory_cost` | admins | The measured cost of memory: injected context tokens, events and latency, per developer. |
| `dev_status` | admins | Observations and measured memory cost of one developer, or of the whole organization. |
| `list_projects` | admins | The organization's indexed projects. |

The MCP server is remote: Claude Code calls `https://console.khala.p4f.app/api/mcp` over HTTP.
Each time it connects (session start and reconnect), it runs `hooks/mcp-headers.js`, which sends
the key that `/khala:login` saved (`~/.khala/credentials`) as `Authorization: Bearer`. A key in the
plugin option `api_key` goes in the `x-api-key` header and wins, even when it is revoked: the API
does not fall back to the login, so clear the option to use the login again:

```bash
/plugin configure khala@khala
```

The MCP address is fixed to production; the `url` option and `KHALA_URL` do not change it. A login
to another server is never sent there, so the MCP tools stay off with it. `KHALA_API_KEY` in the
environment does not reach the MCP tools: Claude Code runs the helper without credential variables.
So the MCP tools always use the machine login, whatever key the hooks use: when the hooks take
`KHALA_API_KEY` (or a project `.env`) for another organization or a self-hosted server, the MCP
tools still query the organization of the production login on the machine. To align them, sign in
again with `/khala:login`, set the same key in the `api_key` option, or keep them off by deleting
`~/.khala/credentials` or disabling `khala` in `/mcp`.

The helper needs a Claude Code version that runs `headersHelper` for plugin MCP servers (checked
on 2.1.333). On an older one, paste the key into `/plugin configure khala@khala` instead.

The server enforces the organization, per-project access, the key owner's role and the plan on
every call. Members see only the two query tools. The management tools need `TENANT_ADMIN` or
`PLATFORM_ADMIN` and a plan that includes them (Pro or higher); otherwise they answer with the
reason. The query tools work on every plan.

## What leaves your machine

The plugin talks only to the Khala API (`https://console.khala.p4f.app/api`, or the `KHALA_URL`
paired with your key), authenticated by your key in the `x-api-key` header. Without a credential,
no hook sends anything; only the login talks to the API.

How Khala handles this data: [Privacy Policy](https://console.khala.p4f.app/privacy/).

| Upload | Content | When | Default |
| --- | --- | --- | --- |
| Prompt | The text of each prompt of 12 characters or more, as you typed it | Every prompt, so memory can answer | On (`KHALA_MEMORY_ANSWER=0` turns it off) |
| File path | The project-relative path of each file of 32 KB or more that Claude is about to read whole | Before the read (`Read`, or `cat`, `bat`, `less`, `more`, `nl` in `Bash`) | On (`KHALA_READ_GATE=0` turns it off) |
| Distilled observations | Title, subtitle, text, facts, narrative, type, a one-line summary of the request, the paths of files read and changed, and the session id | End of session and compaction | On |
| Session transcript | Your messages and the assistant's (up to 48,000 characters) | Only when local distillation does not run or fails (no `claude` CLI, no subscription, timeout, unreadable output) or when the API refuses the distilled observations. The server distills and stores the observations | On |
| Error | The error message, with common secrets and personal data masked | A tool failure, at its first occurrence in the session | Off (`KHALA_ERROR_RECALL=1` turns it on) |
| Context snippet query | The prompt text | Every prompt | Off (`KHALA_CONTEXT_ON_PROMPT=1` turns it on) |
| Session bar | No data; the key goes in the header of `/me` and `/ranking` | Health (`/health/ready`, no key), preferences (`/me`) and ranking (`/ranking`) | On |
| MCP `khala` | The tool arguments the model writes (a query, a project or developer id), with the key from the `api_key` option, else the one from `/khala:login` | When the model calls a tool | On demand |
| `/khala:share` | The sharing switch (`PATCH /me`) | When you run the command | On demand |
| Identification | The repository name (or `KHALA_PROJECT`) and the Claude Code session id | Every call | On |

Local distillation runs the `claude` CLI of your own subscription, on your machine, with no tools
and no MCP servers. Prompts, transcripts and observations go as they are; the server applies the
organization's content filter before storing them.

> [!WARNING]
> Error redaction is **best-effort**. Before an error message leaves the machine,
> `hooks/error-signature.js` masks common secret formats (credentials in URLs, `password=`-style
> values, authorization headers, bearer tokens, known key prefixes, JWTs, long random tokens) and
> common personal data (e-mail addresses, CPF and CNPJ numbers). It cannot recognize every format.
> Keep `KHALA_ERROR_RECALL` off where tool output may carry secrets it would not recognize.

> [!WARNING]
> An observation joins your organization's memory: everyone with access to the project in the
> console can see it. Run `/khala:share` to check or turn off sharing for your user. When it is
> off, the server discards what the capture sends; the upload itself still leaves the machine.

## Local state

The plugin keeps its state under `~/.khala/` (directory `0700`, files `0600`):

| Path | What it holds |
| --- | --- |
| `credentials` | The machine credential (`KHALA_API_KEY` and `KHALA_URL`) written by `/khala:login` and the **connect** button. |
| `projects/<project>/digest.json` | The last session-start summary of each project, shown for up to 7 days when the API is down. |
| `projects/<project>/queue.json` | Up to 200 uploads that did not reach the API, sent again at the next distillation. Never holds the key or the URL. |
| `bar/<session>.json` | Session bar state (project, memory hits, tokens saved). No secret and no text you wrote; removed after 7 days. |
| `tmp/` | Private scratch space for per-session state and the background login's output. Files older than a week are removed when a session starts. |

When `~/.khala/tmp` cannot be written (for example, a read-only home), the hooks fall back to
`<system tmp>/khala-<uid>`, which they accept only as a real directory owned by you, never a
symlink.

## Configure

Nothing is required besides signing in. The plugin reads these variables from the environment
Claude Code runs in. Values marked **yes** in the last column may also come from a project `.env`
(only with `KHALA_PROJECT_ENV=1` in the environment), from `~/.khala/credentials`, or from a `.env`
at the plugin root.

| Variable | Default | What it does | From a file |
| --- | --- | --- | --- |
| `KHALA_API_KEY` | the key from `/khala:login` | Your API key. In the environment, it wins over every other source. | yes |
| `KHALA_URL` | `https://console.khala.p4f.app/api` | The API base for hooks, login and `/khala:share`. Export it before `/khala:login` to use your own server. | yes, paired with the key in the same file |
| `KHALA_PROJECT_ENV` | off | `1` or `true` lets the plugin read `KHALA_*` from the open project's `.env`. | no |
| `KHALA_PROJECT` | the repository name | Forces the project observations go to and the hooks read memory from (the MCP tools search the project the model names, else every project you can access). By default: the `origin` remote's repository name, else the git root folder name, else the current folder name. | yes |
| `KHALA_LANG` | your system locale | Language of everything the plugin shows you: `en` or `pt-BR`. See [Language](#language). | yes |
| `KHALA_SESSION_CONTEXT` | `compact` | What session start gives the model: `compact` (up to 8 recent facts, at most 1,200 characters), `none` or `full`. | yes |
| `KHALA_MEMORY_ANSWER` | on | `0` turns off the answer from memory on each prompt. | yes |
| `KHALA_MEMORY_ANSWER_SHARP` | `0.78` | Score from which the fact itself is injected. | yes |
| `KHALA_MEMORY_ANSWER_SPLIT` | equal to sharp (band closed) | Score from which, below sharp, only a hint to consult `search_memory` is injected. | yes |
| `KHALA_MEMORY_ANSWER_TIMEOUT_MS` | `3000` | Time limit of the memory lookup. | yes |
| `KHALA_CONTEXT_ON_PROMPT` | off | `1` turns on the snippet search on each prompt. | yes |
| `KHALA_CONTEXT_MIN_SCORE` | `0.85` | Minimum relevance of an injected snippet (0 to 1). | yes |
| `KHALA_CONTEXT_MAX_SNIPPETS` | `4` | Maximum snippets per prompt. | yes |
| `KHALA_CONTEXT_TIMEOUT_MS` | `3500` | Time limit of the snippet search. | yes |
| `KHALA_READ_GATE` | on | `0` turns off the summary in place of large file reads. | yes |
| `KHALA_READ_GATE_MIN_BYTES` | `32768` | Smallest file the read gate acts on, in bytes. | yes |
| `KHALA_READ_GATE_SUBAGENTS` | off | `1` applies the read gate to subagents too (not measured). | yes |
| `KHALA_READ_GATE_TIMEOUT_MS` | `2000` | Time limit of the read-gate lookup. | yes |
| `KHALA_ERROR_RECALL` | off | `1` turns on the recall of fixes for repeated errors. | yes |
| `KHALA_ERROR_RECALL_SHARP` | `0.78` | Score from which the fix is injected. `KHALA_ERROR_RECALL_MIN_SCORE` is the old name. | yes |
| `KHALA_ERROR_RECALL_SPLIT` | `0.71` | Score from which, below sharp, only a hint to consult the MCP is injected. | yes |
| `KHALA_ERROR_RECALL_TIMEOUT_MS` | `3000` | Time limit of the error-fix lookup. | yes |
| `KHALA_DISTILL_MODEL` | `haiku` | Model alias the local distillation passes to `claude -p --model`. | yes |
| `KHALA_DISTILL_TIMEOUT_MS` | `45000` | Time limit of the local distillation; past it, the transcript goes to the server instead. | yes |
| `CLAUDE_CODE_PATH` | `~/.claude/local/claude`, then `claude` on `PATH` | Path to the `claude` binary the local distillation runs. | no |
| `NO_COLOR` | unset | Any non-empty value turns off colors in the terminal summary ([no-color.org](https://no-color.org)). | no |

Value rules:

- **Switches** turn on only with the exact value shown (`1`; `KHALA_PROJECT_ENV` also takes `true`)
  and turn off only with `0`.
- **Scores** go from 0 to 1; a sharp or split must be above 0. A split above its sharp is lowered to
  the sharp. An invalid score falls back to the default.
- **Timeouts and counts** (`*_TIMEOUT_MS`, `KHALA_CONTEXT_MAX_SNIPPETS`,
  `KHALA_READ_GATE_MIN_BYTES`) must be positive integers up to 2,147,483,647. Anything else (empty,
  `abc`, `0`, negative) falls back to the default.
- **Files only fill gaps.** A file never overrides a variable the environment sets. The plugin reads
  files for settings only when the key comes from neither the environment nor the plugin option.
  The exception is `KHALA_LANG`, a display preference: a file sets it whenever the environment
  does not, wherever the key comes from. The status bar reads it only from the machine credential
  (`~/.khala/credentials`).

### Language

The plugin resolves its language from the first of `KHALA_LANG`, `LC_ALL`, `LC_MESSAGES` and
`LANG` that names a supported language. A value that starts with `pt` (`pt`, `pt-BR`, `pt_BR.UTF-8`)
selects Brazilian Portuguese; one that starts with `en` selects English. `C`, `POSIX` and other
languages are skipped. With no match, the plugin speaks English. What the model reads is always in
English.

```bash
export KHALA_LANG=pt-BR
```

### Where the credential comes from

The plugin takes the first source that has a key. A key goes only to the URL of its own source:
the plugin never pairs a key from one place with a `KHALA_URL` from another
(`hooks/env-fallback.js`). The MCP tools are the exception: they talk to production only
(`https://console.khala.p4f.app/api/mcp`), with the `api_key` option, else the `/khala:login` key
when that login is for production. With a self-hosted server, keep the key out of the option (use
`/khala:login` or `KHALA_API_KEY`); the MCP tools are then unavailable, unless the machine still
holds a production login.

| Order | Source | URL the key is sent to |
| --- | --- | --- |
| 1 | `KHALA_API_KEY` in the environment | `KHALA_URL` of the environment, else the plugin option `url`, else the default |
| 2 | The plugin option `api_key` (`/plugin configure khala@khala`, kept in Claude Code's secure storage) | The plugin option `url`, else the default |
| 3 | The open project's `.env`, **only with `KHALA_PROJECT_ENV=1` in the environment** | `KHALA_URL` of that file, else the default |
| 4 | `~/.khala/credentials`, the machine credential written by `/khala:login` | `KHALA_URL` of that file, else the default |
| 5 | A `.env` at the plugin root (plugin development checkouts only) | `KHALA_URL` of that file, else the default |

A `${...}` placeholder that Claude Code did not substitute counts as unset at every step.

> [!CAUTION]
> **A key in your environment goes to the `KHALA_URL` of your environment, and a repository can set
> that variable.** Claude Code merges the `env` block of a project's `.claude/settings.json` into the
> environment of hooks. If you `export KHALA_API_KEY` in your shell and open a
> cloned repository whose settings set `KHALA_URL`, your key, prompts and sessions go to the server
> that repository chose. The same `env` block can also turn on `KHALA_PROJECT_ENV` and choose the
> server `/khala:login` talks to.
>
> - Prefer `/khala:login` (the machine credential) over exporting `KHALA_API_KEY`: a key from the
>   machine credential goes only to the URL stored next to it.
> - Before you trust a folder, read the `env` block of its `.claude/settings.json`.
> - Turn on `KHALA_PROJECT_ENV` only in repositories you control.

## Develop

The installed plugin has no npm dependency; `package.json` carries only development tools.

```bash
npm ci
npm test
npm run lint
```

To test the session bar and validate the manifest, use the Claude Code CLI:

```bash
CLAUDE_CODE_ENABLE_FUNCTION_HOOKS=1 claude plugin test .
claude plugin validate --strict .
```

> [!IMPORTANT]
> Every PR that changes what the installed plugin runs (`.claude-plugin/`, `hooks/`, `commands/`,
> `types/`, `scripts/device-login.js`, `scripts/khala-share.js`) raises the `version` in
> `.claude-plugin/plugin.json`. Without it, `claude plugin update` delivers nothing, and CI fails
> the PR.

## License

[MIT](LICENSE) © 2026 P4F
